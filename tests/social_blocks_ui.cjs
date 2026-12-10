// Real-browser acceptance for the personal-center block controls and social refresh.
const assert = require('node:assert/strict');
const { chromium } = require('playwright-core');
const site = process.argv[2];

async function register(context, username, displayName) {
  const response = await context.request.post(site + '/api/register', {
    data: { username, display_name: displayName, password: 'player-password' },
  });
  assert.equal(response.status(), 200, await response.text());
  return (await response.json()).uid;
}

async function login(context, uid) {
  const response = await context.request.post(site + '/api/login', {
    data: { uid, password: 'player-password' },
  });
  assert.equal(response.status(), 200, await response.text());
}

async function api(context, method, route, data = {}) {
  const meResponse = await context.request.get(site + '/api/me');
  const me = meResponse.ok() ? await meResponse.json() : null;
  const headers = {};
  if (method !== 'GET') {
    assert.ok(me?.user?.csrf, 'authenticated API request requires the current CSRF token');
    headers['X-CSRF-Token'] = me.user.csrf;
  }
  const response = await context.request.fetch(site + route, {
    method, headers, data: method === 'GET' ? undefined : data,
  });
  const payload = await response.json().catch(() => ({}));
  assert.ok(response.ok(), method + ' ' + route + ': ' + response.status() + ' ' + JSON.stringify(payload));
  return payload;
}

async function makeFriends(first, second, secondUid) {
  const request = await api(first, 'POST', '/api/friends/requests', { uid: secondUid });
  await api(second, 'POST', '/api/friends/requests/' + request.request_id + '/accept');
}

async function openProfile(page, uid, section) {
  await page.goto(site);
  await page.waitForFunction(expected => state.me?.user?.uid === expected, uid);
  await page.locator('#globalProfile').click();
  await page.locator('[data-profile-section="' + section + '"]').waitFor({ state: 'visible' });
  await page.locator('[data-profile-section="' + section + '"]').click();
  await page.locator('#profileContent').waitFor({ state: 'visible' });
}

(async () => {
  const browserOptions = { headless: true };
  if (process.env.PLAYWRIGHT_CHANNEL !== 'default') browserOptions.channel = process.env.PLAYWRIGHT_CHANNEL || 'msedge';
  const browser = await chromium.launch(browserOptions);
  const contexts = [];
  try {
    const makeContext = async () => {
      const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
      contexts.push(context);
      return context;
    };
    const a = await makeContext(), b = await makeContext(), c = await makeContext();
    const d = await makeContext(), e = await makeContext(), aSecond = await makeContext();
    const uidA = await register(a, 'block_browser_a', '拉黑浏览器 A');
    const uidB = await register(b, 'block_browser_b', '拉黑浏览器 B');
    const uidC = await register(c, 'block_browser_c', '拉黑浏览器 C');
    const uidD = await register(d, 'block_browser_d', '拉黑浏览器 D');
    const uidE = await register(e, 'block_browser_e', '拉黑浏览器 E');
    await login(aSecond, uidA);

    await makeFriends(a, b, uidB);
    await makeFriends(a, d, uidD);
    await api(a, 'PUT', '/api/friends/' + uidD + '/note', { note: '跨会话刷新后保留的备注' });
    await api(a, 'POST', '/api/messages/' + uidB, {
      text: 'B 的历史私信应保留', client_message_id: 'browser-block-b-history',
    });
    await api(a, 'POST', '/api/messages/' + uidD, {
      text: 'D 的历史私信应保留', client_message_id: 'browser-block-d-history',
    });

    const page = await a.newPage();
    const pageErrors = [];
    page.on('pageerror', error => pageErrors.push(String(error)));
    page.on('dialog', dialog => dialog.accept());
    await openProfile(page, uidA, 'friends');

    const friendRow = page.locator('#socialFriends > div').filter({ hasText: uidB });
    await friendRow.waitFor({ state: 'visible' });
    assert.equal(await friendRow.evaluate(el => el.classList.contains('row') && !el.classList.contains('feed-item')), true,
      'friend rows retain the flat PR34 list layout and PR35 block controls');
    await friendRow.locator('[data-action="social-block"]').click();
    await friendRow.waitFor({ state: 'detached' });
    const blockDetails = page.locator('#socialBlockDetails');
    if (!(await blockDetails.evaluate(el => el.open))) await blockDetails.locator('summary').click();
    await page.locator('#socialBlocks').getByText(uidB, { exact: true }).waitFor();
    assert.equal(await page.locator('#socialBlocks > .row').filter({ hasText: uidB }).count(), 1,
      'blacklist entries use the flat list layout');

    await page.locator('[data-action="toggle-friend-search"]').click();
    const searchInput = page.locator('form[data-form="friend-search"] input[name="uid"]');
    await searchInput.fill(uidC);
    await page.locator('form[data-form="friend-search"] button[type="submit"]').click();
    await page.locator('#friendSearchResult [data-action="social-block"]').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#friendSearchResult > .row').count(), 1,
      'UID search results retain the flat list layout with block controls');
    await page.locator('#friendSearchResult [data-action="social-block"]').click();
    await page.locator('#socialBlocks').getByText(uidC, { exact: true }).waitFor();

    // A second login session blocks E. The connected page must receive a generic
    // social refresh without losing the in-progress UID search draft.
    await searchInput.fill(uidE);
    await page.evaluate(() => {
      window.__communityRefreshCount = 0;
      const original = window.refreshCommunityRoomControls;
      window.refreshCommunityRoomControls = () => {
        window.__communityRefreshCount += 1;
        return original?.();
      };
      state.dmSocket?.close();
    });
    await page.waitForFunction(() => !state.dmSocket);
    // ASecond blocks E while A's account socket is disconnected. Reconnect
    // must fetch current social state and refresh the community invite controls.
    await api(aSecond, 'POST', '/api/me/blocks/' + uidE);
    await page.waitForFunction(() => state.dmSocket?.__sessionReady === true);
    await page.waitForFunction(() => window.__communityRefreshCount > 0);
    await page.locator('#socialBlocks').getByText(uidE, { exact: true }).waitFor();
    const dRowAfterRefresh = page.locator('#socialFriends > div').filter({ hasText: uidD });
    await dRowAfterRefresh.getByText('跨会话刷新后保留的备注', { exact: true }).waitFor();
    assert.equal(await searchInput.inputValue(), uidE, 'social refresh must preserve the UID search draft');

    await page.locator('[data-profile-section="messages"]').click();
    await page.locator('#socialConversations [data-action="dm-open"][data-uid="' + uidD + '"]').click();
    await page.locator('#dmFeed').getByText('D 的历史私信应保留', { exact: true }).waitFor();
    const dmDraft = 'D 会话中未发送的草稿';
    const dmInput = page.locator('#dmPanel form[data-form="dm-send"] textarea[name="text"]');
    await dmInput.fill(dmDraft);
    await page.locator('#dmPanel [data-action="social-block"][data-uid="' + uidD + '"]').click();
    await page.locator('#dmCompose').getByText(/当前无法发送私信，只能查看历史消息/).waitFor();
    assert.equal(await page.locator('#dmPanel textarea[name="text"]').count(), 0);
    await page.locator('#dmFeed').getByText('D 的历史私信应保留', { exact: true }).waitFor();

    await page.locator('#dmPanel [data-action="social-unblock"][data-uid="' + uidD + '"]').click();
    await page.locator('#dmPanel [data-action="social-block"][data-uid="' + uidD + '"]').waitFor({ state: 'visible' });

    // A block made in another login session must update the open DM header as
    // well as the read-only composer, without relying on a page reload.
    await api(aSecond, 'POST', '/api/me/blocks/' + uidD);
    await page.locator('#dmPanel [data-action="social-unblock"][data-uid="' + uidD + '"]').waitFor({ state: 'visible' });
    await page.locator('#dmCompose').getByText(/当前无法发送私信，只能查看历史消息/).waitFor();
    await page.locator('#dmPanel [data-action="social-unblock"][data-uid="' + uidD + '"]').click();
    await page.locator('#dmPanel [data-action="social-block"][data-uid="' + uidD + '"]').waitFor({ state: 'visible' });

    const reRequest = await api(d, 'POST', '/api/friends/requests', { uid: uidA });
    await api(aSecond, 'POST', '/api/friends/requests/' + reRequest.request_id + '/accept');
    const restoredComposer = page.locator('#dmPanel form[data-form="dm-send"] textarea[name="text"]');
    await restoredComposer.waitFor({ state: 'visible' });
    assert.equal(await restoredComposer.inputValue(), dmDraft,
      'the unsent DM draft must return after a new friendship is established');

    // A's block list is private. B and C are not blocked from interacting with
    // each other merely because A blocked both accounts.
    const bBlocks = await api(b, 'GET', '/api/me/blocks');
    assert.deepEqual(bBlocks.blocks, []);
    const searchAFromB = await (await b.request.get(site + '/api/users/search?uid=' + uidA)).json();
    assert.equal(searchAFromB.blocked_by_me, false);
    await makeFriends(b, c, uidC);
    await api(b, 'POST', '/api/messages/' + uidC, {
      text: '第三账号之间仍可私信', client_message_id: 'third-party-browser-message',
    });
    assert.equal((await api(b, 'GET', '/api/me/blocks')).blocks.length, 0);

    // Switch accounts in this same browser. The previous account's private
    // block list must not remain visible after logout and a new login.
    await page.locator('[data-profile-section="basic"]').click();
    await page.locator('[data-action="profile-logout"]').click();
    await page.waitForFunction(() => !state.me?.user);
    assert.deepEqual(await page.evaluate(() => state.blocks), []);
    assert.equal(await page.evaluate(() => state.blocksLoaded), false);
    const loginForm = page.locator('form[data-form="login"]');
    await loginForm.locator('input[name="uid"]').fill(uidB);
    await loginForm.locator('input[name="password"]').fill('player-password');
    await loginForm.locator('button[type="submit"]').click();
    await page.waitForFunction(expected => state.me?.user?.uid === expected, uidB);
    await page.locator('#globalProfile').click();
    await page.locator('[data-profile-section="friends"]').click();
    const bBlockDetails = page.locator('#socialBlockDetails');
    if (!(await bBlockDetails.evaluate(el => el.open))) await bBlockDetails.locator('summary').click();
    await page.locator('#socialBlocks').getByText('黑名单为空。', { exact: true }).waitFor();
    assert.equal(await page.locator('#socialBlocks').getByText(uidC, { exact: true }).count(), 0);
    assert.equal(await page.locator('#socialBlocks').getByText(uidE, { exact: true }).count(), 0);

    assert.deepEqual(pageErrors, []);
    const fs = require('node:fs');
    fs.mkdirSync('artifacts', { recursive: true });
    await page.screenshot({ path: 'artifacts/social-blocks-merged-friends.png', fullPage: true });
    console.log('Friend, search and DM block controls; private block list; read-only history; reconnect catch-up; note/search/DM draft preservation; account-switch and third-party isolation: passed');
  } finally {
    for (const context of contexts) await context.close().catch(() => {});
    await browser.close();
  }
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
