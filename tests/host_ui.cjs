const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const { chromium } = require('playwright-core');
const site = process.argv[2];
const artifacts = path.resolve(__dirname, '../artifacts');
fs.mkdirSync(artifacts, { recursive: true });
async function mutate(context, route, data, method = 'POST') {
  const me = await (await context.request.get(site + '/api/me')).json();
  const response = await context.request.fetch(site + route, { method, data,
    headers: me.user ? { 'X-CSRF-Token': me.user.csrf } : {} });
  assert.equal(response.status(), 200, await response.text());
  return response.json();
}
async function submit(page, form, fields) {
  const node = page.locator(`form[data-form="${form}"]`);
  for (const [name, value] of Object.entries(fields)) {
    const input = node.locator(`[name="${name}"]`);
    if (await input.evaluate(el => el.tagName === 'SELECT')) await input.selectOption(value);
    else await input.fill(value);
  }
  await node.locator('[type="submit"]').click();
}
async function screenshot(page, name) {
  await page.screenshot({ path: path.join(artifacts, name), fullPage: true, animations: 'disabled' });
}
(async () => {
  const browserOptions = { headless: true };
  if (process.env.PLAYWRIGHT_CHANNEL !== 'default') browserOptions.channel = process.env.PLAYWRIGHT_CHANNEL || 'msedge';
  const browser = await chromium.launch(browserOptions);
  const hostContext = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  const page = await hostContext.newPage();
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on('pageerror', error => errors.push(String(error)));
  page.on('dialog', dialog => dialog.accept());
  try {
    await page.goto(site);
    await page.locator('.auth').waitFor();
    await page.waitForFunction(() => window.turingDimensionUI?.version === '1.1.0');
    await page.waitForFunction(() => document.body.dataset.view === 'login');
    assert.equal(await page.locator('.dimension-constellation').count(), 1);
    assert.equal(await page.locator('.dimension-constellation .constellation-node').count(), 5);
    assert.equal(await page.locator('body').getAttribute('data-view'), 'login');
    const grainBackground = await page.evaluate(() =>
      getComputedStyle(document.body, '::before').backgroundImage
    );
    assert.match(grainBackground, /dimension-grain\.svg/);

    const reducedContext = await browser.newContext({
      viewport: { width: 390, height: 844 },
      reducedMotion: 'reduce'
    });
    const reducedPage = await reducedContext.newPage();
    await reducedPage.goto(site);
    await reducedPage.locator('.auth').waitFor();
    await reducedPage.waitForFunction(() => window.turingDimensionUI?.version === '1.1.0');
    await reducedPage.waitForFunction(() => document.body.dataset.view === 'login');
    assert.equal(
      await reducedPage.locator('.dimension-scene').evaluate(el => getComputedStyle(el).display),
      'none'
    );
    await reducedContext.close();

    await page.locator('#themeBtn').click();
    await page.waitForFunction(() => document.body.dataset.theme === 'dark');
    assert.equal(await page.evaluate(() =>
      getComputedStyle(document.body, '::before').mixBlendMode
    ), 'screen');
    await page.locator('#themeBtn').click();
    await page.waitForFunction(() => document.body.dataset.theme === 'light');

    await page.locator('[data-action="tab-register"]').click();
    assert.equal(await page.locator('#authUsername').getAttribute('placeholder'), '请输入用户名。');
    assert.equal(await page.getByText('注册后平台会分配唯一 UID。', { exact: true }).count(), 1);
    await submit(page, 'register', { username: '普通房主', password: 'host-password' });
    await page.locator('form[data-form="room"]').waitFor();
    await page.waitForFunction(() => document.body.dataset.view === 'lobby');
    assert.equal(await page.locator('.dimension-constellation .node-lobby').evaluate(
      node => getComputedStyle(node).opacity
    ), '1');
    assert.equal(await page.getByText('请输入房主分享的房间邀请码（不是网站密码）。', { exact: true }).count(), 0);
    await submit(page, 'room', { title: '房间重复使用验收' });
    for (const view of ['match', 'human-judges', 'ai-judges', 'admin']) {
      await page.locator(`[data-action="room-view"][data-view="${view}"]`).click();
      await page.waitForFunction(
        expected => document.body.dataset.view === 'room' && document.body.dataset.roomView === expected,
        view
      );
      const activeNodeOpacity = await page.locator(
        `.dimension-constellation .node-${view}`
      ).evaluate(node => getComputedStyle(node).opacity);
      assert.equal(activeNodeOpacity, '1', `Expected active geometry node for ${view}`);
    }
    await page.getByRole('heading', { name: '参赛者管理', exact: true }).waitFor();
    await submit(page, 'add-ai', { name: '手工AI' });
    const info = await (await hostContext.request.get(site + '/api/me')).json();
    const rid = info.rooms[0].id;
    const base = `/api/rooms/${rid}`;
    const room = await (await hostContext.request.get(site + base)).json();
    assert.equal(room.is_admin, false);
    assert.equal(room.can_manage, true);
    const playerContext = await browser.newContext();
    await mutate(playerContext, '/api/register', { username: '参赛玩家', password: 'player-password' });
    await mutate(playerContext, '/api/join', { code: room.invite_code });
    const playerPage = await playerContext.newPage();
    playerPage.setDefaultTimeout(10000);
    playerPage.on('pageerror', error => errors.push(String(error)));
    await page.locator('[data-action="sync"]').click();

    // Hovering filled controls must not replace their selected/danger colors in either theme.
    await page.locator('[data-action="room-view"][data-view="admin"]').click();
    const selectedNav = page.locator('.room-view-menu button.room-view-link.active[data-view="admin"]');
    await page.evaluate(() => {
      const button = document.createElement('button');
      button.id = 'danger-hover-probe';
      button.type = 'button';
      button.className = 'danger';
      button.textContent = '危险操作悬停测试';
      document.body.append(button);
    });
    const dangerButton = page.locator('#danger-hover-probe');
    await selectedNav.waitFor({ state: 'visible' });
    await dangerButton.waitFor({ state: 'visible' });

    const selectedNavSelector = '.room-view-menu button.room-view-link.active[data-view="admin"]';
    const dangerButtonSelector = '#danger-hover-probe';

    async function waitForExpectedColors(selector, theme, background, border) {
      await page.waitForFunction(({ selector, theme, background, border }) => {
        if (document.body.dataset.theme !== theme) return false;
        const control = document.querySelector(selector);
        if (!control) return false;

        function resolveColor(property, value) {
          const probe = document.createElement('span');
          probe.style.setProperty(property, value);
          document.body.append(probe);
          const color = getComputedStyle(probe).getPropertyValue(property);
          probe.remove();
          return color;
        }

        const expectedText = resolveColor('color', 'var(--buttontext)');
        const expectedBackground = resolveColor('background-color', background);
        const expectedBorder = resolveColor('border-color', border);
        const style = getComputedStyle(control);
        const text = control.querySelector('strong, span');
        return style.color === expectedText &&
          style.backgroundColor === expectedBackground &&
          style.borderColor === expectedBorder &&
          (!text || getComputedStyle(text).color === expectedText);
      }, { selector, theme, background, border }, { timeout: 10000 });
    }

    async function assertHoverPreservesColors(locator, label, selector, theme, background, border) {
      const control = locator.first();
      await waitForExpectedColors(selector, theme, background, border);
      const before = await control.evaluate(el => {
        const style = getComputedStyle(el);
        const text = el.querySelector('strong, span');
        return {
          color: style.color,
          backgroundColor: style.backgroundColor,
          borderColor: style.borderColor,
          childColor: text ? getComputedStyle(text).color : null
        };
      });
      await control.hover();
      await waitForExpectedColors(selector, theme, background, border);
      const after = await control.evaluate(el => {
        const style = getComputedStyle(el);
        const text = el.querySelector('strong, span');
        return {
          color: style.color,
          backgroundColor: style.backgroundColor,
          borderColor: style.borderColor,
          childColor: text ? getComputedStyle(text).color : null
        };
      });
      assert.deepEqual(after, before, label + ' hover must preserve its foreground and background');
    }

    // Move off the navigation button so the first assertion compares its
    // normal selected state with the actual hover state.
    await page.mouse.move(0, 0);
    await assertHoverPreservesColors(
      selectedNav, 'Selected room navigation', selectedNavSelector,
      'light', 'var(--cobalt)', 'var(--cobalt)'
    );
    await assertHoverPreservesColors(
      dangerButton, 'Danger action', dangerButtonSelector,
      'light', 'var(--danger)', 'color-mix(in srgb, var(--danger) 55%, transparent)'
    );
    await page.locator('#themeBtn').click();
    await page.waitForFunction(() => document.body.dataset.theme === 'dark');
    await assertHoverPreservesColors(
      selectedNav, 'Selected room navigation (dark theme)', selectedNavSelector,
      'dark', 'var(--cobalt)', 'var(--cobalt)'
    );
    await assertHoverPreservesColors(
      dangerButton, 'Danger action (dark theme)', dangerButtonSelector,
      'dark', 'var(--danger)', 'color-mix(in srgb, var(--danger) 55%, transparent)'
    );
    await page.locator('#themeBtn').click();
    await page.waitForFunction(() => document.body.dataset.theme === 'light');
    await waitForExpectedColors(
      selectedNavSelector, 'light', 'var(--cobalt)', 'var(--cobalt)'
    );
    await dangerButton.evaluate(el => { el.hidden = true; });

    // Room public chat is live across pages, persists on refresh, and renders plain text safely.
    await page.locator('[data-action="room-view"][data-view="match"]').click();
    await playerPage.goto(site + `#room=${rid}`);
    await playerPage.locator('.chat-card').waitFor();
    await submit(playerPage, 'chat', { text: '<script>alert(1)</script>' });
    await page.locator('.chat-body').filter({ hasText: '<script>alert(1)</script>' }).waitFor();
    assert.equal(await page.locator('.chat-body script').count(), 0);
    await submit(page, 'chat', { text: '房主发来的消息' });
    await playerPage.locator('.chat-body').filter({ hasText: '房主发来的消息' }).waitFor();
    await playerPage.reload();
    await playerPage.locator('.chat-body').filter({ hasText: '房主发来的消息' }).waitFor();

    // Visual coverage: chat on desktop/mobile in both light and dark themes.
    await page.setViewportSize({ width: 1440, height: 1000 });
    assert.equal(await page.locator('body').getAttribute('data-theme'), 'light');
    await screenshot(page, 'room-chat-desktop-light.png');
    await page.locator('#themeBtn').click();
    assert.equal(await page.locator('body').getAttribute('data-theme'), 'dark');
    await screenshot(page, 'room-chat-desktop-dark.png');
    await page.setViewportSize({ width: 390, height: 844 });
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await screenshot(page, 'room-chat-mobile-dark.png');
    await page.locator('#themeBtn').click();
    assert.equal(await page.locator('body').getAttribute('data-theme'), 'light');
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await screenshot(page, 'room-chat-mobile-light.png');
    await page.setViewportSize({ width: 1440, height: 1000 });

    async function delayedChatProbe(text, mutateState, verifyState) {
      let capturedResolve, releaseResolve;
      const captured = new Promise(resolve => { capturedResolve = resolve; });
      const release = new Promise(resolve => { releaseResolve = resolve; });
      const pattern = `**/api/rooms/${rid}/chat`;
      const handler = async route => {
        if (route.request().method() !== 'POST') return route.continue();
        const response = await route.fetch();
        capturedResolve();
        await release;
        await route.fulfill({ response });
      };
      await playerPage.route(pattern, handler);
      const form = playerPage.locator('form[data-form="chat"]');
      await form.locator('[name="text"]').fill(text);
      await form.locator('[type="submit"]').click();
      await captured;
      await mutateState();
      releaseResolve();
      await playerPage.waitForTimeout(250);
      await verifyState();
      await playerPage.unroute(pattern, handler);
    }

    // A late success response after the client has observed formal completion must not restore chat.
    await delayedChatProbe('完赛后不得回填的旧消息',
      async () => playerPage.evaluate(() => {
        state.room.status = 'finished';
        state.chat = [];
        state.chatDraft = '';
        renderRoom();
      }),
      async () => {
        assert.equal(await playerPage.getByText('完赛后不得回填的旧消息', { exact: true }).count(), 0);
        assert.equal(await playerPage.evaluate(() => state.chat.length), 0);
      });
    await playerPage.reload();
    await playerPage.locator('.chat-card').waitFor();

    // A response from the previous room must not enter the new room state or clear its draft.
    await delayedChatProbe('切房后不得串入的旧消息',
      async () => playerPage.evaluate(() => {
        state.roomId = 999999;
        state.room = { id: 999999, match_number: 77, status: 'open', is_judge: false };
        state.chat = [];
        state.chatDraft = '新房间仍在编辑的草稿';
      }),
      async () => {
        const probe = await playerPage.evaluate(() => ({ chat: state.chat, draft: state.chatDraft }));
        assert.deepEqual(probe.chat, []);
        assert.equal(probe.draft, '新房间仍在编辑的草稿');
      });
    await playerPage.reload();
    await playerPage.locator('.chat-card').waitFor();

    // Pause the actual room refresh after a successful chat POST. The send handler must
    // compare the draft only after that refresh resolves, not before awaiting it.
    async function chatRefreshDraftProbe(sent, nextDraft) {
      await playerPage.evaluate(({ roomId }) => {
        const originalApi = api;
        const probe = { entered: false, release: null };
        const gate = new Promise(resolve => { probe.release = resolve; });
        window.chatRefreshProbe = probe;
        document.querySelector('#toast').textContent = '';
        let posted = false;
        api = async (url, options) => {
          const result = await originalApi(url, options);
          if (url === `/api/rooms/${roomId}/chat` && options?.method === 'POST') {
            posted = true;
          } else if (posted && url === `/api/rooms/${roomId}` && (!options?.method || options.method === 'GET')) {
            api = originalApi;
            probe.entered = true;
            await gate;
          }
          return result;
        };
      }, { roomId: rid });
      const input = playerPage.locator('#roomChatInput');
      await submit(playerPage, 'chat', { text: sent });
      await playerPage.waitForFunction(() => window.chatRefreshProbe?.entered === true);
      try {
        assert.equal(await input.inputValue(), sent);
        if (nextDraft !== null) await input.fill(nextDraft);
      } finally {
        await playerPage.evaluate(() => window.chatRefreshProbe.release());
      }
      await playerPage.waitForFunction(() => document.querySelector('#toast').textContent === '消息已发送');
      const expected = nextDraft === null ? '' : nextDraft;
      assert.equal(await playerPage.evaluate(() => state.chatDraft), expected);
      assert.equal(await input.inputValue(), expected);
      assert.equal(await playerPage.locator('.chat-body').filter({ hasText: sent }).count(), 1);
      await playerPage.evaluate(() => { delete window.chatRefreshProbe; });
    }
    await chatRefreshDraftProbe('刷新等待期间已发送的消息', '刷新等待期间新输入的未发送草稿');
    await chatRefreshDraftProbe('正常发送后应清空的原草稿', null);

    // Personal center is available from the room, survives refresh, and returns to the same room.
    await page.locator('[data-action="personal-center"]').first().click();
    const profileForm = page.locator('form[data-form="profile-name"]');
    await profileForm.waitFor();
    assert.equal(await profileForm.locator('[name="display_name"]').count(), 1);
    await profileForm.locator('[name="display_name"]').fill('改名后的房主');
    await profileForm.locator('[type="submit"]').click();
    await page.getByText('名字已更新', { exact: true }).waitFor();
    await page.reload();
    await page.locator('form[data-form="profile-name"]').waitFor();
    assert.equal(await page.locator('[name="display_name"]').inputValue(), '改名后的房主');
    await page.setViewportSize({ width: 390, height: 844 });
    await page.locator('#themeBtn').click();
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await screenshot(page, 'personal-center-mobile-dark.png');
    await page.locator('#themeBtn').click();
    await page.locator('[data-action="personal-back"]').click();
    await page.locator('.chat-card').waitFor();
    await page.locator('[data-action="room-view"][data-view="admin"]').click();

    await submit(page, 'question', { question: '第一场的问题' });
    await mutate(playerContext, base + '/answers', { text: '第一场的回答' });
    await submit(page, 'ai-answer', { answer: '第一场AI回答' });
    await page.locator('#judgeNotice[open]').waitFor();
    await page.locator('#judgeNoticeClose').click();
    await submit(page, 'verdict', { 'pred-A': 'AI', 'pred-B': 'Human', evidence: '判断依据' });
    await page.locator('[data-action="reveal"]').click();
    await page.locator('[data-action="restart-match"]').waitFor();
    await screenshot(page, 'host-finished-desktop.png');
    await page.locator('[data-action="room-view"][data-view="match"]').click();
    assert(await page.getByText('第一场的回答', { exact: true }).isVisible());
    const firstMatchNumber = await page.evaluate(() => state.room.match_number);
    await page.locator('[data-action="restart-match"]').click();
    await page.waitForFunction(previous => state.room?.match_number === previous + 1, firstMatchNumber);
    await page.locator('[data-action="room-view"][data-view="admin"]').click();
    await page.locator('form[data-form="question"]').waitFor();
    assert.equal(await page.locator('form[data-form="question"] textarea').inputValue(), '');
    assert.equal(await page.locator('#judgeNotice').getAttribute('open'), null);
    await submit(page, 'question', { question: '第二场的新问题' });
    await mutate(playerContext, base + '/answers', { text: '第二场人类回答' });
    await submit(page, 'ai-answer', { answer: '第二场AI回答' });
    // Round 1 completion reminder must appear again in match 2.
    await page.locator('#judgeNotice[open]').waitFor();
    await page.locator('#judgeNoticeClose').click();
    await submit(page, 'verdict', { 'pred-A': 'AI', 'pred-B': 'Human', evidence: '第二场依据' });
    await page.locator('[data-action="reveal"]').click();
    await page.locator('[data-action="restart-match"]').waitFor();
    const strangerContext = await browser.newContext({ viewport: { width: 390, height: 844 } });
    await mutate(strangerContext, '/api/register', { username: '不在该房间', password: 'stranger-password' });
    const stranger = await strangerContext.newPage();
    stranger.on('pageerror', error => errors.push(String(error)));
    await stranger.goto(site);
    const erase = stranger.locator(`[data-action="delete-records"][data-id="${rid}"]`);
    await erase.waitFor();
    assert(await stranger.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await screenshot(stranger, 'completed-rooms-mobile.png');
    stranger.once('dialog', dialog => dialog.dismiss());
    await erase.click();
    assert.equal((await (await hostContext.request.get(site + base)).json()).records_deleted, false);
    stranger.once('dialog', dialog => dialog.accept());
    await erase.click();
    await stranger.locator(`[data-action="delete-records"][data-id="${rid}"]`).waitFor({state:'detached'});
    assert.equal(await stranger.getByText('记录已清空', {exact:false}).count(),0);
    await page.getByRole('heading', { name: '开始下一场比赛', exact: true }).waitFor();
    assert.equal(await page.getByText('第二场人类回答', { exact: true }).count(), 0);
    await screenshot(page, 'host-records-cleared.png');
    const secondMatchNumber = await page.evaluate(() => state.room.match_number);
    await page.locator('[data-action="restart-match"]').click();
    await page.waitForFunction(previous => state.room?.match_number === previous + 1, secondMatchNumber);
    await page.locator('[data-action="room-view"][data-view="admin"]').click();
    await page.locator('form[data-form="question"]').waitFor();
    // Retained question remains startable if its only judge account is deleted.
    const formerJudgeContext = await browser.newContext();
    const formerJudge = await mutate(formerJudgeContext, '/api/register', { username: '临时裁判', password: 'judge-password' });
    await mutate(hostContext, base + '/judges/assign', { uid: formerJudge.uid, label: '留题裁判' });
    await mutate(formerJudgeContext, base + '/judge-questions', { text: '已删裁判保留的问题' });
    const adminContext = await browser.newContext();
    await mutate(adminContext, '/api/login', { uid: 'TL00000001', password: 'browser-password' });
    await mutate(adminContext, `/api/admin/users/${formerJudge.uid}`, { confirm: true }, 'DELETE');
    await page.locator('[data-action="room-view"][data-view="admin"]').click();
    await page.locator('[data-action="start-round"]').waitFor();
    await page.locator('[data-action="start-round"]').click();
    await page.locator('[data-action="room-view"][data-view="match"]').click();
    await page.locator('.question').filter({ hasText: '已删裁判保留的问题' }).waitFor();
    // Admin account controls and access to rooms owned by others.
    await page.locator('#logoutBtn').click();
    await page.locator('[data-action="toggle-legacy-login"]').click();
    await submit(page, 'login', { username: 'browser_admin', password: 'browser-password' });
    await page.locator('[data-action="manage-users"]').click();
    const row = page.locator('[data-account-uid="TL00000003"]');
    await row.locator('[data-action="toggle-password-reset"]').click();
    await row.locator('[name="password"]').fill('changed-password');
    await row.locator('[type="submit"]').click();
    await page.locator('#toast').filter({ hasText: '密码已修改' }).waitFor();
    assert.equal((await playerContext.request.get(site + '/api/me')).status(), 401);
    await page.setViewportSize({ width: 390, height: 844 });
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    assert.equal(await page.locator('.dimension-spiral-track').evaluate(
      node => getComputedStyle(node).animationName
    ), 'none');
    await screenshot(page, 'admin-accounts-mobile.png');
    await row.locator('[data-action="delete-account"]').click();
    await row.waitFor({ state: 'detached' });
    assert.equal((await playerContext.request.post(site + '/api/login', {
      data: { uid: 'TL00000003', password: 'changed-password' } })).status(), 401);
    await page.locator('[data-action="back"]').click();
    await page.locator(`[data-action="open"][data-id="${rid}"]`).click();
    await page.locator('[data-action="room-view"][data-view="admin"]').click();
    await page.getByRole('heading', { name: '参赛者管理', exact: true }).waitFor();
    assert.deepEqual(errors, []);
    console.log('Browser acceptance passed: ordinary hosts, reuse, global record deletion, admin accounts');
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
