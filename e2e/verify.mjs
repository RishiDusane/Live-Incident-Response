import { mkdir, writeFile } from 'node:fs/promises';
import { chromium } from 'playwright';

const appUrl = process.env.COCKPIT_URL ?? 'http://localhost:4010';
const apiUrl = process.env.API_URL ?? 'http://localhost:4000';
const operatorKey = process.env.OPERATOR_KEY ?? 'local-operator-key';
const outputDir = 'test-results/verify';
const browserOfflineThresholdMs = 3000;
const configuredTimeout = Number(process.env.VERIFY_TIMEOUT_MS ?? 300000);
const overallTimeoutMs = Number.isFinite(configuredTimeout) && configuredTimeout > 0 ? configuredTimeout : 300000;
const report = { status: 'HEALTHY', startedAt: new Date().toISOString(), steps: [], violations: [], screenshots: [] };
let browser;
let overallTimedOut = false;
let timeoutWork = Promise.resolve();

async function step(requirementId, name, work) {
  if (overallTimedOut) {
    console.log(`[verify] SKIP ${requirementId}: overall timeout reached`);
    return false;
  }
  console.log(`[verify] START ${requirementId}: ${name}`);
  const result = { requirementId, name, status: 'RUNNING', details: '', screenshot: null };
  report.steps.push(result);
  try {
    const details = await work();
    result.status = 'PASS';
    result.details = details ?? '';
    console.log(`[verify] PASS ${requirementId}: ${name}`);
    return true;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    result.status = 'FAIL';
    result.details = detail;
    const screenshots = await captureFailureScreenshots(requirementId);
    result.screenshot = screenshots[0] ?? null;
    report.violations.push({
      requirementId,
      scenario: name,
      steps: [{ name, status: 'FAIL', error: detail }],
      screenshots,
    });
    report.status = 'VIOLATIONS';
    console.error(`[verify] FAIL ${requirementId}: ${name}: ${detail}`);
    return false;
  }
}

async function screenshot(page, name) {
  const path = `${outputDir}/${name}.png`;
  await page.screenshot({ path, fullPage: true });
  report.screenshots.push(path);
}

async function captureFailureScreenshots(requirementId) {
  const pages = browser?.contexts().flatMap((context) => context.pages()).filter((page) => !page.isClosed()) ?? [];
  const paths = [];
  for (const [index, page] of pages.entries()) {
    const path = `${outputDir}/failure-${requirementId}-${index + 1}.png`;
    try {
      await page.screenshot({ path, fullPage: true, timeout: 5000 });
      paths.push(path);
      report.screenshots.push(path);
    } catch (error) {
      console.error(`[verify] screenshot failed for ${requirementId}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return paths;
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

async function withFault(page, body, work) {
  await controlDelete(page, 'fault');
  try {
    await controlPost(page, 'fault', body);
    return await work();
  } finally {
    await controlDelete(page, 'fault');
  }
}

async function expectVisible(locator, message) {
  try {
    await locator.waitFor({ state: 'visible', timeout: 10000 });
  } catch {
    throw new Error(message);
  }
}

async function expectMessageCopies(page, clientId, expected, label) {
  if (!clientId) throw new Error(`${label} has no recorded clientId`);
  const count = await page.locator(`li[data-testid^="message-"][data-client-id="${clientId}"]`).count();
  if (count !== expected) throw new Error(`${label} appeared ${count} times; expected ${expected}`);
}

async function observeDuplicateMessages(page) {
  await page.evaluate(() => {
    const root = document.querySelector('[data-testid="incident-messages"]');
    if (!root) throw new Error('incident message list is not mounted');
    const duplicateIds = new Set();
    const itemsIn = (nodes) => nodes.filter((node) =>
      node instanceof Element && node.matches('li[data-client-id]'),
    );
    const recordDuplicates = (items) => {
      const counts = new Map();
      for (const item of items) {
        const id = item.getAttribute('data-client-id');
        if (id) counts.set(id, (counts.get(id) ?? 0) + 1);
      }
      for (const [id, count] of counts) {
        if (count > 1) duplicateIds.add(id);
      }
    };
    const observer = new MutationObserver((records) => {
      const currentItems = new Set(root.querySelectorAll('li[data-client-id]'));
      const intermediateItems = new Set(currentItems);
      // Reconstruct each child-list state so a transient duplicate cannot disappear before the observer callback.
      for (const record of [...records].reverse()) {
        for (const item of itemsIn([...record.addedNodes])) intermediateItems.delete(item);
        for (const item of itemsIn([...record.removedNodes])) intermediateItems.add(item);
      }
      for (const record of records) {
        for (const item of itemsIn([...record.removedNodes])) intermediateItems.delete(item);
        for (const item of itemsIn([...record.addedNodes])) intermediateItems.add(item);
        recordDuplicates(intermediateItems);
      }
      recordDuplicates(currentItems);
    });
    observer.observe(root, { childList: true });
    recordDuplicates(root.querySelectorAll('li[data-client-id]'));
    window.__incidentMessageDuplicateMonitor = { observer, duplicateIds };
  });
}

async function observedDuplicateMessageIds(page) {
  return page.evaluate(() => [...(window.__incidentMessageDuplicateMonitor?.duplicateIds ?? [])]);
}

const overallTimer = setTimeout(() => {
  overallTimedOut = true;
  report.status = 'VIOLATIONS';
  const violation = {
    requirementId: 'VERIFY-TIMEOUT',
    scenario: `overall timeout after ${overallTimeoutMs}ms`,
    steps: [{ name: 'overall verifier timeout', status: 'FAIL' }],
    screenshots: [],
  };
  report.violations.push(violation);
  console.error(`[verify] FAIL VERIFY-TIMEOUT: overall timeout after ${overallTimeoutMs}ms`);
  timeoutWork = (async () => {
    violation.screenshots = await captureFailureScreenshots('VERIFY-TIMEOUT');
    await browser?.close().catch(() => undefined);
  })();
}, overallTimeoutMs);

try {
  await mkdir(outputDir, { recursive: true });
  browser = await chromium.launch({ channel: 'chrome', headless: true });

  const controlContext = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const controlPage = await controlContext.newPage();
  const cockpitContext = await browser.newContext({ viewport: { width: 380, height: 844 } });
  const cockpitPage = await cockpitContext.newPage();
  const ownerContext = await browser.newContext({ viewport: { width: 380, height: 844 } });
  const owner = await ownerContext.newPage();
  await step('VER-001', 'backend health responds', async () => {
    const response = await owner.request.get(`${apiUrl}/api/health`);
    if (!response.ok()) throw new Error(`health returned HTTP ${response.status()}`);
    const health = await response.json();
    if (health.status !== 'ok') throw new Error(`unexpected health response: ${JSON.stringify(health)}`);
    return `HTTP ${response.status()}, simulator=${health.simulator}, video=${health.video}`;
  });

  await step('VER-002', 'control panel connects with the typed operator key', async () => {
    await cockpitPage.goto(`${appUrl}/cockpit`);
    const cockpitKey = cockpitPage.getByTestId('cockpit-operator-key');
    await expectVisible(cockpitKey, '/cockpit did not ask for an operator key');
    if (await cockpitKey.inputValue() !== '') throw new Error('/cockpit prefilled the operator key');
    const runtimeConfig = await cockpitPage.request.get(`${appUrl}/config.js`);
    if (!runtimeConfig.ok()) throw new Error(`frontend config.js returned HTTP ${runtimeConfig.status()}`);
    if ((await runtimeConfig.text()).includes('local-operator-key')) {
      throw new Error('frontend config.js contains the local operator key');
    }
    await controlPage.goto(`${apiUrl}/dashboard`);
    await controlPage.getByTestId('dash-operator-key').fill(operatorKey);
    await controlPage.getByTestId('dash-operator-connect').click();
    await controlPage.waitForFunction(
      () => document.querySelector('[data-testid="dash-socket"]')?.textContent === 'connected',
      undefined,
      { timeout: 10000 },
    );
    await screenshot(controlPage, 'control-panel-connected');
    return 'control dashboard authenticated its Socket.IO connection with the entered key';
  });

  let incidentId = '';
  let inviteUrl = '';
  let ownerToken = '';
  let privateMessageClientId = '';
  let publicMessageClientId = '';
  let queuedMessageClientId = '';
  let lateContext;
  let lateResponder;
  const observedVideoDeviceIds = [];
  owner.on('request', (request) => {
    const match = request.url().match(/\/api\/incidents\/[^/]+\/video\/([^/]+)\/whep/);
    if (match) observedVideoDeviceIds.push(match[1]);
  });
  await step('VER-003', 'operator creates an incident through the browser UI', async () => {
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
  await step('VER-004', 'wrong join token is rejected', async () => {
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
  await step('VER-005', 'responder joins once and appears in live roster', async () => {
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

  await step('VER-006', 'repeated public join request with the same clientId is ignored', async () => {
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
  const thirdSocketFrames = [];
  third.on('websocket', (webSocket) => {
    webSocket.on('framereceived', (payload) => {
      thirdSocketFrames.push(typeof payload === 'string' ? payload : payload.toString('utf8'));
    });
  });
  let thirdToken = '';
  await step('VER-007', 'third responder joins in an independent browser context', async () => {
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
  await step('VER-008', 'incident telemetry and map match the public simulator state and selected drone video', async () => {
    const response = await owner.request.get(`${apiUrl}/api/control/state`);
    if (!response.ok()) throw new Error(`/api/control/state returned HTTP ${response.status()}`);
    const simState = await response.json();
    const deviceIds = Object.keys(simState.drones ?? {});
    droneId = deviceIds[1] ?? deviceIds[0] ?? '';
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
    await expectVisible(
      owner.getByTestId('incident-video-drone').filter({ hasText: `Live video · ${droneId}` }),
      'video panel label did not match the selected drone',
    );
    const incidentResponse = await owner.request.get(`${apiUrl}/api/incidents/${incidentId}`, {
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    if (!incidentResponse.ok()) throw new Error(`incident state returned HTTP ${incidentResponse.status()}`);
    const incidentState = (await incidentResponse.json()).state;
    const selectedVideo = incidentState.telemetry[droneId]?.video?.payload;
    if (selectedVideo?.enabled && !String(selectedVideo.url).includes(`/video/${droneId}/whep`)) {
      throw new Error(`selected drone ${droneId} has a video URL for another device: ${selectedVideo.url}`);
    }
    const requestDeadline = Date.now() + 15000;
    while (!observedVideoDeviceIds.includes(droneId) && Date.now() < requestDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    if (!observedVideoDeviceIds.includes(droneId)) {
      throw new Error(`video negotiation was not requested for the selected drone ${droneId}`);
    }
    const video = owner.getByTestId('incident-video');
    await video.evaluate((element) => {
      const videoElement = element;
      let frames = 0;
      const countFrame = () => {
        frames += 1;
        videoElement.setAttribute('data-verify-presented-frames', String(frames));
        if (frames < 3) videoElement.requestVideoFrameCallback(countFrame);
      };
      videoElement.requestVideoFrameCallback(countFrame);
    });
    await owner.waitForFunction(
      () => Number(document.querySelector('[data-testid="incident-video"]')?.getAttribute('data-verify-presented-frames')) >= 3,
      undefined,
      { timeout: 15000 },
    );
    await screenshot(owner, 'shared-map-telemetry');
    return `${droneId} telemetry matched the simulator; selected video negotiation matched the drone and presented at least three frames`;
  });

  await step('VER-009', 'geolocation and tap-to-set locations appear for both participants', async () => {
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
    //await responder.getByTestId('position-message').filter({ hasText: 'Sharing location' }).waitFor({ state: 'visible', timeout: 5000 });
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
  await step('VER-010', 'no-go boundary is shared and edits create a new version', async () => {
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

  await step('VER-011', 'private messages stay off non-recipient screens and socket frames', async () => {
    const adaRow = owner.getByTestId('responder-row').filter({ hasText: 'Ada' });
    const adaId = await adaRow.getAttribute('data-participant-id');
    if (!adaId) throw new Error('Ada roster entry has no participant id');
    await owner.getByTestId('comms-audience-mode').selectOption('selected');
    await owner.getByTestId(`comms-recipient-${adaId}`).check();
    thirdSocketFrames.length = 0;
    await owner.getByTestId('incident-message-text').fill('Private note for Ada');
    await owner.getByTestId('send-message').click();
    await expectVisible(owner.getByTestId('incident-messages').getByText('Private note for Ada'), 'sender did not see private message');
    await expectVisible(responder.getByTestId('incident-messages').getByText('Private note for Ada'), 'selected recipient did not see private message');
    const privateMessage = owner.locator('li[data-testid^="message-"]').filter({ hasText: 'Private note for Ada' });
    privateMessageClientId = await privateMessage.getAttribute('data-client-id') ?? '';
    if (!privateMessageClientId) throw new Error('private message has no clientId');
    if (await third.getByTestId('incident-messages').getByText('Private note for Ada', { exact: true }).count() !== 0) {
      throw new Error('non-recipient screen displayed a private message');
    }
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
    if (thirdSocketFrames.some((frame) => frame.includes('Private note for Ada'))) {
      throw new Error('non-recipient socket received a frame containing private message content');
    }
    if (await third.getByTestId('incident-messages').getByText('Private note for Ada', { exact: true }).count() !== 0) {
      throw new Error('non-recipient screen displayed a private message after a later update');
    }
    publicMessageClientId = await owner.locator('li[data-testid^="message-"]').filter({ hasText: 'All team update' }).getAttribute('data-client-id') ?? '';
    if (!publicMessageClientId) throw new Error('public message has no clientId');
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
  await step('VER-012', 'urgent order shows delivery and acknowledgement', async () => {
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

  await step('VER-020', 'late joiner receives current boundaries and outstanding orders', async () => {
    const orderResponse = await owner.request.post(`${apiUrl}/api/incidents/${incidentId}/orders`, {
      headers: { authorization: `Bearer ${ownerToken}` },
      data: {
        clientId: `e2e-late-order-${Date.now()}`,
        text: 'Late join priority order',
        audience: { type: 'all' },
      },
    });
    if (!orderResponse.ok()) throw new Error(`late-join order returned HTTP ${orderResponse.status()}`);

    lateContext = await browser.newContext({ viewport: { width: 380, height: 844 } });
    lateResponder = await lateContext.newPage();
    await lateResponder.goto(inviteUrl);
    await lateResponder.getByTestId('join-name').fill('Dev');
    await lateResponder.getByTestId('join-role').selectOption('paramedic');
    const joinResponse = lateResponder.waitForResponse((response) =>
      response.url() === `${apiUrl}/api/incidents/join` && response.request().method() === 'POST',
    );
    await lateResponder.getByTestId('join-incident').click();
    const joined = await (await joinResponse).json();
    await expectVisible(lateResponder.getByTestId('late-join-summary'), 'late-join summary was not shown');
    await expectVisible(
      lateResponder.getByTestId('late-summary-boundaries').getByTestId('late-summary-boundary').filter({ hasText: 'North exclusion revised' }),
      'late-join summary omitted the current boundary',
    );
    await expectVisible(
      lateResponder.getByTestId('late-summary-orders').getByTestId('late-summary-order').filter({ hasText: 'Late join priority order' }),
      'late-join summary omitted the outstanding order',
    );
    if (!joined.lateJoinSummary.recent.some((event) => event.text === 'Order: Late join priority order')) {
      throw new Error('late-join summary omitted recent order activity');
    }
    return `summary included ${joined.lateJoinSummary.boundaries.length} boundary and ${joined.lateJoinSummary.unackedOrders.length} outstanding order`;
  });

  await step('VER-013', 'offline message resends once with its original client id', async () => {
    await responderContext.setOffline(true);
    await responder.getByTestId('incident-message-text').fill('Queued while offline');
    await responder.getByTestId('send-message').click();
    await expectVisible(responder.getByTestId('offline-outbox'), 'offline message was not saved to the local outbox');
    await responderContext.setOffline(false);
    await responder.getByTestId('offline-outbox').waitFor({ state: 'hidden', timeout: 15000 });
    const queuedMessage = responder.locator('li[data-testid^="message-"]').filter({ hasText: 'Queued while offline' });
    await expectVisible(queuedMessage, 'queued message did not resend after reconnection');
    queuedMessageClientId = await queuedMessage.getAttribute('data-client-id') ?? '';
    if (!queuedMessageClientId) throw new Error('resent message did not retain its clientId');
    const duplicate = await responder.request.post(`${apiUrl}/api/incidents/${incidentId}/messages`, {
      headers: { authorization: `Bearer ${adaToken}` },
      data: { clientId: queuedMessageClientId, text: 'Queued while offline', audience: { type: 'all' } },
    });
    if (!duplicate.ok()) throw new Error(`repeat message request returned ${duplicate.status()}`);
    const result = await duplicate.json();
    if (result.state.messages.filter((message) => message.clientId === queuedMessageClientId).length !== 1) {
      throw new Error('resending with the same clientId created a duplicate message');
    }
    return 'outbox resent after socket recovery; same-clientId retry retained exactly one message';
  });

  await step('VER-014', 'reconnects participants without duplicating any message on any screen', async () => {
    const pages = [owner, responder, third];
    for (const page of pages) await observeDuplicateMessages(page);
    await withFault(owner, { kind: 'socket-refuse', seconds: 2 }, async () => {
      await waitFreshness(owner, 'incident-connection', 'disconnected', 5000);
      await waitFreshness(owner, 'incident-connection', 'live', 12000);
      await waitFreshness(responder, 'incident-connection', 'live', 12000);
      await waitFreshness(third, 'incident-connection', 'live', 12000);
    });
    await Promise.all(pages.map((page) => page.waitForTimeout(250)));
    for (const page of pages) {
      const duplicates = await observedDuplicateMessageIds(page);
      if (duplicates.length) throw new Error(`message clientId(s) appeared more than once during or after reconnect: ${duplicates.join(', ')}`);
    }
    for (const page of pages) {
      await expectMessageCopies(page, publicMessageClientId, 1, 'all-recipient message');
      await expectMessageCopies(page, queuedMessageClientId, 1, 'offline resent message');
    }
    for (const page of [owner, responder]) {
      await expectMessageCopies(page, privateMessageClientId, 1, 'private message for an authorized viewer');
    }
    await expectMessageCopies(third, privateMessageClientId, 0, 'private message for a non-recipient');
    return 'three participants reconnected; authorized screens have one copy and non-recipient has none';
  });

  await step('VER-022', 'browser offline stops live indicators promptly and recovers online', async () => {
    const telemetryFreshnessId = `freshness-${droneId}-global_position`;
        await responder.getByTestId('incident-drone-select').selectOption(droneId);
    await waitFreshness(responder, 'incident-connection', 'live', 10000);
    await waitFreshness(responder, telemetryFreshnessId, 'live', 15000);
    const offlineStartedAt = Date.now();
    let offlineDetectedInMs = 0;
    await responderContext.setOffline(true);
    try {
      await responder.waitForFunction(
        ({ telemetryId }) => {
          const connection = document.querySelector('[data-testid="incident-connection"]');
          const telemetry = document.querySelector(`[data-testid="${telemetryId}"]`);
          return connection?.getAttribute('data-freshness') === 'disconnected' &&
            telemetry?.getAttribute('data-freshness') !== 'live';
        },
        { telemetryId: telemetryFreshnessId },
        { timeout: browserOfflineThresholdMs },
      );
      offlineDetectedInMs = Date.now() - offlineStartedAt;
    } finally {
      await responderContext.setOffline(false);
    }
    if (offlineDetectedInMs > browserOfflineThresholdMs) {
      throw new Error(`browser offline was reflected in ${offlineDetectedInMs}ms; limit is ${browserOfflineThresholdMs}ms`);
    }
    await waitFreshness(responder, 'incident-connection', 'live', 15000);
    await waitFreshness(responder, telemetryFreshnessId, 'live', 15000);
    return `connection and telemetry stopped showing live in ${offlineDetectedInMs}ms and recovered online`;
  });

  await step('VER-015', 'socket-delay marks old telemetry delayed and recovers', async () => {
    const telemetry = owner.getByTestId(telemetryTestId);
    const previousPayload = await telemetry.innerText();
    await withFault(owner, { kind: 'socket-delay', value: 3500 }, async () => {
      await owner.waitForFunction(
        ({ testId, previous }) => {
          const element = document.querySelector(`[data-testid="${testId}"]`);
          return element?.innerText !== previous && element?.getAttribute('data-freshness') === 'delayed';
        },
        { testId: telemetryTestId, previous: previousPayload },
        { timeout: 20000 },
      );
    });
    await waitFreshness(owner, `freshness-${droneId}-global_position`, 'live', 15000);
    return 'telemetry freshness changed to delayed and returned to live';
  });

  await step('VER-016', 'socket-drop marks telemetry stale and recovers', async () => {
    await withFault(owner, { kind: 'socket-drop', value: 100 }, async () => {
      await waitFreshness(owner, `freshness-${droneId}-global_position`, 'stale', 15000);
    });
    await waitFreshness(owner, `freshness-${droneId}-global_position`, 'live', 15000);
    return 'dropped telemetry became stale and returned to live';
  });

  await step('VER-017', 'video freshness detects freeze and recovers', async () => {
    const videoState = owner.getByTestId('incident-video-state');
    await waitFreshness(owner, 'incident-video-state', 'live', 20000);
    await withFault(owner, { kind: 'video-freeze', deviceId: droneId, seconds: 10 }, async () => {
      await waitFreshness(owner, 'incident-video-state', 'stale', 12000);
    });
    await waitFreshness(owner, 'incident-video-state', 'live', 20000);
    await screenshot(owner, 'video-recovered');
    return `video freshness=${await videoState.getAttribute('data-freshness')}; freeze was detected and recovered`;
  });

  await step('VER-018', 'owner ends incident and ended join link is rejected', async () => {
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

  await step('VER-021', 'ended review is owner-only and orders events with actor attribution', async () => {
    const ownerReview = await owner.request.get(`${apiUrl}/api/incidents/${incidentId}/review`, {
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    if (!ownerReview.ok()) throw new Error(`owner review returned HTTP ${ownerReview.status()}`);
    const record = await ownerReview.json();
    const sequence = record.events.map((event) => event.seq);
    if (sequence.some((seq, index) => index > 0 && seq <= sequence[index - 1])) {
      throw new Error('review events were not in strictly increasing sequence order');
    }
    const adaJoin = record.events.find((event) => event.type === 'participant.joined' && event.actorName === 'Ada');
    if (!adaJoin || !adaJoin.actorId) throw new Error('review timeline omitted Ada join attribution');
    const ownerOrder = record.events.find((event) => event.type === 'order.post' && event.text === 'Order: Report to staging');
    if (ownerOrder?.actorName !== 'Incident owner') throw new Error('review timeline did not attribute the staging order to its sender');

    const participantReview = await owner.request.get(`${apiUrl}/api/incidents/${incidentId}/review`, {
      headers: { authorization: `Bearer ${adaToken}` },
    });
    if (participantReview.status() !== 403) throw new Error(`participant review returned HTTP ${participantReview.status()}`);
    const timeline = owner.getByTestId('review-timeline');
    await expectVisible(timeline, 'owner review timeline was not rendered after incident end');
    const adaRow = timeline.locator('[data-testid="review-event"][data-event-type="participant.joined"]').filter({ hasText: 'Ada joined as firefighter' });
    if (await adaRow.getAttribute('data-actor-name') !== 'Ada') throw new Error('review UI did not attribute Ada join to Ada');
    const rows = await timeline.getByTestId('review-event').evaluateAll((elements) =>
      elements.map((element) => Number(element.getAttribute('data-seq'))),
    );
    if (rows.some((seq, index) => index > 0 && seq <= rows[index - 1])) {
      throw new Error('rendered review timeline was not in sequence order');
    }
    if (await timeline.locator('button, input, textarea, select').count() !== 0) {
      throw new Error('ended review timeline exposed an editing control');
    }
    return `${record.events.length} ordered events; Ada and owner actions attributed; participant access denied`;
  });

  await step('VER-019', 'incident access is scoped to its bearer token', async () => {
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
  if (lateContext) await lateContext.close();
  await thirdContext.close();
  await invalidContext.close();
  await cockpitContext.close();
  await controlContext.close();
  await ownerContext.close();
} catch (error) {
  if (!report.violations.length) {
    report.violations.push({
      requirementId: 'VERIFY-RUNNER',
      scenario: 'verify runner',
      steps: [{ name: 'verify runner', status: 'FAIL', error: error instanceof Error ? error.message : String(error) }],
      screenshots: await captureFailureScreenshots('VERIFY-RUNNER'),
    });
  }
  report.status = 'VIOLATIONS';
} finally {
  clearTimeout(overallTimer);
  await timeoutWork;
  if (browser) await browser.close().catch(() => undefined);
  report.finishedAt = new Date().toISOString();
  await mkdir(outputDir, { recursive: true });
  await writeFile(`${outputDir}/report.json`, `${JSON.stringify(report, null, 2)}\n`);
  console.log(JSON.stringify(report, null, 2));
  if (report.status !== 'HEALTHY') process.exitCode = 1;
}
