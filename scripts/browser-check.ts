import { choosePreference, settingsPage } from './browser-preferences.ts';
import { chromium, type Page } from 'playwright';
import { checkComposer, checkComposerLayout, checkPMModels } from './composer-browser-check.ts';
import { checkPriority } from './browser-priority.ts';
import { checkOwnerConversation } from './browser-owner.ts';
import { checkPMSteering } from './browser-pm-steering.ts';
import { checkTeamInstructions } from './browser-team-instructions.ts';
import { checkRepoConventions } from './browser-repo-conventions.ts';
import { checkWorkspace } from './browser-workspace.ts';
import { checkAttentionBrowser } from './browser-client-attention.ts';
import { checkExternalDelivery } from './browser-external-delivery.ts';
import { mkdir, readFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import assert from 'node:assert/strict';
import { freePort, runConcurrent } from './browser-fixture-server.ts';
import { Store } from '../src/server/store.ts';
import { GitHub } from '../src/server/github.ts';
import { Workspaces } from '../src/server/workspaces.ts';
import { Engine } from '../src/server/engine.ts';
import { Previews } from '../src/server/preview.ts';
import { createApp } from '../src/server/app.ts';
import { Codex } from '../src/server/codex.ts';
import { OmpBackend } from '../src/server/omp.ts';
import { checkProviders } from './provider-browser-check.ts';
import { checkProfiles } from './profile-browser-check.ts';
import { profileProtocol } from '../tests/profile-protocol.ts';
import { checkLocale } from './locale-browser-check.ts';
import { checkUsability } from './usability-browser-check.ts';
import { checkRuntimeUI } from './runtime-browser-check.ts';
import { checkMaintenance } from './maintenance-browser-check.ts';
import { checkReviewClarification } from './review-clarification-browser-check.ts';
import { checkReconnect } from './browser-reconnect.ts';
import { checkHistory } from './browser-history.ts';
import { checkIntakeWorkbench } from './browser-intake.ts';
import { checkControlPlaneUI } from './control-plane-browser-check.ts';
import {
  backToWork,
  clickInSidebar,
  closeDrawer,
  openPage,
  openSection,
  openTask,
} from './browser-pages.ts';

const artifacts = resolve(process.env.PHANTOM_BROWSER_ARTIFACTS ?? 'test-results');
const port = process.env.PHANTOM_BROWSER_PORT
  ? Number(process.env.PHANTOM_BROWSER_PORT)
  : await freePort();
if (!Number.isInteger(port) || port < 1 || port > 65535)
  throw new Error('PHANTOM_BROWSER_PORT must be an integer from 1 to 65535');
const origin = `http://127.0.0.1:${port}`;
await mkdir(artifacts, { recursive: true });
const store = new Store(':memory:');
store.saveSettings({ ...store.settings(), defaultAgent: 'codex' });
const imageState = await mkdtemp(join(tmpdir(), 'phantom-browser-images-'));
const ws = new Workspaces(join(imageState, 'workspaces'), store);
class OfflinePM extends Codex {
  override async start() {
    throw new Error('Browser fixture: PM offline');
  }
}
const engine = new Engine(store, new GitHub(store), ws, imageState, () => new OfflinePM());
class BrowserOmp extends OmpBackend {
  override async start() {}
  override async stop() {}
  override async modelCapabilities() {
    return [
      {
        id: 'browser-omp',
        model: 'browser-omp',
        provider: 'fixture',
        reasoningEfforts: ['low', 'high'],
        supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'high' }],
      },
    ];
  }
  override async accountAllowance() {
    return { status: 'unavailable' as const, error: 'Browser fixture has no account allowance' };
  }
  override async probe() {
    return {
      backend: 'omp',
      models: await this.modelCapabilities(),
      capabilities: this.capabilities,
      version: 'browser-fixture',
    };
  }
}
const app = createApp(
  store,
  engine,
  new Previews(store, ws),
  port,
  profileProtocol,
  () => new BrowserOmp(),
);
let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
let page: Page;
try {
  await app.listen({ host: '127.0.0.1', port });
  browser = await chromium.launch({
    headless: true,
    channel: process.platform === 'win32' ? 'msedge' : undefined,
  });
  page = await browser.newPage({
    viewport: { width: 1440, height: 1000 },
    deviceScaleFactor: 1,
    locale: 'zh-CN',
    reducedMotion: 'reduce',
  });
} catch (error) {
  await browser?.close();
  await app.close();
  store.close();
  throw error;
}
const errors: string[] = [];
const recordPageError = (error: Error) => errors.push(error.message);
// Windows normalizes line endings in its native clipboard; the source text is unchanged.
const readClipboard = async () =>
  (await page.evaluate(() => navigator.clipboard.readText())).replaceAll('\r\n', '\n');
page.on('pageerror', recordPageError);
try {
  await page.goto(origin);
  await page.getByRole('heading', { name: '开始你的第一个项目', exact: true }).waitFor();
  await page.screenshot({ path: resolve(artifacts, '01-empty-desktop.png'), fullPage: true });
  await page.getByRole('button', { name: '创建项目', exact: true }).click();
  await page.getByLabel('项目名称', { exact: true }).fill('Orbit Studio');
  await page.getByLabel('项目目标').fill('让每一次产品迭代，都从明确的需求开始。');
  await page.getByRole('dialog').getByRole('button', { name: '创建项目', exact: true }).click();
  await page.getByRole('heading', { name: '工作台', exact: true }).waitFor();
  const project = store.list('project')[0];
  await openPage(page, 'conversation');
  const activityRun = store.run('pm', project.id, 'pm');
  const diagnosticPath =
    String.raw`D:\Orbit Studio\token tools\secret notes` + String.raw`\task-alpha\src\entry.ts`;
  store.activity(activityRun, 'trigger', {
    kind: 'trigger',
    title: '用户消息',
    status: 'completed',
    details: { source: '用户消息' },
  });
  store.activity(activityRun, 'command', {
    kind: 'command',
    title: '执行命令',
    status: 'running',
    details: {
      command:
        'curl --user alice:browser-basic-secret https://example.invalid' +
        ` --output "${diagnosticPath}"`,
      cwd: String.raw`D:\Orbit Studio\token tools\secret notes\task-alpha`,
      output:
        'Authorization: Bearer browser-secret\n' +
        'psql postgresql://alice:browser-db-secret@localhost/app',
    },
  });
  const process = page.locator(`.pm-process[data-run-id="${activityRun.id}"]`);
  await process.locator(':scope > summary').waitFor({ timeout: 5000 });
  assert.equal(
    await process.evaluate((el: HTMLDetailsElement) => el.open),
    false,
    'a live process starts folded while progress remains visible',
  );
  assert.equal(store.get('run', activityRun.id)?.status, 'waiting');
  const progress = page.locator('.pm-progress[data-status="waiting"]').first();
  await progress.waitFor();
  await progress.getByText(/等待结果.*执行命令/).waitFor();
  await progress.getByText(/已运行/).waitFor();
  assert.match((await progress.getAttribute('title')) ?? '', /^最后活动\s+\S+/);
  await process.locator(':scope > summary').click();
  const activity = process.locator('.pm-activity').filter({ hasText: '执行命令' });
  await activity.locator('summary').waitFor({ timeout: 5000 });
  await activity.locator('summary').click();
  assert.ok((await activity.textContent())?.includes(diagnosticPath));
  assert.ok(!(await page.locator('body').textContent())?.includes('browser-secret'));
  assert.ok(!(await activity.textContent())?.includes('browser-basic-secret'));
  assert.ok(!(await activity.textContent())?.includes('browser-db-secret'));
  assert.ok((await activity.textContent())?.includes('https://example.invalid'));
  await page.clock.install();
  await page.clock.fastForward(61000);
  await page.getByText(/超过 60 秒未更新/).waitFor();
  await page.clock.setSystemTime(new Date());
  await page.screenshot({ path: resolve(artifacts, 'activity-desktop.png'), fullPage: true });
  store.activity(activityRun, 'command', {
    kind: 'command',
    title: '执行命令',
    status: 'failed',
    details: { error: '找不到文件' },
  });
  store.finishRun(activityRun.id, 'failed', '找不到文件');
  await activity.locator('summary').getByText('失败', { exact: true }).waitFor();
  assert.equal(await process.locator(':scope > summary .process-failure').count(), 1);
  assert.equal(
    await process.evaluate((el: HTMLDetailsElement) => el.open),
    true,
    'manual expansion survives the failed status update',
  );
  await page.reload();
  await process.locator(':scope > summary').waitFor();
  assert.equal(
    await process.evaluate((el: HTMLDetailsElement) => el.open),
    false,
    'a fresh page starts folded and keeps failures in its summary',
  );
  assert.equal(await process.locator(':scope > summary .process-failure').count(), 1);
  await process.locator(':scope > summary').click();
  await activity.locator('summary').click();
  assert.ok((await activity.textContent())?.includes(diagnosticPath));
  await page.setViewportSize({ width: 390, height: 844 });
  await activity.locator('pre').filter({ hasText: '找不到文件' }).first().scrollIntoViewIfNeeded();
  await page.screenshot({ path: resolve(artifacts, 'activity-mobile.png'), fullPage: true });
  assert.equal(
    await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    true,
  );
  const groupedRun = store.run('pm', project.id, 'pm');
  store.addMessage(project.id, 'assistant', '按 Run 分组的回复草稿', undefined, undefined, {
    runId: groupedRun.id,
  });
  store.activity(groupedRun, 'trigger', {
    kind: 'trigger',
    title: '用户消息',
    status: 'completed',
    details: { source: '用户消息' },
  });
  store.activity(groupedRun, 'command', {
    kind: 'command',
    title: '执行命令',
    status: 'completed',
    details: { command: 'npm run check' },
  });
  const groupedProcess = page.locator(`.pm-process[data-run-id="${groupedRun.id}"]`);
  await groupedProcess.locator(':scope > summary').waitFor({ timeout: 5000 });
  assert.equal(await groupedProcess.locator('.pm-activity').count(), 2);
  assert.equal(await groupedProcess.evaluate((el: HTMLDetailsElement) => el.open), false);
  await groupedProcess.locator(':scope > summary').click();
  assert.equal(
    await groupedProcess.evaluate((el) => el.nextElementSibling?.classList.contains('message')),
    true,
  );
  store.activity(groupedRun, 'search', {
    kind: 'search',
    title: '搜索资料',
    status: 'completed',
    details: { summary: '核心约束' },
  });
  await groupedProcess.locator('.pm-activity').nth(2).waitFor({ timeout: 5000 });
  assert.equal(await groupedProcess.evaluate((el: HTMLDetailsElement) => el.open), true);
  const toolInput = JSON.stringify({
    description: '查看恢复后的工具摘要',
    command: 'npm run check',
    path: diagnosticPath,
    query: '按 Run 恢复',
  });
  const toolOutput = Array.from(
    { length: 24 },
    (_, index) => `result ${index + 1}: ${'detail '.repeat(12)}`,
  ).join('\n');
  store.activity(groupedRun, 'tool-inspect', {
    kind: 'tool',
    title: '检查工具结果',
    status: 'completed',
    messageId: 'fixture-message-4207',
    eventId: 4207,
    details: {
      source: '用户消息',
      cwd: String.raw`D:\Orbit Studio\token tools\secret notes\task-alpha`,
      paths: diagnosticPath,
      input: toolInput,
      output: toolOutput,
    },
  });
  const toolOperation = groupedProcess.locator('.pm-activity[data-kind="tool"]').first();
  const toolSummary = toolOperation.locator(':scope > summary');
  await toolSummary.waitFor({ timeout: 5000 });
  assert.equal(
    await toolOperation.locator('.activity-preview').textContent(),
    '查看恢复后的工具摘要',
  );
  assert.equal(await toolOperation.evaluate((el: HTMLDetailsElement) => el.open), false);
  await toolSummary.focus();
  await page.keyboard.press('Enter');
  assert.equal(await toolOperation.evaluate((el: HTMLDetailsElement) => el.open), true);
  await page.keyboard.press('Enter');
  await toolSummary.click();
  const inputPanel = toolOperation.locator('.activity-panel').filter({
    hasText: '查看恢复后的工具摘要',
  });
  const outputPanel = toolOperation.locator('.activity-panel').filter({ hasText: 'result 1:' });
  assert.equal(await inputPanel.locator('pre').textContent(), toolInput);
  assert.equal(await outputPanel.locator('pre').textContent(), toolOutput);
  const outputScroll = await outputPanel.locator('pre').evaluate((el) => {
    el.scrollTop = el.scrollHeight;
    return { overflows: el.scrollHeight > el.clientHeight, scrollTop: el.scrollTop };
  });
  assert.ok(outputScroll.overflows && outputScroll.scrollTop > 0);
  const toolMetadata = await toolOperation.locator('.activity-meta').textContent();
  assert.ok(toolMetadata?.includes(groupedRun.id));
  assert.ok(toolMetadata?.includes('fixture-message-4207'));
  assert.ok(toolMetadata?.includes('4207'));
  assert.ok(toolMetadata?.includes(diagnosticPath));
  assert.ok(
    toolMetadata?.includes(String.raw`D:\Orbit Studio\token tools\secret notes\task-alpha`),
  );
  const fallbackInput = JSON.stringify({ rawArgument: 'x'.repeat(240) });
  store.activity(groupedRun, 'tool-fallback', {
    kind: 'tool',
    title: '未知参数工具',
    status: 'completed',
    details: { input: fallbackInput },
  });
  const fallbackOperation = groupedProcess.locator('.pm-activity[data-kind="tool"]').nth(1);
  await fallbackOperation.locator(':scope > summary').waitFor({ timeout: 5000 });
  const fallbackPreview = await fallbackOperation.locator('.activity-preview').textContent();
  assert.ok(fallbackPreview && fallbackPreview.length <= 160 && fallbackPreview.endsWith('…'));

  store.finishRun(groupedRun.id, 'interrupted', '等待恢复确认');
  await groupedProcess.locator('.pm-activity[data-kind="phase"]').last().waitFor({ timeout: 5000 });
  assert.equal(await groupedProcess.getAttribute('data-status'), 'interrupted');
  assert.equal(await groupedProcess.locator(':scope > summary .process-failure').count(), 0);
  store.addMessage(project.id, 'system', '旧 PM 运行已中断，等待恢复确认。');
  const successorRun = store.run('pm', project.id, 'pm');
  store.activity(successorRun, 'trigger', {
    kind: 'trigger',
    title: '恢复后继续',
    status: 'running',
    details: { source: '恢复' },
  });
  const successorProcess = page.locator(`.pm-process[data-run-id="${successorRun.id}"]`);
  await successorProcess.locator(':scope > summary').waitFor({ timeout: 5000 });
  assert.equal(await page.locator('.pm-process').count(), 3);
  assert.equal(await successorProcess.getAttribute('data-status'), 'running');
  assert.equal(
    await page
      .locator('.message.system')
      .filter({ hasText: '旧 PM 运行已中断' })
      .evaluate((el) => el.nextElementSibling?.getAttribute('data-run-id')),
    successorRun.id,
  );
  store.finishRun(successorRun.id, 'completed');
  await successorProcess.locator(':scope > summary').getByText('已完成', { exact: true }).waitFor({
    timeout: 5000,
  });
  await page.setViewportSize({ width: 1440, height: 1000 });
  const imageFile = {
    name: 'screenshot.png',
    mimeType: 'image/png',
    buffer: await readFile(resolve(artifacts, '01-empty-desktop.png')),
  };
  await page.getByLabel('选择图片').setInputFiles(imageFile);
  await page.getByRole('img', { name: '待发送：screenshot.png' }).waitFor();
  await page.getByRole('button', { name: '移除 screenshot.png' }).click();
  await page.getByRole('img', { name: '待发送：screenshot.png' }).waitFor({ state: 'detached' });
  assert.equal(await page.getByRole('img', { name: '待发送：screenshot.png' }).count(), 0);
  assert.equal(await page.getByRole('button', { name: '发送消息' }).isDisabled(), true);
  await page
    .getByLabel('选择图片')
    .setInputFiles([imageFile, { ...imageFile, name: 'second.png' }]);
  assert.equal(await page.locator('.image-drafts img').count(), 2);
  let uploads = 0;
  let releaseUpload!: () => void;
  const uploadGate = new Promise<void>((resolve) => {
    releaseUpload = resolve;
  });
  await page.route('**/api/projects/*/messages', async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    uploads++;
    await uploadGate;
    await route.continue();
  });
  await page.getByRole('button', { name: '发送消息' }).click();
  assert.equal(await page.getByRole('button', { name: '发送消息' }).isDisabled(), true);
  await page.keyboard.press('Control+Enter');
  assert.equal(uploads, 1);
  releaseUpload();
  await page.locator('.message-images img').first().waitFor();
  await page.unroute('**/api/projects/*/messages');
  await page.reload();
  await page.locator('.message-images img').first().waitFor();
  assert.equal(await page.locator('.message-images img').count(), 2);
  assert.equal(
    await page
      .locator('.message-images img')
      .first()
      .evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0),
    true,
  );
  await page.getByRole('button', { name: '重新发送' }).first().click();
  assert.equal(await page.locator('.message-images img').count(), 2);
  await page
    .getByLabel('选择图片')
    .setInputFiles({ name: 'broken.png', mimeType: 'image/png', buffer: Buffer.from('broken') });
  await page.getByRole('button', { name: '发送消息' }).click();
  await page.getByText('图片损坏、格式不支持或超过 2500 万像素限制', { exact: true }).waitFor();
  assert.equal(await page.locator('.message-images img').count(), 2);
  await page.getByRole('button', { name: '移除 broken.png' }).click();
  await page
    .getByLabel('选择图片')
    .setInputFiles({ name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('notes') });
  await page.getByText('仅支持 PNG、JPEG、WebP 图片', { exact: true }).waitFor();
  assert.equal(await page.locator('.image-drafts img').count(), 0);
  await page.getByLabel('给协调者的消息').fill('图片说明');
  await page.getByLabel('选择图片').setInputFiles(imageFile);
  await page.getByRole('button', { name: '发送消息' }).click();
  await page
    .locator('.message.user .message-content')
    .getByText('图片说明', { exact: true })
    .waitFor();
  await page.screenshot({ path: resolve(artifacts, '07-images-desktop.png'), fullPage: true });
  await checkComposer(page, store, project.id, imageFile.buffer);
  const originalChat = engine.chat.bind(engine);
  const deliveryRequests: Parameters<typeof engine.chat>[0][] = [];
  // This composer fixture holds delivery; checkPMSteering covers the actual Engine lifecycle.
  engine.chat = async (message) => {
    deliveryRequests.push(message);
    if (message.deliveryMode === 'steer')
      store.updateMessage(message.id, {
        deliveryMode: 'queue',
        descriptor: { code: 'steer_queued' },
      });
    return 'fixture intercepted';
  };
  try {
    for (const run of store.activeRuns()) {
      if (run.projectId === project.id && run.role === 'pm') store.finishRun(run.id, 'completed');
    }
    const deliveryRun = store.run('pm', project.id, 'pm');
    await page.reload();
    const queue = page.getByRole('button', { name: '排队发送', exact: true });
    const steer = page.getByRole('button', { name: '立即调整', exact: true });
    await steer.waitFor({ timeout: 5000 });
    assert.equal(await page.getByRole('combobox', { name: 'PM 忙碌时的投递方式' }).count(), 0);
    assert.equal(await queue.isDisabled(), true);
    assert.equal(await steer.isDisabled(), true);
    await checkComposerLayout(page, artifacts, 'busy-empty');
    await page.screenshot({
      path: resolve(artifacts, 'delivery-busy-desktop.png'),
      fullPage: true,
    });
    await page.getByLabel('给协调者的消息').fill('真实服务排队文本');
    await page.getByRole('button', { name: '交给协调者做', exact: true }).click();
    await page.getByLabel('选择图片').setInputFiles(imageFile);
    await checkComposerLayout(page, artifacts, 'busy-input');
    await page.getByLabel('给协调者的消息').evaluate((element) => {
      element.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Enter',
          ctrlKey: true,
          isComposing: true,
          bubbles: true,
        }),
      );
    });
    assert.equal(await page.getByLabel('给协调者的消息').inputValue(), '真实服务排队文本');
    assert.equal(await page.locator('.image-drafts img').count(), 1, 'IME keeps the draft');
    const modelBefore = await page.locator('.pm-model-trigger').getAttribute('title');
    await page.route('**/api/projects/*/messages', async (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      assert.equal(await queue.isDisabled(), true, 'queue is disabled during submission');
      assert.equal(await steer.isDisabled(), true, 'adjust is disabled during submission');
      await route.fulfill({ status: 503, json: { error: 'Fixture delivery failed' } });
    });
    await steer.click();
    await page.getByText('Fixture delivery failed', { exact: true }).waitFor();
    assert.equal(await page.getByLabel('给协调者的消息').inputValue(), '真实服务排队文本');
    assert.equal(await page.locator('.image-drafts img').count(), 1);
    assert.equal(
      await page
        .getByRole('button', { name: '交给协调者做', exact: true })
        .getAttribute('aria-pressed'),
      'true',
    );
    await checkComposerLayout(page, artifacts, 'busy-error');
    await page.unroute('**/api/projects/*/messages');
    await page.getByRole('button', { name: '排队发送', exact: true }).click();
    await page.locator('.message.user').filter({ hasText: '真实服务排队文本' }).waitFor();
    const queuedText = store
      .list('message')
      .find((message) => message.content === '真实服务排队文本');
    assert.ok(queuedText);
    assert.equal(queuedText.deliveryMode, 'queue');
    assert.equal(queuedText.status, 'queued');
    assert.equal(queuedText.intent, 'implement');
    assert.equal(queuedText.attachments?.length, 1);
    assert.equal(await page.locator('.pm-model-trigger').getAttribute('title'), modelBefore);
    await page
      .locator('.message.user')
      .filter({ hasText: '真实服务排队文本' })
      .locator('.runtime-badge')
      .getByText('已排队', { exact: true })
      .waitFor();

    await page.screenshot({
      path: resolve(artifacts, 'delivery-steer-desktop.png'),
      fullPage: true,
    });
    await page.setViewportSize({ width: 390, height: 844 });
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      true,
    );
    await page.screenshot({
      path: resolve(artifacts, 'delivery-steer-mobile.png'),
      fullPage: true,
    });
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.getByLabel('给协调者的消息').fill('运行结束时的引导图片');
    await page.getByRole('button', { name: '体验反馈', exact: true }).click();
    await page.getByLabel('选择图片').setInputFiles(imageFile);
    await page.locator('.image-drafts img').waitFor();
    let endedBeforeSteer = false;
    await page.route('**/api/projects/*/messages', async (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      store.finishRun(deliveryRun.id, 'completed');
      endedBeforeSteer = true;
      await route.continue();
    });
    await steer.focus();
    await page.keyboard.press('Enter');
    await page.locator('.message.user').filter({ hasText: '运行结束时的引导图片' }).waitFor();
    await page.unroute('**/api/projects/*/messages');
    assert.equal(endedBeforeSteer, true);
    const steeredImage = store
      .list('message')
      .find((message) => message.content === '运行结束时的引导图片');
    assert.ok(steeredImage);
    assert.equal(
      deliveryRequests.find((message) => message.id === steeredImage.id)?.deliveryMode,
      'steer',
    );
    assert.equal(steeredImage.deliveryMode, 'queue');
    assert.equal(steeredImage.status, 'queued');
    assert.equal(steeredImage.intent, 'feedback');
    assert.equal(steeredImage.attachments?.length, 1);
    assert.equal(await page.locator('.pm-model-trigger').getAttribute('title'), modelBefore);
    await page
      .locator('.message.user')
      .filter({ hasText: '运行结束时的引导图片' })
      .locator('.runtime-badge')
      .getByText('已排队', { exact: true })
      .waitFor();
    await steer.waitFor({ state: 'hidden' });
    await checkComposerLayout(page, artifacts, 'idle-empty');
    await page.getByLabel('给协调者的消息').fill('空闲时继续排队');
    await page.keyboard.press('Enter');
    assert.equal(await page.getByLabel('给协调者的消息').inputValue(), '空闲时继续排队\n');
    await page.keyboard.press('Meta+Enter');
    await page.locator('.message.user').filter({ hasText: '空闲时继续排队' }).waitFor();
    const idleText = store
      .list('message')
      .find((message) => message.content.trim() === '空闲时继续排队');
    assert.ok(idleText);
    assert.equal(idleText.deliveryMode, 'queue');
    assert.equal(idleText.status, 'queued');
  } finally {
    await page.unroute('**/api/projects/*/messages');
    engine.chat = originalChat;
  }
  await page.screenshot({ path: resolve(artifacts, 'delivery-queue-idle.png'), fullPage: true });
  const repo = store.createRepo({
    projectId: project.id,
    name: 'orbit-web',
    path: '/fixture/web',
    github: 'example/orbit-web',
    authorized: true,
    defaultBranch: 'main',
  });
  store.createRepo({
    projectId: project.id,
    name: 'orbit-service-long-repository-name',
    path: '/fixture/service',
    github: 'example/very-long-repository-name-for-responsive-validation',
    authorized: true,
    defaultBranch: 'main',
  });
  store.addMessage(
    project.id,
    'user',
    '我想让新用户更容易完成第一次项目创建。我们先讨论体验。',
    'discuss',
  );
  store.addMessage(
    project.id,
    'assistant',
    '可以。我们先明确用户第一次进入时，最需要完成什么。\n\n我建议先聚焦“创建项目 → 接入仓库 → 提出第一个需求”。仓库保持关闭，我们把体验聊清楚后再开工。',
  );
  const source = store.addMessage(
    project.id,
    'user',
    '请实现项目创建流程，并简化接入仓库的提示。',
    'implement',
  );
  const makeTask = (title: string) =>
    store.createTask({
      projectId: project.id,
      repoId: repo.id,
      sourceMessageId: source.id,
      title,
      spec: '让用户可以完成项目创建并理解下一步。',
      acceptance: ['可以创建项目', '空状态引导清晰'],
      dependencies: [],
      kind: 'frontend',
      complexity: 'normal',
      priority: 0,
    });
  const done = makeTask('完成首次项目创建体验');
  store.updateTask(done.id, {
    stage: 'done',
    issueBody:
      `<!-- phantom-task:${done.id} -->\n## What to build\n持久化的 Issue 正文。\n\n` +
      '## Acceptance criteria\n- [x] 可以创建项目\n- [x] 空状态引导清晰\n\n' +
      '## Blocked by\nNone (can start immediately)\n',
  });
  const task = makeTask('简化仓库接入与授权提示');
  store.updateTask(task.id, {
    stage: 'developing',
    spec: '## 任务方案\n\n保留 **原始需求**。',
    acceptance: ['**创建项目**\n\n- 显示结果'],
    feedback: ['## 体验反馈\n\n- 增加说明'],
    pendingFeedback: ['> 待处理建议'],
    issueBody: '## Issue 原文\n\n`保留格式`',
    documentChanges: [{ path: 'CONTEXT.md', content: '# 文档变更\n\n**项目词汇**', version: 1 }],
    reviews: [
      {
        axis: 'spec',
        approved: false,
        head: 'fixture',
        base: 'fixture',
        summary: '## Review 总结\n\n请检查 `边界`。',
        findings: ['> Review 发现'],
      },
    ],
    tests: [
      {
        command: 'npm test',
        output: '# 原始日志\n**不渲染**',
        exitCode: 0,
        head: 'fixture',
        at: new Date().toISOString(),
      },
    ],
  });
  store.run('dev', project.id, 'frontend', task);
  const domainContent =
    '# 项目词汇\n\n> 保留 **词汇定义**。\n\n[不安全](javascript:alert%281%29)\n\n<script>alert(1)</script>';
  const domainDoc = store.recordDocument(project.id, {
    repoId: repo.id,
    path: 'CONTEXT.md',
    content: domainContent,
    accepted: true,
  });
  makeTask('支持体验反馈与持续迭代');
  store.event('fixture', '浏览器验证场景已准备', { projectId: project.id });
  await openPage(page, 'project');
  await page.getByRole('switch', { name: 'orbit-web 允许认领新任务', exact: true }).waitFor();
  await openSection(page, 'project.tab.docs');
  const documents = page.getByRole('region', { name: '领域文档', exact: true });
  await documents.getByText('CONTEXT.md', { exact: true }).click({ timeout: 5000 });
  await documents.getByRole('heading', { name: '项目词汇' }).waitFor();
  assert.equal(await documents.locator('script, a[href]').count(), 0);

  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await documents.getByRole('button', { name: '复制', exact: true }).click();
  await documents.getByRole('status').getByText('已复制').waitFor();
  assert.equal(await readClipboard(), domainContent);
  assert.equal(
    store.snapshot().documents.find((d) => d.id === domainDoc.id)?.content,
    domainContent,
  );

  await page.screenshot({
    path: resolve(artifacts, 'markdown-domain-desktop.png'),
    fullPage: true,
  });
  await documents.getByText('CONTEXT.md', { exact: true }).click();
  await openPage(page, 'conversation');
  await page.screenshot({ path: resolve(artifacts, '02-workspace-dark.png'), fullPage: true });
  await page.setViewportSize({ width: 1366, height: 768 });
  const conversationSize = await page.locator('.conversation').boundingBox();
  assert.ok(
    conversationSize && conversationSize.width >= 640 && conversationSize.height >= 380,
    `conversation ${JSON.stringify(conversationSize)}`,
  );
  assert.equal(await page.locator('.home-brief').count(), 0);
  assert.equal(await page.locator('.message .mini-avatar').count(), 0);
  await page.locator('.workspace-header').waitFor();
  assert.equal(await page.locator('.workspace-menu').isVisible(), false);
  await openPage(page, 'brief');
  await page.locator('.brief-page .brief').waitFor();
  await openPage(page, 'conversation');
  await page.screenshot({ path: resolve(artifacts, 'pm-desktop-1366.png') });
  for (let index = 0; index < 8; index++)
    store.addMessage(
      project.id,
      index % 2 ? 'assistant' : 'user',
      `滚动阅读历史 ${index + 1}：${'保持当前位置，不干扰长对话阅读。'.repeat(12)}`,
    );
  await page.getByText(/滚动阅读历史 8：/).waitFor();
  const conversation = page.locator('.conversation');
  async function readBeginning() {
    // This short fixture tests the absolute beginning after resolving its paged history.
    const bounds = await conversation.boundingBox();
    assert.ok(bounds);
    await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
    for (let batch = 0; batch < 4; batch++) {
      await conversation.evaluate((element) => {
        const boundary = element.querySelector('.history-before')!;
        element.scrollTop +=
          boundary.getBoundingClientRect().top - element.getBoundingClientRect().top + 260;
      });
      await page.mouse.wheel(0, -100);
      await page.evaluate(() => new Promise(requestAnimationFrame));
      await page.locator('.history-control [role="status"]').waitFor({ state: 'hidden' });
    }
    await conversation.focus();
    await conversation.press('Home');
    await page.waitForFunction(
      () => (document.querySelector('.conversation')?.scrollTop ?? 1) <= 1,
    );
  }
  await readBeginning();
  const readingAnchor = await conversation.evaluate((element) => {
    const top = element.getBoundingClientRect().top;
    const node = [...element.querySelectorAll<HTMLElement>('.message[id], .pm-process[id]')].find(
      (node) => node.getBoundingClientRect().bottom > top,
    )!;
    return { id: node.id, offset: node.getBoundingClientRect().top - top };
  });
  const assertReadingAnchor = () =>
    page.waitForFunction(({ id, offset }) => {
      const node = document.getElementById(id);
      const region = document.querySelector('.conversation');
      return (
        !!node &&
        !!region &&
        Math.abs(node.getBoundingClientRect().top - region.getBoundingClientRect().top - offset) < 3
      );
    }, readingAnchor);
  await page.getByRole('button', { name: '回到最新消息', exact: true }).waitFor();
  const readingRun = store.run('pm', project.id, 'pm');
  store.activity(readingRun, 'reader-command', {
    kind: 'command',
    title: '阅读期间新增活动',
    status: 'running',
    details: { command: 'npm run check' },
  });
  const readingProcess = page.locator(`.pm-process[data-run-id="${readingRun.id}"]`);
  await readingProcess.locator(':scope > summary').waitFor();
  store.addMessage(project.id, 'assistant', '阅读期间出现的新消息');
  await page.getByText('阅读期间出现的新消息', { exact: true }).waitFor();
  await assertReadingAnchor();
  assert.equal(await page.getByRole('button', { name: '回到最新消息', exact: true }).count(), 1);
  await page.screenshot({ path: resolve(artifacts, 'chat-reading-unread.png') });
  store.finishRun(readingRun.id, 'completed');
  await page.waitForFunction(
    (runId) =>
      document
        .querySelector<HTMLElement>(`.pm-process[data-run-id="${runId}"]`)
        ?.getAttribute('data-status') === 'completed',
    readingRun.id,
  );
  await assertReadingAnchor();
  assert.equal(await page.getByRole('button', { name: '回到最新消息', exact: true }).count(), 1);
  await page.getByRole('button', { name: '回到最新消息', exact: true }).click();
  await page.waitForFunction(() => {
    const element = document.querySelector('.conversation');
    return !!element && element.scrollHeight - element.clientHeight - element.scrollTop <= 64;
  });
  assert.equal(await page.getByRole('button', { name: '回到最新消息', exact: true }).count(), 0);

  const followRun = store.run('pm', project.id, 'pm');
  store.activity(followRun, 'follow-command', {
    kind: 'command',
    title: '底部跟随活动',
    status: 'running',
    details: { command: 'npm run check' },
  });
  const followProcess = page.locator(`.pm-process[data-run-id="${followRun.id}"]`);
  await followProcess.locator(':scope > summary').waitFor();
  assert.equal(await followProcess.evaluate((el: HTMLDetailsElement) => el.open), false);
  await followProcess.locator(':scope > summary').click();
  store.activity(followRun, 'follow-command-update', {
    kind: 'command',
    title: '底部继续跟随活动',
    status: 'completed',
    details: { command: 'npm run test:browser' },
  });
  await followProcess.locator('.pm-activity').nth(1).waitFor();
  assert.equal(
    await followProcess.evaluate((el: HTMLDetailsElement) => el.open),
    true,
    'new activity preserves manual expansion while following',
  );
  await page.waitForFunction(() => {
    const element = document.querySelector('.conversation');
    return !!element && element.scrollHeight - element.clientHeight - element.scrollTop <= 64;
  });
  store.addMessage(project.id, 'assistant', '底部更新后继续跟随');
  await page.getByText('底部更新后继续跟随', { exact: true }).waitFor();
  await page.waitForFunction(() => {
    const element = document.querySelector('.conversation');
    return !!element && element.scrollHeight - element.clientHeight - element.scrollTop <= 64;
  });
  assert.equal(await page.getByRole('button', { name: '回到最新消息', exact: true }).count(), 0);
  await page.screenshot({ path: resolve(artifacts, 'chat-reading-latest.png') });

  const originalReadingChat = engine.chat.bind(engine);
  engine.chat = async () => 'fixture intercepted';
  try {
    await readBeginning();
    await page.getByRole('button', { name: '回到最新消息', exact: true }).waitFor();
    await page.route('**/api/projects/*/messages', (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      return route.fulfill({ status: 503, json: { error: 'Browser fixture: send failure' } });
    });
    await page.getByLabel('给协调者的消息').fill('失败发送保留阅读位置');
    await page.getByRole('button', { name: '排队发送', exact: true }).click();
    await page.getByRole('alert').waitFor();
    assert.equal(await conversation.evaluate((element: HTMLElement) => element.scrollTop), 0);
    assert.equal(await page.getByRole('button', { name: '回到最新消息', exact: true }).count(), 1);
    assert.equal(await page.getByLabel('给协调者的消息').inputValue(), '失败发送保留阅读位置');
    await page.unroute('**/api/projects/*/messages');
    await page.getByLabel('给协调者的消息').fill('成功发送恢复跟随');
    await page.getByRole('button', { name: '排队发送', exact: true }).click();
    await page.locator('.message.user').filter({ hasText: '成功发送恢复跟随' }).waitFor();
    await page.waitForFunction(() => {
      const element = document.querySelector('.conversation');
      return !!element && element.scrollHeight - element.clientHeight - element.scrollTop <= 64;
    });
    assert.equal(await page.getByRole('button', { name: '回到最新消息', exact: true }).count(), 0);
    await openPage(page, 'work');
    await openPage(page, 'conversation');
    await page.getByLabel('给协调者的消息').waitFor();
    await page.waitForFunction(() => {
      const element = document.querySelector('.conversation');
      return !!element && element.scrollHeight - element.clientHeight - element.scrollTop <= 64;
    });
  } finally {
    await page.unroute('**/api/projects/*/messages');
    engine.chat = originalReadingChat;
    store.finishRun(followRun.id, 'completed');
  }
  await page.setViewportSize({ width: 1440, height: 1000 });
  await openPage(page, 'project');
  const repoControl = page.locator('.repo-control').filter({ hasText: 'orbit-web' });
  await repoControl.getByText('允许认领新任务', { exact: true }).waitFor();
  await repoControl.getByText('已暂停认领，排队任务等待开启', { exact: true }).waitFor();
  await page.getByRole('switch', { name: 'orbit-web 允许认领新任务', exact: true }).click();
  await page.waitForFunction(
    () =>
      document
        .querySelector('[aria-label="orbit-web 允许认领新任务"]')
        ?.getAttribute('aria-checked') === 'true',
  );
  assert.equal(store.repo(repo.id).enabled, true);
  assert.equal(await repoControl.getByText('已暂停认领，排队任务等待开启').count(), 0);
  await page.reload();
  await repoControl.getByRole('switch', { checked: true }).waitFor();
  await repoControl.getByText('允许认领新任务', { exact: true }).waitFor();
  await page.getByRole('switch', { name: 'orbit-web 允许认领新任务', exact: true }).click();
  await page.waitForFunction(
    () =>
      document
        .querySelector('[aria-label="orbit-web 允许认领新任务"]')
        ?.getAttribute('aria-checked') === 'false',
  );
  await page.reload();
  await repoControl.getByRole('switch', { checked: false }).waitFor();
  await repoControl.getByText('允许认领新任务', { exact: true }).waitFor();
  await repoControl.getByText('已暂停认领，排队任务等待开启', { exact: true }).waitFor();
  assert.equal(store.repo(repo.id).enabled, false);
  assert.equal(store.activeRuns().filter((r) => r.role === 'dev').length, 1);
  // Work is grouped by what it asks of the user, not by host stage.
  await openPage(page, 'work');
  for (const [group, title] of [
    ['进行中', '简化仓库接入与授权提示'],
    ['排队中', '支持体验反馈与持续迭代'],
    ['已交付', '完成首次项目创建体验'],
  ]) {
    await page
      .getByRole('region', { name: group, exact: true })
      .getByRole('link')
      .filter({ hasText: title })
      .waitFor();
  }
  await openTask(page, '简化仓库接入与授权提示');
  const taskPage = page.locator('.task-page');
  if (!(await taskPage.locator('.task-receipt-details').evaluate((el) => el.hasAttribute('open'))))
    await taskPage.locator('.task-receipt-details > summary').click();
  const receipt = taskPage.getByRole('region', { name: '交付回执', exact: true });
  await receipt.getByRole('heading', { name: '验收标准' }).waitFor();
  assert.equal(
    await receipt
      .getByRole('region', { name: '验收条件 1', exact: true })
      .locator('li')
      .textContent(),
    '显示结果',
  );
  await receipt.getByRole('heading', { name: 'Review 总结' }).waitFor();
  await receipt.getByText('需要修改', { exact: true }).waitFor();
  const finding = receipt.getByRole('region', { name: 'spec 检查发现 1', exact: true });
  assert.equal(await finding.isVisible(), false, 'review findings start folded');
  await receipt.getByText('1 条意见', { exact: true }).click();
  assert.equal(await finding.locator('blockquote').innerText(), 'Review 发现');
  assert.equal(
    await receipt.getByRole('button', { name: '复制', exact: true }).count(),
    0,
    'receipt lines carry no copy toolbar',
  );
  await receipt.getByText('1 项通过', { exact: false }).waitFor();
  await receipt.locator('summary').filter({ hasText: 'npm test' }).click();
  assert.equal(await receipt.locator('details[open] pre').textContent(), '# 原始日志\n**不渲染**');
  assert.equal(await receipt.locator('details[open] pre :is(h1, strong)').count(), 0);
  // What was asked and every feedback round live in the specification section.
  await openSection(page, 'task.tab.spec');
  await taskPage.getByRole('heading', { name: '任务方案' }).waitFor({ timeout: 5000 });
  for (const heading of ['体验反馈', 'Issue 原文', '文档变更']) {
    await taskPage.getByRole('heading', { name: heading, exact: true }).waitFor({ timeout: 5000 });
  }
  assert.equal(
    await taskPage
      .getByRole('region', { name: '待处理反馈 1', exact: true })
      .locator('blockquote')
      .innerText(),
    '待处理建议',
  );
  const feedbackBlock = taskPage.getByRole('region', { name: '反馈 1', exact: true });
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await feedbackBlock.getByRole('button', { name: '复制', exact: true }).click();
  await feedbackBlock.getByRole('status').getByText('已复制').waitFor();
  assert.equal(await readClipboard(), '## 体验反馈\n\n- 增加说明');
  assert.equal(await taskPage.getByRole('button', { name: /^(原始|美化)$/ }).count(), 0);
  await page.screenshot({ path: resolve(artifacts, '03-task-detail.png'), fullPage: true });
  await backToWork(page);
  // A work page and its section are addressable: reloading lands on the same section.
  await openTask(page, '完成首次项目创建体验');
  await openSection(page, 'task.tab.spec');
  for (const refresh of [false, true]) {
    if (refresh) {
      await page.reload();
      await page.getByRole('heading', { level: 1, name: '完成首次项目创建体验' }).waitFor();
    }
    const issue = page.getByRole('region', { name: 'Issue 正文', exact: true });
    await issue.waitFor({ timeout: 5000 });
    assert.equal(await issue.getByText('持久化的 Issue 正文。').count(), 1);
    assert.equal(await issue.getByRole('checkbox').count(), 2);
    for (const criterion of ['可以创建项目', '空状态引导清晰']) {
      assert.equal(
        await issue.locator('li').filter({ hasText: criterion }).getByRole('checkbox').isChecked(),
        true,
      );
      assert.equal(
        await issue.locator('li').filter({ hasText: criterion }).getByRole('checkbox').isDisabled(),
        true,
      );
    }
    assert.equal((await issue.innerText()).includes('phantom-task:'), false);
    if (refresh)
      await page.screenshot({
        path: resolve(artifacts, '07-completed-issue-reloaded.png'),
        fullPage: true,
      });
  }
  await openSection(page, 'task.tab.overview');
  if (!(await page.locator('.task-receipt-details').evaluate((el) => el.hasAttribute('open'))))
    await page.locator('.task-receipt-details > summary').click();
  await page
    .getByRole('region', { name: '交付回执', exact: true })
    .getByText('已合入 main', { exact: false })
    .waitFor();
  // Rolling back a delivery is a request to the liaison: the conversation opens with it prefilled.
  const deliveredTitle = await taskPage.getByRole('heading', { level: 1 }).innerText();
  await page.locator('.task-controls > summary').click();
  await taskPage.getByRole('button', { name: '撤销这次交付', exact: true }).click();
  await page.waitForURL(/#\/p\/[^/]+\/conversation$/);
  const rollbackDraft = page.getByLabel('给协调者的消息', { exact: true });
  assert.ok((await rollbackDraft.inputValue()).includes(`撤销已交付的「${deliveredTitle}」`));
  assert.equal(
    await page
      .getByRole('button', { name: '交给协调者做', exact: true })
      .getAttribute('aria-pressed'),
    'true',
    'a rollback becomes new work, so it is sent as an implementation request',
  );
  await rollbackDraft.fill('');
  await page.getByRole('button', { name: '聊一聊', exact: true }).click();
  await page.goBack();
  await page.getByRole('heading', { level: 1, name: deliveredTitle, exact: true }).waitFor();
  await backToWork(page);
  const search = page.getByLabel('搜索工作', { exact: true });
  await search.fill('不会匹配');
  await page.getByText('没有匹配的工作。', { exact: true }).waitFor();
  await search.fill('持续迭代');
  assert.equal(await page.locator('.work-page').getByRole('link').count(), 1);
  await search.fill('');
  await openPage(page, 'conversation');
  const markdown = [
    '# 交付说明',
    '',
    '这是 **重点**、*说明* 和 `npm test`。',
    '',
    '## 下一步',
    '',
    '- 检查结果',
    '- 复制命令',
    '',
    '1. 打开项目',
    '2. 阅读回复',
    '',
    '> 保持范围清晰。',
    '',
    '[项目文档](https://example.com/docs)',
    '',
    '| 检查 | 结果 |',
    '| --- | --- |',
    '| 浏览器 | 通过 |',
    '',
    '```sh',
    'npm test',
    'npm run check',
    '```',
  ].join('\n');
  store.addMessage(project.id, 'assistant', markdown);
  const reply = page.locator('.message.assistant').last();
  await reply.getByRole('heading', { name: '交付说明', level: 1 }).waitFor({ timeout: 5000 });
  assert.equal(await reply.getByRole('heading', { name: '下一步', level: 2 }).count(), 1);
  assert.equal(await reply.locator('li').count(), 4);
  assert.equal(await reply.locator('strong').last().textContent(), '重点');
  assert.equal(await reply.locator('em').textContent(), '说明');
  assert.equal(await reply.locator('blockquote').innerText(), '保持范围清晰。');
  assert.equal(await reply.getByRole('cell', { name: '通过', exact: true }).count(), 1);
  assert.equal(await reply.locator('p code').textContent(), 'npm test');
  assert.equal(await reply.locator('pre code').textContent(), 'npm test\nnpm run check\n');
  assert.equal(
    await reply.getByRole('link', { name: '项目文档' }).getAttribute('href'),
    'https://example.com/docs',
  );
  const safeLink = reply.getByRole('link', { name: '项目文档' });
  assert.equal(await safeLink.getAttribute('target'), '_blank');
  assert.match((await safeLink.getAttribute('rel')) ?? '', /\bnoopener\b/);
  assert.match((await safeLink.getAttribute('rel')) ?? '', /\bnoreferrer\b/);
  await page
    .context()
    .route('https://example.com/docs', (route) => route.fulfill({ body: 'Documentation' }));
  const originalUrl = page.url();
  const popupOpened = page.waitForEvent('popup');
  await safeLink.click();
  const popup = await popupOpened;
  await popup.waitForLoadState();
  assert.equal(popup.url(), 'https://example.com/docs');
  assert.equal(page.url(), originalUrl);
  assert.equal(await popup.evaluate(() => window.opener === null), true);
  await popup.close();
  const unsafe = [
    '# 安全边界',
    '',
    '<script>document.documentElement.dataset.compromised = "yes"</script>',
    '',
    '<img src=x onerror="document.documentElement.dataset.compromised = \'yes\'">',
    '',
    '<a href="javascript:alert(1)" onclick="alert(1)">HTML 链接</a>',
    '',
    '[脚本](javascript:alert%281%29) [混合大小写](JaVaScRiPt:alert%281%29)',
    '[实体](javascript&#58;alert%281%29) [数据](data:text/html,hello)',
    '[文件](file:///C:/Windows) [VB](vbscript:msgbox%281%29)',
  ].join('\n');
  store.addMessage(project.id, 'assistant', unsafe);
  const unsafeReply = page.locator('.message.assistant').last();
  await unsafeReply.getByRole('heading', { name: '安全边界' }).waitFor();
  assert.equal(await unsafeReply.locator('script, img, [onclick], [onerror], a[href]').count(), 0);
  assert.equal(await page.locator('html').getAttribute('data-compromised'), null);
  const literal = '# 原样文本\n\n**不要加粗** [链接](https://example.com) <b>保留</b>';
  for (const role of ['system'] as const) {
    store.addMessage(project.id, role, literal);
    const message = page.locator(`.message.${role} .message-content`).last();
    await message.getByText('保留', { exact: false }).waitFor();
    assert.equal(await message.textContent(), literal);
    assert.equal(await message.locator('h1, strong, a, b').count(), 0);
  }
  const userMarkdown = store.addMessage(project.id, 'user', literal);
  const userBlock = page.locator('.message.user').last();
  await userBlock.getByRole('heading', { name: '原样文本' }).waitFor({ timeout: 5000 });

  await userBlock.getByRole('button', { name: '复制', exact: true }).focus();
  await page.keyboard.press('Enter');
  assert.equal(await userBlock.getByRole('button', { name: /^(原始|美化)$/ }).count(), 0);

  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await userBlock.getByRole('button', { name: '复制', exact: true }).click();
  await userBlock.getByRole('status').getByText('已复制').waitFor();
  assert.equal(await readClipboard(), literal);

  await userBlock.getByRole('heading', { name: '原样文本' }).waitFor();
  await userBlock.getByRole('button', { name: '复制', exact: true }).click();
  assert.equal(await readClipboard(), literal);
  assert.equal(store.snapshot().messages.find((m) => m.id === userMarkdown.id)?.content, literal);
  await page.evaluate(
    "Object.defineProperty(navigator.clipboard, 'writeText', { configurable: true, " +
      "value: async () => { throw new Error('Clipboard denied'); } })",
  );
  await userBlock.getByRole('button', { name: '复制', exact: true }).click();
  await userBlock.getByRole('status').getByText('复制失败，请重试').waitFor();
  await page.evaluate(() => {
    delete (navigator.clipboard as Partial<Clipboard>).writeText;
  });
  const pmRun = store.run('pm', project.id, 'pm');
  store.event('fixture', 'PM streaming started', { projectId: project.id });
  await page.getByText(/进行中.*准备上下文/).waitFor();
  const firstChunk = '# 流式说明\n\n```sh\nnpm test';
  store.changes.emit('delta', { role: 'pm', runId: pmRun.id, text: firstChunk });
  const streaming = page.locator('.message.assistant').last();
  await streaming.getByRole('heading', { name: '流式说明' }).waitFor();
  assert.equal(await streaming.locator('pre code').textContent(), 'npm test\n');

  await streaming.getByRole('button', { name: '复制', exact: true }).click();
  await streaming.getByRole('status').getByText('已复制').waitFor();
  assert.equal(await readClipboard(), firstChunk);
  const secondChunk = '\nnpm run check\n```\n\n' + markdown + '\n\n' + unsafe;
  store.changes.emit('delta', { role: 'pm', runId: pmRun.id, text: secondChunk });
  await streaming.getByRole('heading', { name: '安全边界' }).waitFor();

  await streaming.getByRole('heading', { name: '安全边界' }).waitFor();
  assert.equal(
    await streaming.locator('pre code').first().textContent(),
    'npm test\nnpm run check\n',
  );
  assert.equal(await streaming.getByRole('cell', { name: '通过', exact: true }).count(), 1);
  assert.equal(await streaming.locator('li').count(), 4);
  assert.equal(await streaming.locator('script, img, [onclick], [onerror]').count(), 0);
  assert.equal(await streaming.locator('a[href]').count(), 1);
  const streamedHtml = await streaming.locator('.message-content').innerHTML();
  store.addMessage(project.id, 'assistant', firstChunk + secondChunk);
  store.finishRun(pmRun.id, 'completed');
  await page.getByText('处理中', { exact: false }).waitFor({ state: 'hidden' });
  assert.equal(
    await page.locator('.message.assistant').last().locator('.message-content').innerHTML(),
    streamedHtml,
  );
  const longUrl = 'https://example.com/' + 'long-path-'.repeat(60);
  const longCode = 'echo ' + 'very-long-command-'.repeat(80);
  const wideTable =
    '| ' +
    Array.from({ length: 12 }, (_, i) => `Column ${i + 1}`).join(' | ') +
    ' |\n' +
    '| ' +
    Array(12).fill('---').join(' | ') +
    ' |\n' +
    '| ' +
    Array(12).fill('可读的表格内容').join(' | ') +
    ' |';
  const longMarkdown =
    '# 长内容\n\n' + longUrl + '\n\n```sh\n' + longCode + '\nsecond line\n```\n\n' + wideTable;
  store.updateTask(task.id, { spec: longMarkdown });
  store.recordDocument(project.id, {
    repoId: repo.id,
    path: 'CONTEXT.md',
    content: longMarkdown,
    accepted: true,
  });
  store.addMessage(project.id, 'assistant', longMarkdown);
  await page.getByRole('heading', { name: '长内容' }).waitFor();
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 1000 });
    for (const theme of ['dark', 'light']) {
      if ((await page.locator('html').getAttribute('data-theme')) !== theme) {
        await choosePreference(page, 'theme', theme);
      }
      assert.equal(
        await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
        true,
        `${width}px ${theme}: page overflow`,
      );
      assert.equal(
        await page.locator('.conversation').evaluate((el) => el.scrollWidth <= el.clientWidth),
        true,
        `${width}px ${theme}: conversation overflow`,
      );
      const longReply = page.locator('.message.assistant').last();
      assert.equal(
        await longReply.locator('pre').evaluate((el) => {
          el.scrollLeft = 100;
          return getComputedStyle(el).whiteSpace === 'pre' && el.scrollLeft > 0;
        }),
        true,
        'long code preserves whitespace and scrolls horizontally',
      );
      assert.equal(
        await longReply.locator('table').evaluate((el) => {
          const scroller = el.parentElement!;
          scroller.scrollLeft = 100;
          return scroller.scrollLeft > 0;
        }),
        true,
        'wide tables scroll inside the reply',
      );
      await longReply.locator('pre').evaluate((el) => {
        el.scrollLeft = 0;
      });
      await longReply.locator('table').evaluate((el) => {
        el.parentElement!.scrollLeft = 0;
      });
      const capture = (width === 1440 && theme === 'dark') || (width === 390 && theme === 'light');
      await longReply.scrollIntoViewIfNeeded();
      if (capture) {
        await page.screenshot({
          path: resolve(artifacts, `markdown-${width}-${theme}.png`),
          fullPage: true,
        });
      }
      await longReply.locator('pre').scrollIntoViewIfNeeded();
      if (capture) {
        await page.screenshot({
          path: resolve(artifacts, `markdown-code-${width}-${theme}.png`),
          fullPage: true,
        });
      }
      await page
        .getByRole('heading', { name: '交付说明', exact: true })
        .first()
        .scrollIntoViewIfNeeded();
      if (capture) {
        await page.screenshot({
          path: resolve(artifacts, `markdown-structure-${width}-${theme}.png`),
          fullPage: true,
        });
      }

      await longReply.getByRole('button', { name: '复制', exact: true }).click();
      await longReply.getByRole('status').getByText('已复制').waitFor();
      assert.equal(await readClipboard(), longMarkdown);
      assert.equal(
        await page.locator('.conversation').evaluate((el) => el.scrollWidth <= el.clientWidth),
        true,
      );

      await openTask(page, '简化仓库接入与授权提示');
      await openSection(page, 'task.tab.spec');
      const description = page.getByRole('region', { name: '任务说明', exact: true });
      await description.getByRole('heading', { name: '长内容' }).waitFor();
      assert.equal(
        await description.locator('pre').evaluate((el) => {
          el.scrollLeft = 100;
          return el.scrollLeft > 0 && getComputedStyle(el).whiteSpace === 'pre';
        }),
        true,
      );
      assert.equal(
        await page.locator('.task-page').evaluate((el) => el.scrollWidth <= el.clientWidth),
        true,
        `${width}px ${theme}: task page overflow`,
      );
      assert.equal(
        await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
        true,
      );
      if (capture) {
        await page.screenshot({
          path: resolve(artifacts, `markdown-task-${width}-${theme}.png`),
        });
      }
      await backToWork(page);
      await openPage(page, 'project');
      await openSection(page, 'project.tab.docs');
      await documents.getByText('CONTEXT.md', { exact: true }).click();
      const documentBlock = documents.getByRole('region', {
        name: '领域文档 CONTEXT.md',
        exact: true,
      });
      await documentBlock.getByRole('heading', { name: '长内容' }).waitFor();
      assert.equal(
        await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
        true,
      );
      assert.equal(
        await documentBlock.locator('pre').evaluate((el) => {
          el.scrollLeft = 100;
          return el.scrollLeft > 0 && getComputedStyle(el).whiteSpace === 'pre';
        }),
        true,
      );

      await documentBlock.getByRole('button', { name: '复制', exact: true }).click();
      await documentBlock.getByRole('status').getByText('已复制').waitFor();
      assert.equal(await readClipboard(), longMarkdown);
      assert.equal(
        await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
        true,
      );
      await documentBlock.locator('pre').scrollIntoViewIfNeeded();
      if (capture) {
        await page.screenshot({ path: resolve(artifacts, `markdown-doc-${width}-${theme}.png`) });
      }
      if (width === 390) {
        await page.evaluate(
          "Object.defineProperty(navigator.clipboard, 'writeText', { configurable: true, " +
            "value: async () => { throw new Error('Clipboard denied'); } })",
        );
        await documentBlock.getByRole('button', { name: '复制', exact: true }).click();
        await documentBlock.getByRole('status').getByText('复制失败，请重试').waitFor();
        await page.evaluate(() => {
          delete (navigator.clipboard as Partial<Clipboard>).writeText;
        });
      }

      await documents.getByText('CONTEXT.md', { exact: true }).click();
      await openPage(page, 'conversation');
    }
  }
  assert.equal(store.task(task.id).spec, longMarkdown);
  assert.equal(
    store.snapshot().documents.find((d) => d.id === domainDoc.id)?.content,
    longMarkdown,
  );
  await page.setViewportSize({ width: 1440, height: 1000 });
  await choosePreference(page, 'theme', 'dark');
  await choosePreference(page, 'theme', 'light');
  await page.screenshot({ path: resolve(artifacts, '04-workspace-light.png'), fullPage: true });
  await page.getByRole('button', { name: '运行设置' }).click();
  await settingsPage(page.locator('.modal'), 'team');
  await page.getByLabel('全局并行执行上限').fill('3');
  await page.getByRole('button', { name: '保存设置' }).click();
  await page.getByRole('dialog').waitFor({ state: 'hidden' });
  assert.equal(store.settings().globalDevLimit, 3);
  await page.reload();
  await page.getByRole('heading', { name: 'Orbit Studio', exact: true }).waitFor();
  assert.equal(await page.locator('html').getAttribute('data-theme'), 'light');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByLabel('选择图片').setInputFiles(
    Array.from({ length: 6 }, (_, i) => ({
      ...imageFile,
      name: `手机截图-${i}-很长的文件名用于验证换行.png`,
    })),
  );
  assert.equal(await page.locator('.image-drafts img').count(), 6);
  await page.screenshot({
    path: resolve(artifacts, '08-images-mobile-preview.png'),
    fullPage: true,
  });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.getByLabel('给协调者的消息').fill('窄屏图片反馈');
  await page.getByRole('button', { name: '发送消息' }).click();
  await page.getByText('窄屏图片反馈', { exact: true }).waitFor();
  await page.screenshot({ path: resolve(artifacts, '05-mobile-light.png'), fullPage: true });
  const mobileComposer = await page.locator('.composer').boundingBox();
  const pagesBar = await page.getByRole('navigation', { name: '项目页面' }).boundingBox();
  assert.ok(
    mobileComposer &&
      pagesBar &&
      mobileComposer.height <= 300 &&
      mobileComposer.y + mobileComposer.height <= pagesBar.y,
    'the phone composer stays above the bottom page bar',
  );
  assert.equal(
    await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    true,
    'mobile must not overflow horizontally',
  );
  await choosePreference(page, 'theme', 'dark');
  await clickInSidebar(page, '运行设置');
  await page.screenshot({
    path: resolve(artifacts, '06-mobile-settings.png'),
    fullPage: false,
    animations: 'disabled',
  });
  assert.equal(
    await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    true,
  );
  await page.getByRole('button', { name: '关闭窗口' }).click();
  await closeDrawer(page);
  await checkPriority(page, store, task, artifacts);
  await checkOwnerConversation(page, store, task, artifacts);
  assert.deepEqual(errors, []);
  await checkProviders(page, artifacts);
  await checkProfiles(page, store, artifacts);
  store.saveProjectExecutionProfiles(project.id, 'override', [
    {
      id: 'browser-codex-shared',
      name: 'Browser Codex',
      agentKind: 'codex',
      providerId: 'codex',
      model: 'gpt-6-astra',
      effort: 'medium',
      capabilities: ['coordination', 'backend', 'frontend', 'fullstack', 'complex', 'research', 'review'],
    },
  ]);
  await openPage(page, 'conversation');
  await page.reload();
  await checkPMModels(page, store, project.id);
  await checkLocale(page, artifacts);
  const pmSteerArtifacts = await mkdtemp(join(tmpdir(), 'phantom-pm-steer-'));
  try {
    await Promise.all([
      (async () => {
        await checkIntakeWorkbench(page, store, engine, artifacts);
        const historyPage = await browser.newPage({
          locale: 'zh-CN',
          viewport: { width: 1280, height: 900 },
          reducedMotion: 'reduce',
        });
        historyPage.setDefaultTimeout(8000);
        historyPage.setDefaultNavigationTimeout(60_000);
        historyPage.on('pageerror', recordPageError);
        try {
          await historyPage.goto(origin);
          await checkHistory(historyPage, store, artifacts);
        } finally {
          await historyPage.close();
        }
      })(),
      runConcurrent(
        [
          () => checkUsability(browser),
          () => checkRuntimeUI(browser),
          () => checkReviewClarification(browser),
          () => checkMaintenance(browser),
          () => checkWorkspace(browser),
          () => checkAttentionBrowser(browser),
          () => checkExternalDelivery(artifacts, browser),
          () => checkTeamInstructions(browser),
          () => checkRepoConventions(browser),
          () => checkReconnect(browser),
          () => checkControlPlaneUI(browser),
          async () => checkPMSteering(browser, pmSteerArtifacts, await freePort()),
        ],
        4,
        (job) => job(),
      ),
    ]);
  } finally {
    await rm(pmSteerArtifacts, { recursive: true, force: true });
  }
  assert.deepEqual(errors, []);
  console.log(
    'Browser checks passed: project creation, claim switch/drain, details/search/settings, ' +
      'Markdown safety/streaming/raw copying, image workflows, providers/profiles/priorities, ' +
      'instant zh-CN/en and persistence, page links and phone drawer, ' +
      'work grouped by attention with search, ' +
      'task pages with delivery receipts and back navigation, ' +
      'project page with claim order and run log, delayed SSE refresh and project isolation, ' +
      'keyboard, 1440x1000/1366x768/1280x1000/390x844/390x500 dark/light layouts; ' +
      'screenshots in test-results/.',
  );
} finally {
  await page.close();
  await browser?.close();
  await app.close();
  await engine.stop();
  store.close();
  await rm(imageState, { recursive: true, force: true });
}
