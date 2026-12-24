import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import type { Page } from 'playwright';
import type { Store } from '../src/server/store.ts';
import type { Engine } from '../src/server/engine.ts';
import type { MaintenanceCandidate } from '../src/shared/maintenance.ts';
import { choosePreference } from './browser-preferences.ts';

/** Runs inside the existing isolated browser fixture; no platform or model calls. */
export async function checkMaintenanceRules(
  page: Page,
  store: Store,
  engine: Engine,
  artifacts: string,
) {
  const originalRead = engine.github.readMaintenanceCandidates;
  const originalReply = engine.github.deliverMaintenanceReply;
  const origin = new URL(page.url()).origin;
  try {
    for (const width of [1280, 390]) {
      const project = store.createProject(`Maintenance ${width}`, '');
      const repo = store.createRepo({
        projectId: project.id,
        name: 'Maintenance fixture',
        path: `/synthetic/maintenance-${width}`,
        github: `synthetic/maintenance-${width}`,
        defaultBranch: 'main',
        authorized: true,
      });
      const observedAt = new Date().toISOString();
      const issueCandidate: MaintenanceCandidate = {
        id: `candidate-issue-${width}`,
        repoId: repo.id,
        projectId: project.id,
        kind: 'issue',
        nativeId: '100',
        candidateKey: 'issue:100',
        nodeId: `I_browser_${width}_100`,
        databaseId: 100,
        revision: 'fixed',
        title: 'Documentation correction',
        body: 'Correct the installation command.',
        url: `https://github.com/${repo.github}/issues/100`,
        sourceAt: observedAt,
        observedAt,
        selectorValues: ['docs'],
        ageMinutes: 120,
        issue: 100,
        pullRequests: [],
        selfGenerated: false,
        actor: { id: 7, login: 'human', kind: 'user' },
        evidence: { number: 100, body: 'Correct the installation command.', labels: ['docs'] },
      };
      const ciCandidate: MaintenanceCandidate = {
        id: `candidate-ci-${width}`,
        repoId: repo.id,
        projectId: project.id,
        kind: 'ci',
        nativeId: '501',
        candidateKey: 'ci:9:main:abc1234',
        revision: '501:1:failure',
        title: 'Checks',
        body: 'Default-branch Checks failed at abc1234',
        url: `https://github.com/${repo.github}/actions/runs/501`,
        sourceAt: observedAt,
        observedAt,
        selectorValues: ['Checks'],
        ageMinutes: 15,
        branch: 'main',
        head: 'abc1234567890',
        workflowId: 9,
        runAttempt: 1,
        conclusion: 'failure',
        pullRequests: [],
        selfGenerated: false,
        actor: { id: 7, login: 'human', kind: 'user' },
        evidence: { id: 501, workflow_id: 9, head_branch: 'main', conclusion: 'failure' },
      };
      engine.github.readMaintenanceCandidates = async (_repo, kinds) => [
        ...(kinds.has('issue') ? [issueCandidate] : []),
        ...(kinds.has('ci') ? [ciCandidate] : []),
      ];
      await page.setViewportSize({ width, height: 900 });
      // Reload the snapshot after creating each isolated project; a hash-only navigation
      // can resolve against the preceding fixture's still-loaded project list.
      await page.goto(`${origin}/?maintenance-fixture=${width}#/p/${project.id}/sources`);
      await choosePreference(page, 'language', 'zh-CN');
      const panel = page.getByRole('region', { name: '维护规则', exact: true });
      await panel.getByText('新增观察规则以读取候选。', { exact: true }).waitFor();
      await panel.scrollIntoViewIfNeeded();
      await page.screenshot({ path: resolve(artifacts, `maintenance-empty-${width}.png`) });
      await panel.getByRole('button', { name: '新增规则', exact: true }).click();
      const form = panel.locator('form');
      // The wrapping label's text includes options; use the select's accessible name.
      const mode = panel.getByRole('combobox', { name: '模式', exact: true });
      assert.equal(await mode.inputValue(), 'observe');
      await form.getByLabel('规则名称', { exact: true }).fill('Documentation rule');
      await form.getByLabel('Issue 标签（完整名称）', { exact: true }).fill('docs');
      await form
        .getByLabel('允许处理范围', { exact: true })
        .fill('Only installation documentation');
      await form.getByRole('button', { name: '保存新版本', exact: true }).click();
      await panel.locator('.maintenance-rule').waitFor();
      await panel.getByRole('button', { name: '读取候选', exact: true }).click();
      const record = panel.locator('.maintenance-observation').first();
      await record.locator('summary').click();
      await record.getByRole('heading', { name: '来源证据', exact: true }).waitFor();
      assert.match(await record.innerText(), /符合接纳条件/);
      assert.match(await record.innerText(), /Only installation documentation/);
      assert.match(await record.innerText(), /仅记录 · 未执行/);
      await record.scrollIntoViewIfNeeded();
      await page.screenshot({
        path: resolve(artifacts, `maintenance-detail-${width}.png`),
        fullPage: true,
      });
      assert(
        await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1),
      );
      await panel.locator('.maintenance-rule > summary').first().click();
      await mode.selectOption('auto');
      await panel.locator('form').getByRole('button', { name: '保存新版本', exact: true }).click();
      await panel.getByText('历史规则版本', { exact: false }).waitFor();
      assert.equal(engine.maintenance.rules(repo.id)[0].mode, 'auto');
      await panel.locator('.maintenance-rule > summary').first().click();
      await panel.getByText('历史版本', { exact: true }).click();
      await panel
        .locator('.maintenance-rule details')
        .getByRole('heading')
        .filter({ hasText: 'v1' })
        .waitFor();
      // Issue auto rules truthfully show active automatic execution.
      assert.match(await panel.innerText(), /自动（Issue 自动维护已启用）/);
      await mode.selectOption('off');
      await panel.locator('form').getByRole('button', { name: '保存新版本', exact: true }).click();
      await panel.locator('.maintenance-rule > summary').filter({ hasText: 'v3' }).waitFor();

      // Add a CI rule in auto mode and verify it remains truthfully observation-only (pending #109).
      await panel.getByRole('button', { name: '新增规则', exact: true }).click();
      const ciForm = panel.locator('> form');
      await ciForm.getByRole('combobox', { name: '候选来源', exact: true }).selectOption('ci');
      await ciForm.getByRole('combobox', { name: '模式', exact: true }).selectOption('auto');
      await ciForm.getByLabel('规则名称', { exact: true }).fill('Default branch checks');
      await ciForm.getByLabel('工作流（完整名称）', { exact: true }).fill('Checks');
      await ciForm.getByLabel('允许处理范围', { exact: true }).fill('Repair default-branch checks');
      await ciForm.getByRole('button', { name: '保存新版本', exact: true }).click();
      await panel
        .locator('.maintenance-rule > summary')
        .filter({ hasText: 'Default branch checks' })
        .waitFor();
      assert.match(await panel.innerText(), /自动（CI 当前仅观察，执行待实现）/);
      await panel.getByRole('button', { name: '读取候选', exact: true }).click();
      const ciRecord = panel
        .locator('.maintenance-observation')
        .filter({ hasText: 'Checks' })
        .first();
      await ciRecord.waitFor();
      assert.match(await ciRecord.innerText(), /符合接纳条件/);

      // Turn the CI rule off as well and verify refresh disables when all rules are off.
      const ciRuleDetails = panel
        .locator('.maintenance-rule')
        .filter({ hasText: 'Default branch checks' })
        .first();
      await ciRuleDetails.locator('> summary').click();
      await ciRuleDetails.getByRole('combobox', { name: '模式', exact: true }).selectOption('off');
      await ciRuleDetails.getByRole('button', { name: '保存新版本', exact: true }).click();
      await ciRuleDetails.locator('> summary').filter({ hasText: 'v2' }).waitFor();
      assert.equal(
        await panel.getByRole('button', { name: '读取候选', exact: true }).isDisabled(),
        true,
      );
      // Observe, CI-auto-pending, and off modes must create zero Tasks, Runs, or replies.
      assert.equal(store.list('task').filter((task) => task.projectId === project.id).length, 0);
      assert.equal(store.list('run').filter((run) => run.projectId === project.id).length, 0);
      assert.equal(
        store.list('maintenanceReply').filter((reply) => reply.projectId === project.id).length,
        0,
      );

      // Auto Issue maintenance traceability: rule -> observation -> authorization -> linked work -> reply -> Task view.
      const autoProject = store.createProject(`Auto maintenance ${width}`, '');
      const autoRepo = store.createRepo({
        projectId: autoProject.id,
        name: 'Auto maintenance repo',
        path: `/synthetic/auto-maintenance-${width}`,
        github: `synthetic/auto-maintenance-${width}`,
        defaultBranch: 'main',
        authorized: true,
      });
      const autoCandidate: MaintenanceCandidate = {
        id: `candidate-auto-${width}`,
        repoId: autoRepo.id,
        projectId: autoProject.id,
        kind: 'issue',
        nativeId: '201',
        candidateKey: 'issue:201',
        nodeId: `I_browser_auto_${width}_201`,
        databaseId: 201,
        revision: 'auto-fixed',
        title: 'Fix install command typo',
        body: 'The README install step uses an outdated flag.',
        url: `https://github.com/${autoRepo.github}/issues/201`,
        sourceAt: observedAt,
        observedAt,
        selectorValues: ['docs'],
        ageMinutes: 90,
        issue: 201,
        pullRequests: [],
        selfGenerated: false,
        actor: { id: 7, login: 'human', kind: 'user' },
        evidence: {
          number: 201,
          body: 'The README install step uses an outdated flag.',
          labels: ['docs'],
        },
      };
      engine.github.readMaintenanceCandidates = async () => [autoCandidate];
      engine.github.deliverMaintenanceReply = async (reply, assertAllowed) => {
        assertAllowed();
        return {
          id: 9001,
          body: reply.body,
          html_url: `https://github.com/${autoRepo.github}/issues/${reply.targetNumber}#issuecomment-9001`,
          user: { id: 7, login: 'human', type: 'User' },
        };
      };
      const autoRule = engine.maintenance.save(autoRepo.id, {
        expectedVersion: 0,
        name: 'Documentation auto',
        mode: 'auto',
        kind: 'issue',
        selector: 'docs',
        minimumAgeMinutes: 0,
        scope: 'Only installation documentation',
      });
      await engine.maintenance.refresh(autoRepo.id);
      const autoObs = engine.maintenance.page(autoRepo.id).observations[0];
      assert.equal(autoObs.execution, 'queued');
      const dispatched = engine.maintenance.dispatchMessage(autoObs.id)!;
      const autoTask = store.createTask({
        projectId: autoProject.id,
        repoId: autoRepo.id,
        sourceMessageId: dispatched.id,
        title: 'Auto fix installation docs',
        spec: 'Fix README install command typo within permitted maintenance scope.',
        acceptance: ['README install command updated'],
        dependencies: [],
        kind: 'backend',
        complexity: 'normal',
        priority: 0,
      });
      store.updateTask(autoTask.id, {
        stage: 'done',
        pr: 88,
        prUrl: `https://github.com/${autoRepo.github}/pull/88`,
        completion: {
          source: 'host',
          completedAt: observedAt,
          head: 'abcdef1234567',
          base: '0123456789abc',
        },
        completionDeliveryPending: false,
      });
      engine.maintenance.outcome(
        store.task(autoTask.id),
        '已按维护规则合并修复 PR #88 并关闭原 Issue。',
      );
      const queuedReply = engine.maintenance.detail(autoRepo.id, autoObs.id).replies[0];
      assert.ok(queuedReply);
      await engine.maintenance.sendReply(queuedReply.id);

      await page.goto(`${origin}/?maintenance-auto=${width}#/p/${autoProject.id}/sources`);
      await choosePreference(page, 'language', 'zh-CN');
      const autoPanel = page.getByRole('region', { name: '维护规则', exact: true });
      const autoObsRow = autoPanel.locator('.maintenance-observation').first();
      await autoObsRow.waitFor();
      assert.match(await autoPanel.innerText(), /自动（Issue 自动维护已启用）/);
      assert.match(await autoObsRow.innerText(), /Issue #201/);
      assert.match(await autoObsRow.innerText(), /已创建自动维护工作/);
      assert.match(await autoObsRow.innerText(), /回复已送达/);
      await autoObsRow.locator('summary').click();
      await autoObsRow.getByRole('heading', { name: '授权依据', exact: true }).waitFor();
      const autoDetailText = await autoObsRow.innerText();
      assert.match(autoDetailText, /Documentation auto · v1/);
      assert.match(autoDetailText, new RegExp(autoRule.id));
      assert.match(autoDetailText, /Only installation documentation/);
      assert.match(autoDetailText, /Auto fix installation docs/);
      assert.match(autoDetailText, /PR #88/);
      assert.match(autoDetailText, /回复已送达/);
      assert.match(autoDetailText, /查看原文/);
      assert(
        await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1),
      );
      await autoObsRow
        .getByRole('heading', { name: '原 Issue 回复', exact: true })
        .scrollIntoViewIfNeeded();
      await page.screenshot({
        path: resolve(artifacts, `maintenance-auto-sources-${width}.png`),
        fullPage: true,
      });

      // Navigate from the maintenance observation directly to the linked Task page.
      await autoObsRow.getByRole('link', { name: 'Auto fix installation docs', exact: true }).click();
      await page.getByRole('heading', { name: 'Auto fix installation docs', exact: true }).waitFor();
      await page.getByText('正在加载面板...').waitFor({ state: 'hidden' });
      const taskPageText = await page.locator('main').innerText();
      assert.match(taskPageText, /GitHub Issue #201/);
      assert.match(taskPageText, /Documentation auto · v1/);
      assert.match(taskPageText, /Only installation documentation/);
      assert.match(taskPageText, /PR #88/);
      assert(
        await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1),
      );
      await page.screenshot({
        path: resolve(artifacts, `maintenance-auto-task-${width}.png`),
        fullPage: true,
      });
    }
  } finally {
    engine.github.readMaintenanceCandidates = originalRead;
    engine.github.deliverMaintenanceReply = originalReply;
  }
}
