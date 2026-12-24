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
        candidateKey: `${repo.id}:issue:100`,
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
        candidateKey: `${repo.id}:ci:9:main:abc1234567890`,
        revision: '501:1:failure',
        title: 'Checks',
        body: 'Workflow: Checks (#9)\nBranch: main\nCommit: abc1234567890\nFailed jobs:\n- unit-tests (failure)',
        url: `https://github.com/${repo.github}/actions/runs/501`,
        sourceAt: observedAt,
        observedAt,
        selectorValues: ['Checks'],
        ageMinutes: 15,
        branch: 'main',
        head: 'abc1234567890',
        defaultBranchHeadSha: 'abc1234567890',
        workflowId: 9,
        runAttempt: 1,
        conclusion: 'failure',
        failedJobs: [
          {
            id: 5011,
            name: 'unit-tests',
            conclusion: 'failure',
            url: `https://github.com/${repo.github}/actions/runs/501/job/5011`,
          },
        ],
        pullRequests: [],
        selfGenerated: false,
        actor: { id: 7, login: 'human', kind: 'user' },
        evidence: {
          defaultBranch: 'main',
          defaultBranchHeadSha: 'abc1234567890',
          run: { id: 501, workflow_id: 9, head_branch: 'main', conclusion: 'failure' },
          failedJobs: [{ id: 5011, name: 'unit-tests', conclusion: 'failure' }],
        },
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

      // Add a CI rule in observe mode first (verifying auto option shows CI auto-repair active, NOT pending).
      await panel.getByRole('button', { name: '新增规则', exact: true }).click();
      const ciForm = panel.locator('> form');
      await ciForm.getByRole('combobox', { name: '候选来源', exact: true }).selectOption('ci');
      await ciForm.getByRole('combobox', { name: '模式', exact: true }).selectOption('auto');
      const ciFormText = await ciForm.innerText();
      assert.match(ciFormText, /自动（CI 自动修复已启用）/);
      assert.doesNotMatch(ciFormText, /待实现|执行待实现|pending/i);
      // Save as observe to verify zero-execution observation of CI candidate & failed jobs.
      await ciForm.getByRole('combobox', { name: '模式', exact: true }).selectOption('observe');
      await ciForm.getByLabel('规则名称', { exact: true }).fill('Default branch checks');
      await ciForm.getByLabel('工作流（完整名称）', { exact: true }).fill('Checks');
      await ciForm.getByLabel('允许处理范围', { exact: true }).fill('Repair default-branch checks');
      await ciForm.getByRole('button', { name: '保存新版本', exact: true }).click();
      await panel
        .locator('.maintenance-rule > summary')
        .filter({ hasText: 'Default branch checks' })
        .waitFor();
      await panel.getByRole('button', { name: '读取候选', exact: true }).click();
      const ciRecord = panel
        .locator('.maintenance-observation')
        .filter({ hasText: 'Checks' })
        .first();
      await ciRecord.waitFor();
      await ciRecord.locator('summary').click();
      await ciRecord.getByRole('heading', { name: 'CI 失败详情', exact: true }).waitFor();
      const ciRecordText = await ciRecord.innerText();
      assert.match(ciRecordText, /符合接纳条件/);
      assert.match(ciRecordText, /abc1234/);
      assert.match(ciRecordText, /unit-tests \(failure\)/);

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
      // Observe and off modes must create zero Tasks, Runs, or replies.
      assert.equal(store.list('task').filter((task) => task.projectId === project.id).length, 0);
      assert.equal(store.list('run').filter((run) => run.projectId === project.id).length, 0);
      assert.equal(
        store.list('maintenanceReply').filter((reply) => reply.projectId === project.id).length,
        0,
      );

      // Populated Auto Issue + Auto CI (both tracking-Issue and PR #116 no-Issue modes) at 1280 & 390 px, zh-CN & en!
      const autoProject = store.createProject(`Auto maintenance ${width}`, '');
      const autoRepo = store.createRepo({
        projectId: autoProject.id,
        name: 'Auto maintenance repo',
        path: `/synthetic/auto-maintenance-${width}`,
        github: `synthetic/auto-maintenance-${width}`,
        defaultBranch: 'main',
        authorized: true,
      });
      const noIssueQuote =
        `For ${autoRepo.github}, do not create Issues; deliver requested work through pull requests.`;
      const currentTeam = store.currentTeamInstructions(autoProject.id);
      store.saveTeamInstructions(
        autoProject.id,
        {
          ...currentTeam.sections,
          repository: `${currentTeam.sections.repository}\n${noIssueQuote}`.trim(),
        },
        { source: 'user', baseVersion: currentTeam.version },
      );

      const autoIssueCandidate: MaintenanceCandidate = {
        id: `candidate-auto-issue-${width}`,
        repoId: autoRepo.id,
        projectId: autoProject.id,
        kind: 'issue',
        nativeId: '201',
        candidateKey: `${autoRepo.id}:issue:201`,
        nodeId: `I_browser_auto_${width}_201`,
        databaseId: 201,
        revision: 'auto-issue-fixed',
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
      const autoCiTrackingCandidate: MaintenanceCandidate = {
        id: `candidate-auto-ci-track-${width}`,
        repoId: autoRepo.id,
        projectId: autoProject.id,
        kind: 'ci',
        nativeId: '601',
        candidateKey: `${autoRepo.id}:ci:19:main:abc1234567890`,
        revision: 'auto-ci-track-fixed',
        title: 'Checks',
        body: 'Workflow: Checks (#19)\nBranch: main\nCommit: abc1234567890\nRun: #601 (attempt 1) — failure\nFailed jobs:\n- unit-tests (failure)',
        url: `https://github.com/${autoRepo.github}/actions/runs/601`,
        sourceAt: observedAt,
        observedAt,
        selectorValues: ['Checks'],
        ageMinutes: 45,
        branch: 'main',
        head: 'abc1234567890',
        defaultBranchHeadSha: 'abc1234567890',
        workflowId: 19,
        runAttempt: 1,
        conclusion: 'failure',
        failedJobs: [
          {
            id: 6011,
            name: 'unit-tests',
            conclusion: 'failure',
            url: `https://github.com/${autoRepo.github}/actions/runs/601/job/6011`,
          },
        ],
        pullRequests: [],
        selfGenerated: false,
        actor: { id: 7, login: 'human', kind: 'user' },
        evidence: {
          defaultBranch: 'main',
          defaultBranchHeadSha: 'abc1234567890',
          run: { id: 601, workflow_id: 19, head_branch: 'main', conclusion: 'failure' },
          failedJobs: [{ id: 6011, name: 'unit-tests', conclusion: 'failure' }],
        },
      };
      const autoCiNoIssueCandidate: MaintenanceCandidate = {
        id: `candidate-auto-ci-noissue-${width}`,
        repoId: autoRepo.id,
        projectId: autoProject.id,
        kind: 'ci',
        nativeId: '602',
        candidateKey: `${autoRepo.id}:ci:20:main:abc1234567890`,
        revision: 'auto-ci-noissue-fixed',
        title: 'Lint',
        body: 'Workflow: Lint (#20)\nBranch: main\nCommit: abc1234567890\nRun: #602 (attempt 1) — failure\nFailed jobs:\n- eslint (failure)',
        url: `https://github.com/${autoRepo.github}/actions/runs/602`,
        sourceAt: observedAt,
        observedAt,
        selectorValues: ['Lint'],
        ageMinutes: 30,
        branch: 'main',
        head: 'abc1234567890',
        defaultBranchHeadSha: 'abc1234567890',
        workflowId: 20,
        runAttempt: 1,
        conclusion: 'failure',
        failedJobs: [
          {
            id: 6021,
            name: 'eslint',
            conclusion: 'failure',
            url: `https://github.com/${autoRepo.github}/actions/runs/602/job/6021`,
          },
        ],
        pullRequests: [],
        selfGenerated: false,
        actor: { id: 7, login: 'human', kind: 'user' },
        evidence: {
          defaultBranch: 'main',
          defaultBranchHeadSha: 'abc1234567890',
          run: { id: 602, workflow_id: 20, head_branch: 'main', conclusion: 'failure' },
          failedJobs: [{ id: 6021, name: 'eslint', conclusion: 'failure' }],
        },
      };

      const autoCiDevelopingCandidate: MaintenanceCandidate = {
        id: `candidate-auto-ci-dev-${width}`,
        repoId: autoRepo.id,
        projectId: autoProject.id,
        kind: 'ci',
        nativeId: '603',
        candidateKey: `${autoRepo.id}:ci:21:main:abc1234567890`,
        revision: 'auto-ci-dev-fixed',
        title: 'Build',
        body: 'Workflow: Build (#21)\nBranch: main\nCommit: abc1234567890\nRun: #603 (attempt 1) — failure',
        url: `https://github.com/${autoRepo.github}/actions/runs/603`,
        sourceAt: observedAt,
        observedAt,
        selectorValues: ['Build'],
        ageMinutes: 20,
        branch: 'main',
        head: 'abc1234567890',
        defaultBranchHeadSha: 'abc1234567890',
        workflowId: 21,
        runAttempt: 1,
        conclusion: 'failure',
        pullRequests: [],
        selfGenerated: false,
        actor: { id: 7, login: 'human', kind: 'user' },
        evidence: {
          defaultBranch: 'main',
          defaultBranchHeadSha: 'abc1234567890',
          run: { id: 603, workflow_id: 21, head_branch: 'main', conclusion: 'failure' },
          failedJobs: [],
        },
      };

      engine.github.readMaintenanceCandidates = async (_repo, kinds) => [
        ...(kinds.has('issue') ? [autoIssueCandidate] : []),
        ...(kinds.has('ci')
          ? [autoCiTrackingCandidate, autoCiNoIssueCandidate, autoCiDevelopingCandidate]
          : []),
      ];
      let replySeq = 9000;
      engine.github.deliverMaintenanceReply = async (reply, assertAllowed) => {
        assertAllowed();
        replySeq++;
        return {
          id: replySeq,
          body: reply.body,
          html_url: `https://github.com/${autoRepo.github}/${reply.targetKind === 'pr' ? 'pull' : 'issues'}/${reply.targetNumber}#issuecomment-${replySeq}`,
          user: { id: 7, login: 'human', type: 'User' },
        };
      };

      const autoIssueRule = engine.maintenance.save(autoRepo.id, {
        expectedVersion: 0,
        name: 'Documentation auto',
        mode: 'auto',
        kind: 'issue',
        selector: 'docs',
        minimumAgeMinutes: 0,
        scope: 'Only installation documentation',
      });
      const autoCiRule = engine.maintenance.save(autoRepo.id, {
        expectedVersion: 0,
        name: 'Checks CI auto',
        mode: 'auto',
        kind: 'ci',
        selector: 'Checks',
        minimumAgeMinutes: 0,
        scope: 'Repair failing unit tests',
      });
      const autoLintRule = engine.maintenance.save(autoRepo.id, {
        expectedVersion: 0,
        name: 'Lint CI auto',
        mode: 'auto',
        kind: 'ci',
        selector: 'Lint',
        minimumAgeMinutes: 0,
        scope: 'Repair lint formatting issues',
      });
      const autoBuildRule = engine.maintenance.save(autoRepo.id, {
        expectedVersion: 0,
        name: 'Build CI auto',
        mode: 'auto',
        kind: 'ci',
        selector: 'Build',
        minimumAgeMinutes: 0,
        scope: 'Repair build failure',
      });
      await engine.maintenance.refresh(autoRepo.id);
      const allObs = engine.maintenance.page(autoRepo.id).observations;
      const issueObs = allObs.find((o) => o.candidate.issue === 201)!;
      const ciTrackObs = allObs.find(
        (o) => o.candidate.title === 'Checks' && o.ruleId === autoCiRule.ruleId,
      )!;
      const ciNoIssueObs = allObs.find(
        (o) => o.candidate.title === 'Lint' && o.ruleId === autoLintRule.ruleId,
      )!;
      const ciDevObs = allObs.find(
        (o) => o.candidate.title === 'Build' && o.ruleId === autoBuildRule.ruleId,
      )!;
      assert.equal(issueObs.execution, 'queued');
      assert.equal(ciTrackObs.execution, 'queued');
      assert.equal(ciNoIssueObs.execution, 'queued');
      assert.equal(ciDevObs.execution, 'queued');

      // 1) Issue auto delivered + original-Issue reply
      const issueMsg = engine.maintenance.dispatchMessage(issueObs.id)!;
      const issueTask = store.createTask({
        projectId: autoProject.id,
        repoId: autoRepo.id,
        sourceMessageId: issueMsg.id,
        title: 'Auto fix installation docs',
        spec: 'Fix README install command typo within permitted maintenance scope.',
        acceptance: ['README install command updated'],
        dependencies: [],
        kind: 'backend',
        complexity: 'normal',
        priority: 0,
      });
      store.updateTask(issueTask.id, {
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
      engine.maintenance.outcome(store.task(issueTask.id), 'Delivered PR #88 and closed Issue #201.');
      await engine.maintenance.sendReply(
        engine.maintenance.detail(autoRepo.id, issueObs.id).replies[0].id,
      );

      // 2) CI auto tracking-Issue delivered + tracking-Issue reply
      const ciTrackMsg = engine.maintenance.dispatchMessage(ciTrackObs.id)!;
      const ciTrackTask = store.createTask({
        projectId: autoProject.id,
        repoId: autoRepo.id,
        sourceMessageId: ciTrackMsg.id,
        title: 'Auto fix default-branch Checks',
        spec: 'Fix unit-tests failure on main.',
        acceptance: ['unit-tests pass on main'],
        dependencies: [],
        kind: 'backend',
        complexity: 'normal',
        priority: 0,
      });
      store.updateTask(ciTrackTask.id, {
        stage: 'done',
        issue: 301,
        issueUrl: `https://github.com/${autoRepo.github}/issues/301`,
        pr: 91,
        prUrl: `https://github.com/${autoRepo.github}/pull/91`,
        completion: {
          source: 'host',
          completedAt: observedAt,
          head: '1234567abcdef',
          base: 'abc1234567890',
        },
        completionDeliveryPending: false,
      });
      engine.maintenance.outcome(
        store.task(ciTrackTask.id),
        'Delivered PR #91 and closed tracking Issue #301.',
      );
      await engine.maintenance.sendReply(
        engine.maintenance.detail(autoRepo.id, ciTrackObs.id).replies[0].id,
      );

      // 3) CI auto no-Issue mode delivered + PR reply
      const ciNoIssueMsg = engine.maintenance.dispatchMessage(ciNoIssueObs.id)!;
      const ciNoIssueTask = store.createTask({
        projectId: autoProject.id,
        repoId: autoRepo.id,
        sourceMessageId: ciNoIssueMsg.id,
        title: 'Auto fix default-branch Lint',
        spec: 'Fix eslint failure on main.',
        acceptance: ['eslint passes on main'],
        dependencies: [],
        kind: 'backend',
        complexity: 'normal',
        priority: 0,
        registrationDecision: {
          mode: 'none',
          basis: 'team',
          quote: noIssueQuote,
          section: 'repository',
        },
      });
      store.updateTask(ciNoIssueTask.id, {
        stage: 'done',
        pr: 92,
        prUrl: `https://github.com/${autoRepo.github}/pull/92`,
        completion: {
          source: 'host',
          completedAt: observedAt,
          head: '2345678abcdef',
          base: 'def5678901234',
        },
        completionDeliveryPending: false,
      });
      engine.maintenance.outcome(store.task(ciNoIssueTask.id), 'Delivered PR #92 (no-Issue mode).');
      await engine.maintenance.sendReply(
        engine.maintenance.detail(autoRepo.id, ciNoIssueObs.id).replies[0].id,
      );

      // 4) CI auto tracking-Issue still in developing (before PR exists) to verify separator formatting.
      const ciDevMsg = engine.maintenance.dispatchMessage(ciDevObs.id)!;
      const ciDevTask = store.createTask({
        projectId: autoProject.id,
        repoId: autoRepo.id,
        sourceMessageId: ciDevMsg.id,
        title: 'Auto fix default-branch Build',
        spec: 'Fix build failure on main.',
        acceptance: ['build passes'],
        dependencies: [],
        kind: 'backend',
        complexity: 'normal',
        priority: 0,
      });
      store.updateTask(ciDevTask.id, {
        stage: 'developing',
        issue: 302,
        issueUrl: `https://github.com/${autoRepo.github}/issues/302`,
      });

      // Verify zh-CN populated state for both Issue & CI rules/observations/replies.
      await page.goto(`${origin}/?maintenance-auto=${width}#/p/${autoProject.id}/sources`);
      await choosePreference(page, 'language', 'zh-CN');
      const autoPanel = page.getByRole('region', { name: '维护规则', exact: true });
      await autoPanel.locator('.maintenance-observation').first().waitFor();
      const autoPanelZhText = await autoPanel.innerText();
      assert.match(autoPanelZhText, /自动（Issue 自动维护已启用）/);
      assert.match(autoPanelZhText, /自动（CI 自动修复已启用）/);
      assert.doesNotMatch(autoPanelZhText, /待实现/);

      const issueObsRow = autoPanel.locator(`[data-observation-id="${issueObs.id}"]`);
      const ciTrackObsRow = autoPanel.locator(`[data-observation-id="${ciTrackObs.id}"]`);
      const ciNoIssueObsRow = autoPanel.locator(`[data-observation-id="${ciNoIssueObs.id}"]`);
      const ciDevObsRow = autoPanel.locator(`[data-observation-id="${ciDevObs.id}"]`);

      await issueObsRow.locator('summary').click();
      await issueObsRow.getByRole('heading', { name: '原 Issue 回复', exact: true }).waitFor();
      const issueZhText = await issueObsRow.innerText();
      assert.match(issueZhText, /Documentation auto · v1/);
      assert.match(issueZhText, new RegExp(autoIssueRule.id));
      assert.match(issueZhText, /原 Issue #201/);
      assert.match(issueZhText, /PR #88/);
      assert.match(issueZhText, /回复已送达/);

      await ciTrackObsRow.locator('summary').click();
      await ciTrackObsRow.getByRole('heading', { name: '交付结果回复', exact: true }).waitFor();
      const ciTrackZhText = await ciTrackObsRow.innerText();
      assert.match(ciTrackZhText, /Checks CI auto · v1/);
      assert.match(ciTrackZhText, new RegExp(autoCiRule.id));
      assert.match(ciTrackZhText, /abc1234/);
      assert.match(ciTrackZhText, /unit-tests \(failure\)/);
      assert.match(ciTrackZhText, /跟踪 Issue #301/);
      assert.match(ciTrackZhText, /PR #91/);
      assert.match(ciTrackZhText, /回复已送达/);

      await ciNoIssueObsRow.locator('summary').click();
      await ciNoIssueObsRow.getByRole('heading', { name: '交付结果回复', exact: true }).waitFor();
      const ciNoIssueZhText = await ciNoIssueObsRow.innerText();
      assert.match(ciNoIssueZhText, /Lint CI auto · v1/);
      assert.match(ciNoIssueZhText, /abc1234/);
      assert.match(ciNoIssueZhText, /无 Issue 模式（PR 交付）/);
      assert.match(ciNoIssueZhText, /交付 PR #92/);
      assert.match(ciNoIssueZhText, /回复已送达/);

      await ciDevObsRow.locator('summary').click();
      await ciDevObsRow.getByRole('heading', { name: '关联工作', exact: true }).waitFor();
      assert.match(await ciDevObsRow.innerText(), /跟踪 Issue #302\s+·\s+开发中/);

      assert(
        await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1),
      );
      await ciTrackObsRow.scrollIntoViewIfNeeded();
      await page.screenshot({
        path: resolve(artifacts, `maintenance-auto-sources-${width}.png`),
        fullPage: true,
      });

      // Switch to English (en) and assert ZERO Han leaks across the entire Maintenance panel!
      await choosePreference(page, 'language', 'en');
      const autoPanelEn = page.getByRole('region', { name: 'Maintenance rules', exact: true });
      await autoPanelEn.waitFor();
      const autoPanelEnText = await autoPanelEn.innerText();
      assert.equal(
        /[\u4e00-\u9fff]/.test(autoPanelEnText),
        false,
        `English maintenance panel leaked Han characters: ${autoPanelEnText.match(/[\u4e00-\u9fff].*/)?.[0]}`,
      );
      assert.match(autoPanelEnText, /Auto \(Issue maintenance active\)/);
      assert.match(autoPanelEnText, /Auto \(CI auto-repair active\)/);
      assert.match(autoPanelEnText, /CI failure details/);
      assert.match(autoPanelEnText, /Original-Issue reply/);
      assert.match(autoPanelEnText, /Original Issue #201/);
      assert.match(autoPanelEnText, /Delivery result reply/);
      assert.match(autoPanelEnText, /Tracking Issue #301/);
      assert.match(autoPanelEnText, /Tracking Issue #302\s+·\s+Developing/);
      assert.match(autoPanelEnText, /PR delivery \(no Issue\)/);
      assert.match(autoPanelEnText, /Delivery PR #92/);
      assert.match(autoPanelEnText, /Engineering complete/);
      assert(
        await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1),
      );
      await page.screenshot({
        path: resolve(artifacts, `maintenance-auto-sources-en-${width}.png`),
        fullPage: true,
      });

      // Navigate from CI observation directly to linked CI Task page in English and verify zero Han leaks!
      await autoPanelEn
        .locator(`[data-observation-id="${ciTrackObs.id}"]`)
        .getByRole('link', { name: 'Auto fix default-branch Checks', exact: true })
        .click();
      await page
        .getByRole('heading', { name: 'Auto fix default-branch Checks', exact: true })
        .waitFor();
      await page.getByText('Loading panel…').waitFor({ state: 'hidden' });
      const ciTaskEnText = await page.locator('main').innerText();
      assert.equal(
        /[\u4e00-\u9fff]/.test(ciTaskEnText),
        false,
        `English CI task view leaked Han characters: ${ciTaskEnText.match(/[\u4e00-\u9fff].*/)?.[0]}`,
      );
      assert.match(ciTaskEnText, /GitHub CI · Checks \(main@abc1234 · failure\)/);
      assert.match(ciTaskEnText, /Checks CI auto · v1/);
      assert.match(ciTaskEnText, new RegExp(autoCiRule.id));
      assert.match(ciTaskEnText, /Repair failing unit tests/);
      assert.match(ciTaskEnText, /unit-tests \(failure\)/);
      assert.match(ciTaskEnText, /Issue #301/);
      assert.match(ciTaskEnText, /PR #91/);
      assert(
        await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1),
      );
      await page.screenshot({
        path: resolve(artifacts, `maintenance-auto-ci-task-en-${width}.png`),
        fullPage: true,
      });

      // Switch back to zh-CN and verify linked Issue Task view as well.
      await choosePreference(page, 'language', 'zh-CN');
      await page.goto(`${origin}/?maintenance-auto-issue-task=${width}#/p/${autoProject.id}/work/${issueTask.id}`);
      await page.getByRole('heading', { name: 'Auto fix installation docs', exact: true }).waitFor();
      await page.getByText('正在加载面板…').waitFor({ state: 'hidden' });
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
