import { mkdir, writeFile } from 'node:fs/promises';
import { chromium } from 'playwright';

const appUrl = process.env.COCKPIT_URL ?? 'http://localhost:4010';
const apiUrl = process.env.API_URL ?? 'http://localhost:4000';
const operatorKey = process.env.OPERATOR_KEY ?? 'local-operator-key';
const outputDir = 'test-results/verify';
const report = { status: 'HEALTHY', startedAt: new Date().toISOString(), steps: [], violations: [], screenshots: [] };
let browser;

async function step(name, work) {
  try {
    const details = await work();
    report.steps.push({ name, status: 'PASS', details: details ?? '' });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    report.steps.push({ name, status: 'FAIL', details: detail });
    report.violations.push({ step: name, error: detail });
    report.status = 'VIOLATIONS';
    throw error;
  }
}

async function screenshot(page, name) {
  const path = `${outputDir}/${name}.png`;
  await page.screenshot({ path, fullPage: true });
  report.screenshots.push(path);
}

async function waitFreshness(page, testId, freshness, timeout = 10000) {
  await page.waitForFunction(
    ({ id, expected }) => document.querySelector(`[data-testid="${id}"]`)?.getAttribute('data-freshness') === expected,
    { id: testId, expected: freshness },
    { timeout },
  );
}

async function controlPost(page, path, data) {
  const response = await page.request.post(`${apiUrl}/api/control/${path}`, { data });
  if (!response.ok()) throw new Error(`${path} returned HTTP ${response.status()}: ${await response.text()}`);
  return response.json();
}

async function controlDelete(page, path) {
  const response = await page.request.delete(`${apiUrl}/api/control/${path}`);
  if (!response.ok()) throw new Error(`${path} returned HTTP ${response.status()}: ${await response.text()}`);
  return response.json();
}

async function expectVisible(locator, message) {
  try {
    await locator.waitFor({ state: 'visible', timeout: 10000 });
  } catch {
    throw new Error(message);
  }
}

try {
  await mkdir(outputDir, { recursive: true });
  browser = await chromium.launch({ channel: 'chrome', headless: true });

  const ownerContext = await browser.newContext({ viewport: { width: 380, height: 844 } });
  const owner = await ownerContext.newPage();
  await step('backend health responds', async () => {
    const response = await owner.request.get(`${apiUrl}/api/health`);
    if (!response.ok()) throw new Error(`health returned HTTP ${response.status()}`);
    const health = await response.json();
    if (health.status !== 'ok') throw new Error(`unexpected health response: ${JSON.stringify(health)}`);
    return `HTTP ${response.status()}, simulator=${health.simulator}, video=${health.video}`;
  });

  let incidentId = '';
  let inviteUrl = '';
  let ownerToken = '';
  await step('operator creates an incident through the browser UI', async () => {
    await owner.goto(appUrl);
    await owner.getByTestId('incident-title').fill(`E2E response ${Date.now()}`);
    await owner.getByTestId('operator-key').fill(operatorKey);
    const creationResponse = owner.waitForResponse((response) =>
      response.url() === `${apiUrl}/api/incidents` && response.request().method() === 'POST',
    );
    await owner.getByTestId('create-incident').click();
    const creation = await (await creationResponse).json();
    ownerToken = creation.ownerToken;
    await expectVisible(owner.getByTestId('incident-room'), 'incident room did not open');
    incidentId = new URL(owner.url()).pathname.split('/').pop();
    inviteUrl = await owner.getByTestId('incident-join-link').inputValue();
    if (!incidentId || !inviteUrl) throw new Error('creation response omitted incident id or join link');
    await screenshot(owner, 'owner-created');
    return `incident ${incidentId}; link is present`;
  });

  const invalidContext = await browser.newContext({ viewport: { width: 380, height: 844 } });
  const invalidPage = await invalidContext.newPage();
  await step('wrong join token is rejected', async () => {
    await invalidPage.goto(`${appUrl}/join/not-a-valid-incident.invalid-token`);
    await invalidPage.getByTestId('join-name').fill('Rae');
    await invalidPage.getByTestId('join-incident').click();
    await expectVisible(invalidPage.getByTestId('incident-error'), 'invalid link produced no rejection message');
    const message = await invalidPage.getByTestId('incident-error').innerText();
    if (!message.includes('invalid or the incident has ended')) throw new Error(`unexpected invalid-link message: ${message}`);
    await screenshot(invalidPage, 'wrong-link-rejected');
    return message;
  });

  const responderContext = await browser.newContext({ viewport: { width: 380, height: 844 } });
  await responderContext.grantPermissions(['geolocation']);
  await responderContext.setGeolocation({ latitude: 37.7749, longitude: -122.4194 });
  const responder = await responderContext.newPage();
  let adaToken = '';
  await step('responder joins once and appears in live roster', async () => {
    let releaseJoin;
    const requestPaused = new Promise((resolve) => { releaseJoin = resolve; });
    await responder.route('**/api/incidents/join', async (route) => {
      await requestPaused;
      await route.continue();
    });
    await responder.goto(inviteUrl);
    await responder.getByTestId('join-name').fill('Ada');
    await responder.getByTestId('join-role').selectOption('firefighter');
    const submit = responder.getByTestId('join-incident');
    const joinResponse = responder.waitForResponse((response) =>
      response.url() === `${apiUrl}/api/incidents/join` && response.request().method() === 'POST',
    );
    await submit.click();
    const disabledWhilePending = await submit.isDisabled();
    releaseJoin();
    if (!disabledWhilePending) throw new Error('join button remained enabled while the join request was pending');
    adaToken = (await (await joinResponse).json()).participantToken;
    await expectVisible(responder.getByTestId('incident-room'), 'responder did not enter the incident');
    await responder.unroute('**/api/incidents/join');
    const adaRow = owner.getByTestId('responder-row').filter({ hasText: 'Ada' });
    await adaRow.getByTestId('responder-connection').filter({ hasText: /^connected$/ }).waitFor({ state: 'visible', timeout: 5000 });
    await screenshot(responder, 'responder-joined');
    return 'Ada joined and became visible in the owner roster';
  });

  await step('repeated public join request with the same clientId is ignored', async () => {
    const joinToken = new URL(inviteUrl).pathname.split('/').pop();
    const clientId = `e2e-idempotent-${Date.now()}`;
    const payload = { joinToken, clientId, name: 'Bea', role: 'paramedic' };
    const first = await owner.request.post(`${apiUrl}/api/incidents/join`, { data: payload });
    const second = await owner.request.post(`${apiUrl}/api/incidents/join`, { data: payload });
    if (!first.ok() || !second.ok()) throw new Error(`join responses: ${first.status()}, ${second.status()}`);
    const result = await second.json();
    if (result.state.participants.filter((person) => person.name === 'Bea').length !== 1) {
      throw new Error('repeated join created more than one roster participant');
    }
    return 'same clientId yielded one roster entry';
  });

  const thirdContext = await browser.newContext({ viewport: { width: 380, height: 844 } });
  const third = await thirdContext.newPage();
  let thirdToken = '';
  await step('third responder joins in an independent browser context', async () => {
    await third.goto(inviteUrl);
    await third.getByTestId('join-name').fill('Cara');
    await third.getByTestId('join-role').selectOption('police');
    const joinResponse = third.waitForResponse((response) =>
      response.url() === `${apiUrl}/api/incidents/join` && response.request().method() === 'POST',
    );
    await third.getByTestId('join-incident').click();
    thirdToken = (await (await joinResponse).json()).participantToken;
    await expectVisible(third.getByTestId('incident-room'), 'third responder did not join the incident');
    return 'Cara joined in a third isolated browser context';
  });

  let droneId = '';
  let telemetryTestId = '';
  await step('incident telemetry and map match the public simulator state', async () => {
    const response = await owner.request.get(`${apiUrl}/api/control/state`);
    if (!response.ok()) throw new Error(`/api/control/state returned HTTP ${response.status()}`);
    const simState = await response.json();
    const deviceIds = Object.keys(simState.drones ?? {});
    droneId = deviceIds[0] ?? '';
    if (!droneId) throw new Error('simulator state contains no drones');
    await owner.getByTestId('incident-drone-select').selectOption(droneId);
    telemetryTestId = `telemetry-${droneId}-global_position`;
    const telemetry = owner.getByTestId(telemetryTestId);
    await expectVisible(telemetry, 'incident UI did not render global position telemetry');
    const payload = JSON.parse(await telemetry.innerText());
    const snapshot = simState.drones[droneId];
    const latitudeDelta = Math.abs(payload.position.latitude - snapshot.latitude);
    const longitudeDelta = Math.abs(payload.position.longitude - snapshot.longitude);
    if (latitudeDelta > 0.001 || longitudeDelta > 0.001) {
      throw new Error(`map telemetry diverged from simulator state: lat delta=${latitudeDelta}, lon delta=${longitudeDelta}`);
    }
    await expectVisible(owner.getByTestId(`map-drone-${droneId}`), 'shared map did not render the drone');
    await screenshot(owner, 'shared-map-telemetry');
    return `${droneId} global position matched /api/control/state within 0.001 degrees`;
  });

  await step('geolocation and tap-to-set locations appear for both participants', async () => {
    await responder.getByTestId('share-location').click();
    const responderMarker = responder.locator('[data-testid^="map-person-"]');
    await expectVisible(responderMarker, 'responder geolocation was not rendered on their map');
    const ownerMarker = owner.locator('[data-testid^="map-person-"]');
    await expectVisible(ownerMarker, 'responder geolocation was not shared with the owner');
    const sharedLat = await responderMarker.getAttribute('data-latitude');
    const sharedLng = await responderMarker.getAttribute('data-longitude');
    if (Number(sharedLat) !== 37.7749 || Number(sharedLng) !== -122.4194) {
      throw new Error(`browser geolocation was not used: ${sharedLat}, ${sharedLng}`);
    }
    if (
      await ownerMarker.getAttribute('data-latitude') !== sharedLat ||
      await ownerMarker.getAttribute('data-longitude') !== sharedLng
    ) {
      throw new Error('owner and responder maps disagree on the shared geolocation');
    }
    await responder.getByTestId('incident-map').click({ position: { x: 80, y: 80 } });
    await responder.getByTestId('position-message').filter({ hasText: 'Sharing location' }).waitFor({ state: 'visible', timeout: 5000 });
    await responder.getByTestId('position-message').filter({ hasText: 'Your location is shared' }).waitFor({ state: 'visible', timeout: 5000 });
    await responder.waitForFunction(
      ({ lat, lng }) => {
        const marker = document.querySelector('[data-testid^="map-person-"]');
        return marker?.getAttribute('data-latitude') !== lat || marker?.getAttribute('data-longitude') !== lng;
      },
      { lat: sharedLat, lng: sharedLng },
      { timeout: 5000 },
    );
    const manualLat = await responderMarker.getAttribute('data-latitude');
    const manualLng = await responderMarker.getAttribute('data-longitude');
    await owner.waitForFunction(
      ({ lat, lng }) => {
        const marker = document.querySelector('[data-testid^="map-person-"]');
        return marker?.getAttribute('data-latitude') === lat && marker?.getAttribute('data-longitude') === lng;
      },
      { lat: manualLat, lng: manualLng },
      { timeout: 5000 },
    );
    await screenshot(responder, 'location-sharing');
    return 'geolocation appeared for both users; tapping the map submitted a manual position';
  });

  let boundaryId = '';
  await step('no-go boundary is shared and edits create a new version', async () => {
    await owner.getByTestId('map-mode').selectOption('boundary');
    await owner.getByTestId('marker-name').fill('North exclusion');
    const map = owner.getByTestId('incident-map');
    await map.click({ position: { x: 120, y: 80 } });
    await map.click({ position: { x: 260, y: 80 } });
    await map.click({ position: { x: 190, y: 180 } });
    if (!(await owner.getByTestId('boundary-point-count').innerText()).startsWith('3')) {
      throw new Error('boundary draft did not collect three vertices');
    }
    await owner.getByTestId('save-boundary').click();
    const ownerBoundary = owner.locator('[data-testid^="map-marker-"]');
    await expectVisible(ownerBoundary, 'saved boundary was not rendered for the owner');
    boundaryId = (await ownerBoundary.getAttribute('data-testid')).slice('map-marker-'.length);
    if (await ownerBoundary.getAttribute('data-version') !== '1') throw new Error('new boundary did not start at version 1');
    const responderBoundary = responder.getByTestId(`map-marker-${boundaryId}`);
    await expectVisible(responderBoundary, 'saved boundary was not shared with the responder');
    await owner.getByTestId('marker-target').selectOption(boundaryId);
    await owner.getByTestId('marker-name').fill('North exclusion revised');
    await map.click({ position: { x: 130, y: 90 } });
    await map.click({ position: { x: 250, y: 90 } });
    await map.click({ position: { x: 190, y: 170 } });
    await owner.getByTestId('save-boundary').click();
    await owner.waitForFunction(
      (id) => document.querySelector(`[data-testid="map-marker-${id}"]`)?.getAttribute('data-version') === '2',
      boundaryId,
      { timeout: 5000 },
    );
    await responder.waitForFunction(
      (id) => document.querySelector(`[data-testid="map-marker-${id}"]`)?.getAttribute('data-version') === '2',
      boundaryId,
      { timeout: 5000 },
    );
    await owner.getByTestId('map-mode').selectOption('position');
    return 'boundary version 1 was shared and the edit advanced to version 2 for both users';
  });

  await step('private and all-recipient messages remain correctly scoped', async () => {
    const adaRow = owner.getByTestId('responder-row').filter({ hasText: 'Ada' });
    const adaId = await adaRow.getAttribute('data-participant-id');
    if (!adaId) throw new Error('Ada roster entry has no participant id');
    await owner.getByTestId('comms-audience-mode').selectOption('selected');
    await owner.getByTestId(`comms-recipient-${adaId}`).check();
    await owner.getByTestId('incident-message-text').fill('Private note for Ada');
    await owner.getByTestId('send-message').click();
    await expectVisible(owner.getByTestId('incident-messages').getByText('Private note for Ada'), 'sender did not see private message');
    await expectVisible(responder.getByTestId('incident-messages').getByText('Private note for Ada'), 'selected recipient did not see private message');
    const caraStateResponse = await third.request.get(`${apiUrl}/api/incidents/${incidentId}`, {
      headers: { authorization: `Bearer ${thirdToken}` },
    });
    if (!caraStateResponse.ok()) throw new Error(`Cara incident read returned ${caraStateResponse.status()}`);
    const caraState = await caraStateResponse.json();
    if (caraState.state.messages.some((message) => message.text === 'Private note for Ada')) {
      throw new Error('unselected participant received a private message');
    }
    await owner.getByTestId('comms-audience-mode').selectOption('all');
    await owner.getByTestId('incident-message-text').fill('All team update');
    await owner.getByTestId('send-message').click();
    await expectVisible(third.getByTestId('incident-messages').getByText('All team update'), 'all-recipient message did not reach third participant');
    const updatedCara = await (await third.request.get(`${apiUrl}/api/incidents/${incidentId}`, {
      headers: { authorization: `Bearer ${thirdToken}` },
    })).json();
    if (updatedCara.state.messages.some((message) => message.text === 'Private note for Ada')) {
      throw new Error('private message became visible after a later public update');
    }
    if (!updatedCara.state.messages.some((message) => message.text === 'All team update')) {
      throw new Error('public message was missing from third participant state');
    }
    return 'private message visible to sender/selected recipient only; all-recipient message reached Cara';
  });

  let orderId = '';
  await step('urgent order shows delivery and acknowledgement', async () => {
    await owner.getByTestId('incident-order-text').fill('Report to staging');
    await owner.getByTestId('send-order').click();
    const orderRow = owner.locator('li[data-testid^="order-"]').filter({ hasText: 'Report to staging' });
    await expectVisible(orderRow, 'urgent order was not rendered for its sender');
    orderId = await orderRow.getAttribute('data-order-id');
    if (!orderId) throw new Error('urgent order has no id');
    await expectVisible(responder.getByTestId(`ack-order-${orderId}`), 'recipient did not receive an acknowledgement action');
    await responder.getByTestId(`ack-order-${orderId}`).click();
    await owner.getByTestId(`order-delivery-${orderId}`).filter({ hasText: 'acknowledged 1' }).waitFor({ state: 'visible', timeout: 5000 });
    return 'order delivery was recorded and Ada acknowledgement reached the sender';
  });

  await step('offline message resends once with its original client id', async () => {
    await responderContext.setOffline(true);
    await responder.getByTestId('incident-message-text').fill('Queued while offline');
    await responder.getByTestId('send-message').click();
    await expectVisible(responder.getByTestId('offline-outbox'), 'offline message was not saved to the local outbox');
    await responderContext.setOffline(false);
    await responder.getByTestId('offline-outbox').waitFor({ state: 'hidden', timeout: 15000 });
    const queuedMessage = responder.locator('li[data-testid^="message-"]').filter({ hasText: 'Queued while offline' });
    await expectVisible(queuedMessage, 'queued message did not resend after reconnection');
    const queuedClientId = await queuedMessage.getAttribute('data-client-id');
    if (!queuedClientId) throw new Error('resent message did not retain its clientId');
    const duplicate = await responder.request.post(`${apiUrl}/api/incidents/${incidentId}/messages`, {
      headers: { authorization: `Bearer ${adaToken}` },
      data: { clientId: queuedClientId, text: 'Queued while offline', audience: { type: 'all' } },
    });
    if (!duplicate.ok()) throw new Error(`repeat message request returned ${duplicate.status()}`);
    const result = await duplicate.json();
    if (result.state.messages.filter((message) => message.clientId === queuedClientId).length !== 1) {
      throw new Error('resending with the same clientId created a duplicate message');
    }
    return 'outbox resent after socket recovery; same-clientId retry retained exactly one message';
  });

  await step('socket-refuse reconnects incident participants', async () => {
    await controlPost(owner, 'fault', { kind: 'socket-refuse', seconds: 2 });
    await waitFreshness(owner, 'incident-connection', 'disconnected', 5000);
    await waitFreshness(owner, 'incident-connection', 'live', 12000);
    await waitFreshness(responder, 'incident-connection', 'live', 12000);
    return 'both browser sessions reconnected after the refusal window';
  });

  await step('socket-delay marks old telemetry delayed and recovers', async () => {
    try {
      await controlPost(owner, 'fault', { kind: 'socket-delay', value: 3500 });
      await waitFreshness(owner, `freshness-${droneId}-global_position`, 'delayed', 15000);
    } finally {
      await controlDelete(owner, 'fault/socket-delay');
    }
    await waitFreshness(owner, `freshness-${droneId}-global_position`, 'live', 15000);
    return 'telemetry freshness changed to delayed and returned to live';
  });

  await step('socket-drop marks telemetry stale and recovers', async () => {
    try {
      await controlPost(owner, 'fault', { kind: 'socket-drop', value: 100 });
      await waitFreshness(owner, `freshness-${droneId}-global_position`, 'stale', 15000);
    } finally {
      await controlDelete(owner, 'fault/socket-drop');
    }
    await waitFreshness(owner, `freshness-${droneId}-global_position`, 'live', 15000);
    return 'dropped telemetry became stale and returned to live after recovery';
  });

  await step('video freshness requires advancing frames and recovers from freeze', async () => {
    const videoState = owner.getByTestId('incident-video-state');
    await waitFreshness(owner, 'incident-video-state', 'live', 20000);
    try {
      await controlPost(owner, 'fault', { kind: 'video-freeze', deviceId: droneId, seconds: 10 });
      await waitFreshness(owner, 'incident-video-state', 'stale', 12000);
    } finally {
      await controlDelete(owner, 'fault/video-freeze');
    }
    await waitFreshness(owner, 'incident-video-state', 'live', 20000);
    await screenshot(owner, 'video-recovered');
    return `video element=${await videoState.getAttribute('data-freshness')}; freeze was detected and recovered`;
  });

  await step('owner ends incident and ended join link is rejected', async () => {
    await owner.getByTestId('end-incident').click();
    await owner.getByTestId('incident-status').filter({ hasText: /^ended$/ }).waitFor({ state: 'visible', timeout: 5000 });
    const afterEndContext = await browser.newContext({ viewport: { width: 380, height: 844 } });
    const afterEnd = await afterEndContext.newPage();
    await afterEnd.goto(inviteUrl);
    await afterEnd.getByTestId('join-name').fill('Jo');
    await afterEnd.getByTestId('join-incident').click();
    await expectVisible(afterEnd.getByTestId('incident-error'), 'ended invite was not rejected');
    const message = await afterEnd.getByTestId('incident-error').innerText();
    if (!message.includes('invalid or the incident has ended')) throw new Error(`unexpected ended-link message: ${message}`);
    await screenshot(owner, 'incident-ended');
    await screenshot(afterEnd, 'ended-link-rejected');
    await afterEndContext.close();
    return message;
  });

  await step('incident access is scoped to its bearer token', async () => {
    const noToken = await owner.request.get(`${apiUrl}/api/incidents/${incidentId}`);
    if (noToken.status() !== 401) throw new Error(`unauthenticated incident read returned ${noToken.status()}`);
    const state = await owner.request.get(`${apiUrl}/api/incidents/${incidentId}`, {
      headers: { authorization: 'Bearer invalid-token' },
    });
    if (state.status() !== 401) throw new Error(`invalid bearer read returned ${state.status()}`);
    const second = await owner.request.post(`${apiUrl}/api/incidents`, {
      headers: { 'x-operator-key': operatorKey },
      data: {
        clientId: `e2e-isolation-${Date.now()}`,
        title: 'Isolation check',
        location: { latitude: 18.5613, longitude: 73.6944, label: '' },
      },
    });
    if (!second.ok()) throw new Error(`second incident creation returned ${second.status()}`);
    const secondIncident = await second.json();
    const crossIncidentState = await owner.request.get(`${apiUrl}/api/incidents/${secondIncident.incidentId}`, {
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    if (crossIncidentState.status() !== 401) {
      throw new Error(`first incident token read the second incident: HTTP ${crossIncidentState.status()}`);
    }
    const crossIncidentVideo = await owner.request.post(
      `${apiUrl}/api/incidents/${secondIncident.incidentId}/video/${droneId}/whep`,
      { headers: { authorization: `Bearer ${ownerToken}`, 'content-type': 'application/sdp' }, data: 'v=0\r\n' },
    );
    if (crossIncidentVideo.status() !== 401) {
      throw new Error(`first incident token negotiated second incident video: HTTP ${crossIncidentVideo.status()}`);
    }
    const cleanup = await owner.request.post(`${apiUrl}/api/incidents/${secondIncident.incidentId}/end`, {
      headers: { authorization: `Bearer ${secondIncident.ownerToken}` },
      data: { clientId: `e2e-isolation-end-${Date.now()}` },
    });
    if (!cleanup.ok()) throw new Error(`second incident cleanup returned ${cleanup.status()}`);
    return 'missing, invalid and cross-incident state/video tokens were denied';
  });

  await responderContext.close();
  await thirdContext.close();
  await invalidContext.close();
  await ownerContext.close();
} catch (error) {
  if (!report.violations.length) {
    report.violations.push({ step: 'verify runner', error: error instanceof Error ? error.message : String(error) });
  }
  report.status = 'VIOLATIONS';
} finally {
  if (browser) await browser.close();
  report.finishedAt = new Date().toISOString();
  await mkdir(outputDir, { recursive: true });
  await writeFile(`${outputDir}/report.json`, `${JSON.stringify(report, null, 2)}\n`);
  console.log(JSON.stringify(report, null, 2));
  if (report.status !== 'HEALTHY') process.exitCode = 1;
}
