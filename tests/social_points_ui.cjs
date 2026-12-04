// Real-browser acceptance for name locking, friend workflows, DMs and account points.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright-core');
const [site] = process.argv.slice(2);
const artifacts = path.resolve(__dirname, '../artifacts');
fs.mkdirSync(artifacts, { recursive: true });

async function visible(locator) { await locator.waitFor({ state: 'visible' }); }
async function waitEnabled(page, locator) {
  for (let attempt = 0; attempt < 80; attempt++) {
    if (await locator.isEnabled()) return;
    await page.waitForTimeout(100);
  }
  throw new Error('Expected control to become enabled after match completion');
}
async function openCreateRoom(page) {
  const disclosure = page.locator('#createRoomDetails');
  if (await disclosure.count() && !(await disclosure.evaluate(el => el.open))) {
    await disclosure.locator('summary').click();
  }
}
async function clickSubmit(page, form) {
  if (form === 'room') await openCreateRoom(page);
  await page.locator(`form[data-form="${form}"] button[type="submit"]`).click();
}
async function register(page, username) {
  await page.getByRole('button', { name: '注册账号', exact: true }).click();
  await page.locator('[name="username"]').fill(username);
  await page.locator('[name="password"]').fill('browser-password');
  await clickSubmit(page, 'register');
  await visible(page.locator('#accountUid'));
  return (await page.locator('#accountUid').textContent()).trim();
}
async function api(page, method, route, body = {}, match = null) {
  return page.evaluate(async ({ method, route, body, match }) => {
    const meResponse = await fetch('/api/me');
    const me = await meResponse.json();
    const headers = {};
    if (method !== 'GET') {
      headers['Content-Type'] = 'application/json';
      headers['X-CSRF-Token'] = me.user.csrf;
      if (match !== null) headers['X-Match-Number'] = String(match);
    }
    const response = await fetch(route, {
      method,
      headers,
      body: method === 'GET' ? undefined : JSON.stringify(body ?? {}),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(`${method} ${route}: ${response.status} ${JSON.stringify(data)}`);
    return data;
  }, { method, route, body, match });
}
async function openPersonalCenter(page) {
  if(await page.locator('#profileContent').isVisible())return;
  await page.waitForFunction(()=>{const button=document.querySelector('#globalProfile');return !!button&&!button.disabled;});
  await page.locator('#globalProfile').click();
  await visible(page.locator('form[data-form="profile-name"]'));
}
async function section(page, name) {
  const menu=page.locator('[data-action="profile-menu"]');
  if(await menu.isVisible()&&await menu.getAttribute('aria-expanded')==='false')await menu.click();
  await page.locator(`[data-profile-section="${name}"]`).click();
}
async function closePersonalCenter(page) {
  await page.locator('[data-action="personal-back"]').click();
  await page.waitForFunction(()=>!location.hash.startsWith('#profile'));
  await page.waitForFunction(()=>{const button=document.querySelector('#globalProfile');return !!button&&!button.disabled;});
}
async function switchAccount(page, uid) {
  await logout(page);
  await visible(page.locator('form[data-form="login"]'));
  await page.locator('form[data-form="login"] [name="uid"]').fill(uid);
  await page.locator('form[data-form="login"] [name="password"]').fill('browser-password');
  await clickSubmit(page, 'login');
  await page.waitForFunction(expected => state.me?.user?.uid === expected, uid);
}
async function openFriendDm(page, uid) {
  await section(page, 'friends');
  await page.locator('#socialFriends [data-action="dm-open"][data-uid="' + uid + '"]').click();
  await visible(page.locator('form[data-form="dm-send"]'));
}

async function logout(page) {
  const button=page.locator('[data-action="profile-logout"]');
  if(!(await button.count())){
    const profile=page.locator('[data-action="personal-center"]');
    if(await profile.count()&&await profile.isEnabled())await profile.click();
  }
  if(!(await button.count())){
    const basic=page.locator('[data-profile-section="basic"]');
    if(await basic.count()){
      if(!(await basic.isVisible())){
        const menu=page.locator('[data-action="profile-menu"]');
        if(await menu.count()&&await menu.getAttribute('aria-expanded')==='false')await menu.click();
      }
      await basic.click();
    }
  }
  await button.waitFor({state:'visible'});
  await button.click();
  await page.locator('form[data-form="login"]').waitFor();
}

(async () => {
  const browserOptions = { headless: true };
  if (process.env.PLAYWRIGHT_CHANNEL !== 'default') browserOptions.channel = process.env.PLAYWRIGHT_CHANNEL || 'msedge';
  const browser = await chromium.launch(browserOptions);
  const contextA = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  const contextB = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  const contextC = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  const contextD = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  const pageA = await contextA.newPage();
  const pageB = await contextB.newPage();
  const pageC = await contextC.newPage();
  const pageD = await contextD.newPage();
  for (const page of [pageA, pageB, pageC, pageD]) page.setDefaultTimeout(10000);
  const errors = [];
  const dmRequests = [];
  const pendingGateReleases = [];
  pageA.on('request', request => {
    if (request.url().includes('/api/messages/')) dmRequests.push({ method: request.method(), url: request.url() });
  });
  for (const page of [pageA, pageB, pageC, pageD]) page.on('pageerror', error => errors.push(String(error)));
  try {
    await pageA.goto(site);
    await pageB.goto(site);
    await pageC.goto(site);
    const uidA = await register(pageA, '好友测试甲');
    const uidB = await register(pageB, '好友测试乙');
    const uidC = await register(pageC, '独立裁判丙');

    // Reproduce a social summary that becomes stale while the Friends page is opened.
    await pageD.routeWebSocket('**/ws/messages*', socket => socket.close({ code: 1011, reason: 'WebSocket unavailable in regression test' }));
    await pageD.goto(site);
    await visible(pageD.locator('form[data-form="login"]'));
    await pageD.locator('form[data-form="login"] [name="uid"]').fill(uidA);
    await pageD.locator('form[data-form="login"] [name="password"]').fill('browser-password');
    await clickSubmit(pageD, 'login');
    await pageD.waitForFunction(expected => state.me?.user?.uid === expected, uidA);

    let releaseSocialSnapshot;
    let signalSocialSnapshotCaptured;
    const socialSnapshotGate = new Promise(resolve => { releaseSocialSnapshot = resolve; });
    pendingGateReleases.push(releaseSocialSnapshot);
    const socialSnapshotCaptured = new Promise(resolve => { signalSocialSnapshotCaptured = resolve; });
    let holdFirstSocialSnapshot = true;
    await pageD.route('**/api/me/social', async route => {
      const response = await route.fetch();
      if (holdFirstSocialSnapshot) {
        holdFirstSocialSnapshot = false;
        signalSocialSnapshotCaptured();
        await socialSnapshotGate;
      }
      await route.fulfill({ response });
    });
    await openPersonalCenter(pageD);
    await socialSnapshotCaptured;
    await api(pageC, 'POST', '/api/friends/requests', { uid: uidA });
    await section(pageD, 'friends');
    await pageD.locator('#profileContent [data-profile-load]').getByText('正在加载…').waitFor();
    releaseSocialSnapshot();
    await pageD.locator('#socialRequests [data-action="friend-accept"]').waitFor();
    assert.equal(await pageD.locator('#socialRequests [data-action="friend-accept"]').count(), 1);
    await pageD.unroute('**/api/me/social');

    assert.equal(uidA, 'TL00000002');
    assert.equal(uidB, 'TL00000003');
    assert.equal(uidC, 'TL00000004');

    await openCreateRoom(pageA);
    await pageA.locator('form[data-form="room"] [name="title"]').fill('好友与积分浏览器验收');
    await clickSubmit(pageA, 'room');
    await pageA.waitForFunction(() => /^#room=\d+$/.test(location.hash));
    const roomHash = await pageA.evaluate(() => location.hash);
    const roomId = Number(roomHash.match(/room=(\d+)/)?.[1]);
    assert(roomId > 0);
    const room = await api(pageA, 'GET', `/api/rooms/${roomId}`);
    const base = `/api/rooms/${roomId}`;
    const hostJoin = await api(pageA, 'POST', '/api/join', { code: room.invite_code, role: 'player' });
    const playerJoin = await api(pageB, 'POST', '/api/join', { code: room.invite_code, role: 'player' });
    const judgeJoin = await api(pageC, 'POST', '/api/join', { code: room.invite_code, role: 'judge' });
    assert(hostJoin.alias && playerJoin.alias);
    assert.equal(judgeJoin.role, 'judge');

    await pageA.locator('[data-action="friend-from-room"]').waitFor();
    assert.equal(await pageA.locator('[data-action="personal-center"]').count(), 1);
    assert(await pageA.getByText('参赛者', { exact: false }).count() > 0);
    assert.equal(await pageA.getByText('房主管理台', { exact: false }).count(), 0);
    assert.equal(await pageA.getByText('人类玩家互相可见真实账号身份；裁判包仅含匿名代号。', { exact: false }).count(), 0);
    assert.equal(await pageA.getByText('真人裁判自行注册并使用 UID 登录', { exact: false }).count(), 0);
    assert.equal(await pageA.getByText('同一 UID 同时只能担任一个未完赛房间的真人裁判', { exact: false }).count(), 0);
    assert.equal(await pageA.getByText('所有真人 / AI 裁判的问题会统一汇总', { exact: false }).count(), 0);
    assert.equal(await pageA.getByText('仅本房间的人类参赛者、房主和管理员可见', { exact: false }).count(), 0);
    assert.equal(await pageA.getByText('实时同步中', { exact: false }).count(), 0);
    assert.equal(await pageA.getByText('仍需完成全部轮次', { exact: false }).count(), 0);
    assert.equal(await pageA.getByText('所有轮次已完成', { exact: false }).count(), 0);
    assert.equal(await pageA.getByText('所有裁判均已锁定判断', { exact: false }).count(), 0);
    assert.equal(await pageA.getByText('全部裁判已锁定', { exact: false }).count(), 0);
    assert.equal(await pageA.getByText('当前独立裁判的题目将在房主开启本轮作答后汇总', { exact: false }).count(), 0);

    await api(pageC, 'POST', base + '/judge-questions', { text: '独立裁判统一问题' }, 1);
    await api(pageA, 'POST', base + '/start', {}, 1);
    const judgeChatStatus = await pageC.evaluate(async roomId => {
      const response = await fetch('/api/rooms/' + roomId + '/chat?match_number=1');
      return response.status;
    }, roomId);
    assert.equal(judgeChatStatus, 403);
    await openPersonalCenter(pageA);
    await openPersonalCenter(pageB);
    await openPersonalCenter(pageC);
    await pageA.waitForTimeout(500);
    await pageB.waitForTimeout(500);
    await pageC.waitForTimeout(500);
    const nameA = pageA.locator('form[data-form="profile-name"] input[name="display_name"]');
    const nameB = pageB.locator('form[data-form="profile-name"] input[name="display_name"]');
    const nameC = pageC.locator('form[data-form="profile-name"] input[name="display_name"]');
    for (const page of [pageA, pageB, pageC]) await visible(page.getByText('比赛进行中，暂不能修改名字'));
    assert.equal(await nameA.isDisabled(), true);
    assert.equal(await nameB.isDisabled(), true);
    assert.equal(await nameC.isDisabled(), true);
    assert.equal(await pageA.locator('form[data-form="profile-name"] button[type="submit"]').isDisabled(), true);

    await section(pageA, 'friends');
    await pageA.locator('[data-action="toggle-friend-search"]').click();
    const search = pageA.locator('form[data-form="friend-search"]');
    await search.locator('[name="uid"]').fill(uidB);
    await clickSubmit(pageA, 'friend-search');
    await pageA.locator('#friendSearchResult [data-action="friend-add"]').waitFor();
    await search.locator('[name="uid"]').fill(uidA);
    await clickSubmit(pageA, 'friend-search');
    await search.getByText('不能添加自己为好友。').waitFor();
    assert.equal(await pageA.locator('#friendSearchResult').innerText(), '');
    await search.locator('[name="uid"]').fill('TL99999999');
    await clickSubmit(pageA, 'friend-search');
    await search.getByText('未找到该用户。').waitFor();
    await search.locator('[name="uid"]').fill(uidB);
    await clickSubmit(pageA, 'friend-search');
    await pageA.locator('#friendSearchResult [data-action="friend-add"]').click();
    await pageB.locator('#toast').filter({hasText:'收到新的好友申请'}).waitFor();
    await pageB.locator('[data-profile-badge="friends"]').filter({hasText:'1 待处理'}).waitFor();
    assert(await nameB.isVisible());
    await section(pageB, 'friends');
    await pageB.locator('[data-action="friend-accept"]').click();
    await section(pageA, 'friends');
    await pageA.locator(`[data-action="friend-note"][data-uid="${uidB}"]`).waitFor();
    pageA.once('dialog', dialog => dialog.accept('仅我可见的备注'));
    await pageA.locator(`[data-action="friend-note"][data-uid="${uidB}"]`).click();
    await visible(pageA.getByText('仅我可见的备注').first());
    await pageA.locator(`[data-action="friend-reset-note"][data-uid="${uidB}"]`).click();
    await visible(pageA.locator('#toast').filter({ hasText: '已恢复为对方当前名字' }));
    await visible(pageA.getByText('好友测试乙').first());

    await section(pageC, 'friends');
    await pageC.locator('[data-action="toggle-friend-search"]').click();
    await pageC.locator('form[data-form="friend-search"] input[name="uid"]').fill(uidB);
    await clickSubmit(pageC, 'friend-search');
    await pageC.locator('#friendSearchResult [data-action="friend-add"]').click();
    await pageB.locator('[data-action="friend-accept"]').waitFor();
    await pageB.locator('[data-action="friend-accept"]').first().click();
    await section(pageC, 'friends');
    await pageC.locator(`#socialFriends [data-action="dm-open"][data-uid="${uidB}"]`).waitFor();

    await closePersonalCenter(pageA);
    await closePersonalCenter(pageB);
    await pageA.waitForFunction(() => state.dmSocket?.__sessionReady);
    await pageB.waitForFunction(() => state.dmSocket?.__sessionReady);

    for (let index = 1; index <= 51; index++) {
      const sequence = String(index).padStart(2, '0');
      await api(pageB, 'POST', '/api/messages/' + encodeURIComponent(uidA), {
        text: '分页消息 ' + sequence,
        client_message_id: 'social-points-pagination-' + sequence,
      });
    }

    await openPersonalCenter(pageA);
    await openFriendDm(pageA, uidB);
    const dmFormA = pageA.locator('form[data-form="dm-send"]');
    await visible(dmFormA);
    await pageA.waitForFunction(() => state.dmMessages.length === 50 && state.dmHasMore);
    await pageA.locator('[data-action="dm-older"]').click();
    await pageA.waitForFunction(() => state.dmMessages.length === 51 && !state.dmHasMore);
    assert.equal(await pageA.evaluate(() => state.dmMessages[0]?.text), '分页消息 01');
    assert.equal(await pageA.evaluate(() => state.dmMessages.at(-1)?.text), '分页消息 51');

    const messageText = '<img src=x onerror=alert(1)>私信纯文本';
    const dmInputA = dmFormA.locator('textarea[name="text"]');
    const overLimit = '字'.repeat(2000) + '🙂';
    await dmInputA.focus();
    await pageA.keyboard.insertText(overLimit);
    await clickSubmit(pageA, 'dm-send');
    await dmFormA.getByText('消息不能超过 2000 字').waitFor();
    await dmFormA.getByText('2001 / 2000 字').waitFor();
    assert.equal(await dmInputA.inputValue(), overLimit);
    assert.equal(dmRequests.filter(r => r.method === 'POST' && r.url.endsWith('/api/messages/' + uidB)).length, 0);
    await dmFormA.screenshot({path:path.join(artifacts,'dm-2001-rejected.png'), animations:'disabled'});
    await dmInputA.fill('　 \n');
    await clickSubmit(pageA, 'dm-send');
    await dmFormA.getByText('请输入消息，不能只包含空白。').waitFor();
    await dmInputA.fill(messageText);
    await section(pageA, 'basic');
    const passwordFormA = pageA.locator('form[data-form="change-password"]');
    await passwordFormA.locator('[name="current_password"]').fill('current-password-probe');
    await passwordFormA.locator('[name="new_password"]').fill('new-password-probe');
    await passwordFormA.locator('[name="confirm_password"]').fill('confirm-password-probe');
    await clickSubmit(pageA, 'change-password');
    await passwordFormA.getByText('两次输入的新密码不一致。').waitFor();
    await passwordFormA.locator('[name="new_password"]').focus();
    const incomingDraftProbe = '来自乙的实时同步测试';
    await api(pageB, 'POST', '/api/messages/' + encodeURIComponent(uidA), {
      text: incomingDraftProbe,
      client_message_id: 'social-points-browser-draft-probe',
    });
    await pageA.locator('#toast').filter({hasText:'收到新的私信'}).waitFor();
    await pageA.locator('[data-profile-badge="messages"]').filter({hasText:'1 未读'}).waitFor();
    assert.equal(await passwordFormA.locator('[name="current_password"]').inputValue(), 'current-password-probe');
    assert.equal(await passwordFormA.locator('[name="new_password"]').inputValue(), 'new-password-probe');
    assert.equal(await passwordFormA.locator('[name="confirm_password"]').inputValue(), 'confirm-password-probe');
    assert.equal(await pageA.evaluate(() => document.activeElement?.getAttribute('name')), 'new_password');
    await pageA.screenshot({path:path.join(artifacts,'dm-notification-keeps-password-focus.png'), animations:'disabled'});
    await pageA.bringToFront();
    await section(pageA, 'messages');
    await dmFormA.waitFor();
    assert.equal(await dmInputA.inputValue(), messageText);
    await pageA.locator('.dm-message').filter({hasText:incomingDraftProbe}).waitFor();
    await pageA.locator('[data-profile-badge="messages"]').waitFor({state:'hidden'});
    await dmInputA.focus();
    await pageA.evaluate(() => { document.querySelector('#toast').textContent = ''; });
    const visibleMessage = '当前会话直接追加';
    const visiblePayload = await api(pageB, 'POST', '/api/messages/' + encodeURIComponent(uidA), {
      text:visibleMessage, client_message_id:'social-points-browser-open-dm'
    });
    await pageA.locator('.dm-message').filter({hasText:visibleMessage}).waitFor();
    await pageA.evaluate(({uid,entry}) => state.dmSocket.onmessage({
      data:JSON.stringify({type:'dm_message',other_uid:uid,message:{...entry,mine:false}})
    }), {uid:uidB,entry:visiblePayload.message});
    assert.equal(await pageA.locator('.dm-message').filter({hasText:visibleMessage}).count(), 1);
    assert.equal(await pageA.locator('#toast').innerText(), '');
    assert.equal(await dmInputA.inputValue(), messageText);
    assert.equal(await dmInputA.evaluate(el => el === document.activeElement), true);
    await pageA.evaluate(() => {
      window.__dmSubmitEvents = [];
      document.querySelector('#app')?.addEventListener('submit', event => {
        const form = event.target.closest('form[data-form]');
        if (form?.dataset.form === 'dm-send') {
          window.__dmSubmitEvents.push({
            uid: form.dataset.uid,
            textLength: form.querySelector('textarea[name="text"]')?.value.length,
            defaultPrevented: event.defaultPrevented,
          });
        }
      }, true);
    });
    const sendResponsePromise = pageA.waitForResponse(response =>
      response.url().endsWith('/api/messages/' + encodeURIComponent(uidB)) && response.request().method() === 'POST');
    await dmFormA.locator('button[type="submit"]').click();
    let sendResponse;
    try {
      sendResponse = await sendResponsePromise;
    } catch (error) {
      const debug = await pageA.evaluate(() => ({
        dmUid: state.dmUid,
        dmPending: state.dmPending,
        dmMessages: state.dmMessages,
        toast: document.querySelector('#toast')?.textContent || '',
        submitEvents: window.__dmSubmitEvents || [],
        formCount: document.querySelectorAll('form[data-form="dm-send"]').length,
        form: document.querySelector('form[data-form="dm-send"]')?.outerHTML || null,
        buttonDisabled: document.querySelector('form[data-form="dm-send"] button[type="submit"]')?.disabled ?? null,
        textareaValue: document.querySelector('form[data-form="dm-send"] textarea[name="text"]')?.value ?? null,
        cryptoType: typeof crypto,
        randomUUIDType: typeof crypto?.randomUUID,
      }));
      throw new Error('DM send request missing: ' + JSON.stringify({ debug, dmRequests, pageErrors: errors, cause: error.message }));
    }
    const sendResult = await sendResponse.json();
    assert.equal(sendResponse.status(), 200, JSON.stringify(sendResult));
    const persistedMessages = await api(pageA, 'GET', '/api/messages/' + encodeURIComponent(uidB));
    assert(persistedMessages.messages.some(message => message.text.includes('私信纯文本')), JSON.stringify(persistedMessages));
    await pageA.waitForFunction(uid => state.dmUid === uid && state.dmMessages.some(message => message.text.includes('私信纯文本')), uidB).catch(async error => {
      const debug = await pageA.evaluate(() => ({
        dmUid: state.dmUid,
        dmMessages: state.dmMessages,
        dmLoadVersion: state.dmLoadVersion,
        dmPending: state.dmPending,
        dmSocketState: state.dmSocket?.readyState,
        toast: document.querySelector('#toast')?.textContent || '',
        conversations: state.social?.conversations || [],
      }));
      throw new Error('DM client state did not update: ' + JSON.stringify(debug) + '; ' + error.message);
    });
    await pageA.locator('.dm-message.mine').filter({ hasText: '私信纯文本' }).waitFor();
    assert.equal(await pageA.locator('#dmPanel img').count(), 0);

    await openPersonalCenter(pageB);
    await openFriendDm(pageB, uidA);
    await pageB.locator('.dm-message:not(.mine)').filter({ hasText: '私信纯文本' }).waitFor();
    assert.equal(await pageB.locator('#dmPanel img').count(), 0);

    // A message missed while disconnected is recovered on reconnect. Reading it
    // in a second tab updates the counters in this tab without opening a DM here.
    await section(pageA,'models');
    await pageA.evaluate(() => state.dmSocket.close());
    await pageA.waitForFunction(() => !state.dmSocket);
    const missed = '断线期间收到的消息';
    await api(pageB,'POST','/api/messages/'+uidA,{
      text:missed,client_message_id:'social-points-offline-dm'
    });
    await pageA.waitForFunction(() => state.dmSocket?.__sessionReady);
    await pageA.locator('[data-profile-badge="messages"]').filter({hasText:'1 未读'}).waitFor();
    assert(await pageA.locator('[data-profile-section="models"][aria-current="page"]').isVisible());
    const otherTab=await contextA.newPage();
    otherTab.on('pageerror', error=>errors.push(String(error)));
    await otherTab.goto(site+'/#profile?section=friends');
    await otherTab.bringToFront();
    await otherTab.locator('#socialFriends [data-action="dm-open"][data-uid="'+uidB+'"]').click();
    await otherTab.locator('.dm-message').filter({hasText:missed}).waitFor();
    await pageA.locator('[data-profile-badge="messages"]').waitFor({state:'hidden'});
    await otherTab.close();
    await pageA.bringToFront();
    await section(pageA,'messages');
    const exactLimit = '字'.repeat(1999)+'🙂';
    await dmInputA.fill(exactLimit);
    await dmFormA.getByText('2000 / 2000 字',{exact:true}).waitFor();
    await clickSubmit(pageA,'dm-send');
    await pageB.locator('.dm-message:not(.mine)').filter({hasText:exactLimit}).waitFor();

    await api(pageA, 'POST', base + '/answers', { text: '房主回答' }, 1);
    await api(pageB, 'POST', base + '/answers', { text: '玩家回答' }, 1);
    await api(pageC, 'POST', base + '/judge-verdict', {
      predictions: { [hostJoin.alias]: 'AI', [playerJoin.alias]: 'Human' },
      evidence: '浏览器验收独立裁判判决',
      confidence: 75,
    }, 1);
    await closePersonalCenter(pageA);
    const judgeNotice = pageA.locator('#judgeNotice');
    await judgeNotice.waitFor({ state: 'visible' });
    await pageA.locator('#judgeNoticeClose').click();
    pageA.once('dialog', dialog => dialog.accept());
    await pageA.locator('[data-action="reveal"]').click();
    await pageA.locator('#match-results-title').waitFor();
    assert.equal(await pageA.locator('#match-results-title').innerText(), '多裁判独立判决结果');
    assert(await pageA.locator('#match-results').getByText('浏览器验收独立裁判判决').isVisible());
    await pageA.locator('#match-results').screenshot({path:path.join(artifacts,'ordinary-host-revealed-human-judge.png'), animations:'disabled'});
    for (const p of [pageB, pageC]) {
      await section(p, 'basic');
      await waitEnabled(p,p.locator('form[data-form="profile-name"] [name="display_name"]'));
      assert.equal(await p.getByText('比赛进行中，暂不能修改名字').isVisible(), false);
    }
    await pageA.locator('[data-action="friend-from-room"]').click();
    await pageA.getByText('已经是好友', { exact: false }).waitFor();
    await pageA.locator('.account-points-result').waitFor();
    assert.equal(await pageA.locator('.account-points-result').getByText('+10 分').count(), 1);
    assert.equal(await pageA.locator('.account-points-result').getByText('更新后总积分').count(), 1);
    await pageA.getByText('MATCH ACCURACY / 比赛识别统计').waitFor();

    await pageB.goto(site + '/#room=' + roomId);
    await pageB.locator('.account-points-result').waitFor();
    assert.equal(await pageB.locator('.account-points-result').getByText('-10 分').count(), 1);

    await pageA.setViewportSize({ width: 390, height: 844 });
    await pageA.getByRole('button', { name: '个人中心', exact: true }).click();
    await section(pageA, 'friends');
    const mobileSearch=pageA.locator('form[data-form="friend-search"]');
    if(!(await mobileSearch.count()))await pageA.locator('[data-action="toggle-friend-search"]').click();
    await visible(mobileSearch);
    assert(await pageA.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    const themeButton = pageA.locator('#themeBtn');
    await themeButton.click();
    assert.equal(await pageA.locator('body').getAttribute('data-theme'), 'dark');
    assert(await pageA.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await pageA.screenshot({ path: path.join(artifacts, 'social-points-mobile-dark.png'), fullPage: true, animations: 'disabled' });
    await themeButton.click();
    assert.equal(await pageA.locator('body').getAttribute('data-theme'), 'light');
    await pageA.screenshot({ path: path.join(artifacts, 'social-points-mobile.png'), fullPage: true, animations: 'disabled' });
    await pageB.screenshot({ path: path.join(artifacts, 'social-points-result-desktop.png'), fullPage: true, animations: 'disabled' });
    await pageC.screenshot({ path: path.join(artifacts, 'social-points-independent-judge.png'), fullPage: true, animations: 'disabled' });

    // Reopen A-B before delaying its send response, then switch this browser to C and open C-B.
    await openFriendDm(pageA, uidB);
    const delayedDmForm = pageA.locator('form[data-form="dm-send"]');
    await visible(delayedDmForm);
    const delayedText = 'A 账号切换后的迟到私信';
    let releaseDelayedResponse, signalDelayedFetchStarted;
    const delayedGate = new Promise(resolve => { releaseDelayedResponse = resolve; });
    pendingGateReleases.push(releaseDelayedResponse);
    const delayedPath = '/api/messages/' + encodeURIComponent(uidB);
    const delayedRequestPromise = pageA.waitForRequest(request =>
      request.url().endsWith(delayedPath) && request.method() === 'POST', { timeout: 10000 });
    const delayedFetchStartedPromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for delayed DM upstream request')), 10000);
      signalDelayedFetchStarted = () => { clearTimeout(timer); resolve(); };
    });
    await pageA.route('**/api/messages/' + uidB, async route => {
      if (route.request().method() !== 'POST') { await route.continue(); return; }
      // Start the upstream request while account A is still authenticated.
      // Hold only delivery of its response until after the browser switches to C.
      const responsePromise = route.fetch();
      signalDelayedFetchStarted();
      const response = await responsePromise;
      await delayedGate;
      await route.fulfill({ response });
    });
    await delayedDmForm.locator('textarea[name="text"]').fill(delayedText);
    await delayedDmForm.locator('button[type="submit"]').click();
    try {
      await delayedRequestPromise;
      await delayedFetchStartedPromise;
    } catch (error) {
      const debug = await pageA.evaluate(() => ({
        uid: state.me?.user?.uid,
        dmUid: state.dmUid,
        dmPending: state.dmPending,
        form: (() => {
          const form = document.querySelector('form[data-form="dm-send"]');
          if (!form) return null;
          const textarea = form.querySelector('textarea[name="text"]');
          const submit = form.querySelector('button[type="submit"]');
          return {
            valid: form.checkValidity(),
            uid: form.dataset.uid,
            textLength: textarea?.value.length ?? null,
            submitDisabled: submit?.disabled ?? null
          };
        })()
      }));
      throw new Error('Delayed DM POST was not issued: ' + JSON.stringify(debug) + '; ' + error.message);
    }
    // The upstream response may already be ready, but route.fulfill is held
    // until after the account switch; register before releasing that gate.
    const delayedResponsePromise = pageA.waitForResponse(response =>
      response.url().endsWith(delayedPath) && response.request().method() === 'POST', { timeout: 30000 });
    await logout(pageA);
    await pageA.locator('form[data-form="login"]').waitFor();
    await pageA.locator('form[data-form="login"] [name="uid"]').fill(uidC);
    await pageA.locator('form[data-form="login"] [name="password"]').fill('browser-password');
    await clickSubmit(pageA, 'login');
    await pageA.waitForFunction(uid => state.me?.user?.uid === uid, uidC);
    await openPersonalCenter(pageA);
    await openFriendDm(pageA, uidB);
    await pageA.waitForFunction(uid => state.dmUid === uid, uidB);
    assert.equal(await pageA.locator('.dm-message').filter({ hasText: delayedText }).count(), 0);
    releaseDelayedResponse();
    const delayedResponse = await delayedResponsePromise;
    assert.equal(delayedResponse.status(), 200);
    // Flush the response's fetch continuation before asserting the new account's UI.
    await pageA.evaluate(() => new Promise(resolve =>
      requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.equal(await pageA.evaluate(text => state.dmMessages.some(message => message.text === text), delayedText), false);
    assert.equal(await pageA.locator('.dm-message').filter({ hasText: delayedText }).count(), 0);
    assert.equal(await pageA.evaluate(() => state.me?.user?.uid), uidC);
    await pageA.unroute('**/api/messages/' + uidB);
    // A delayed profile-name response from the previous account must not replace the next login.
    const profileAccountC = await pageA.evaluate(() => ({
      uid: state.me?.user?.uid,
      csrf: state.me?.user?.csrf,
    }));
    assert.equal(profileAccountC.uid, uidC);
    let releaseProfileResponse;
    let signalProfileResponseReady;
    const profileGate = new Promise(resolve => { releaseProfileResponse = resolve; });
    pendingGateReleases.push(releaseProfileResponse);
    const profileResponseReady = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for delayed profile-name response')), 10000);
      signalProfileResponseReady = status => { clearTimeout(timer); resolve(status); };
    });
    await pageA.route('**/api/me/profile', async route => {
      if (route.request().method() !== 'PUT') { await route.continue(); return; }
      const response = await route.fetch();
      signalProfileResponseReady(response.status());
      await profileGate;
      await route.fulfill({ response });
    });
    await section(pageA, 'basic');
    await pageA.locator('form[data-form="profile-name"] input[name="display_name"]').fill('C账号迟到改名');
    await clickSubmit(pageA, 'profile-name');
    assert.equal(await profileResponseReady, 200);
    await switchAccount(pageA, uidA);
    const accountAAfterLogin = await pageA.evaluate(() => ({
      uid: state.me?.user?.uid,
      csrf: state.me?.user?.csrf,
      displayName: state.me?.user?.display_name,
    }));
    assert.equal(accountAAfterLogin.uid, uidA);
    releaseProfileResponse();
    await pageA.waitForTimeout(250);
    assert.equal(await pageA.evaluate(() => state.me?.user?.uid), uidA);
    assert.equal(await pageA.evaluate(() => state.me?.user?.csrf), accountAAfterLogin.csrf);
    assert.equal(await pageA.evaluate(() => state.me?.user?.display_name), accountAAfterLogin.displayName);
    assert.equal(await pageA.evaluate(() => location.hash), '');
    await pageA.unroute('**/api/me/profile');

    // A delayed name_lock_updated refresh must not overwrite the account logged in afterward.
    if (await pageB.locator('#profileContent').count()) await section(pageB,'basic');
    else await openPersonalCenter(pageB);
    await visible(pageB.locator('form[data-form="profile-name"]'));
    await pageB.waitForFunction(() => state.dmSocket?.__sessionReady);
    await pageB.evaluate(() => { window.__previousDmSocket = state.dmSocket; });

    let releaseNameLockResponse;
    let signalNameLockResponseReady;
    const nameLockGate = new Promise(resolve => { releaseNameLockResponse = resolve; });
    pendingGateReleases.push(releaseNameLockResponse);
    const nameLockResponseReady = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for delayed name_lock_updated refresh')), 10000);
      signalNameLockResponseReady = status => { clearTimeout(timer); resolve(status); };
    });
    let holdNextMeResponse = true;
    await pageB.route('**/api/me', async route => {
      if (holdNextMeResponse && route.request().method() === 'GET') {
        holdNextMeResponse = false;
        const response = await route.fetch();
        signalNameLockResponseReady(response.status());
        await nameLockGate;
        await route.fulfill({ response });
        return;
      }
      await route.continue();
    });
    await pageB.evaluate(() => {
      if (!state.dmSocket || state.dmSocket.readyState !== WebSocket.OPEN) {
        throw new Error('Expected an open personal-center WebSocket');
      }
      state.dmSocket.onmessage({ data: JSON.stringify({ type: 'name_lock_updated' }) });
    });
    assert.equal(await nameLockResponseReady, 200);
    await switchAccount(pageB, uidC);
    await openPersonalCenter(pageB);
    await pageB.waitForFunction(() => state.dmSocket?.__sessionReady);
    const accountCAfterLogin = await pageB.evaluate(() => ({
      uid: state.me?.user?.uid,
      csrf: state.me?.user?.csrf,
      displayName: state.me?.user?.display_name,
    }));
    assert.equal(accountCAfterLogin.uid, uidC);
    assert.equal(await pageB.evaluate(() => state.dmSocket !== window.__previousDmSocket), true);
    releaseNameLockResponse();
    await pageB.waitForTimeout(250);
    assert.equal(await pageB.evaluate(() => state.me?.user?.uid), uidC);
    assert.equal(await pageB.evaluate(() => state.me?.user?.csrf), accountCAfterLogin.csrf);
    assert.equal(await pageB.evaluate(() => state.me?.user?.display_name), accountCAfterLogin.displayName);
    assert.equal(
      await pageB.locator('form[data-form="profile-name"] input[name="display_name"]').inputValue(),
      accountCAfterLogin.displayName,
    );
    await pageB.unroute('**/api/me');

    // A delayed name-lock refresh must not replace the room after leaving the personal center.
    await pageB.goto(site + '/#room=' + roomId);
    await pageB.waitForFunction(id => state.roomId === id, roomId);
    await pageB.waitForFunction(id => state.room?.id === id, roomId);
    const roomJudgeNotice = pageB.locator('#judgeNotice');
    if (await roomJudgeNotice.isVisible().catch(() => false)) {
      await pageB.locator('#judgeNoticeClose').click();
      await roomJudgeNotice.waitFor({ state: 'hidden' });
    }
    await openPersonalCenter(pageB);
    await pageB.waitForFunction(() => state.dmSocket?.__sessionReady);
    await pageB.waitForTimeout(200);
    let releaseRoomNameLockResponse;
    let signalRoomNameLockResponseReady;
    const roomNameLockGate = new Promise(resolve => { releaseRoomNameLockResponse = resolve; });
    pendingGateReleases.push(releaseRoomNameLockResponse);
    const roomNameLockResponseReady = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for delayed room name-lock refresh')), 10000);
      signalRoomNameLockResponseReady = status => { clearTimeout(timer); resolve(status); };
    });
    let holdRoomNameLockResponse = true;
    await pageB.route('**/api/me', async route => {
      if (holdRoomNameLockResponse && route.request().method() === 'GET') {
        holdRoomNameLockResponse = false;
        const response = await route.fetch();
        signalRoomNameLockResponseReady(response.status());
        await roomNameLockGate;
        await route.fulfill({ response });
        return;
      }
      await route.continue();
    });
    await pageB.evaluate(() => {
      if (!state.dmSocket || state.dmSocket.readyState !== WebSocket.OPEN) {
        throw new Error('Expected an open personal-center WebSocket before returning to the room');
      }
      state.dmSocket.onmessage({ data: JSON.stringify({ type: 'name_lock_updated' }) });
    });
    assert.equal(await roomNameLockResponseReady, 200);
    await closePersonalCenter(pageB);
    await pageB.waitForFunction(id => location.hash === '#room=' + id && state.roomId === id, roomId);
    assert.equal(await pageB.locator('form[data-form="profile-name"]').count(), 0);
    releaseRoomNameLockResponse();
    await pageB.waitForTimeout(250);
    assert.equal(await pageB.evaluate(() => location.hash), '#room=' + roomId);
    assert.equal(await pageB.evaluate(() => state.roomId), roomId);
    assert.equal(await pageB.locator('form[data-form="profile-name"]').count(), 0);
    await pageB.unroute('**/api/me');

    // A delayed successful /api/me response from an old 1008 close must not replace the next account.
    await openPersonalCenter(pageA);
    await pageA.waitForFunction(() => state.dmSocket?.__sessionReady);
    let releaseCloseSuccessResponse;
    let signalCloseSuccessResponseReady;
    const closeSuccessGate = new Promise(resolve => { releaseCloseSuccessResponse = resolve; });
    pendingGateReleases.push(releaseCloseSuccessResponse);
    const closeSuccessReady = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for delayed 1008 success response')), 10000);
      signalCloseSuccessResponseReady = status => { clearTimeout(timer); resolve(status); };
    });
    let holdCloseSuccessResponse = true;
    await pageA.route('**/api/me', async route => {
      if (holdCloseSuccessResponse && route.request().method() === 'GET') {
        holdCloseSuccessResponse = false;
        const response = await route.fetch();
        signalCloseSuccessResponseReady(response.status());
        await closeSuccessGate;
        await route.fulfill({ response });
        return;
      }
      await route.continue();
    });
    await pageA.evaluate(() => {
      const ws = state.dmSocket;
      if (!ws || ws.readyState !== WebSocket.OPEN || typeof ws.onclose !== 'function') {
        throw new Error('Expected a live personal-center WebSocket close handler');
      }
      void ws.onclose({ code: 1008, reason: 'test stale close' });
      ws.close();
    });
    assert.equal(await closeSuccessReady, 200);
    await switchAccount(pageA, uidB);
    const accountBAfterClose = await pageA.evaluate(() => ({
      uid: state.me?.user?.uid,
      csrf: state.me?.user?.csrf,
      epoch: state.personalModelEpoch,
    }));
    assert.equal(accountBAfterClose.uid, uidB);
    releaseCloseSuccessResponse();
    await pageA.waitForTimeout(200);
    assert.equal(await pageA.evaluate(() => state.me?.user?.uid), uidB);
    assert.equal(await pageA.evaluate(() => state.me?.user?.csrf), accountBAfterClose.csrf);
    assert.equal(await pageA.evaluate(() => state.personalModelEpoch), accountBAfterClose.epoch);
    await pageA.unroute('**/api/me');

    // A delayed 401 from an old 1008 close must not clear the next account either.
    await openPersonalCenter(pageA);
    await pageA.waitForFunction(() => state.dmSocket?.__sessionReady);
    let releaseCloseFailureResponse;
    let signalCloseFailureResponseReady;
    const closeFailureGate = new Promise(resolve => { releaseCloseFailureResponse = resolve; });
    pendingGateReleases.push(releaseCloseFailureResponse);
    const closeFailureReady = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for delayed 1008 failure response')), 10000);
      signalCloseFailureResponseReady = () => { clearTimeout(timer); resolve(); };
    });
    let holdCloseFailureResponse = true;
    await pageA.route('**/api/me', async route => {
      if (holdCloseFailureResponse && route.request().method() === 'GET') {
        holdCloseFailureResponse = false;
        signalCloseFailureResponseReady();
        await closeFailureGate;
        await route.fulfill({
          status: 401,
          contentType: 'application/json',
          body: JSON.stringify({ detail: '登录会话已失效。' }),
        });
        return;
      }
      await route.continue();
    });
    await pageA.evaluate(() => {
      const ws = state.dmSocket;
      if (!ws || ws.readyState !== WebSocket.OPEN || typeof ws.onclose !== 'function') {
        throw new Error('Expected a live personal-center WebSocket close handler');
      }
      void ws.onclose({ code: 1008, reason: 'test stale close' });
      ws.close();
    });
    await closeFailureReady;
    await switchAccount(pageA, uidC);
    const accountCAfterClose = await pageA.evaluate(() => ({
      uid: state.me?.user?.uid,
      csrf: state.me?.user?.csrf,
      epoch: state.personalModelEpoch,
    }));
    assert.equal(accountCAfterClose.uid, uidC);
    releaseCloseFailureResponse();
    await pageA.waitForTimeout(200);
    assert.equal(await pageA.evaluate(() => state.me?.user?.uid), uidC);
    assert.equal(await pageA.evaluate(() => state.me?.user?.csrf), accountCAfterClose.csrf);
    assert.equal(await pageA.evaluate(() => state.personalModelEpoch), accountCAfterClose.epoch);
    await pageA.unroute('**/api/me');

    assert.deepEqual(errors, []);
  } finally {
    for (const release of pendingGateReleases) {
      try { release(); } catch {}
    }
    await Promise.all([
      contextA.close().catch(() => {}),
      contextB.close().catch(() => {}),
      contextC.close().catch(() => {}),
      contextD.close().catch(() => {}),
    ]);
    await browser.close().catch(() => {});
  }
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
