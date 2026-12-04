const assert = require('node:assert/strict');
const { chromium } = require('playwright-core');
const site = process.argv[2];

async function api(context, route, data = {}) {
  const me = await (await context.request.get(site + '/api/me')).json();
  const headers = me.user ? { 'X-CSRF-Token': me.user.csrf } : {};
  if (route.startsWith('/api/rooms/')) headers['X-Match-Number'] = '1';
  const response = await context.request.post(site + route, { data, headers });
  assert.equal(response.status(), 200, route + ': ' + await response.text());
  return response.json();
}

async function openRoomScene(page, name) {
  const menu = page.locator('[data-action="room-menu"]');
  if (await menu.isVisible() && await menu.getAttribute('aria-expanded') === 'false') {
    await menu.click();
  }
  await page.locator('.room-view-menu [data-view="' + name + '"]').click();
}

(async () => {
  const browser = await chromium.launch({
    headless: true,
    channel: process.env.PLAYWRIGHT_CHANNEL === 'default' ? undefined : (process.env.PLAYWRIGHT_CHANNEL || 'msedge'),
  });
  try {
    const host = await browser.newContext();
    const login = await host.request.post(site + '/api/login', {
      data: { username: 'browser_admin', password: 'browser-password' },
    });
    assert.equal(login.status(), 200, await login.text());
    const room = await api(host, '/api/rooms', { title: '移除 AI 后历史回答验收' });
    const base = '/api/rooms/' + room.room_id;

    const playerA = await browser.newContext();
    const playerB = await browser.newContext();
    const judge = await browser.newContext();
    await api(playerA, '/api/register', {
      username: 'removed_ai_history_a', display_name: '参赛者 A',
      password: 'browser-password', code: room.code,
    });
    await api(playerB, '/api/register', {
      username: 'removed_ai_history_b', display_name: '参赛者 B',
      password: 'browser-password', code: room.code,
    });
    await api(judge, '/api/register', {
      username: 'removed_ai_history_judge', display_name: '历史回答验收裁判',
      password: 'browser-password',
    });
    await api(judge, '/api/join', { code: room.code, role: 'judge' });

    const ai = await api(host, base + '/ai', { name: '移除前的 AI 席位' });
    await api(judge, base + '/judge-questions', { text: '请回答历史保留测试问题。' });
    await api(host, base + '/start');
    await api(host, base + '/ai/' + ai.alias + '/answer', { text: '移除前的 AI 历史回答' });
    await api(host, base + '/ai/' + ai.alias + '/remove');
    await api(playerA, base + '/answers', { text: '真人 A 的回答' });
    await api(playerB, base + '/answers', { text: '真人 B 的回答' });

    const roomState = await (await judge.request.get(site + base)).json();
    assert.equal(roomState.rounds[0].status, 'revealed');
    assert.equal(roomState.rounds[0].answers[ai.alias].text, '移除前的 AI 历史回答');
    assert.deepEqual(roomState.aliases, ['A', 'B']);

    const page = await judge.newPage();
    const pageErrors = [];
    page.on('pageerror', error => pageErrors.push(String(error)));
    await page.goto(site + '#room=' + room.room_id);
    await page.waitForFunction(() =>
      state.room?.is_judge && state.room?.rounds?.[0]?.status === 'revealed'
    );
    // Judges only have the round page; it is rendered by default without a room menu.

    const historicalCard = page.locator('.answer-card').filter({ hasText: '匿名参与者 ' + ai.alias });
    await historicalCard.waitFor({ state: 'visible' });
    assert.equal(await historicalCard.getByText('移除前的 AI 历史回答', { exact: true }).count(), 1,
      '裁判页面应显示已移除 AI 在本轮提交的历史回答');

    const verdictForm = page.locator('form[data-form="judge-verdict"]');
    await verdictForm.waitFor({ state: 'visible' });
    assert.equal(await verdictForm.locator('[name="pred-' + ai.alias + '"]').count(), 0,
      '已移除 AI 不应重新进入当前判决表单');
    assert.equal(await verdictForm.locator('select[name^="pred-"]').count(), 2,
      '判决表单仍只包含当前有效的两名真人参赛者');
    assert.deepEqual(pageErrors, []);
    console.log('Removed AI historical answer is visible to judges; verdict form remains active-roster-only: passed');
    await browser.close();
  } catch (error) {
    await browser.close();
    throw error;
  }
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
