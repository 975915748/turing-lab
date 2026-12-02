// Real-browser coverage for match readiness, per-seat task recovery and personal usage.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright-core');

(async () => {
  const [site] = process.argv.slice(2);
  const artifacts = path.resolve(__dirname, '../artifacts');
  fs.mkdirSync(artifacts, { recursive: true });
  const browser = await chromium.launch({ headless: true,
    ...(process.env.PLAYWRIGHT_CHANNEL === 'default' ? {} : { channel: process.env.PLAYWRIGHT_CHANNEL || 'msedge' }) });
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on('pageerror', error => errors.push(String(error)));
  page.on('dialog', dialog => dialog.accept());
  try {
    await page.goto(site);
    await page.getByRole('button', { name: '使用旧登录名', exact: true }).click();
    await page.locator('[name="username"]').fill('browser_admin');
    await page.locator('[name="password"]').fill('browser-password');
    await page.locator('form[data-form="login"] button[type="submit"]').click();
    await page.locator('[data-action="personal-center"]').first().waitFor({ state: 'visible' }).catch(() => {});

    const me = await page.evaluate(async () => (await fetch('/api/me')).json());
    const csrf = me.user.csrf;
    const api = async (method, url, data, headers = {}) => {
      const response = await context.request.fetch(site + url, {
        method,
        headers: method === 'GET' ? headers : { ...headers,'X-CSRF-Token': csrf },
        data,
      });
      const text = await response.text();
      assert(response.ok(), method + ' ' + url + ' failed: ' + text);
      return text ? JSON.parse(text) : {};
    };
    await page.locator('[data-action="personal-center"]').click();
    await page.locator('[data-profile-section="users"]').click();
    await page.locator('[data-account-uid]').first().waitFor();
    assert.equal(await page.getByRole('heading',{name:'ops_browser_player_a',exact:true}).count(),0);
    await page.locator('[data-profile-section="models"]').click();
    await page.locator('[data-model-config]').first().waitFor();
    const otherTab=await context.newPage();
    await otherTab.goto(site);
    const added=await otherTab.evaluate(async csrf => fetch('/api/me/models',{
      method:'POST',headers:{'Content-Type':'application/json','X-CSRF-Token':csrf},
      body:JSON.stringify({name:'另一标签新配置',base_url:'https://api.example.com/v1',
        model:'test-fresh-model',api_key:'sk-local-test',temperature:0.7,max_tokens:512,timeout_seconds:30}),
    }).then(response=>response.ok),csrf);
    assert(added);
    await otherTab.close();
    await page.locator('[data-profile-section="operations"]').click();
    await page.getByText('没有符合筛选条件的调用记录。').waitFor();
    await page.locator('[data-profile-section="models"]').click();
    await page.locator('[data-model-config]').getByText('另一标签新配置',{exact:true}).waitFor();
    await page.locator('[data-action="personal-back"]').click();
    await page.locator('#accountUid').waitFor();
    const room = await api('POST', '/api/rooms', { title: '模型调用管理浏览器验收' });
    const models = await api('GET', '/api/me/models');
    assert(models.models.length > 0, 'model_site should provide at least one profile');
    const profileId = models.models[0].id;

    for (const username of ['ops_browser_player_a', 'ops_browser_player_b']) {
      const playerContext = await browser.newContext();
      const response = await playerContext.request.post(site + '/api/register', {
        data: { username, display_name: username, password: 'browser-player-password', code: room.code },
      });
      assert.equal(response.status(), 200, await response.text());
      await playerContext.close();
    }
    for (const name of ['浏览器额度裁判 A', '浏览器额度裁判 B']) {
      await api('POST', '/api/rooms/' + room.room_id + '/ai-judges', {
        name, model_profile_id: profileId,
      });
    }
    await api('PUT', '/api/rooms/' + room.room_id + '/model-request-limit', { limit: 1 });

    await page.locator('[data-action="personal-center"]').click();
    await page.locator('[data-profile-section="users"]').click();
    await page.getByRole('heading',{name:'ops_browser_player_a',exact:true}).waitFor();
    await page.locator('[data-action="personal-back"]').click();
    await page.locator('#accountUid').waitFor();

    await page.goto(site + '/#room=' + room.room_id);
    await page.getByRole('heading', { name: '模型调用管理浏览器验收', exact: true }).waitFor();
    await page.locator('[data-action="room-view"][data-view="prepare"]').click();
    await page.getByRole('heading', { name: '开局准备', exact: true }).waitFor();
    assert((await page.locator('.readiness-grid').innerText()).includes('2 人已加入'));
    assert((await page.locator('.readiness-grid').innerText()).includes('已尝试 0 / 1'));

    await page.locator('.room-view-menu [data-view="ai"]').click();
    await page.locator('[data-action="generate-ai-questions"]').click();
    await page.locator('.operation-status.blocked').waitFor();
    assert.equal(await page.locator('.operation-status.completed').count(), 1);
    assert.equal(await page.locator('.operation-status.blocked').count(), 1);
    assert((await page.locator('#app').innerText()).includes('本场模型请求次数已达上限'));

    await page.locator('[data-action="room-view"][data-view="prepare"]').click();
    assert.equal(await page.locator('.operation-status').count(),0,'model tasks belong only to AI seats');
    assert.equal(await page.locator('[data-action="retry-model-operation"]').count(),0);
    await page.locator('[data-action="room-view"][data-view="settings"]').click();
    const limitForm = page.locator('form[data-form="model-request-limit"]');
    await limitForm.locator('[name="limit"]').fill('2');
    await limitForm.locator('button[type="submit"]').click();
    await page.getByText('本场模型请求上限已更新为 2', { exact: true }).waitFor();

    await page.locator('.room-view-menu [data-view="ai"]').click();
    const retry = page.locator('[data-action="retry-model-operation"]');
    assert.equal(await retry.count(), 1, 'only the blocked AI judge should be retryable');
    await retry.click();
    await page.waitForFunction(() => document.querySelectorAll('.operation-status.completed').length === 2);
    assert.equal(await page.locator('.operation-status.blocked').count(), 1,
      'the original blocked attempt remains in history');

    await page.locator('[data-action="room-view"][data-view="prepare"]').click();
    const start = page.locator('[data-action="start-round"][data-generate-questions="false"]');
    await start.waitFor();
    await start.click();
    await page.getByText('服务端开局任务已提交', { exact: false }).waitFor();
    await page.waitForFunction(() => {
      const round = state.room?.rounds?.find(x => x.number === state.room.current_round);
      return round?.status === 'collecting';
    });
    const roomState = await api('GET', '/api/rooms/' + room.room_id);
    assert.equal(roomState.rounds[0].status, 'collecting');
    assert.equal(roomState.model_request_count, 2);
    assert(roomState.round_workflow,'durable workflow must still exist on the server');
    assert.equal(await page.locator('.workflow-card').count(),0);
    assert.equal(await page.getByText('服务端比赛编排',{exact:true}).count(),0);

    await page.locator('.room-view-menu [data-view="ai"]').click();
    const phaseHistory = page.locator('details[data-model-operation-history]');
    await phaseHistory.waitFor();
    assert.equal(await phaseHistory.evaluate(node => node.open), false,
      'previous phase model calls should be collapsed by default');
    assert.equal(await phaseHistory.locator('.operation-record').count(), 3);
    assert.equal(await phaseHistory.locator('[data-action="retry-model-operation"]').count(), 0,
      'previous phase tasks must not be retried from the current phase');

    await page.locator('[data-action="personal-center"]').first().click();
    await page.locator('[data-profile-section="operations"]').click();
    const recordsPanel = page.locator('[data-model-operations-panel]');
    await recordsPanel.waitFor();
    await page.locator('.operation-record').first().waitFor();
    assert.equal(await page.locator('.operation-record').count(), 3);
    assert((await page.locator('.model-operations-body').innerText()).includes('已知 Token 合计：6'));

    const filters = page.locator('form[data-form="model-operation-filters"]');
    await filters.locator('[name="purpose"]').selectOption('judge_question');
    const purposeResponsePromise = page.waitForResponse(response =>
      response.url().includes('/api/me/model-operations') && response.url().includes('purpose=judge_question'));
    await filters.locator('button[type="submit"]').click();
    const purposeResponse = await purposeResponsePromise;
    assert.equal((await purposeResponse.json()).total, 3);
    await page.waitForFunction(() => {
      const purpose = document.querySelector('form[data-form="model-operation-filters"] [name="purpose"]');
      return purpose?.value === 'judge_question' && document.querySelectorAll('.operation-record').length === 3;
    });
    const directCompleted = await api('GET', '/api/me/model-operations?purpose=judge_question&status=completed');
    assert.equal(directCompleted.total, 2, 'the API status filter should return only completed attempts');
    await filters.locator('[name="status"]').selectOption('completed');
    const filteredResponsePromise = page.waitForResponse(response =>
      response.url().includes('/api/me/model-operations') && response.url().includes('status=completed'));
    await filters.locator('button[type="submit"]').click();
    const filteredResponse = await filteredResponsePromise;
    const filteredBody = await filteredResponse.json();
    assert.equal(filteredBody.total, 2, 'the UI should send and receive the selected status filter');
    await page.waitForFunction(() => {
      const status = document.querySelector('form[data-form="model-operation-filters"] [name="status"]');
      return status?.value === 'completed' && document.querySelectorAll('.operation-record').length === 2;
    });
    assert.equal(await page.locator('.operation-record').count(), 2);

    await page.screenshot({ path: path.join(artifacts, 'model-operations-desktop.png'),
      fullPage: true, animations: 'disabled' });
    await page.setViewportSize({ width: 390, height: 844 });
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      'personal operation records must not overflow a narrow viewport');
    await page.screenshot({ path: path.join(artifacts, 'model-operations-mobile.png'),
      fullPage: true, animations: 'disabled' });
    const recovery = await api('POST','/api/rooms',{ title:'独立工作区恢复准备' });
    const recoveryBase = '/api/rooms/'+recovery.room_id;
    const recoveryProfile = await api('POST','/api/me/models',{
      name:'恢复准备测试',base_url:'https://api.example.com/v1',
      model:'test-navigation-recovery',api_key:'sk-local-test'
    });
    await api('POST','/api/join',{code:recovery.code});
    await api('POST',recoveryBase+'/ai',{name:'手动参赛者'});
    await api('POST',recoveryBase+'/ai-judges',{name:'待恢复测试裁判',model_profile_id:recoveryProfile.id});
    const workflow = await api('POST',recoveryBase+'/round-workflows',{
      match_number:1,round_number:1,include_ai_questions:true,mode:'prepare_only',
    },{'Idempotency-Key':'phase1-navigation-resume'});
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.goto(site+'/#room='+recovery.room_id+'&view=prepare&match=1');
    await page.waitForFunction(()=>state.room?.round_workflow?.state==='failed');
    const resume=page.locator('#roomWorkspace [data-action="resume-round-workflow"]');
    assert.equal(Number(await resume.getAttribute('data-id')),workflow.workflow.id);
    await resume.click();
    await page.waitForFunction(()=>state.room?.round_workflow?.state==='completed');
    await resume.waitFor({state:'detached'});
    const prepared = await api('GET',recoveryBase);
    assert.equal(prepared.rounds[0].questions.length,1);
    assert.equal(prepared.rounds[0].status,'draft');
    assert.deepEqual(errors, []);
    console.log('Model operations browser acceptance passed');
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
