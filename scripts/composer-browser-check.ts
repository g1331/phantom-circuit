import assert from 'node:assert/strict';
import type { Page } from 'playwright';
import type { Store } from '../src/server/store.ts';
import { openPage } from './browser-pages.ts';
import { choosePreference } from './browser-preferences.ts';
import { resolve } from 'node:path';

export async function checkComposerLayout(page: Page, artifacts: string, state: string) {
  const viewport = page.viewportSize()!;
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 844 });
    for (const language of ['zh-CN', 'en']) {
      await choosePreference(page, 'language', language);
      for (const theme of ['light', 'dark']) {
        await choosePreference(page, 'theme', theme);
        const layout = await page.locator('.composer').evaluate((composer) => {
          const box = composer.getBoundingClientRect();
          const controls = Array.from(
            composer.querySelectorAll<HTMLElement>('.composer-footer button, .image-picker label'),
          ).filter((control) => control.getClientRects().length);
          return {
            overflow: document.documentElement.scrollWidth > innerWidth,
            controls: controls.map((control) => {
              const rect = control.getBoundingClientRect();
              return {
                text: control.textContent,
                fits: rect.left >= box.left && rect.right <= box.right,
                height: rect.height,
                clipped: control.scrollWidth > control.clientWidth,
              };
            }),
          };
        });
        assert.equal(layout.overflow, false, JSON.stringify(layout));
        for (const control of layout.controls) {
          assert.equal(control.fits, true, JSON.stringify(control));
          if (width === 390) assert.ok(control.height >= 44, JSON.stringify(control));
        }
        for (const button of await page.locator('.send-controls button').all()) {
          assert.equal(
            await button.evaluate((element) => element.scrollWidth > element.clientWidth),
            false,
            'send action labels remain fully visible',
          );
        }
        await page.screenshot({
          path: resolve(artifacts, `composer-${state}-${width}-${language}-${theme}.png`),
        });
      }
    }
  }
  await choosePreference(page, 'language', 'zh-CN');
  await choosePreference(page, 'theme', 'dark');
  await page.setViewportSize(viewport);
}

export async function checkTyping(page: Page, scenario = '50 turns') {
  const input = page.locator('.composer textarea');
  await input.fill('');
  await input.focus();
  // Measure the browser input path, excluding automation transport latency.
  const timings = await page.evaluate(async () => {
    const input = document.querySelector<HTMLTextAreaElement>('.composer textarea')!;
    const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
    const times: number[] = [];
    for (const char of 'Typing performance test') {
      const start = performance.now();
      set.call(input, input.value + char);
      input.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      times.push(performance.now() - start);
    }
    return times.sort((a, b) => a - b);
  });
  assert.equal(await input.inputValue(), 'Typing performance test');
  const p95 = timings[Math.floor(timings.length * 0.95)];
  console.log(
    `PM typing (${scenario}): median=${timings[Math.floor(timings.length / 2)].toFixed(1)}ms ` +
      `p95=${p95.toFixed(1)}ms`,
  );
  assert.ok(p95 < 100, `PM input-to-frame p95 exceeded 100ms: ${p95.toFixed(1)}ms`);
  await input.fill('');
}

export async function checkComposer(page: Page, store: Store, projectId: string, png: Buffer) {
  const input = page.getByLabel('给协调者的消息', { exact: true });
  const send = page.getByRole('button', { name: '发送消息', exact: true });
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await input.fill('');
  await page.evaluate(() => navigator.clipboard.writeText('普通粘贴文本'));
  await input.focus();
  await page.keyboard.press('Control+V');
  assert.equal(await input.inputValue(), '普通粘贴文本');
  await page.evaluate(async (base64) => {
    const bytes = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
    await navigator.clipboard.write([
      new ClipboardItem({ 'image/png': new Blob([bytes], { type: 'image/png' }) }),
    ]);
  }, png.toString('base64'));
  await input.focus();
  await page.keyboard.press('Control+V');
  await page.locator('.image-drafts img').waitFor();
  const imageStrip = await page.locator('.image-drafts').boundingBox();
  assert.ok(imageStrip && imageStrip.height <= 56, 'pending images use one compact thumbnail row');
  await checkImagePreview(page);
  assert.equal(
    await input.inputValue(),
    '普通粘贴文本',
    'image paste preserves the existing draft',
  );
  await input.evaluate((element) => {
    element.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'Enter',
        ctrlKey: true,
        isComposing: true,
        bubbles: true,
      }),
    );
  });
  assert.equal(
    await page.locator('.image-drafts img').count(),
    1,
    'IME composition must not submit',
  );

  await page.route('**/api/projects/*/messages', (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    return route.fulfill({ status: 503, json: { error: 'Fixture upload failed' } });
  });
  await send.click();
  await page.getByText('Fixture upload failed', { exact: true }).waitFor();
  assert.equal(await input.inputValue(), '普通粘贴文本');
  assert.equal(await page.locator('.image-drafts img').count(), 1, 'failed upload keeps its image');
  await page.unroute('**/api/projects/*/messages');
  await send.click();
  await page.waitForFunction(() => !document.querySelector('.image-drafts img'));
  const saved = store
    .list('message')
    .find((message) => message.projectId === projectId && message.content === '普通粘贴文本');
  assert.equal(
    saved?.attachments?.length,
    1,
    'clipboard image follows the real multipart persistence path',
  );
  assert.equal(await input.inputValue(), '');

  // Unsupported pasted images show the same validation as file selection.
  await input.evaluate((element) => {
    const data = new DataTransfer();
    data.items.add(new File(['gif'], 'unsupported.gif', { type: 'image/gif' }));
    element.dispatchEvent(
      new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }),
    );
  });
  await page.getByText('仅支持 PNG、JPEG、WebP 图片', { exact: true }).waitFor();
  assert.equal(await page.locator('.image-drafts img').count(), 0);
}

export async function checkImagePreview(page: Page) {
  const originalViewport = page.viewportSize();
  const draft = await page.locator('.composer textarea').inputValue();
  const thumbnail = page.locator('.image-preview-trigger').first();
  const dialog = page.locator('.image-preview-dialog');
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: width === 390 ? 500 : 1000 });
    await thumbnail.click();
    await dialog.waitFor();
    await page.waitForFunction(() => {
      const image = document.querySelector<HTMLImageElement>('.image-preview-dialog > img');
      return image?.complete && image.naturalWidth > 0;
    });
    const box = await dialog.boundingBox();
    assert.ok(
      box &&
        box.x >= 0 &&
        box.y >= 0 &&
        box.x + box.width <= width &&
        box.y + box.height <= (width === 390 ? 500 : 1000),
      'image preview fits the viewport',
    );
    await page.screenshot({ path: `test-results/image-preview-${width}.png` });
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'detached' });
    assert.equal(
      await thumbnail.evaluate((element) => element === document.activeElement),
      true,
      'closing preview returns keyboard focus to the thumbnail',
    );
  }
  await thumbnail.click();
  await dialog.getByRole('button').click();
  await dialog.waitFor({ state: 'detached' });
  await thumbnail.click();
  await page.mouse.click(2, 2);
  await dialog.waitFor({ state: 'detached' });
  assert.equal(await page.locator('.composer textarea').inputValue(), draft);
  assert.equal(
    await page.locator('.image-drafts img').count(),
    1,
    'preview never removes the attachment',
  );
  if (originalViewport) await page.setViewportSize(originalViewport);
}

export async function checkPMModels(page: Page, store: Store, projectId: string) {
  const coordBefore = store.resolveExecutionProfile(projectId, {
    responsibility: 'coordination',
    requestedCapability: 'coordination',
  });
  const reviewBefore = store.resolveExecutionProfile(projectId, {
    responsibility: 'review',
    requestedCapability: 'review',
  });
  const backendBefore = store.resolveExecutionProfile(projectId, {
    responsibility: 'owner',
    requestedCapability: 'backend',
  });
  assert.equal(coordBefore.ok, true);
  const globalBefore = structuredClone(store.settings());
  const run = store.run('pm', projectId, 'pm');
  const runBefore = structuredClone(store.get('run', run.id));
  const trigger = page.getByRole('button', { name: '切换协调者模型和思考等级', exact: true });
  const menu = page.getByRole('menu', { name: '切换协调者模型和思考等级', exact: true });
  const composerBefore = await page.locator('.composer').boundingBox();
  await trigger.click();
  await menu.waitFor();
  const composerAfter = await page.locator('.composer').boundingBox();
  assert.equal(
    composerAfter?.height,
    composerBefore?.height,
    'model menu never expands the composer',
  );
  await menu.getByRole('menuitem').filter({ hasText: '模型' }).click();
  await menu.getByRole('menuitemradio', { name: 'gpt-5.6-luna', exact: true }).waitFor();
  await menu.getByRole('menuitemradio', { name: 'gpt-5.6-luna', exact: true }).click();
  await menu.waitFor({ state: 'hidden' });
  const afterModel = store.resolveExecutionProfile(projectId, {
    responsibility: 'coordination',
    requestedCapability: 'coordination',
  });
  assert.equal(afterModel.ok && afterModel.profile.model, 'gpt-5.6-luna');
  await page.getByLabel('给协调者的消息', { exact: true }).fill('Draft survives model switching');
  await trigger.click();
  await menu.getByRole('menuitem').filter({ hasText: '推理档位' }).click();
  await menu.getByRole('menuitemradio', { name: 'low', exact: true }).click();
  await menu.waitFor({ state: 'hidden' });
  const afterEffort = store.resolveExecutionProfile(projectId, {
    responsibility: 'coordination',
    requestedCapability: 'coordination',
  });
  assert.equal(afterEffort.ok && afterEffort.profile.effort, 'low');
  assert.equal(store.project(projectId).executionProfileMode, 'override');
  const reviewAfter = store.resolveExecutionProfile(projectId, {
    responsibility: 'review',
    requestedCapability: 'review',
  });
  const backendAfter = store.resolveExecutionProfile(projectId, {
    responsibility: 'owner',
    requestedCapability: 'backend',
  });
  assert.deepEqual(
    reviewAfter.ok ? reviewAfter.profile : undefined,
    reviewBefore.ok ? reviewBefore.profile : undefined,
  );
  assert.deepEqual(
    backendAfter.ok ? backendAfter.profile : undefined,
    backendBefore.ok ? backendBefore.profile : undefined,
  );
  assert.deepEqual(store.settings(), globalBefore);
  assert.deepEqual(
    store.get('run', run.id),
    runBefore,
    'active Run keeps its original configuration',
  );
  assert.equal(
    await page.getByLabel('给协调者的消息', { exact: true }).inputValue(),
    'Draft survives model switching',
  );
  await openPage(page, 'work');
  await openPage(page, 'conversation');
  assert.equal(
    await page.getByLabel('给协调者的消息', { exact: true }).inputValue(),
    'Draft survives model switching',
    'view switching preserves the draft',
  );
  await page.route('**/api/projects/*/runtime', (route) =>
    route.fulfill({ status: 503, json: { error: 'Fixture model save failed' } }),
  );
  await trigger.click();
  await menu.getByRole('menuitem').filter({ hasText: '推理档位' }).click();
  await menu.getByRole('menuitemradio', { name: 'max', exact: true }).click();
  await menu.getByText('Fixture model save failed', { exact: true }).waitFor();
  const unchanged = store.resolveExecutionProfile(projectId, {
    responsibility: 'coordination',
    requestedCapability: 'coordination',
  });
  assert.equal(unchanged.ok && unchanged.profile.effort, 'low');
  assert.equal(
    await menu
      .getByRole('menuitemradio', { name: 'low', exact: true })
      .getAttribute('aria-checked'),
    'true',
  );
  await page.unroute('**/api/projects/*/runtime');
  await page.keyboard.press('Escape');
  await menu.getByRole('menuitem').filter({ hasText: '模型' }).waitFor();
  await page.keyboard.press('Escape');
  await menu.waitFor({ state: 'hidden' });
  await trigger.focus();
  await page.keyboard.press('Enter');
  await menu.waitFor();
  await page.keyboard.press('ArrowDown');
  assert.equal(await menu.evaluate((element) => element.contains(document.activeElement)), true);
  await page.locator('.conversation').click({ position: { x: 5, y: 5 } });
  await menu.waitFor({ state: 'hidden' });
  store.finishRun(run.id, 'completed');
  await page.reload();
  await trigger.waitFor();
  assert.ok((await trigger.getAttribute('title'))?.includes('gpt-5.6-luna · low'));
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: width === 390 ? 500 : 1000 });
    await trigger.click();
    await menu.getByRole('menuitem').filter({ hasText: '推理档位' }).waitFor();
    const box = await menu.boundingBox();
    assert.ok(
      box &&
        box.x >= 0 &&
        box.y >= 0 &&
        box.x + box.width <= width &&
        box.y + box.height <= (width === 390 ? 500 : 1000),
      'popover stays within the viewport',
    );
    await page.screenshot({ path: `test-results/pm-model-menu-${width}.png` });
    await page.keyboard.press('Escape');
  }
}
