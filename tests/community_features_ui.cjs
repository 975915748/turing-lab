// Real-browser acceptance for friend invitations, public discovery and the judge question bank.
const assert = require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const artifacts=path.resolve(__dirname,'../artifacts');
fs.mkdirSync(artifacts,{recursive:true});
const { chromium } = require('playwright-core');
const [site] = process.argv.slice(2);

async function visible(locator) {
  await locator.waitFor({ state: 'visible' });
}

async function watchChildMutations(page, selector, key) {
  await page.locator(selector).waitFor({ state: 'attached' });
  await page.evaluate(({ selector, key }) => {
    const target = document.querySelector(selector);
    if (!target) throw new Error('Missing mutation probe target: ' + selector);
    const probe = { count: 0, observer: null };
    probe.observer = new MutationObserver(records => { probe.count += records.length; });
    probe.observer.observe(target, { childList: true, subtree: true });
    window[key] = probe;
  }, { selector, key });
}

async function assertMutationsSettle(page, key, label) {
  await page.waitForTimeout(120);
  const before = await page.evaluate(key => window[key]?.count ?? -1, key);
  await page.waitForTimeout(160);
  const after = await page.evaluate(key => window[key]?.count ?? -1, key);
  await page.evaluate(key => window[key]?.observer?.disconnect(), key);
  assert(before > 0, `${label}: expected the probe to observe the initial render`);
  assert.equal(after, before, `${label}: DOM kept mutating after the render settled`);
}

async function clickSubmit(page, formName) {
  await page.locator(`form[data-form="${formName}"] button[type="submit"]`).click();
}

async function register(page, username) {
  await page.getByRole('button', { name: '注册账号', exact: true }).click();
  await page.locator('[name="username"]').fill(username);
  await page.locator('[name="password"]').fill('browser-password');
  await clickSubmit(page, 'register');
  await page.waitForFunction(() => !!state.me?.user?.uid);
  return page.evaluate(() => state.me.user.uid);
}

async function api(page, method, route, body = {}) {
  return page.evaluate(async ({ method, route, body }) => {
    const meResponse = await fetch('/api/me');
    const me = meResponse.ok ? await meResponse.json() : null;
    const headers = {};
    if (method !== 'GET') {
      headers['Content-Type'] = 'application/json';
      headers['X-CSRF-Token'] = me?.user?.csrf || '';
    }
    const response = await fetch(route, {
      method,
      headers,
      body: method === 'GET' ? undefined : JSON.stringify(body),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(`${method} ${route}: ${response.status} ${JSON.stringify(data)}`);
    return data;
  }, { method, route, body });
}

async function makeFriend(host, friend, friendUid) {
  const request = await api(host, 'POST', '/api/friends/requests', { uid: friendUid });
  await api(friend, 'POST', `/api/friends/requests/${request.request_id}/accept`);
}

async function createRoom(page, title, isPublic) {
  const disclosure = page.locator('#createRoomDetails');
  if (await disclosure.count() && !(await disclosure.evaluate(el => el.open))) {
    await disclosure.locator('summary').click();
  }
  const form = page.locator('form[data-form="room"]');
  await visible(form.locator('[name="public_listing"]'));
  await form.locator('[name="title"]').fill(title);
  if (isPublic) await form.locator('[name="public_listing"]').check();
  await form.locator('[name="public_description"]').fill(isPublic ? '公开大厅浏览器验收房间' : '');
  await form.locator('button[type="submit"]').click();
  await page.waitForFunction(() => /^#room=\d+$/.test(location.hash));
  return page.evaluate(() => Number(location.hash.match(/room=(\d+)/)?.[1]));
}

async function scene(page,name){
  const menu=page.locator('[data-action="room-menu"]');
  if(await menu.isVisible()&&await menu.getAttribute('aria-expanded')==='false')await menu.click();
  await page.locator('.room-view-menu [data-view="'+name+'"]').click();
}
async function paste(page,input,value){
  await input.fill('');
  await page.evaluate(text=>navigator.clipboard.writeText(text),value);
  await input.focus();
  await page.keyboard.press('Control+V');
  await page.waitForFunction(text=>document.activeElement?.value===text,value);
}
async function assertControlFits(locator,text,select=false) {
  assert(await locator.evaluate((el,{text,select})=>{
    const style=getComputedStyle(el);
    const measure=document.createElement('canvas').getContext('2d');
    measure.font=style.fontSize+' '+style.fontFamily;
    const width=el.clientWidth-parseFloat(style.paddingLeft)-parseFloat(style.paddingRight)-(select?24:8);
    return width>=measure.measureText(text).width&&el.getBoundingClientRect().right<=innerWidth;
  },{text,select}), 'control clips '+text);
}
async function shot(page,name){
  await page.mouse.move(0,0);
  await page.screenshot({path:path.join(artifacts,name),fullPage:true,animations:'disabled'});
}

async function logout(page) {
  const loginForm=page.locator('form[data-form="login"]');
  if(await loginForm.isVisible())return;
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
  const browser = await chromium.launch({
    headless: true,
    ...(process.env.PLAYWRIGHT_CHANNEL === 'default' ? {} : { channel: process.env.PLAYWRIGHT_CHANNEL || 'msedge' }),
  });
  const hostContext = await browser.newContext({ viewport: { width: 1440, height: 1000 },
    permissions:['clipboard-read','clipboard-write'] });
  const playerContext = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  const judgeContext = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const host = await hostContext.newPage();
  const player = await playerContext.newPage();
  const judge = await judgeContext.newPage();
  for (const page of [host, player, judge]) page.setDefaultTimeout(12000);
  const pageErrors = [];
  for (const page of [host, player, judge]) page.on('pageerror', error => pageErrors.push(String(error)));

  try {
    await Promise.all([host.goto(site), player.goto(site), judge.goto(site)]);
    const hostUid = await register(host, '社区浏览器房主');
    const playerUid = await register(player, '社区浏览器参赛者');
    const judgeUid = await register(judge, '社区浏览器裁判');
    await Promise.all([host, player, judge].map(page =>
      page.waitForFunction(() => state.dmSocket?.__sessionReady)));

    const hostProfile = await api(host, 'PUT', '/api/me/profile', { display_name: '社区 "GPT" 房主' });
    assert.equal(hostProfile.user?.display_name, '社区 "GPT" 房主');
    await makeFriend(host, player, playerUid);
    await makeFriend(host, judge, judgeUid);
    await api(host, 'PUT', `/api/friends/${playerUid}/note`, { note: '玩家备注' });
    await host.evaluate(() => loadSocial());
    await host.waitForFunction(() => (state.social?.friends || []).length === 2);

    // Real clipboard paste must preserve all 161 code points and block creation.
    const oversized='字'.repeat(160)+'🙂',limit='字'.repeat(159)+'🙂';
    const createDisclosure=host.locator('#createRoomDetails');
    if (!(await createDisclosure.evaluate(el => el.open))) await createDisclosure.locator('summary').click();
    const lobbyForm=host.locator('form[data-form="room"]');
    await lobbyForm.locator('[name="title"]').fill('不得创建的超限房间');
    await paste(host,lobbyForm.locator('[name="public_description"]'),oversized);
    await lobbyForm.locator('[type="submit"]').click();
    assert.equal(await lobbyForm.locator('[name="public_description"]').inputValue(),oversized);
    await lobbyForm.getByText('161 / 160 字',{exact:true}).waitFor();
    await lobbyForm.getByText('公开简介不能超过 160 字。',{exact:true}).waitFor();
    assert.equal((await api(host,'GET','/api/me')).rooms.length,0);
    await shot(host,'a06-public-description-rejected.png');
    // A public room is visible to a logged-in non-member, and the public join action works.
    const publicRoomId = await createRoom(host, '公开 "GPT" 大厅浏览器测试', true);
    await watchChildMutations(player, '#communityPublicRooms', '__publicRoomsMutationProbe');
    await player.locator('#communityPublicRooms [data-community-action="public-refresh"]').click();
    const publicJoin = player.locator(`#communityPublicRooms [data-community-action="public-join"][data-id="${publicRoomId}"][data-role="player"]`);
    await visible(publicJoin);
    await assertMutationsSettle(player, '__publicRoomsMutationProbe', 'quoted public-room title');
    await publicJoin.click();
    await player.waitForFunction(id => state.roomId === id, publicRoomId);
    await player.waitForFunction(() => state.dmSocket?.__sessionReady);
    assert.equal(await player.locator('[data-view="settings"],[data-view="prepare"]').count(),0);
    await host.locator('.room-view-menu [data-view="participants"]').click();
    const removal=host.locator('.member-management-row').filter({hasText:playerUid}).locator('[data-action="remove-human"]');
    await removal.waitFor();
    assert(await removal.isEnabled(),'the only participant can be removed before the match starts');
    host.once('dialog',dialog=>dialog.accept());
    await removal.click();
    await player.waitForFunction(() => !state.roomId && !!document.querySelector('#communityPublicRooms'));
    await player.waitForFunction(() => state.dmSocket?.__sessionReady);
    await scene(host,'prepare');
    await host.getByText(/当前仅有 0 位参赛者/).waitFor();
    assert.equal(await host.locator('.workflow-card').count(),0);
    await shot(host,'a06-prepare-desktop.png');

    // Public visibility can still be disabled before the first round even if the roster is frozen.
    await scene(host,'settings');
    await host.evaluate(() => {
      state.room.persona_frozen = true;
      const marker = document.createElement('span');
      app.appendChild(marker);
      marker.remove();
    });
    const visibilityForm = host.locator('#communityRoomControls form[data-community-form="room-visibility"]');
    await visible(visibilityForm);
    const settingsDescription=visibilityForm.locator('[name="public_description"]');
    const previous=(await api(host,'GET','/api/rooms/'+publicRoomId)).public_description;
    await paste(host,settingsDescription,oversized);
    await visibilityForm.locator('[type="submit"]').click();
    await visibilityForm.getByText('公开简介不能超过 160 字。',{exact:true}).waitFor();
    assert.equal(await settingsDescription.inputValue(),oversized);
    assert.equal((await api(host,'GET','/api/rooms/'+publicRoomId)).public_description,previous);
    await paste(host,settingsDescription,limit);
    await visibilityForm.getByText('160 / 160 字',{exact:true}).waitFor();
    const publicToggle = visibilityForm.locator('[name="public_listing"]');
    assert.equal(await publicToggle.isDisabled(), false);
    assert.equal(await host.locator('#communityRoomControls [data-community-action="invite-panel-toggle"]').count(), 0);
    await publicToggle.uncheck();
    await visibilityForm.locator('button[type="submit"]').click();
    await host.waitForFunction(() => state.room?.public_listing === false);
    assert.equal((await api(host,'GET','/api/rooms/'+publicRoomId)).public_description,limit);
    await host.reload();
    await host.locator('[data-view="settings"][aria-current="page"]').waitFor();
    await host.locator('[data-action="personal-center"]').first().click();
    await host.reload();
    await host.locator('[data-action="personal-back"]').click();
    await host.locator('[data-view="settings"][aria-current="page"]').waitFor();
    for(const [device,width] of [['desktop',1440],['mobile',390]]){
      await host.setViewportSize({width,height:900});
      for(const font of ['15','22']){
        await host.locator('#fontSize').fill(font);
        await assertControlFits(host.locator('#roundDurationSeconds'),'关闭');
        await assertControlFits(host.locator('#modelRequestLimit'),'不限');
        assert(await host.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
        await shot(host,'a06-room-settings-'+device+'-'+font+'.png');
      }
    }
    await host.setViewportSize({width:1440,height:1000});
    await host.locator('#fontSize').fill('15');

    // The owner closes the first room, then creates a private room and invites friends by role.
    host.once('dialog', dialog => dialog.accept());
    await host.locator('[data-action="back"]').click();
    await host.waitForFunction(() => !state.roomId && !!document.querySelector('form[data-form="room"]'));
    const privateRoomId = await createRoom(host, '好友 "GPT" 邀请与题库浏览器测试', false);
    await scene(host,'settings');
    const inviteToggle = host.locator('#communityRoomControls [data-community-action="invite-panel-toggle"]');
    await visible(inviteToggle);
    await inviteToggle.click();
    const inviteForm = host.locator('form[data-community-form="room-invite"]');
    await visible(inviteForm);
    const friendOption = host.locator(`#communityRoomControls label:has(input[name="uids"][value="${playerUid}"])`);
    const friendLabel = await friendOption.innerText();
    assert(friendLabel.includes('玩家备注'));
    assert(friendLabel.includes('社区浏览器参赛者'));
    assert(friendLabel.includes(playerUid));
    const visibilityDraftForm = host.locator('form[data-community-form="room-visibility"]');
    await visibilityDraftForm.locator('textarea[name="public_description"]').fill('刷新期间保留的公开简介草稿');
    await inviteForm.locator(`input[name="uids"][value="${playerUid}"]`).check();
    await inviteForm.locator('select[name="role"]').selectOption('judge');
    await host.evaluate(() => { window.__communityRoomBeforeSync = state.room; });
    await host.locator('[data-action="sync"]').click();
    await host.waitForFunction(() => state.room !== window.__communityRoomBeforeSync);
    assert.equal(await host.locator('form[data-community-form="room-visibility"] textarea[name="public_description"]').inputValue(),
      '刷新期间保留的公开简介草稿');
    assert.equal(await host.locator('form[data-community-form="room-invite"] select[name="role"]').inputValue(), 'judge');
    assert.equal(await host.locator(`form[data-community-form="room-invite"] input[name="uids"][value="${playerUid}"]`).isChecked(), true);
    await host.locator('form[data-community-form="room-invite"] select[name="role"]').selectOption('player');
    await watchChildMutations(player, '#communityRoomInvites', '__inviteMutationProbe');
    await host.locator('form[data-community-form="room-invite"] button[type="submit"]').click();

    const incomingPlayerInvite = player.locator('#communityRoomInvites [data-community-action="invite-accept"]');
    await visible(incomingPlayerInvite);
    await assertMutationsSettle(player, '__inviteMutationProbe', 'quoted inviter name and room title');
    await incomingPlayerInvite.click();
    await player.waitForFunction(id => state.roomId === id, privateRoomId);

    await host.locator('#communityRoomControls [data-community-action="invite-panel-toggle"]').click();
    const judgeInviteForm = host.locator('form[data-community-form="room-invite"]');
    await visible(judgeInviteForm);
    await judgeInviteForm.locator('select[name="role"]').selectOption('judge');
    await judgeInviteForm.locator(`input[name="uids"][value="${judgeUid}"]`).check();
    await judgeInviteForm.locator('button[type="submit"]').click();

    const inviteCode = await host.evaluate(() => state.room.invite_code);
    await api(host, 'POST', '/api/join', { code: inviteCode, role: 'player' });
    const incomingJudgeInvite = judge.locator('#communityRoomInvites [data-community-action="invite-accept"]');
    await visible(incomingJudgeInvite);
    await incomingJudgeInvite.click();
    await judge.waitForFunction(id => state.roomId === id && state.room?.is_judge, privateRoomId);

    const questionForm=judge.locator('form[data-form="judge-question"]');
    await visible(questionForm);
    const draftArea=questionForm.locator('textarea[name="text"]');
    const original='\n 原样保留：未提交题目 🙂  \n第二行';
    await draftArea.fill(original);
    await questionForm.locator('[data-community-action="question-open"]').click();
    const category=judge.locator('[data-community-question-category]');
    const search=judge.locator('[data-community-question-search]');
    await category.selectOption('logic');
    await search.fill('专家');
    const firstMatch=judge.locator('#communityQuestionResults [data-community-action="question-fill"]').first();
    await firstMatch.waitFor();
    judge.once('dialog',dialog=>dialog.dismiss());
    await firstMatch.click();
    assert.equal(await draftArea.inputValue(),original);
    assert(await draftArea.evaluate(el=>el===document.activeElement));

    await search.fill('');
    const logicBank=await api(judge,'GET','/api/question-bank?category=logic');
    await judge.locator('[data-community-action="question-random"]').click();
    assert.equal(await judge.locator('#communityQuestionResults .community-question-item').count(),1);
    const random=await judge.locator('#communityQuestionResults .community-question-text').innerText();
    assert(logicBank.questions.some(item=>item.text===random));
    assert.equal(await draftArea.inputValue(),original);
    await questionForm.locator('[data-community-action="question-close"]').click();
    assert.equal(await draftArea.inputValue(),original);
    assert(await questionForm.locator('[data-community-action="question-open"]').evaluate(el=>el===document.activeElement));
    await questionForm.locator('[data-community-action="question-open"]').click();
    await category.selectOption('language');
    assert.equal(await draftArea.inputValue(),original);

    // A server WebSocket update replaces the whole judge room. Restore the same
    // field, multiline draft and exact selection, rather than a collapsed caret.
    await draftArea.evaluate(el=>{el.focus();el.setSelectionRange(2,10,'backward');});
    await judge.evaluate(()=>{window.beforeDraftRefresh=app.querySelector('[data-draft="judge-question"]');});
    await api(host,'PUT','/api/rooms/'+privateRoomId+'/round-timer',{seconds:30});
    await judge.waitForFunction(()=>window.beforeDraftRefresh!==app.querySelector('[data-draft="judge-question"]'));
    assert.equal(await draftArea.inputValue(),original);
    assert.deepEqual(await draftArea.evaluate(el=>[el===document.activeElement,el.selectionStart,el.selectionEnd,el.selectionDirection]),[true,2,10,'backward']);

    for(const [device,width] of [['desktop',1440],['mobile',390]]){
      await judge.setViewportSize({width,height:900});
      for(const font of ['15','22']){
        await judge.locator('#fontSize').fill(font);
        const categories=await category.locator('option').allTextContents();
        for(const name of categories)await assertControlFits(category,name,true);
        await assertControlFits(search,'搜索题目');
        assert(await judge.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
        await shot(judge,'a06-question-bank-'+device+'-'+font+'.png');
      }
    }

    await category.selectOption('logic');await search.fill('专家');
    judge.once('dialog',dialog=>dialog.accept());
    await firstMatch.click();
    const accepted=await draftArea.inputValue();
    assert(accepted.includes('专家'));
    const base='/api/rooms/'+privateRoomId;
    const before=await api(judge,'GET',base);
    assert.equal(before.rounds[0].questions.length,0,'confirming a replacement does not submit');
    assert.equal(before.rounds[0].question,'');
    await questionForm.locator('[type="submit"]').click();
    await draftArea.waitFor({state:'detached'});
    assert.equal(await judge.evaluate(()=>Object.keys(state.drafts).some(key=>key.endsWith(':1:judge-question'))),false);
    await api(host,'POST',base+'/start',{});
    await api(host,'POST',base+'/answers',{text:'房主回答'});
    await api(player,'POST',base+'/answers',{text:'参赛者回答'});
    // Acknowledge the first round's completion before entering a new draft;
    // a still-open modal makes the underlying textarea inert.
    await judge.locator('#judgeNoticeClose').click();
    await api(host,'POST',base+'/next',{});
    const roundTwoDraft=judge.locator('form[data-form="judge-question"][data-round="2"] textarea[data-draft]');
    await roundTwoDraft.waitFor();
    assert.equal(await roundTwoDraft.inputValue(),'');
    await roundTwoDraft.fill('第 2 轮独立草稿');
    assert.equal(await judge.evaluate(()=>Object.entries(state.drafts).find(([key])=>key.endsWith(':2:judge-question'))?.[1]),'第 2 轮独立草稿');
    const auxiliary=judge.locator('details[data-room-auxiliary]');
    if(!(await auxiliary.evaluate(el=>el.open)))await auxiliary.locator('summary').click();
    await judge.locator('[data-action="round"][data-id="1"]').click();
    await draftArea.waitFor({state:'detached'});
    await judge.locator('[data-action="round"][data-id="2"]').click();
    await draftArea.waitFor();
    assert.equal(await draftArea.inputValue(),'第 2 轮独立草稿');
    await logout(judge);
    await judge.locator('[data-form="login"]').waitFor();
    assert.deepEqual(await judge.evaluate(()=>state.drafts),{});

    assert.deepEqual(pageErrors, []);
    console.log(JSON.stringify({
      hostUid, playerUid, judgeUid, publicRoomId, privateRoomId,
      accountSocketPersistsOutsidePersonalCenter: true,
      publicJoin: true, friendInvites: true, judgeQuestionBankFillOnly: true,
      quotedDynamicTextDoesNotLoop: true,
    }));
  } finally {
    await browser.close();
  }
})();
