import { choosePreference, settingsPage } from './browser-preferences.ts';
import assert from 'node:assert/strict';
import type { Page } from 'playwright';
import type { Store } from '../src/server/store.ts';
import { resolve } from 'node:path';
import { createServer } from 'node:http';
import { clickInSidebar, closeDrawer, openPage, openSection, openTask } from './browser-pages.ts';

export async function checkProfiles(page: Page, store: Store, artifacts: string) {
  const checkRequests: string[] = [];
  const trackCheck = (request: import('playwright').Request) => {
    if (request.url().endsWith('/execution-profiles/check')) checkRequests.push(request.url());
  };
  page.on('request', trackCheck);

  const project = store.list('project')[0];
  const repo = store.list('repo')[0];
  store.saveExecutionProfiles([]);
  store.saveProjectExecutionProfiles(project.id, 'inherit');

  async function openProjectSettings() {
    await openPage(page, 'project');
    await page.locator('.project-page').getByRole('button', { name: '项目执行配置' }).click();
    await settingsPage(page.locator('.modal'), 'models');
  }

  await closeDrawer(page);
  await page.setViewportSize({ width: 1280, height: 900 });
  await clickInSidebar(page, '运行设置');
  const dialog = page.getByRole('dialog');
  await settingsPage(dialog, 'models');
  assert.equal(
    await dialog.getByRole('group', { name: '选择要配置的角色' }).count(),
    0,
    'fixed 6-role selector is removed',
  );

  const form = dialog.locator('.exec-profile-form');
  // 1. Add primary global Codex profile and run explicit preflight check without running a turn.
  await dialog.getByRole('button', { name: '新增执行配置', exact: true }).click();
  await form.getByLabel('配置名称', { exact: true }).fill('Primary Codex');
  await form.getByLabel('Agent 后端', { exact: true }).selectOption('codex');
  await form.getByLabel('服务商', { exact: true }).selectOption('codex');
  await form
    .getByLabel('模型', { exact: true })
    .locator('option[value="gpt-5.6-luna"]')
    .waitFor({ state: 'attached' });
  await form.getByLabel('模型', { exact: true }).selectOption('gpt-5.6-luna');
  await form.getByLabel('推理档位', { exact: true }).selectOption('max');
  assert.equal(checkRequests.length, 0, 'editing draft does not trigger connection checks');
  await form.getByRole('button', { name: '检查配置', exact: true }).click();
  await dialog.getByRole('status').filter({ hasText: '配置检查通过' }).waitFor();
  assert.equal(checkRequests.length, 1);
  await form.getByRole('button', { name: '保存执行配置', exact: true }).click();
  await dialog.getByRole('status').filter({ hasText: '执行配置已保存。' }).waitFor();
  assert.equal(store.settings().executionProfiles?.length, 1);
  assert.equal(store.settings().executionProfiles?.[0].model, 'gpt-5.6-luna');
  assert.equal(store.settings().executionProfiles?.[0].effort, 'max');

  // 2. Add a dedicated independent review profile (distinct model for model diversity).
  await dialog.getByRole('button', { name: '新增执行配置', exact: true }).click();
  await form.getByLabel('配置名称', { exact: true }).fill('Independent Review');
  await form.getByLabel('Agent 后端', { exact: true }).selectOption('codex');
  await form.getByLabel('服务商', { exact: true }).selectOption('codex');
  await form
    .getByLabel('模型', { exact: true })
    .locator('option[value="gpt-6-astra"]')
    .waitFor({ state: 'attached' });
  await form.getByLabel('模型', { exact: true }).selectOption('gpt-6-astra');
  await form.getByLabel('推理档位', { exact: true }).selectOption('medium');
  const capGroup = form.getByRole('group', { name: '适用能力', exact: true });
  for (const cap of ['协调与受理', '后端实现', '前端实现', '全栈实现', '调研核查']) {
    await capGroup.getByLabel(cap, { exact: true }).uncheck();
  }
  await form.getByRole('button', { name: '保存执行配置', exact: true }).click();
  await dialog.getByRole('status').filter({ hasText: '执行配置已保存。' }).waitFor();

  // 3. Add a dedicated OMP research profile for read-only temporary delegation.
  await dialog.getByRole('button', { name: '新增执行配置', exact: true }).click();
  await form.getByLabel('配置名称', { exact: true }).fill('Research Scout');
  await form.getByLabel('Agent 后端', { exact: true }).selectOption('omp');
  await form
    .getByLabel('模型', { exact: true })
    .locator(`option[value='${JSON.stringify(['fixture', 'browser-omp'])}']`)
    .waitFor({ state: 'attached' });
  await form
    .getByLabel('模型', { exact: true })
    .selectOption(JSON.stringify(['fixture', 'browser-omp']));
  await form.getByLabel('推理档位', { exact: true }).selectOption('low');
  for (const cap of ['协调与受理', '后端实现', '前端实现', '全栈实现', '独立评审']) {
    await capGroup.getByLabel(cap, { exact: true }).uncheck();
  }
  await form.getByRole('button', { name: '保存执行配置', exact: true }).click();
  await dialog.getByRole('status').filter({ hasText: '执行配置已保存。' }).waitFor();

  // 4. Edit an existing profile and verify persistence.
  await dialog.getByRole('button', { name: '编辑 Primary Codex', exact: true }).click();
  await form.getByLabel('推理档位', { exact: true }).selectOption('medium');
  await form.getByRole('button', { name: '保存执行配置', exact: true }).click();
  await dialog.getByRole('status').filter({ hasText: '执行配置已保存。' }).waitFor();
  assert.equal(
    store.settings().executionProfiles?.find((item) => item.name === 'Primary Codex')?.effort,
    'medium',
  );

  // 5. Add and delete a temporary profile to cover full CRUD lifecycle.
  await dialog.getByRole('button', { name: '新增执行配置', exact: true }).click();
  await form.getByLabel('配置名称', { exact: true }).fill('Temporary Profile');
  await form.getByLabel('Agent 后端', { exact: true }).selectOption('codex');
  await form.getByLabel('服务商', { exact: true }).selectOption('codex');
  await form
    .getByLabel('模型', { exact: true })
    .locator('option[value="gpt-6-astra"]')
    .waitFor({ state: 'attached' });
  await form.getByLabel('模型', { exact: true }).selectOption('gpt-6-astra');
  await form.getByLabel('推理档位', { exact: true }).selectOption('low');
  await form.getByRole('button', { name: '保存执行配置', exact: true }).click();
  await dialog.getByRole('status').filter({ hasText: '执行配置已保存。' }).waitFor();
  await dialog.getByRole('button', { name: '删除 Temporary Profile', exact: true }).click();
  await dialog.getByRole('status').filter({ hasText: '执行配置已删除。' }).waitFor();
  assert.equal(
    store.settings().executionProfiles?.some((item) => item.name === 'Temporary Profile'),
    false,
  );

  // Capture responsive Execution Profiles settings screenshots at 1280 px and 390 px.
  for (const [width, height] of [
    [1280, 900],
    [390, 844],
  ] as const) {
    await page.setViewportSize({ width, height });
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      true,
      `execution profiles page overflow at ${width}px`,
    );
    assert.equal(
      await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth),
      true,
      `execution profiles dialog overflow at ${width}px`,
    );
    await page.screenshot({ path: resolve(artifacts, `m2-profiles-settings-${width}.png`) });
  }
  await page.getByRole('button', { name: '关闭窗口' }).click();
  await closeDrawer(page);
  await page.setViewportSize({ width: 1280, height: 900 });

  // 6. Custom Codex provider + project inherit/override + custom model ID + check failure retaining draft.
  const upstream = createServer((_req, res) =>
    res.end(JSON.stringify({ data: [{ id: 'listed-model' }] })),
  );
  await new Promise<void>((done) => upstream.listen(0, '127.0.0.1', done));
  try {
    await clickInSidebar(page, '运行设置');
    await settingsPage(dialog, 'providers');
    const region = page.getByRole('region', { name: 'Provider 管理' });
    await region.getByRole('button', { name: '新增 Provider' }).click();
    await region.getByLabel('Provider 名称', { exact: true }).fill('Profile browser upstream');
    await region
      .getByLabel('Responses API base URL')
      .fill(`http://127.0.0.1:${(upstream.address() as any).port}/v1`);
    await region.getByLabel('API key', { exact: true }).fill('profile-browser-private');
    await region.getByRole('button', { name: '保存 Provider', exact: true }).click();
    await region.getByText('API key：已保存').waitFor();
    const providerId = await region.getByLabel('选择 Provider').inputValue();
    await page.getByRole('button', { name: '关闭窗口' }).click();

    await openProjectSettings();
    const scope = dialog.getByRole('group', { name: '项目执行配置来源', exact: true });
    assert.equal(
      await scope.getByRole('button', { name: '继承全局配置', exact: true }).getAttribute('aria-pressed'),
      'true',
    );
    assert.equal(
      await dialog.getByRole('button', { name: '编辑 Primary Codex', exact: true }).count(),
      0,
      'inherited global profiles are read-only until project override is enabled',
    );
    await scope.getByRole('button', { name: '项目独立覆盖', exact: true }).click();
    await scope
      .locator('[data-profile-scope="override"][aria-pressed="true"]')
      .waitFor();
    assert.equal(store.project(project.id).executionProfileMode, 'override');

    await dialog.getByRole('button', { name: '新增执行配置', exact: true }).click();
    await form.getByLabel('配置名称', { exact: true }).fill('Project Custom');
    await form.getByLabel('Agent 后端', { exact: true }).selectOption('codex');
    await form.getByLabel('服务商', { exact: true }).selectOption(providerId);
    await form
      .getByLabel('模型', { exact: true })
      .locator('option[value="listed-model"]')
      .waitFor({ state: 'attached' });
    await form.getByLabel('模型', { exact: true }).selectOption('listed-model');
    await form.getByLabel('推理档位', { exact: true }).fill('low');
    await form.getByRole('button', { name: '刷新模型列表' }).click();
    await form.getByLabel('自定义模型 ID', { exact: true }).check();
    await form.getByLabel('模型', { exact: true }).fill('manual-model');
    await form.getByRole('button', { name: '保存执行配置', exact: true }).click();
    await dialog.getByRole('status').filter({ hasText: '执行配置已保存。' }).waitFor();
    const customProfile = store
      .project(project.id)
      .executionProfiles?.find((item) => item.name === 'Project Custom');
    assert.ok(customProfile);
    assert.equal(customProfile.model, 'manual-model');
    assert.equal(customProfile.providerId, providerId);
    assert.equal(
      store.settings().executionProfiles?.some((item) => item.model === 'manual-model'),
      false,
      'project override never mutates global execution profiles',
    );

    await dialog.getByRole('button', { name: '编辑 Project Custom', exact: true }).click();
    await form.getByLabel('推理档位', { exact: true }).fill('unknown');
    await form.getByRole('button', { name: '检查配置', exact: true }).click();
    await dialog.getByRole('alert').filter({ hasText: '实际推理档位' }).waitFor();
    assert.equal(await form.getByLabel('推理档位', { exact: true }).inputValue(), 'unknown');
    assert.equal(
      store.project(project.id).executionProfiles?.find((item) => item.id === customProfile.id)
        ?.effort,
      'low',
      'failed check leaves persisted profile intact',
    );
    await form.getByRole('button', { name: '取消', exact: true }).click();
    await page.getByRole('button', { name: '关闭窗口' }).click();

    const run = store.run('pm', project.id, 'pm', undefined, {
      preferredProfileId: customProfile.id,
    });
    store.finishRun(run.id, 'completed');
    await page.reload();
    await openPage(page, 'project');
    await openSection(page, 'project.tab.runs');
    await page
      .getByRole('region', { name: '运行日志', exact: true })
      .getByText(/Profile browser upstream.*manual-model/)
      .waitFor();

    // 7. Verify actual execution profile display, selection rationale, and temporary delegation results at 1280 px & 390 px.
    const researchProfile = store
      .project(project.id)
      .executionProfiles!.find((item) => item.name === 'Research Scout')!;
    const reviewProfile = store
      .project(project.id)
      .executionProfiles!.find((item) => item.name === 'Independent Review')!;
    const sourceMessage = store.addMessage(
      project.id,
      'user',
      '验证动态执行配置与临时协作展示',
      'implement',
    );
    const collabTask = store.createTask({
      projectId: project.id,
      repoId: repo.id,
      sourceMessageId: sourceMessage.id,
      title: '动态执行配置与临时协作验证',
      spec: '验证工作详情中的实际执行配置、选择依据与临时协作结果展示。',
      acceptance: ['展示负责人实际执行配置与依据', '展示临时协作执行配置与结果'],
      dependencies: [],
      kind: 'backend',
      complexity: 'normal',
      priority: 0,
    });
    const ownerRun = store.run('dev', project.id, 'backend', collabTask);
    store.updateTask(collabTask.id, {
      stage: 'reviewing',
      worktree: '/fixture/worktree-m2',
      head: 'm2-head-sha',
      base: 'm2-base-sha',
    });
    store.bindRunThread(ownerRun, 'browser-m2-owner-thread');
    store.finishRun(ownerRun.id, 'completed');

    const collabRun = store.run('dev', project.id, 'backend', collabTask, {
      purpose: 'collaboration',
      responsibility: 'collaborator',
      requestedCapability: 'research',
      preferredProfileId: researchProfile.id,
    });
    store.finishRun(collabRun.id, 'completed');

    const nowIso = new Date().toISOString();
    store.put('collaboration', 'browser-m2-collab', {
      id: 'browser-m2-collab',
      taskId: collabTask.id,
      projectId: project.id,
      ownerRunId: ownerRun.id,
      requestKey: 'browser-research-1',
      objective: '核查历史任务在配置修改后的绑定连续性',
      profile: 'backend',
      capability: 'research',
      preferredProfileId: researchProfile.id,
      executionProfile: collabRun.executionProfile,
      mode: 'read',
      status: 'completed',
      runId: collabRun.id,
      result:
        '已核查：修改或删除执行配置仅影响后续新绑定，已有工作保留原会话、后端、服务商、模型与推理档位。',
      createdAt: nowIso,
      updatedAt: nowIso,
    });

    const reviewRun = store.run('review', project.id, 'review', collabTask, {
      reviewAxis: 'primary',
      preferredProfileId: reviewProfile.id,
      revision: { head: 'm2-head-sha', base: 'm2-base-sha' },
    });
    store.finishRun(reviewRun.id, 'completed');
    store.updateTask(collabTask.id, {
      reviews: [
        {
          axis: 'spec',
          approved: true,
          head: 'm2-head-sha',
          base: 'm2-base-sha',
          summary: '动态选择、会话连续性与隔离评审均满足要求。',
          findings: [],
          executionProfile: reviewRun.executionProfile,
        },
      ],
    });

    await openPage(page, 'work');
    await openTask(page, '动态执行配置与临时协作验证');
    const taskPage = page.locator('.task-page');
    const facts = taskPage.locator('.task-focus-facts');
    await facts.getByText('工作负责', { exact: true }).waitFor();
    await facts.getByText(/Primary Codex — codex · gpt-5\.6-luna · medium/).waitFor();
    await facts.locator('.fact-rationale').getByText(/Primary Codex/).waitFor();

    const collaboration = taskPage.getByRole('region', { name: '协作与后续反馈', exact: true });
    await collaboration.getByText('核查历史任务在配置修改后的绑定连续性', { exact: true }).waitFor();
    await collaboration.getByText(/临时协作/).first().waitFor();
    await collaboration.getByText(/只读调研/).first().waitFor();
    await collaboration.getByText(/执行配置:\s*Research Scout/).first().waitFor();
    await collaboration.locator('.contribution-rationale').getByText(/Research Scout/).waitFor();
    await collaboration.locator('details > summary').first().click();
    await collaboration
      .getByText(/修改或删除执行配置仅影响后续新绑定/)
      .waitFor();

    // Check process tab shows recorded execution profiles and rationales.
    await openSection(page, 'task.tab.process');
    await taskPage.getByText(/Primary Codex/).first().waitFor();
    await taskPage.getByText(/Research Scout/).first().waitFor();
    await openSection(page, 'task.tab.overview');
    if (!(await collaboration.locator('details').first().evaluate((el) => el.hasAttribute('open')))) {
      await collaboration.locator('details > summary').first().click();
      await collaboration.getByText(/修改或删除执行配置仅影响后续新绑定/).waitFor();
    }

    for (const [width, height] of [
      [1280, 900],
      [390, 844],
    ] as const) {
      await page.setViewportSize({ width, height });
      await taskPage.evaluate((el) => {
        for (let node: Element | null = el; node; node = node.parentElement) {
          if (node.scrollTop > 0) node.scrollTop = 0;
        }
        window.scrollTo(0, 0);
      });
      await facts.evaluate((el) => el.scrollIntoView({ block: 'nearest' }));
      assert.equal(
        await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
        true,
        `work detail page overflow at ${width}px`,
      );
      assert.equal(
        await taskPage.evaluate((el) => el.scrollWidth <= el.clientWidth),
        true,
        `task-page container overflow at ${width}px`,
      );
      await page.screenshot({
        path: resolve(artifacts, `m2-work-summary-${width}.png`),
      });
      await collaboration.evaluate((el) => el.scrollIntoView({ block: 'start' }));
      await page.screenshot({
        path: resolve(artifacts, `m2-work-delegation-${width}.png`),
      });
    }

    // Verify English Task summary + delegation metadata & rationales contain zero Han characters.
    await page.setViewportSize({ width: 1280, height: 900 });
    await choosePreference(page, 'language', 'en');
    await facts.getByText('Work owner', { exact: true }).waitFor();
    const enFactsText = await facts.innerText();
    assert.equal(
      /\p{Script=Han}/u.test(enFactsText),
      false,
      `English task facts leaked Han: ${enFactsText}`,
    );
    const enCollab = taskPage.getByRole('region', {
      name: 'Contributions and follow-ups',
      exact: true,
    });
    await enCollab.locator('.contribution-rationale').waitFor();
    const enCollabMeta = await enCollab
      .locator('.contribution-row .muted')
      .evaluateAll((els) => els.map((el) => el.textContent ?? '').join('\n'));
    assert.equal(
      /\p{Script=Han}/u.test(enCollabMeta),
      false,
      `English collaboration metadata/rationale leaked Han: ${enCollabMeta}`,
    );
    assert.match(enCollabMeta, /Temporary collaborator/);
    assert.match(enCollabMeta, /Execution profile: Research Scout/);
    await choosePreference(page, 'language', 'zh-CN');
    await page.setViewportSize({ width: 1440, height: 1000 });
  } finally {
    page.off('request', trackCheck);
    upstream.closeAllConnections();
    await new Promise<void>((done) => upstream.close(() => done()));
  }
}
