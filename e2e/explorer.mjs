import { mkdir, writeFile } from 'node:fs/promises';
import { chromium } from 'playwright';

const appUrl = process.env.COCKPIT_URL ?? 'http://localhost:4010';
const apiUrl = process.env.API_URL ?? 'http://localhost:4000';
const operatorKey = process.env.OPERATOR_KEY ?? 'local-operator-key';
const seedInput = process.env.EXPLORER_SEED ?? String(Date.now() >>> 0);
const seed = Number(seedInput);
const configuredSteps = Number(process.env.EXPLORER_STEPS ?? 24);
const stepLimit = Number.isInteger(configuredSteps) && configuredSteps > 0 && configuredSteps <= 100 ? configuredSteps : 24;
const outputDir = 'test-results/explorer';
const reportPath = `${outputDir}/seed-${Number.isSafeInteger(seed) ? seed : 'invalid'}.json`;
const report = { seed: Number.isSafeInteger(seed) ? seed : seedInput, status: 'HEALTHY', steps: [], violations: [], screenshots: [] };
let browser;
let owner;
let incidentId = '';
let ownerToken = '';
let secondIncident;
let clientSequence = 0;
let stepSequence = 0;
const users = [];
const expectedMessages = [];
const expectedOrders = [];
const expectedPositions = new Map();
const lastSequences = new Map();
const markerVersions = new Map();

if (!Number.isSafeInteger(seed) || seed < 0 || seed > 0xffffffff) {
  throw new Error('EXPLORER_SEED must be an unsigned 32-bit integer');
}

if (configuredSteps !== stepLimit) {
  console.warn(`[explorer] EXPLORER_STEPS must be an integer from 1 to 100; using ${stepLimit}`);
}

let randomState = seed || 0x6d2b79f5;
function random() {
  randomState ^= randomState << 13;
  randomState ^= randomState >>> 17;
  randomState ^= randomState << 5;
  return (randomState >>> 0) / 0x100000000;
}

function choose(values) {
  return values[Math.floor(random() * values.length)];
}

function clientId(prefix) {
  clientSequence += 1;
  return `explorer-${seed}-${prefix}-${clientSequence}`;
}

function canSee(audience, senderId, viewerId) {
  if (senderId === viewerId || audience?.type === 'all') return true;
  if (audience?.type === 'direct') return audience.participantId === viewerId;
  return audience?.type === 'group' && audience.participantIds.includes(viewerId);
}

async function requestJson(page, method, path, token, data) {
  const response = await page.request[method](`${apiUrl}${path}`, {
    headers: token ? { authorization: `Bearer ${token}` } : {},
    data,
    timeout: 10000,
  });
  if (!response.ok()) {
    throw new Error(`${method.toUpperCase()} ${path} returned HTTP ${response.status()}: ${(await response.text()).slice(0, 300)}`);
  }
  return response.json();
}

async function stateFor(user) {
  return requestJson(user.page, 'get', `/api/incidents/${incidentId}`, user.token);
}

async function joinUser(name, role) {
  const context = await browser.newContext({ viewport: { width: 380, height: 844 } });
  const page = await context.newPage();
  let joinPayload;
  page.on('request', (request) => {
    if (request.url() === `${apiUrl}/api/incidents/join` && request.method() === 'POST') {
      joinPayload = request.postDataJSON();
    }
  });
  await page.goto(`${appUrl}/join/${new URL(owner.joinUrl).pathname.split('/').pop()}`);
  await page.getByTestId('join-name').fill(name);
  await page.getByTestId('join-role').selectOption(role);
  const joinedResponse = page.waitForResponse((response) =>
    response.url() === `${apiUrl}/api/incidents/join` && response.request().method() === 'POST',
  );
  await page.getByTestId('join-incident').click();
  const joined = await (await joinedResponse).json();
  await page.getByTestId('incident-room').waitFor({ state: 'visible', timeout: 10000 });
  if (!joinPayload) throw new Error(`join request payload was not observed for ${name}`);
  const participant = joined.state.participants.find((entry) => entry.name === name);
  if (!participant) throw new Error(`join response omitted participant ${name}`);
  const replay = await page.request.post(`${apiUrl}/api/incidents/join`, { data: joinPayload, timeout: 10000 });
  if (!replay.ok()) throw new Error(`idempotent join retry returned HTTP ${replay.status()}`);
  const replayed = await replay.json();
  if (replayed.participantToken !== joined.participantToken || replayed.state.participants.length !== users.length + 1) {
    throw new Error(`repeated join changed token or roster for ${name}`);
  }
  const user = { name, id: participant.id, token: joined.participantToken, context, page };
  users.push(user);
  return { user, joined };
}

function expectedVisibleItems(items, userId) {
  return items.filter((item) => canSee(item.audience, item.fromId, userId));
}

async function assertUiState(user, participantIds, visibleMessages, visibleOrders, markerId, markerVersion) {
  const expected = {
    participantIds: [...participantIds].sort(),
    messages: visibleMessages.map((message) => ({ clientId: message.clientId, text: message.text })),
    orders: visibleOrders.map((order) => ({ id: order.id, text: order.text })),
    markerId,
    markerVersion,
  };
  try {
    await user.page.waitForFunction((value) => {
      const roster = [...document.querySelectorAll('[data-testid="responder-row"]')]
        .map((row) => row.getAttribute('data-participant-id'))
        .sort();
      const messages = [...document.querySelectorAll('[data-testid="incident-messages"] li[data-client-id]')]
        .map((row) => row.getAttribute('data-client-id'));
      const orders = [...document.querySelectorAll('[data-testid="incident-orders"] li[data-order-id]')]
        .map((row) => row.getAttribute('data-order-id'));
      if (JSON.stringify(roster) !== JSON.stringify(value.participantIds)) return false;
      const messageRows = [...document.querySelectorAll('[data-testid="incident-messages"] li[data-client-id]')];
      if (value.messages.some((message) => {
        const matching = messageRows.filter((row) => row.getAttribute('data-client-id') === message.clientId);
        return matching.length !== 1 || !matching[0].innerText.includes(message.text);
      })) return false;
      if (messages.some((id) => !value.messages.some((message) => message.clientId === id))) return false;
      const orderRows = [...document.querySelectorAll('[data-testid="incident-orders"] li[data-order-id]')];
      if (value.orders.some((order) => {
        const matching = orderRows.filter((row) => row.getAttribute('data-order-id') === order.id);
        return matching.length !== 1 || !matching[0].innerText.includes(order.text);
      })) return false;
      if (orders.some((id) => !value.orders.some((order) => order.id === id))) return false;
      if (value.markerId) {
        const marker = document.querySelector(`[data-testid="map-marker-${value.markerId}"]`);
        if (marker?.getAttribute('data-version') !== String(value.markerVersion)) return false;
      }
      return true;
    }, expected, { timeout: 10000 });
  } catch {
    throw new Error(`browser UI did not converge for ${user.name}`);
  }
}

async function assertWorld(label) {
  const snapshots = await Promise.all(users.map(async (user) => ({ user, response: await stateFor(user) })));
  const expectedIds = users.map((user) => user.id).sort();
  const referenceRoster = snapshots[0]?.response.state.participants.map((person) => person.id).sort() ?? [];
  if (JSON.stringify(referenceRoster) !== JSON.stringify(expectedIds)) {
    throw new Error(`${label}: roster did not match the joined browser users`);
  }

  let markerId = '';
  let markerVersion = 0;
  for (const [id, version] of markerVersions) {
    markerId = id;
    markerVersion = version.version;
  }

  for (const { user, response } of snapshots) {
    const state = response.state;
    if (state.id !== incidentId || !state.chainOk) throw new Error(`${label}: ${user.name} received invalid incident state`);
    const priorSequence = lastSequences.get(user.id) ?? 0;
    if (state.lastSeq < priorSequence) throw new Error(`${label}: ${user.name} incident sequence moved backwards`);
    lastSequences.set(user.id, state.lastSeq);
    if (JSON.stringify(state.participants.map((person) => person.id).sort()) !== JSON.stringify(expectedIds)) {
      throw new Error(`${label}: ${user.name} saw a different roster`);
    }
    for (const deviceId of state.droneIds) {
      const video = state.telemetry[deviceId]?.video?.payload;
      if (video?.enabled && video.url && !String(video.url).includes(`/video/${deviceId}/whep`)) {
        throw new Error(`${label}: ${user.name} received a video URL for the wrong drone ${deviceId}`);
      }
    }

    for (const item of expectedMessages) {
      const expectedCount = canSee(item.audience, item.fromId, user.id) ? 1 : 0;
    const matches = state.messages.filter((message) => message.clientId === item.clientId);
    const count = matches.length;
      if (count !== expectedCount) throw new Error(`${label}: ${user.name} saw ${count} copies of message ${item.clientId}; expected ${expectedCount}`);
    if (matches.some((message) => message.text !== item.text || message.fromId !== item.fromId)) {
      throw new Error(`${label}: message content or sender attribution changed for ${item.clientId}`);
    }
    }
    if (new Set(state.messages.map((message) => message.clientId)).size !== state.messages.length) {
      throw new Error(`${label}: ${user.name} received duplicate messages`);
    }
    if (state.messages.some((message) => !expectedMessages.some((expectedMessage) => expectedMessage.clientId === message.clientId))) {
      throw new Error(`${label}: ${user.name} received an untracked message`);
    }

    for (const item of expectedOrders) {
      const expectedCount = canSee(item.audience, item.fromId, user.id) ? 1 : 0;
      const matches = state.orders.filter((order) => order.clientId === item.clientId);
      const count = matches.length;
      if (count !== expectedCount) throw new Error(`${label}: ${user.name} saw ${count} copies of order ${item.clientId}; expected ${expectedCount}`);
      const order = matches[0];
      if (order && (order.text !== item.text || order.fromId !== item.fromId)) {
        throw new Error(`${label}: order content or sender attribution changed for ${item.clientId}`);
      }
      if (order && JSON.stringify([...order.ackedBy].sort()) !== JSON.stringify([...item.ackedBy].sort())) {
        throw new Error(`${label}: order acknowledgement state disagreed for ${item.clientId}`);
      }
    }
    if (new Set(state.orders.map((order) => order.clientId)).size !== state.orders.length) {
      throw new Error(`${label}: ${user.name} received duplicate orders`);
    }
    if (state.orders.some((order) => !expectedOrders.some((expectedOrder) => expectedOrder.clientId === order.clientId))) {
      throw new Error(`${label}: ${user.name} received an untracked order`);
    }

    for (const [id, version] of markerVersions) {
      const current = state.markers.filter((marker) => marker.id === id && !marker.retired);
      if (current.length !== 1 || current[0].version !== version.version || current[0].name !== version.name) {
        throw new Error(`${label}: marker ${id} diverged for ${user.name}`);
      }
    }
    for (const [participantId, position] of expectedPositions) {
      const actual = state.positions[participantId];
      if (!actual || actual.latitude !== position.latitude || actual.longitude !== position.longitude) {
        throw new Error(`${label}: shared position diverged for participant ${participantId}`);
      }
    }

    const foreign = await user.page.request.get(`${apiUrl}/api/incidents/${secondIncident.incidentId}`, {
      headers: { authorization: `Bearer ${user.token}` },
      timeout: 10000,
    });
    if (foreign.status() !== 401) throw new Error(`${label}: ${user.name} read another incident (HTTP ${foreign.status()})`);
  }

  const unauthenticated = await owner.page.request.get(`${apiUrl}/api/incidents/${incidentId}`, { timeout: 10000 });
  if (unauthenticated.status() !== 401) throw new Error(`${label}: unauthenticated incident read returned HTTP ${unauthenticated.status()}`);

  for (const { user, response } of snapshots) {
    await assertUiState(
      user,
      expectedIds,
      expectedVisibleItems(expectedMessages, user.id),
      expectedVisibleItems(expectedOrders, user.id),
      markerId,
      markerVersion,
    );
    if (!response.state.chainOk) throw new Error(`${label}: event chain check failed for ${user.name}`);
  }
}

async function runStep(name, work) {
  stepSequence += 1;
  const requirementId = `EXP-${String(stepSequence).padStart(3, '0')}`;
  console.log(`[explorer] START ${requirementId} seed=${seed}: ${name}`);
  try {
    const details = await work();
    report.steps.push({ requirementId, name, status: 'PASS', details: details ?? '' });
    console.log(`[explorer] PASS ${requirementId}: ${name}`);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    report.steps.push({ requirementId, name, status: 'FAIL', details: detail });
    report.violations.push({ requirementId, name, error: detail });
    report.status = 'VIOLATIONS';
    console.error(`[explorer] FAIL ${requirementId} seed=${seed}: ${detail}`);
    const pages = browser?.contexts().flatMap((context) => context.pages()).filter((page) => !page.isClosed()) ?? [];
    for (const [index, page] of pages.entries()) {
      const path = `${outputDir}/failure-${seed}-${requirementId}-${index + 1}.png`;
      try {
        await page.screenshot({ path, fullPage: true, timeout: 5000 });
        report.screenshots.push(path);
      } catch (screenshotError) {
        console.error(`[explorer] screenshot failed: ${screenshotError instanceof Error ? screenshotError.message : String(screenshotError)}`);
      }
    }
    throw error;
  }
}

async function postMessage(sender, text, audience, duplicate = false) {
  const id = clientId('message');
  await requestJson(sender.page, 'post', `/api/incidents/${incidentId}/messages`, sender.token, {
    clientId: id,
    text,
    audience,
  });
  if (duplicate) {
    await requestJson(sender.page, 'post', `/api/incidents/${incidentId}/messages`, sender.token, {
      clientId: id,
      text,
      audience,
    });
  }
  expectedMessages.push({ clientId: id, text, fromId: sender.id, audience });
}

async function postMarker(sender, kind, version) {
  const id = `explorer-marker-${seed}`;
  const latitude = 18 + random() * 3;
  const longitude = 72 + random() * 3;
  const points = kind === 'boundary'
    ? [
        { latitude, longitude },
        { latitude: latitude + 0.001, longitude },
        { latitude, longitude: longitude + 0.001 },
      ]
    : [{ latitude, longitude }];
  const name = `Seed ${seed} marker v${version}`;
  await requestJson(sender.page, 'post', `/api/incidents/${incidentId}/markers`, sender.token, {
    clientId: clientId('marker'),
    id,
    name,
    kind,
    geometry: { points },
    assigneeIds: [],
  });
  markerVersions.set(id, { version, name });
}

async function postOrderAndAcknowledge(sender) {
  const id = clientId('order');
  const text = `Seed ${seed} order ${expectedOrders.length + 1}`;
  const posted = await requestJson(sender.page, 'post', `/api/incidents/${incidentId}/orders`, sender.token, {
    clientId: id,
    text,
    audience: { type: 'all' },
  });
  const order = posted.state.orders.find((entry) => entry.clientId === id);
  if (!order) throw new Error('posted order was absent from sender state');
  const recipient = choose(users.filter((user) => user.id !== sender.id));
  const acknowledgementId = clientId('ack');
  const acknowledged = await requestJson(recipient.page, 'post', `/api/incidents/${incidentId}/orders/${order.id}/ack`, recipient.token, {
    clientId: acknowledgementId,
  });
  const updated = acknowledged.state.orders.find((entry) => entry.id === order.id);
  if (!updated?.ackedBy.includes(recipient.id)) throw new Error(`${recipient.name} acknowledgement was not recorded`);
  expectedOrders.push({
    clientId: id,
    id: order.id,
    text,
    fromId: sender.id,
    audience: { type: 'all' },
    ackedBy: [...updated.ackedBy],
  });
}

async function cleanupIncident(id, token, label) {
  if (!id || !token || !owner?.page) return;
  try {
    await owner.page.request.post(`${apiUrl}/api/incidents/${id}/end`, {
      headers: { authorization: `Bearer ${token}` },
      data: { clientId: clientId(`cleanup-${label}`) },
      timeout: 10000,
    });
  } catch (error) {
    console.warn(`[explorer] cleanup ${label} failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

console.log(`[explorer] seed=${seed}; random actions=${stepLimit}`);

try {
  await mkdir(outputDir, { recursive: true });
  browser = await chromium.launch({ channel: 'chrome', headless: true });

  await runStep('create room, users, and isolation target', async () => {
    const context = await browser.newContext({ viewport: { width: 380, height: 844 } });
    const page = await context.newPage();
    await page.goto(appUrl);
    await page.getByTestId('incident-title').fill(`Seeded explorer ${seed}`);
    await page.getByTestId('operator-key').fill(operatorKey);
    const creationResponse = page.waitForResponse((response) =>
      response.url() === `${apiUrl}/api/incidents` && response.request().method() === 'POST',
    );
    await page.getByTestId('create-incident').click();
    const creation = await (await creationResponse).json();
    owner = { name: 'Incident owner', id: creation.state.participants[0].id, token: creation.ownerToken, page, context };
    users.push(owner);
    ownerToken = creation.ownerToken;
    incidentId = creation.incidentId;
    owner.joinUrl = await page.getByTestId('incident-join-link').inputValue();

    const second = await page.request.post(`${apiUrl}/api/incidents`, {
      headers: { 'x-operator-key': operatorKey },
      data: { clientId: clientId('isolation'), title: `Isolation ${seed}` },
      timeout: 10000,
    });
    if (!second.ok()) throw new Error(`isolation incident create returned HTTP ${second.status()}`);
    secondIncident = await second.json();

    for (const [name, role] of [['Ada', 'firefighter'], ['Bea', 'paramedic'], ['Cara', 'police']]) {
      await joinUser(name, role);
    }
    await postMessage(owner, `Seed ${seed} reconnect baseline`, { type: 'all' }, true);
    await assertWorld('initial state');
    return `incident ${incidentId}; ${users.length} browser users; cross-incident tokens denied`;
  });

  await runStep('offline and reconnect without duplicate messages', async () => {
    const user = choose(users.filter((entry) => entry !== owner));
    await user.context.setOffline(true);
    await user.page.waitForFunction(
      () => document.querySelector('[data-testid="incident-connection"]')?.getAttribute('data-freshness') === 'disconnected',
      undefined,
      { timeout: 10000 },
    );
    await user.context.setOffline(false);
    await user.page.waitForFunction(
      () => document.querySelector('[data-testid="incident-connection"]')?.getAttribute('data-freshness') === 'live',
      undefined,
      { timeout: 15000 },
    );
    await assertWorld('reconnect');
    return `${user.name} reconnected; shared message count remained unique`;
  });

  for (let index = 0; index < stepLimit; index += 1) {
    await runStep(`seeded action ${index + 1}/${stepLimit}`, async () => {
      const sender = choose(users);
      const action = Math.floor(random() * 5);
      if (action === 0 || action === 1) {
        const audience = action === 0
          ? { type: 'all' }
          : { type: 'direct', participantId: choose(users.filter((user) => user.id !== sender.id)).id };
        const text = `Seed ${seed} message ${index + 1}`;
        await postMessage(sender, text, audience, action === 1);
      } else if (action === 2) {
        const prior = markerVersions.get(`explorer-marker-${seed}`);
        const kind = random() < 0.5 ? 'point' : 'boundary';
        await postMarker(sender, kind, (prior?.version ?? 0) + 1);
      } else if (action === 3) {
        const position = { latitude: 18 + random() * 3, longitude: 72 + random() * 3 };
        await requestJson(sender.page, 'post', `/api/incidents/${incidentId}/position`, sender.token, {
          clientId: clientId('position'),
          ...position,
        });
        expectedPositions.set(sender.id, position);
      } else {
        await postOrderAndAcknowledge(sender);
      }
      await assertWorld(`random action ${index + 1}`);
      return `action=${action}; sender=${sender.name}; seed=${seed}`;
    });
  }

  await runStep('late join sees shared scene summary', async () => {
    const sender = owner;
    await postMarker(sender, 'boundary', (markerVersions.get(`explorer-marker-${seed}`)?.version ?? 0) + 1);
    const orderId = clientId('late-order');
    const text = `Seed ${seed} outstanding late-join order`;
    const posted = await requestJson(sender.page, 'post', `/api/incidents/${incidentId}/orders`, sender.token, {
      clientId: orderId,
      text,
      audience: { type: 'all' },
    });
    const order = posted.state.orders.find((entry) => entry.clientId === orderId);
    if (!order) throw new Error('late-join order was absent from sender state');
    expectedOrders.push({ clientId: orderId, id: order.id, text, fromId: sender.id, audience: { type: 'all' }, ackedBy: [] });
    await assertWorld('late-join preconditions');

    const { user, joined } = await joinUser('Dev', 'paramedic');
    if (!joined.lateJoinSummary.boundaries.some((marker) => marker.id === `explorer-marker-${seed}`)) {
      throw new Error('late-join summary omitted the current boundary');
    }
    if (!joined.lateJoinSummary.unackedOrders.some((entry) => entry.id === order.id)) {
      throw new Error('late-join summary omitted the outstanding order');
    }
    await user.page.getByTestId('late-join-summary').waitFor({ state: 'visible', timeout: 10000 });
    await assertWorld('late join');
    return `Dev joined; summary included boundary and unacknowledged order`;
  });

  await runStep('end incident and inspect owner review', async () => {
    await owner.page.getByTestId('end-incident').click();
    await owner.page.getByTestId('incident-status').filter({ hasText: /^ended$/ }).waitFor({ state: 'visible', timeout: 10000 });
    const review = await requestJson(owner.page, 'get', `/api/incidents/${incidentId}/review`, ownerToken);
    const endedEvent = review.events.find((event) => event.type === 'incident.ended');
    if (!endedEvent || endedEvent.actorName !== owner.name) throw new Error('review omitted the owner-attributed incident-ended event');
    if (review.events.some((event, index) => index > 0 && event.seq <= review.events[index - 1].seq)) {
      throw new Error('review events were not strictly ordered by sequence');
    }
    const lateJoin = review.events.find((event) => event.type === 'participant.joined' && event.actorName === 'Dev');
    if (lateJoin?.actorId !== users.at(-1).id) throw new Error('review omitted late-join actor attribution');
    const lateOrder = review.events.find((event) => event.type === 'order.post' && event.text === `Order: Seed ${seed} outstanding late-join order`);
    if (lateOrder?.actorName !== owner.name) throw new Error('review omitted order sender attribution');
    const ownerOnly = await owner.page.request.get(`${apiUrl}/api/incidents/${incidentId}/review`, {
      headers: { authorization: `Bearer ${users[1].token}` },
      timeout: 10000,
    });
    if (ownerOnly.status() !== 403) throw new Error(`non-owner review returned HTTP ${ownerOnly.status()}`);
    const timeline = owner.page.getByTestId('review-timeline');
    await timeline.waitFor({ state: 'visible', timeout: 10000 });
    if (await timeline.locator('button, input, textarea, select').count() !== 0) {
      throw new Error('owner review timeline was not read-only');
    }
    return `${review.events.length} ordered events; owner access only; seed=${seed}`;
  });
} catch (error) {
  report.status = 'VIOLATIONS';
  if (!report.violations.length) {
    report.violations.push({ requirementId: 'EXPLORER-RUNNER', error: error instanceof Error ? error.message : String(error) });
  }
} finally {
  if (incidentId) await cleanupIncident(incidentId, ownerToken, 'primary');
  if (secondIncident) await cleanupIncident(secondIncident.incidentId, secondIncident.ownerToken, 'isolation');
  if (browser) await browser.close().catch((error) => console.warn(`[explorer] browser close failed: ${error.message}`));
  report.finishedAt = new Date().toISOString();
  await mkdir(outputDir, { recursive: true });
  await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`);
  console.log(`[explorer] seed=${seed}; status=${report.status}; report=${reportPath}`);
  if (report.status !== 'HEALTHY') process.exitCode = 1;
}
