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
  await step('responder joins once and appears in live roster', async () => {
    await responder.route('**/api/incidents/join', async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 200));
      await route.continue();
    });
    await responder.goto(inviteUrl);
    await responder.getByTestId('join-name').fill('Ada');
    await responder.getByTestId('join-role').selectOption('firefighter');
    const submit = responder.getByTestId('join-incident');
    await submit.click();
    if (!(await submit.isDisabled())) throw new Error('join button remained enabled while the join request was pending');
    await expectVisible(responder.getByTestId('incident-room'), 'responder did not enter the incident');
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
