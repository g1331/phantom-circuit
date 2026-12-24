import { choosePreference, settingsPage } from './browser-preferences.ts';
import assert from 'node:assert/strict';
import type { Browser } from 'playwright';
import { acquireBrowser, serveDist } from './browser-fixture-server.ts';
import { resolve } from 'node:path';
import { mkdir } from 'node:fs/promises';
import { Store } from '../src/server/store.ts';
import { openPage, openSection, openTask, backToWork } from './browser-pages.ts';
import type { PriceCard, Snapshot } from '../src/shared/types.ts';

export async function checkRuntimeUI(sharedBrowser?: Browser) {
  const store = new Store(':memory:');
  const project = store.createProject('Runtime fixture', 'User-authored 原文');
  const repo = store.createRepo({
    projectId: project.id,
    name: 'runtime-repo',
    path: '/fixture',
    github: 'fixture/runtime',
    authorized: true,
    defaultBranch: 'main',
  });
  const message = store.addMessage(project.id, 'user', 'Implement fixture', 'implement');
  const task = store.createTask({
    projectId: project.id,
    repoId: repo.id,
    sourceMessageId: message.id,
    title: 'Runtime task',
    spec: 'Original spec',
    acceptance: ['Observable outcome'],
    dependencies: [],
    kind: 'frontend',
    complexity: 'normal',
    priority: 0,
  });
  const historical = store.run('dev', project.id, 'frontend', task);
  store.finishRun(historical.id, 'completed', undefined, {
    usage: { inputTokens: 1200, outputTokens: 80 },
    durationMs: 50_000,
  });
  const snapshot: Snapshot = store.snapshot();
  snapshot.runs[0].usage = { ...snapshot.runs[0].usage, contextWindow: 128000 };
  snapshot.runs[0].priceSnapshot = {
    currency: 'USD',
    inputPerMillion: '0.0000001025',
    version: 'fixture-price-v1',
    source: 'custom-fixture',
    capturedAt: historical.startedAt,
  };
  const current = snapshot.projects[0];
  const originalRun = JSON.stringify(snapshot.runs[0]);
  snapshot.incidents = [
    {
      id: 'incident',
      projectId: project.id,
      taskId: task.id,
      phase: 'verification',
      status: 'open',
      message: 'Build needs assessment',
      descriptor: { code: 'service_unavailable' },
      evidence: 'Original tool evidence',
      createdAt: historical.startedAt,
      updatedAt: historical.startedAt,
    },
  ];
  snapshot.clarifications = [
    {
      id: 'clarification',
      projectId: project.id,
      sourceMessageId: message.id,
      sourceIntent: 'implement',
      status: 'open',
      questions: [
        {
          id: 'q1',
          question: 'Which audience?',
          recommendation: 'Teams',
          options: [
            { value: 'teams', label: 'Teams' },
            { value: 'solo', label: 'Individuals' },
          ],
        },
        { id: 'q2', question: 'What should remain unchanged?' },
      ],
      createdAt: historical.startedAt,
      updatedAt: historical.startedAt,
    },
  ];
  snapshot.recoveryItems = ['recovery-one', 'recovery-two'].map((id) => ({
    id,
    projectId: project.id,
    taskId: task.id,
    oldRunId: historical.id,
    runId: historical.id,
    status: 'recoverable',
    policy: 'manual',
    reason: 'Interrupted fixture',
    reasonDescriptor: id === 'recovery-one' ? { code: 'conflict' } : { code: 'unknown-legacy' },
    createdAt: historical.startedAt,
    updatedAt: historical.startedAt,
  }));
  const provider = {
    id: 'custom-fixture',
    kind: 'custom' as const,
    name: 'Custom fixture',
    baseUrl: 'https://example.test/v1',
    hasKey: true,
    prices: {
      'existing-token-rate': { currency: 'USD', inputPerToken: '0.000000000123' },
    } as Record<string, PriceCard>,
  };
  snapshot.providers.push(provider);
  const server = await serveDist();
  const { browser, release } = await acquireBrowser(sharedBrowser);
  const context = await browser.newContext({
    viewport: { width: 1366, height: 768 },
    locale: 'en-US',
    reducedMotion: 'reduce',
  });
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  page.setDefaultNavigationTimeout(30000);
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  let allowanceFails = false;
  const deliveries: string[] = [];
  const imageDeliveries: boolean[] = [];
  const models = [
    { id: 'omp-fixture', provider: 'fixture', reasoningEfforts: ['low', 'high'] },
    { id: 'omp-alt', provider: 'fixture', reasoningEfforts: ['low', 'high'] },
  ];
  await page.route('**/api/**', async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname.replace('/api', '');
    const contentType = request.headers()['content-type'] ?? '';
    const multipart = contentType.startsWith('multipart/form-data;');
    const rawBody = multipart ? (request.postDataBuffer()?.toString('utf8') ?? '') : '';
    const formField = (name: string) =>
      new RegExp(`Content-Disposition: form-data; name="${name}"\\r\\n\\r\\n([^\\r]*)`).exec(
        rawBody,
      )?.[1];
    const body =
      request.method() === 'GET'
        ? undefined
        : multipart
          ? {
              content: formField('content'),
              intent: formField('intent'),
              deliveryMode: formField('deliveryMode'),
            }
          : request.postDataJSON();
    let result: unknown = {};
    if (path === '/session') result = { csrf: 'fixture' };
    else if (path === '/state') result = { ...snapshot, messages: [], activities: [] };
    else if (path.endsWith('/workflow'))
      result = { sources: [], admissionPaused: false, inputs: [] };
    else if (path.endsWith('/messages') && request.method() === 'GET') {
      for (const message of snapshot.messages) store.put('message', message.id, message);
      for (const activity of snapshot.activities) store.put('activity', activity.id, activity);
      const query = new URL(request.url()).searchParams;
      const before = query.get('before');
      const after = query.get('after');
      const ids = query.get('ids');
      result = store.conversationPage(
        path.split('/')[2],
        ids ? { ids: ids.split(',') } : after ? { after } : { before: before ?? undefined },
      );
    } else if (path === '/events') {
      await route.fulfill({ contentType: 'text/event-stream', body: 'event: ready\ndata: {}\n\n' });
      return;
    } else if (path.endsWith('/scheduling'))
      result = {
        projectId: project.id,
        at: historical.startedAt,
        projectOrder: [project.id],
        candidates: [],
        tasks: [],
      };
    else if (path === '/providers') result = snapshot.providers;
    else if (path.startsWith('/providers/') && path.endsWith('/models'))
      result = {
        ok: true,
        models: [
          { id: 'gpt-6-astra', reasoningEfforts: ['low', 'medium', 'high'] },
          { id: 'gpt-5.6-luna', reasoningEfforts: ['max'] },
        ],
      };
    else if (path.startsWith('/agents/') && path.endsWith('/models'))
      result = { models, available: true };
    else if (path.endsWith('/probe')) result = { available: true, version: 'fixture-1' };
    else if (path.endsWith('/allowance')) {
      if (allowanceFails) {
        await route.fulfill({
          status: 503,
          json: {
            code: 'service_unavailable',
            params: {},
            error: 'Allowance diagnostic 原文',
            detail: 'Allowance diagnostic 原文',
          },
        });
        return;
      }
      result = {
        agentKind: path.split('/')[2],
        providerId: new URL(request.url()).searchParams.get('providerId'),
        state: 'available',
        remaining: '12.345678901234',
        currency: 'USD',
        capturedAt: historical.startedAt,
      };
    } else if (path === '/settings') {
      Object.assign(snapshot.settings, body);
      result = { warnings: [] };
    } else if (path === '/execution-profiles') {
      if (request.method() === 'GET') {
        result = { executionProfiles: snapshot.settings.executionProfiles ?? [] };
      } else if (request.method() === 'PUT') {
        snapshot.settings.executionProfiles = body.executionProfiles ?? [];
        result = { executionProfiles: snapshot.settings.executionProfiles, warnings: [] };
      } else if (request.method() === 'POST') {
        const next = { id: `fixture-prof-${Date.now()}`, ...body };
        snapshot.settings.executionProfiles = [
          ...(snapshot.settings.executionProfiles ?? []).filter(
            (item) => item.id !== 'omp-seed-default',
          ),
          next,
        ];
        result = { profile: next, executionProfiles: snapshot.settings.executionProfiles, warnings: [] };
      }
    } else if (path.startsWith('/execution-profiles/')) {
      const id = decodeURIComponent(path.slice('/execution-profiles/'.length));
      if (id === 'check') {
        result = { ok: true };
      } else if (request.method() === 'PATCH') {
        snapshot.settings.executionProfiles = (snapshot.settings.executionProfiles ?? []).map(
          (item) => (item.id === id ? { ...item, ...body, id } : item),
        );
        result = { executionProfiles: snapshot.settings.executionProfiles, warnings: [] };
      } else if (request.method() === 'DELETE') {
        snapshot.settings.executionProfiles = (snapshot.settings.executionProfiles ?? []).filter(
          (item) => item.id !== id,
        );
        result = { executionProfiles: snapshot.settings.executionProfiles };
      }
    } else if (path.endsWith('/execution-profiles')) {
      if (request.method() === 'GET') {
        result = {
          mode: current.executionProfileMode ?? 'inherit',
          executionProfiles: current.executionProfiles ?? [],
          effective:
            current.executionProfileMode === 'override'
              ? (current.executionProfiles ?? [])
              : (snapshot.settings.executionProfiles ?? []),
        };
      } else if (request.method() === 'PUT') {
        current.executionProfileMode = body.mode;
        current.executionProfiles =
          body.mode === 'override' ? (body.executionProfiles ?? []) : undefined;
        result = {
          mode: current.executionProfileMode,
          executionProfiles: current.executionProfiles ?? [],
          warnings: [],
        };
      } else if (request.method() === 'POST') {
        const next = { id: `fixture-proj-prof-${Date.now()}`, ...body };
        current.executionProfileMode = 'override';
        current.executionProfiles = [...(current.executionProfiles ?? []), next];
        result = { profile: next, executionProfiles: current.executionProfiles, warnings: [] };
      }
    } else if (path.includes('/execution-profiles/')) {
      const id = decodeURIComponent(path.split('/execution-profiles/')[1]);
      if (request.method() === 'PATCH') {
        current.executionProfileMode = 'override';
        current.executionProfiles = (current.executionProfiles ?? []).map((item) =>
          item.id === id ? { ...item, ...body, id } : item,
        );
        result = { executionProfiles: current.executionProfiles, warnings: [] };
      } else if (request.method() === 'DELETE') {
        current.executionProfiles = (current.executionProfiles ?? []).filter(
          (item) => item.id !== id,
        );
        result = { executionProfiles: current.executionProfiles };
      }
    } else if (path.endsWith('/runtime')) {
      Object.assign(current, body);
      result = { warnings: [] };
    } else if (path.endsWith('/answer')) {
      const clarification = snapshot.clarifications![0];
      clarification.answers = [
        ...new Map(
          [...(clarification.answers ?? []), ...body.answers].map((answer) => [
            answer.questionId,
            answer,
          ]),
        ).values(),
      ];
      clarification.status =
        clarification.answers.length === clarification.questions.length ? 'answered' : 'open';
      result = clarification;
    } else if (path.includes('/clarifications/') && path.endsWith('/cancel')) {
      snapshot.clarifications![0].status = 'cancelled';
      result = snapshot.clarifications![0];
    } else if (path.endsWith('/recovery/resume')) {
      for (const item of snapshot.recoveryItems!)
        if (!body.id || item.id === body.id) item.status = 'resumed';
    } else if (path.includes('/recovery/') && path.endsWith('/cancel'))
      snapshot.recoveryItems!.find((item) => path.includes(item.id))!.status = 'cancelled';
    else if (path.endsWith('/resolve'))
      snapshot.incidents![0].status = body.action === 'resolved' ? 'resolved' : 'waiting_user';
    else if (path.endsWith('/usage'))
      result = {
        usage: { inputTokens: 1200, outputTokens: 80 },
        cost: {
          amount: '0.000000000123',
          currency: 'USD',
          partial: true,
          coverage: ['inputTokens'],
        },
        coverage: { available: 1, total: 2 },
        costs: [
          { amount: '0.000000000123', currency: 'USD', partial: true, coverage: ['inputTokens'] },
          {
            amount: '0.1234567890123456789',
            currency: 'EUR',
            partial: false,
            coverage: ['outputTokens'],
          },
        ],
        runCosts: {
          [historical.id]: {
            amount: '0.000000000123',
            currency: 'USD',
            partial: true,
            coverage: ['inputTokens'],
          },
        },
        runs: snapshot.runs.filter((run) => run.taskId === task.id),
        events: snapshot.events.filter((event) => event.taskId === task.id),
        durationMs: 50_000,
        elapsedMs: 300_000,
      };
    else if (path.endsWith('/prices')) {
      provider.prices = body.prices;
      result = provider;
    } else if (path.endsWith('/messages')) {
      deliveries.push(body.deliveryMode);
      imageDeliveries.push(
        multipart &&
          /Content-Disposition: form-data; name="images"; filename="delivery\.png"/.test(rawBody),
      );
      snapshot.messages.push({
        ...message,
        id: `delivery-${deliveries.length}`,
        draftId: `delivery-${deliveries.length}`,
        content: body.content,
        deliveryMode: body.deliveryMode,
      });
    } else if (path.endsWith('/collaboration')) {
      result = { assignments: [], followUps: [], hasMore: false };
    } else {
      await route.fulfill({ status: 404, json: { error: `Unexpected fixture request: ${path}` } });
      return;
    }
    await route.fulfill({ json: result });
  });
  try {
    await mkdir(resolve(process.env.PHANTOM_BROWSER_ARTIFACTS ?? 'test-results'), {
      recursive: true,
    });
    await page.goto(server.origin);
    await openPage(page, 'conversation');
    const unconfiguredModel = page.locator('.pm-model-trigger');
    await unconfiguredModel.waitFor();
    assert.equal((await unconfiguredModel.innerText()).trim(), 'Not configured');
    assert.equal(await unconfiguredModel.getAttribute('title'), 'Not configured');
    await page
      .locator('.project-actions > details > summary')
      .filter({ hasText: 'Technical records' })
      .click();
    await page
      .locator('.project-actions > details > summary')
      .filter({ hasText: 'Interrupted work' })
      .click();
    await page
      .getByText('The service is temporarily unavailable; try again later', { exact: true })
      .waitFor();
    await page.getByText('Interrupted fixture', { exact: true }).waitFor();
    await choosePreference(page, 'language', 'zh-CN');
    assert.equal((await unconfiguredModel.innerText()).trim(), '未配置');
    assert.equal(await unconfiguredModel.getAttribute('title'), '未配置');
    await page.getByText('服务暂时不可用，请稍后重试', { exact: true }).waitFor();
    await page.getByText('当前资源状态不允许此操作', { exact: true }).waitFor();
    await page.getByText('Interrupted fixture', { exact: true }).waitFor();
    await choosePreference(page, 'language', 'en');
    const clarification = page.locator('.clarification-card');
    await clarification.waitFor();
    await page.setViewportSize({ width: 390, height: 500 });
    await clarification.scrollIntoViewIfNeeded();
    await page.screenshot({
      path: resolve(
        process.env.PHANTOM_BROWSER_ARTIFACTS ?? 'test-results',
        'runtime-actions-en-390.png',
      ),
    });
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      true,
    );
    await page.setViewportSize({ width: 1366, height: 768 });
    await clarification.getByLabel('Which audience?', { exact: true }).selectOption('teams');
    await clarification.getByRole('button', { name: 'Submit available answers' }).click();
    assert.equal(snapshot.clarifications![0].status, 'open');
    await clarification.getByLabel('Other answer', { exact: true }).last().fill('Keep 用户内容');
    await page.reload();
    assert.equal(
      await clarification.getByLabel('Other answer', { exact: true }).last().inputValue(),
      'Keep 用户内容',
    );
    await clarification.getByRole('button', { name: 'Submit available answers' }).click();
    await clarification.getByText('Answered', { exact: true }).waitFor();
    assert.equal(snapshot.clarifications![0].answers?.[1].value, 'Keep 用户内容');
    await page
      .locator('.project-actions > details > summary')
      .filter({ hasText: 'Interrupted work' })
      .click();
    const recovery = page.getByRole('region', { name: 'Interrupted work' });
    await recovery.getByRole('button', { name: 'Resume', exact: true }).first().click();
    await recovery.locator('.action-record').nth(1).waitFor({ state: 'hidden' });
    await recovery.getByRole('button', { name: 'Cancel', exact: true }).click();
    assert.deepEqual(
      snapshot.recoveryItems!.map((item) => item.status),
      ['resumed', 'cancelled'],
    );
    snapshot.recoveryItems!.forEach((item) => {
      item.status = 'recoverable';
    });
    snapshot.clarifications![0].status = 'open';
    await page.reload();
    await page
      .locator('.project-actions > details > summary')
      .filter({ hasText: 'Interrupted work' })
      .click();
    await recovery.getByRole('button', { name: 'Resume all recoverable work' }).click();
    await recovery.waitFor({ state: 'hidden' });
    assert.equal(
      snapshot.recoveryItems!.every((item) => item.status === 'resumed'),
      true,
    );
    await clarification.getByRole('button', { name: 'Cancel', exact: true }).click();
    await clarification.getByText('Cancelled', { exact: true }).waitFor();
    await page
      .locator('.project-actions > details > summary')
      .filter({ hasText: 'Technical records' })
      .click();
    const incidents = page.getByRole('region', { name: 'Incidents' });
    await incidents.getByLabel('Resolution guidance').fill('Use the retained evidence');
    await incidents.getByRole('button', { name: 'Wait for user' }).click();
    await incidents.getByText('Waiting for user', { exact: true }).waitFor();
    await incidents.getByRole('button', { name: 'Mark resolved' }).click();
    await openPage(page, 'project');
    const allowance = page.getByRole('region', { name: 'Account allowance' });
    await allowance.getByText(/12.345678901234/).waitFor();
    allowanceFails = true;
    await allowance.getByRole('button', { name: 'Refresh allowance' }).click();
    await allowance
      .getByRole('alert')
      .getByText(/Last successful result/)
      .waitFor();
    assert.match(await allowance.innerText(), /12.345678901234/);
    await choosePreference(page, 'language', 'zh-CN');
    await page
      .getByRole('alert')
      .getByText('服务暂时不可用，请稍后重试', { exact: false })
      .waitFor();
    await choosePreference(page, 'language', 'en');
    allowanceFails = false;
    await page.getByRole('button', { name: 'Runtime settings', exact: true }).click();
    const dialog = page.getByRole('dialog');
    await settingsPage(dialog, 'models');
    const profileForm = dialog.locator('.exec-profile-form');
    await dialog.getByRole('button', { name: 'Add execution profile', exact: true }).click();
    await profileForm.getByLabel('Profile name', { exact: true }).fill('OMP Primary');
    await profileForm.getByLabel('Agent backend', { exact: true }).selectOption('omp');
    await profileForm
      .getByLabel('Model', { exact: true })
      .selectOption(JSON.stringify(['fixture', 'omp-fixture']));
    await profileForm.getByLabel('Reasoning effort', { exact: true }).selectOption('high');
    await profileForm.getByRole('button', { name: 'Save execution profile', exact: true }).click();
    await dialog.getByRole('status').filter({ hasText: 'Execution profile saved.' }).waitFor();
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });
    assert.equal(snapshot.settings.executionProfiles?.[0].model, 'omp-fixture');
    assert.equal(snapshot.settings.executionProfiles?.[0].effort, 'high');
    await page
      .locator('.project-page')
      .getByRole('button', { name: 'Project execution profiles' })
      .click();
    await settingsPage(dialog, 'models');
    await dialog.getByRole('button', { name: 'Override for this project', exact: true }).click();
    await dialog.locator('[data-profile-scope="override"][aria-pressed="true"]').waitFor();
    await settingsPage(dialog, 'team');
    await dialog.getByLabel('Interruption recovery policy').selectOption('manual');
    await dialog.getByRole('button', { name: 'Save settings', exact: true }).click();
    await dialog.waitFor({ state: 'hidden' });
    assert.equal(current.executionProfileMode, 'override');
    assert.equal(current.recoveryPolicy, 'manual');
    await openPage(page, 'conversation');
    const globalBeforePM = structuredClone(snapshot.settings);
    const reviewProfileBeforePM = structuredClone(
      current.executionProfiles?.find((item) => item.capabilities.includes('review')),
    );
    const pmTrigger = page.getByRole('button', {
      name: 'Switch Coordinator model and reasoning effort',
      exact: true,
    });
    const pmMenu = page.getByRole('menu', {
      name: 'Switch Coordinator model and reasoning effort',
      exact: true,
    });
    await pmTrigger.click();
    await pmMenu.getByRole('menuitem').filter({ hasText: 'Model' }).click();
    await pmMenu.getByRole('menuitemradio', { name: 'omp-alt', exact: true }).click();
    await pmMenu.waitFor({ state: 'hidden' });
    const coordAfterModel = current.executionProfiles?.find((item) =>
      item.capabilities.includes('coordination'),
    );
    assert.equal(coordAfterModel?.model, 'omp-alt');
    assert.equal(coordAfterModel?.providerId, 'fixture');
    await pmTrigger.click();
    await pmMenu.getByRole('menuitem').filter({ hasText: 'Reasoning effort' }).click();
    await pmMenu.getByRole('menuitemradio', { name: 'low', exact: true }).click();
    await pmMenu.waitFor({ state: 'hidden' });
    const coordAfterEffort = current.executionProfiles?.find((item) =>
      item.capabilities.includes('coordination'),
    );
    assert.equal(coordAfterEffort?.effort, 'low');
    const reviewProfileAfterPM = current.executionProfiles?.find((item) =>
      item.capabilities.includes('review'),
    );
    assert.equal(reviewProfileAfterPM?.model, reviewProfileBeforePM?.model);
    assert.equal(reviewProfileAfterPM?.effort, reviewProfileBeforePM?.effort);
    assert.deepEqual(snapshot.settings, globalBeforePM);

    assert.equal(
      JSON.stringify(snapshot.runs[0]),
      originalRun,
      'runtime edits cannot alter historical run evidence',
    );
    await page.getByRole('button', { name: 'Runtime settings', exact: true }).click();
    await settingsPage(dialog, 'providers');
    await dialog.getByLabel('Select provider', { exact: true }).selectOption(provider.id);
    const prices = dialog.getByRole('region', { name: 'Custom model prices' });
    await prices.getByLabel('Priced model ID').fill('existing-token-rate');
    assert.equal(
      await prices.getByLabel('Input price per token', { exact: true }).inputValue(),
      '0.000000000123',
    );
    await prices.getByLabel('Input price per token', { exact: true }).fill('0.000000000456');
    await prices.getByRole('button', { name: 'Save model prices' }).click();
    await prices.getByText('Model prices saved', { exact: true }).waitFor();
    assert.equal(provider.prices['existing-token-rate'].inputPerToken, '0.000000000456');
    assert.equal(provider.prices['existing-token-rate'].inputPerMillion, undefined);
    await prices.getByLabel('Priced model ID').fill('exact-model');
    await prices
      .getByLabel('Input price per million tokens', { exact: true })
      .fill('0.1234567890123456789');
    await prices.getByLabel('Output price per million tokens', { exact: true }).fill('0');
    await prices.getByRole('button', { name: 'Save model prices' }).click();
    await prices.getByText('Model prices saved', { exact: true }).waitFor();
    assert.equal(provider.prices['exact-model'].inputPerMillion, '0.1234567890123456789');
    assert.equal(provider.prices['exact-model'].outputPerMillion, '0');
    assert.equal(provider.prices['exact-model'].cachedInputPerMillion, undefined);
    await page.keyboard.press('Escape');
    snapshot.runs.push({
      ...historical,
      id: 'active-pm',
      role: 'pm',
      status: 'running',
      endedAt: undefined,
    });
    snapshot.messages.push({
      ...message,
      id: 'assistant-draft',
      draftId: 'stable-draft',
      role: 'assistant',
      content: 'Streaming reply',
      runId: 'active-pm',
      draftStatus: 'running',
    });
    await page.reload();
    await page.getByRole('button', { name: 'Adjust now', exact: true }).waitFor();
    await page.getByLabel('Message to Coordinator').fill('Queued input');
    await page.getByRole('button', { name: 'Queue message', exact: true }).click();
    await page.getByLabel('Message to Coordinator').fill('Shortcut message');
    await page.keyboard.press('Control+Enter');
    const deliveryImage = await page.screenshot();
    await page.getByLabel('Choose images').setInputFiles({
      name: 'delivery.png',
      mimeType: 'image/png',
      buffer: deliveryImage,
    });
    await page.locator('.image-drafts img').waitFor();
    await page.getByLabel('Message to Coordinator').fill('Steered image input');
    await page.getByRole('button', { name: 'Adjust now', exact: true }).click();
    assert.deepEqual(deliveries, ['queue', 'queue', 'steer']);
    assert.deepEqual(imageDeliveries, [false, false, true]);
    assert.deepEqual(
      snapshot.messages.slice(-3).map((entry) => entry.deliveryMode),
      ['queue', 'queue', 'steer'],
    );
    assert.deepEqual(
      snapshot.messages.slice(-3).map((entry) => [entry.deliveryMode, entry.status]),
      [
        ['queue', 'queued'],
        ['queue', 'queued'],
        ['steer', 'queued'],
      ],
    );
    for (const [content, label] of [
      ['Queued input', 'Queued'],
      ['Shortcut message', 'Queued'],
      ['Steered image input', 'Adjusting'],
    ]) {
      await page
        .locator('.message.user')
        .filter({ hasText: content })
        .locator('.runtime-badge')
        .getByText(label, { exact: true })
        .waitFor();
    }
    assert.equal(
      await page.locator('.message.assistant').count(),
      1,
      'durable assistant drafts must not duplicate streaming placeholders',
    );
    await page.setViewportSize({ width: 390, height: 500 });
    const deliveryLayout = await page.evaluate(() => {
      const controls = document.querySelector('.send-controls')!;
      const steer = controls.querySelector('.steer-button')!.getBoundingClientRect();
      const button = controls.querySelector('.send-button')!.getBoundingClientRect();
      return {
        sameRow: steer.top < button.bottom && button.top < steer.bottom,
        controlsRight: controls.getBoundingClientRect().right,
        composerRight: document.querySelector('.composer')!.getBoundingClientRect().right,
      };
    });
    assert.equal(deliveryLayout.sameRow, true, JSON.stringify(deliveryLayout));
    assert.ok(deliveryLayout.controlsRight <= deliveryLayout.composerRight);
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      true,
    );
    await page.screenshot({
      path: resolve(
        process.env.PHANTOM_BROWSER_ARTIFACTS ?? 'test-results',
        'runtime-delivery-mobile.png',
      ),
    });
    await choosePreference(page, 'language', 'zh-CN');
    assert.equal(
      await page.getByRole('button', { name: '立即调整', exact: true }).getAttribute('title'),
      '准备期间的调整会接入当前回复；当前回复结束后会排队处理；接收结果未确认时等待核对。',
    );
    await choosePreference(page, 'language', 'en');
    snapshot.runs = snapshot.runs.filter((run) => run.id !== 'active-pm');
    await page.reload();
    await page.getByLabel('Message to Coordinator').waitFor();
    assert.equal(await page.getByRole('button', { name: 'Adjust now', exact: true }).count(), 0);
    const idleSendButton = page.locator('.send-button');
    assert.equal(await idleSendButton.count(), 1, await page.locator('body').innerText());
    assert.equal((await idleSendButton.innerText()).trim(), 'Send message');
    assert.equal(
      await page.getByRole('button', { name: 'Send message', exact: true }).count(),
      1,
      `Idle send button: ${await idleSendButton.innerText()}`,
    );
    await page.getByLabel('Message to Coordinator').fill('Idle input');
    await idleSendButton.click();
    assert.deepEqual(deliveries, ['queue', 'queue', 'steer', 'queue']);
    assert.deepEqual(
      snapshot.messages.slice(-4).map((entry) => entry.deliveryMode),
      ['queue', 'queue', 'steer', 'queue'],
    );
    for (const locale of ['en', 'zh-CN']) {
      await choosePreference(page, 'language', locale);
      for (const theme of ['dark', 'light']) {
        if ((await page.locator('html').getAttribute('data-theme')) !== theme)
          await choosePreference(page, 'theme', theme);
        for (const width of [1366, 390]) {
          await page.setViewportSize({ width, height: width === 390 ? 500 : 768 });
          await openPage(page, 'project');
          await page
            .locator('.project-page')
            .getByRole('button', {
              name: locale === 'en' ? 'Project execution profiles' : '项目执行配置',
              exact: true,
            })
            .click();
          await page.screenshot({
            path: resolve(
              process.env.PHANTOM_BROWSER_ARTIFACTS ?? 'test-results',
              `runtime-settings-${locale}-${width}-${theme}.png`,
            ),
          });
          assert.equal(
            await dialog.evaluate((element) => element.scrollWidth <= element.clientWidth),
            true,
          );
          await page.keyboard.press('Escape');
          await openTask(page, task.title);
          await openSection(page, 'task.tab.process');
          const taskPage = page.locator('.task-page');
          await taskPage.getByText('USD 0.000000000123', { exact: false }).first().waitFor();
          await taskPage.getByText('EUR 0.1234567890123456789', { exact: false }).waitFor();
          const runRecord = taskPage.locator('.run-record').first();
          await runRecord.locator('summary').first().click();
          await runRecord.getByText('USD 0.000000000123', { exact: false }).waitFor();
          await runRecord.getByText('128,000', { exact: true }).waitFor();
          await runRecord
            .getByText(locale === 'en' ? 'Pinned price snapshot' : '固定价格快照', { exact: true })
            .click();
          await runRecord.getByText('0.0000001025', { exact: true }).waitFor();
          await page
            .locator('.usage-panel')
            .evaluate((element) => element.scrollIntoView({ block: 'start' }));
          await page.screenshot({
            path: resolve(
              process.env.PHANTOM_BROWSER_ARTIFACTS ?? 'test-results',
              `runtime-usage-${locale}-${width}-${theme}.png`,
            ),
          });
          if (width === 390) {
            await runRecord
              .locator('details')
              .filter({
                has: page.getByText(locale === 'en' ? 'Pinned price snapshot' : '固定价格快照', {
                  exact: true,
                }),
              })
              .scrollIntoViewIfNeeded();
            await page.screenshot({
              path: resolve(
                process.env.PHANTOM_BROWSER_ARTIFACTS ?? 'test-results',
                `runtime-run-cost-${locale}-${theme}.png`,
              ),
            });
          }
          assert.equal(
            await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
            true,
          );
          await backToWork(page);
        }
      }
    }
    const completedRuns = structuredClone(snapshot.runs);
    const timingRun = {
      ...historical,
      id: 'timing-live',
      startedAt: new Date(Date.now() - 65_000).toISOString(),
      endedAt: undefined,
      durationMs: undefined,
      status: 'running' as const,
      usage: { totalTokens: 100 },
    };
    const timingValues = page.locator('.usage-panel .duration-stat dd');
    const openTiming = async () => {
      await page.reload();
      await page
        .locator('.task-page')
        .getByRole('heading', { level: 1, name: task.title, exact: true })
        .waitFor();
      await page.locator('.usage-panel').scrollIntoViewIfNeeded();
      await timingValues.first().waitFor();
    };
    for (const locale of ['en', 'zh-CN']) {
      await choosePreference(page, 'language', locale);
      for (const width of [1280, 390]) {
        await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
        snapshot.runs = [...completedRuns, timingRun];
        await openTask(page, task.title);
        await openSection(page, 'task.tab.process');
        await openTiming();
        await page
          .locator('.usage-panel dt')
          .getByText(locale === 'en' ? 'Cumulative execution time' : '累计执行时间', {
            exact: true,
          })
          .waitFor();
        await page
          .locator('.usage-panel dt')
          .getByText(locale === 'en' ? 'Total elapsed (including waiting)' : '总历时（含等待）', {
            exact: true,
          })
          .waitFor();
        const before = await timingValues.first().innerText();
        assert.notEqual(before, locale === 'en' ? '0 sec' : '0秒');
        await page.waitForFunction(
          (text) => document.querySelector('.usage-panel .duration-stat dd')?.textContent !== text,
          before,
        );
        if ((locale === 'en' && width === 1280) || (locale === 'zh-CN' && width === 390)) {
          await page.screenshot({
            path: resolve(
              process.env.PHANTOM_BROWSER_ARTIFACTS ?? 'test-results',
              `timing-live-${locale}-${width}.png`,
            ),
          });
        }
        snapshot.tasks[0].control = 'paused';
        snapshot.tasks[0].pausedByUser = true;
        snapshot.runs = [
          {
            ...timingRun,
            status: 'paused',
            endedAt: new Date(Date.parse(timingRun.startedAt) + 10_000).toISOString(),
            durationMs: 10_000,
          },
        ];
        await openTiming();
        const paused = await timingValues.allTextContents();
        assert.equal(paused[0], locale === 'en' ? '10 sec' : '10秒');
        assert.notEqual(paused[1], paused[0], 'total elapsed includes the pause');
        await page.waitForFunction(
          (text) =>
            document.querySelectorAll('.usage-panel .duration-stat dd')[1]?.textContent !== text,
          paused[1],
        );
        assert.equal(await timingValues.first().innerText(), paused[0]);
        if ((locale === 'en' && width === 1280) || (locale === 'zh-CN' && width === 390)) {
          await page.screenshot({
            path: resolve(
              process.env.PHANTOM_BROWSER_ARTIFACTS ?? 'test-results',
              `timing-paused-${locale}-${width}.png`,
            ),
          });
        }
        snapshot.tasks[0].control = 'active';
        snapshot.tasks[0].pausedByUser = false;
        const missing = { ...timingRun, startedAt: 'unrecorded', status: 'interrupted' as const };
        snapshot.runs = [missing];
        await openTiming();
        const unknown = locale === 'en' ? 'No timing data' : '暂无计时数据';
        assert.deepEqual(await timingValues.allTextContents(), [unknown, unknown]);
        if ((locale === 'en' && width === 1280) || (locale === 'zh-CN' && width === 390)) {
          await page.screenshot({
            path: resolve(
              process.env.PHANTOM_BROWSER_ARTIFACTS ?? 'test-results',
              `timing-missing-${locale}-${width}.png`,
            ),
          });
        }
        snapshot.runs = [...completedRuns, missing];
        await openTiming();
        for (const value of await timingValues.allTextContents())
          assert.ok(value.includes(locale === 'en' ? 'Known portion' : '已知部分'), value);
        snapshot.tasks[0].stage = 'done';
        await openTiming();
        if (locale === 'en' && width === 1280) {
          const fixed = await timingValues.allTextContents();
          await page.waitForTimeout(1200);
          assert.deepEqual(await timingValues.allTextContents(), fixed);
        }
        assert.equal(
          await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
          true,
        );
        if ((locale === 'en' && width === 1280) || (locale === 'zh-CN' && width === 390)) {
          await page.screenshot({
            path: resolve(
              process.env.PHANTOM_BROWSER_ARTIFACTS ?? 'test-results',
              `timing-partial-${locale}-${width}.png`,
            ),
          });
        }
        snapshot.tasks[0].stage = task.stage;
        await openTiming();
        await backToWork(page);
      }
    }
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
    await release();
    await server.close();
    store.close();
  }
}
if (process.argv[1]?.endsWith('runtime-browser-check.ts')) await checkRuntimeUI();
