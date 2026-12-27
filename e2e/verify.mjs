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
  await step('operator creates an incident through the browser UI', async () => {
    await owner.goto(appUrl);
    await owner.getByTestId('incident-title').fill(`E2E response ${Date.now()}`);
    await owner.getByTestId('operator-key').fill(operatorKey);
    await owner.getByTestId('create-incident').click();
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
    return 'missing and invalid bearer tokens were denied';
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
