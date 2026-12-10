// Real-browser acceptance: no mocked requests or replacement UI components.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright-core');
const [site, scenario] = process.argv.slice(2);
const artifacts = path.resolve(__dirname, '../artifacts');
fs.mkdirSync(artifacts, { recursive: true });

async function visible(locator) { await locator.waitFor({ state: 'visible' }); }
async function uidIs(page, uid) {
  await visible(page.locator('#accountUid'));
  assert.equal(await page.locator('#accountUid').textContent(), uid);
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
// Locate the created seat by its API identity, not the presentation class of its row.
async function submitAiJudge(page, expectedLabel) {
  const pending = page.waitForResponse(response =>
    new URL(response.url()).pathname.endsWith('/ai-judges') && response.request().method() === 'POST');
  await clickSubmit(page, 'add-ai-judge');
  const response = await pending;
  assert.equal(response.status(), 200, await response.text());
  const seat = await response.json();
  assert(Number.isInteger(seat.id) && seat.id > 0, '添加 AI 裁判必须返回有效席位 ID');
  assert.equal(seat.label, expectedLabel);
  const binding = page.locator(`#roomWorkspace form[data-form="bind-ai-judge-model"][data-id="${seat.id}"]`);
  await visible(binding);
  await visible(binding.locator('..').getByText(expectedLabel, { exact: true }));
}

async function settleHoverStyle(locator) {
  await locator.evaluate(async el => {
    // Give the browser time to create CSS transitions, then inspect the settled style.
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    await Promise.all(el.getAnimations().filter(a => a instanceof CSSTransition)
      .map(a => a.finished.catch(() => {})));
  });
}

async function settleHoverBaseline(locator) {
  // View entry uses Element.animate(), not CSSTransition. Wait for finite
  // animations on the target and its ancestors, without disabling motion or
  // waiting on unrelated infinite background effects. Also let scroll/layout settle.
  await locator.evaluate(async el => {
    const deadline = performance.now() + 5000;
    let previous = null, stableFrames = 0, active = [];
    while (performance.now() < deadline) {
      await new Promise(resolve => requestAnimationFrame(resolve));
      if (!el.isConnected) throw new Error('hover baseline target was detached');
      const chain = [];
      for (let node = el; node; node = node.parentElement) chain.push(node);
      active = chain.flatMap(node => node.getAnimations()).filter(animation =>
        animation.effect && Number.isFinite(animation.effect.getComputedTiming().endTime) &&
        (animation.pending || animation.playState === 'running'));
      const rect = el.getBoundingClientRect();
      const sample = [rect.x, rect.y, rect.width, rect.height,
        ...chain.flatMap(node => [node.scrollLeft, node.scrollTop, getComputedStyle(node).transform]),
        window.scrollX, window.scrollY];
      if (active.length === 0 && previous &&
          sample.every((value, index) => value === previous[index])) {
        if (++stableFrames >= 2) return;
      } else {
        stableFrames = 0;
      }
      previous = sample;
    }
    throw new Error('hover baseline did not settle: ' + JSON.stringify({
      sample: previous, animations: active.map(a => ({
        type: a.constructor.name, state: a.playState, currentTime: a.currentTime,
        endTime: a.effect.getComputedTiming().endTime
      }))
    }));
  });
}

async function prepareHover(page, locator) {
  await locator.waitFor({ state: 'visible' });
  await page.mouse.move(0, 0);
  // Center only after the view entry animation completes; otherwise the
  // animated transform can affect the requested scroll position.
  await settleHoverBaseline(locator);
  await locator.evaluate(el => el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' }));
  await settleHoverBaseline(locator);
  assert.equal(await locator.evaluate(el => el.matches(':hover')), false, 'hover 前鼠标应在目标之外');
}

async function hoverGeometry(locator) {
  return locator.evaluate(el => {
    const rect = el.getBoundingClientRect();
    let scrollX = window.scrollX, scrollY = window.scrollY;
    for (let parent = el.parentElement; parent; parent = parent.parentElement) {
      if (parent === document.scrollingElement) continue;
      scrollX += parent.scrollLeft;
      scrollY += parent.scrollTop;
    }
    return {
      x: rect.x + scrollX, y: rect.y + scrollY,
      width: rect.width, height: rect.height,
      viewportX: rect.x, viewportY: rect.y, scrollX, scrollY,
      transform: getComputedStyle(el).transform, hovered: el.matches(':hover')
    };
  });
}

async function assertStaticHover(page, locator, label) {
  await prepareHover(page, locator);
  const before = await hoverGeometry(locator);
  await locator.hover();
  await settleHoverStyle(locator);
  const after = await hoverGeometry(locator);
  const details = label + ': ' + JSON.stringify({ before, after });
  assert.equal(after.hovered, true, '必须实际触发 hover：' + details);
  assert.equal(before.transform, 'none', details);
  assert.equal(after.transform, 'none', details);
  for (const key of ['x', 'y', 'width', 'height']) {
    assert(Math.abs(after[key] - before[key]) < 0.5, 'hover 不应改变 ' + key + '：' + details);
  }
}

async function screenshot(page, name) {
  await page.screenshot({ path: path.join(artifacts, name), fullPage: true, animations: 'disabled' });
}
async function register(page, username = '重复名字') {
  await page.getByRole('button', { name: '注册账号', exact: true }).click();
  assert.equal(await page.locator('form[data-form="register"] input[name="code"]').count(), 0);
  await page.locator('[name="username"]').fill(username);
  await page.locator('[name="password"]').fill('browser-password');
  await clickSubmit(page, 'register');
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
  await visible(page.locator('form[data-form="login"]'));
}

(async () => {
  const browserOptions = { headless: true };
  if (process.env.PLAYWRIGHT_CHANNEL !== 'default') browserOptions.channel = process.env.PLAYWRIGHT_CHANNEL || 'msedge';
  const browser = await chromium.launch(browserOptions);
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 },
    permissions: ['clipboard-read', 'clipboard-write'] });
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on('pageerror', error => errors.push(String(error)));
  try {
    await page.goto(site);
    if (scenario === 'register') {
      const login = page.locator('form[data-form="login"]');
      await login.locator('[name="uid"]').fill('TL00000001');
      await login.locator('[name="password"]').fill('wrong-password');
      await clickSubmit(page, 'login');
      await login.getByText('账号或密码错误。', { exact: true }).waitFor();
      await login.locator('[name="uid"]').fill('invalid-uid');
      assert.equal(await login.getByText('账号或密码错误。', { exact: true }).count(), 0);
      await clickSubmit(page, 'login');
      await login.getByText('账号或密码错误。', { exact: true }).waitFor();
      await page.route('**/api/login', route => route.abort('failed'), { times: 1 });
      await clickSubmit(page, 'login');
      await login.getByText('网络连接失败，请重试。').waitFor();
      await page.route('**/api/login', route => route.fulfill({ status: 429, json: {detail: '请等待 30 秒后重试。'} }), { times: 1 });
      await clickSubmit(page, 'login');
      await login.getByText('请等待 30 秒后重试。').waitFor();
      await login.locator('[name="uid"]').fill('TL00000001');
      await login.locator('[name="password"]').fill('browser-password');
      await page.route('**/api/me', route => route.abort('failed'), { times:1 });
      await clickSubmit(page, 'login');
      await login.getByText('网络连接失败，请重试。',{exact:true}).waitFor();
      assert.equal(await login.locator('[name="uid"]').inputValue(),'TL00000001');
      assert.equal(await login.locator('[name="password"]').inputValue(),'browser-password');
      assert.notEqual(await page.locator('#toast').innerText(),'登录成功');
      await clickSubmit(page, 'login');
      await uidIs(page,'TL00000001');
      await logout(page);
      await register(page);
      await uidIs(page, 'TL00000002');
      await page.getByRole('button', { name: '复制 UID', exact: true }).click();
      assert.equal(await page.evaluate(() => navigator.clipboard.readText()), 'TL00000002');
      assert.equal(await page.locator('#lobbyJoinSection').count(), 1);
      assert.equal(await page.locator('#lobbyMyMatches').count(), 0);
      assert.equal(await page.locator('#createRoomDetails').count(), 1);
      await page.screenshot({ path: path.join(artifacts, 'uid-lobby-desktop.png'), fullPage: true, animations: 'disabled' });
      await logout(page);
      await register(page);
      await uidIs(page, 'TL00000003');
      await logout(page);
      await page.locator('[name="uid"]').fill('TL00000002');
      await page.locator('[name="password"]').fill('browser-password');
      await clickSubmit(page, 'login');
      await uidIs(page, 'TL00000002');
      await page.getByRole('button', { name: '深色', exact: false }).click();
      await page.setViewportSize({ width: 390, height: 844 });
      assert.equal(await page.locator('body').getAttribute('data-theme'), 'dark');
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      await page.screenshot({ path: path.join(artifacts, 'uid-lobby-mobile-dark.png'), fullPage: true, animations: 'disabled' });
      await logout(page);
      await page.getByRole('button', { name: '注册账号', exact: true }).click();
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      await page.screenshot({ path: path.join(artifacts, 'uid-register-mobile-dark.png'), fullPage: true, animations: 'disabled' });
    } else if (scenario === 'merged-sections') {
      await register(page, '合并模块验收');
      await uidIs(page, 'TL00000002');
      await page.locator('[data-action="personal-center"]').first().click();
      const nameForm=page.locator('[data-form="profile-name"]');
      const passwordForm=page.locator('[data-form="change-password"]');
      await visible(nameForm);
      assert.deepEqual(await page.locator('.profile-nav-group').filter({has:page.locator('[data-profile-section="basic"]')}).locator('[data-profile-section]').allTextContents(),['账号设置','积分与流水']);
      assert.equal(await page.locator('[data-profile-section="password"], [data-profile-section="signout"], [data-profile-section="search"]').count(),0);
      await visible(passwordForm);
      await visible(page.locator('[data-action="profile-logout"]'));
      await nameForm.locator('[name="display_name"]').fill('合并后的名字');
      await clickSubmit(page,'profile-name');
      await page.locator('#toast').filter({hasText:'名字已更新'}).waitFor();
      await passwordForm.locator('[name="new_password"]').fill('keep-my-draft');
      await passwordForm.locator('[name="confirm_password"]').fill('different-draft');
      await passwordForm.locator('[name="current_password"]').fill('browser-password');
      await clickSubmit(page,'change-password');
      await passwordForm.getByText('两次输入的新密码不一致。').waitFor();
      await page.locator('[data-profile-section="points"]').click();
      await visible(page.locator('#socialPoints'));
      assert.equal(await nameForm.count(),0);
      await page.locator('[data-profile-section="basic"]').click();
      assert.equal(await passwordForm.locator('[name="new_password"]').inputValue(),'keep-my-draft');
      for(const section of ['password','signout']){
        await page.goto(site+'/#profile?section='+section);
        await visible(passwordForm);await visible(nameForm);
        assert.equal(await page.locator('[data-profile-section="basic"]').getAttribute('aria-current'),'page');
      }
      await screenshot(page,'merged-account-desktop.png');
      await page.setViewportSize({width:390,height:844});
      await page.locator('#fontSize').evaluate(el=>{el.value='22';el.dispatchEvent(new Event('input',{bubbles:true}));});
      await screenshot(page,'merged-account-mobile-22.png');
      assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
      await page.setViewportSize({width:1440,height:1000});
      await page.locator('#fontSize').evaluate(el=>{el.value='15';el.dispatchEvent(new Event('input',{bubbles:true}));});
      await page.locator('[data-profile-section="friends"]').click();
      await page.locator('[data-action="toggle-friend-search"]').click();
      const search=page.locator('[data-form="friend-search"]');
      await visible(search);await visible(page.locator('#socialRequests'));
      await search.locator('[name="uid"]').fill('TL00000002');
      await clickSubmit(page,'friend-search');
      await search.getByText('不能添加自己为好友。').waitFor();
      await search.locator('[name="uid"]').fill('unfinished-search');
      await search.locator('[name="uid"]').focus();
      const other=await browser.newContext();
      try{
        const r=await other.request.post(site+'/api/register',{data:{username:'发起申请的好友',password:'browser-password'}});
        assert.equal(r.status(),200);const otherUid=(await r.json()).uid;
        const user=(await (await other.request.get(site+'/api/me')).json()).user;
        const request=await other.request.post(site+'/api/friends/requests',{data:{uid:'TL00000002'},headers:{'X-CSRF-Token':user.csrf}});
        assert.equal(request.status(),200);
        await page.locator('#socialRequests [data-action="friend-accept"]').waitFor();
        assert.equal(await search.locator('[name="uid"]').inputValue(),'unfinished-search');
        assert(await search.locator('[name="uid"]').evaluate(el=>el===document.activeElement));
        await search.locator('[name="uid"]').fill(otherUid);
        await clickSubmit(page,'friend-search');
        await page.locator('#friendSearchResult').getByText('对方已向你发送申请，请处理收到的申请').waitFor();
        await screenshot(page,'merged-friends-desktop.png');
        await page.setViewportSize({width:390,height:844});
        await page.locator('#fontSize').evaluate(el=>{el.value='22';el.dispatchEvent(new Event('input',{bubbles:true}));});
        await screenshot(page,'merged-friends-mobile-22.png');
        assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
        await page.locator('#socialRequests [data-action="friend-accept"]').click();
        await page.locator('#socialRequests').getByText('没有收到的申请').waitFor();
        await page.locator('#friendSearchResult').getByText('已经是好友',{exact:true}).waitFor();
      }finally{await other.close();}
      await page.setViewportSize({width:1440,height:1000});
      await page.routeWebSocket('**/ws/messages?*',ws=>ws.close());
      await page.evaluate(()=>{stopAccountSocket();});
      await page.locator('[data-profile-section="basic"]').click();
       await page.waitForFunction(()=>!state.socialLoad);
      let releaseSummary, summaryCaptured;
      const summaryGate=new Promise(resolve=>{releaseSummary=resolve;});
      const captured=new Promise(resolve=>{summaryCaptured=resolve;});
      await page.route('**/api/me/social',async route=>{
        const response=await route.fetch();summaryCaptured();
        await summaryGate;await route.fulfill({response});
      },{times:1});
      await page.locator('[data-profile-section="friends"]').click();await captured;
      const third=await browser.newContext();
      try{
        const registration=await third.request.post(site+'/api/register',{data:{username:'晚于摘要的申请',password:'browser-password'}});
        const thirdUid=(await registration.json()).uid;
        const user=(await (await third.request.get(site+'/api/me')).json()).user;
        const response=await third.request.post(site+'/api/friends/requests',{data:{uid:'TL00000002'},headers:{'X-CSRF-Token':user.csrf}});
        assert.equal(response.status(),200);
        await search.locator('[name="uid"]').fill(thirdUid);await clickSubmit(page,'friend-search');
        await page.locator('#friendSearchResult').getByText('对方已向你发送申请，请处理收到的申请').waitFor();
        releaseSummary();await page.waitForFunction(()=>!state.socialLoad);
        await page.locator('#friendSearchResult').getByText('对方已向你发送申请，请处理收到的申请').waitFor();
        await page.locator('#socialRequests [data-action="friend-accept"]').waitFor();
      }finally{releaseSummary();await third.close();}
      await page.goto(site+'/#profile?section=requests');
      await visible(page.locator('#socialRequests'));
      assert.equal(await page.locator('[data-profile-section="friends"]').getAttribute('aria-current'),'page');
      assert.equal(await page.locator('#friendSearchRegion').isVisible(),false);
      await page.goto(site+'/#profile?section=search');
      await visible(search);await visible(page.locator('#socialRequests'));
      assert.equal(await page.locator('[data-profile-section="friends"]').getAttribute('aria-current'),'page');
      await page.goto(site+'/#profile?section=signout');
      await page.locator('[data-action="profile-logout"]').click();
      await visible(page.locator('[data-form="login"]'));
    } else if (scenario === 'global-navigation') {
      await register(page, '全站导航验收');
      await page.locator('#accountUid').waitFor({state:'visible'});
      const ownerUid=await page.evaluate(()=>state.me.user.uid);
      await uidIs(page, ownerUid);
      await visible(page.locator('#globalNav'));
      assert.equal(await page.locator('#globalLobby').getAttribute('aria-current'),'page');
      assert.equal(await page.locator('#globalCurrentRoom').isVisible(),false);
      await page.locator('#communityLobbyPanels').waitFor({state:'attached'});
      const emptyLobbyOrder=await page.evaluate(()=>{
        const nodes=['lobbyJoinSection','createRoomDetails','communityLobbyPanels'].map(id=>document.getElementById(id));
        return nodes.every(Boolean)&&nodes.slice(0,-1).every((node,i)=>!!(node.compareDocumentPosition(nodes[i+1])&Node.DOCUMENT_POSITION_FOLLOWING));
      });
      assert(emptyLobbyOrder,'无房间时应先加入、再创建，最后显示邀请和公开房间');
      for(const width of [390,740,900,1440]){
        await page.setViewportSize({width,height:900});
        await page.locator('#fontSize').evaluate(el=>{el.value='22';el.dispatchEvent(new Event('input',{bubbles:true}));});
        await page.waitForTimeout(30);
        assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),'全站顶栏在 '+width+'px 不应横向溢出');
        await visible(page.locator('#globalNav'));
      }
      await page.locator('#fontSize').evaluate(el=>{el.value='16';el.dispatchEvent(new Event('input',{bubbles:true}));});
      await page.locator('#themeBtn').click();await page.locator('#themeBtn').click();
      await page.locator('#globalProfile').click();
      await visible(page.locator('form[data-form="profile-name"]'));
      assert.equal(await page.locator('#globalProfile').getAttribute('aria-current'),'page');
      await page.locator('#globalLobby').click();
      await page.locator('#lobbyJoinSection').waitFor({state:'visible'});
      await page.locator('#createRoomDetails summary').click();
      await page.locator('form[data-form="room"] [name="title"]').fill('全站导航房间');
      await clickSubmit(page,'room');
      await page.locator('#roomWorkspace').waitFor();
      const roomId=await page.evaluate(()=>state.roomId);
      assert(roomId);
      await visible(page.locator('#globalCurrentRoom'));
      assert.equal(await page.locator('.pagehead [data-action="personal-center"]').count(),0);
      const secondPage=await context.newPage();
      try{
        await secondPage.goto(site);
        await uidIs(secondPage,ownerUid);
        await secondPage.locator('#communityLobbyPanels').waitFor({state:'attached'});
        const withRoomOrder=await secondPage.evaluate(()=>{
          const nodes=['lobbyMyMatches','lobbyJoinSection','communityLobbyPanels','createRoomDetails'].map(id=>document.getElementById(id));
          return nodes.every(Boolean)&&nodes.slice(0,-1).every((node,i)=>!!(node.compareDocumentPosition(nodes[i+1])&Node.DOCUMENT_POSITION_FOLLOWING));
        });
        assert(withRoomOrder,'有房间时应先显示我的比赛，再显示加入、邀请和创建入口');
      }finally{await secondPage.close();}
      await page.locator('#globalProfile').click();
      await visible(page.locator('#profileContent'));
      assert.equal(await page.evaluate(()=>state.roomId),roomId);
      assert.equal(await page.locator('#globalCurrentRoom').isEnabled(),true);
      let leaveRequests=0;
      page.on('request',request=>{if(request.url().includes('/api/rooms/'+roomId+'/leave'))leaveRequests++;});
      let cancelledClose=false;
      const closeDismissed=new Promise(resolve=>page.once('dialog',async dialog=>{await dialog.dismiss();cancelledClose=true;resolve();}));
      await page.locator('#globalLobby').click();
      await closeDismissed;
      assert(cancelledClose,'房主返回大厅时应出现关闭确认');
      await page.waitForFunction(()=>!state.exitingRoom);
      assert.equal(leaveRequests,0,'取消房主关闭确认不得发送退房请求');
      assert.equal(await page.evaluate(()=>state.roomId),roomId);
      await page.locator('#globalCurrentRoom').click();
      await page.locator('#roomWorkspace').waitFor();
      assert.equal(await page.locator('#globalProfile').isEnabled(),true);
      assert.equal(await page.locator('#globalCurrentRoom').getAttribute('aria-current'),'page');
      page.once('dialog',dialog=>dialog.accept());
      await page.locator('#globalLobby').click();
      await page.locator('#lobbyJoinSection').waitFor({state:'visible'});
      assert.equal(await page.evaluate(()=>state.roomId),null);
      await page.locator('#globalCurrentRoom').waitFor({state:'hidden'});
      await screenshot(page,'global-navigation-lobby-desktop.png');
      await page.setViewportSize({width:390,height:844});
      await screenshot(page,'global-navigation-lobby-mobile.png');
      assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
      await page.locator('#globalProfile').click();
      await visible(page.locator('form[data-form="profile-name"]'));
      await page.locator('[data-action="profile-logout"]').click();
      await visible(page.locator('form[data-form="login"]'));
      await page.locator('#globalNav').waitFor({state:'hidden'});
    } else if (scenario === 'profile-lazy') {
      await register(page, '普通账号验收');
      await uidIs(page, 'TL00000002');
      assert.equal(await page.locator('.pagehead .buttonrow .pill').count(), 0);
      const requests={profile:0, models:0, operations:0, users:0, social:0};
      let releaseProfile, releaseModels, releaseSocial, socialStartedResolve;
      const profileGate=new Promise(resolve => { releaseProfile=resolve; });
      const modelGate=new Promise(resolve => { releaseModels=resolve; });
      const socialGate=new Promise(resolve => { releaseSocial=resolve; });
      const socialStarted=new Promise(resolve => { socialStartedResolve=resolve; });
      await page.route('**/api/me/social',async route=>{requests.social++;socialStartedResolve();await socialGate;await route.continue();});
      await page.route('**/api/me', async route => {
        if(route.request().method()!=='GET')return route.continue();
        requests.profile++;
        await profileGate;
        await route.continue();
      });
      await page.route('**/api/me/models', async route => {
        requests.models++;
        await modelGate;
        await route.abort('failed');
      }, {times:1});
      await page.route('**/api/me/model-operations**', async route => {
        requests.operations++;await route.continue();
      });
      await page.route('**/api/admin/users', async route => {
        requests.users++;await route.continue();
      });
      try {
        await page.locator('[data-action="personal-center"]').click();
        const basic=page.locator('form[data-form="profile-name"]');
        await visible(basic);
        await socialStarted;
        assert.equal(requests.social,1);
        releaseSocial();
        assert(await basic.locator('[name="display_name"]').isEnabled());
        assert.equal(await page.locator('[data-profile-section="users"]').count(),0);
        assert.deepEqual(await page.locator('.profile-nav-group summary').allTextContents(), ['账号', '模型 API', '社交']);
        assert.equal(requests.models,0);
        assert.equal(requests.operations,0);
        assert.equal(requests.users,0);
        await basic.locator('[name="display_name"]').fill('未提交的名字');
        await page.locator('[data-profile-section="models"]').click();
        await page.getByText('正在加载…',{exact:true}).waitFor();
        await page.locator('[data-profile-section="basic"]').click();
        const pw=page.locator('form[data-form="change-password"] [name="new_password"]');
        await pw.fill('still-editing');
        await pw.focus();
        const refreshed=page.waitForResponse(response => response.url().endsWith('/api/me'));
        releaseModels();
        releaseProfile();
        await refreshed;
        assert.equal(await pw.inputValue(),'still-editing');
        assert.equal(await pw.evaluate(el=>el===document.activeElement),true);
        await page.locator('[data-profile-section="models"]').click();
        await page.getByText('网络连接失败，请重试。',{exact:true}).waitFor();
        assert.equal(requests.models,1);
        await page.locator('[data-action="retry-profile-section"]').click();
        await page.getByText('模型 API 暂不可用，请联系管理员。',{exact:true}).waitFor();
        await page.locator('[data-profile-section="basic"]').click();
        assert.equal(await basic.locator('[name="display_name"]').inputValue(),'未提交的名字');
        await page.locator('[data-profile-section="basic"]').click();
        assert.equal(await pw.inputValue(),'still-editing');
        await page.locator('[data-profile-section="operations"]').click();
        await page.locator('[data-model-operations-panel]').waitFor();
        assert.equal(requests.operations,1);
        await page.reload();
        await page.locator('[data-model-operations-panel]').waitFor();
        assert.equal(await page.locator('[data-profile-section="operations"]').getAttribute('aria-current'),'page');
        assert.equal(requests.operations,2);
        await page.locator('[data-profile-section="basic"]').click();
        await screenshot(page,'ordinary-profile-desktop-light.png');
        await page.setViewportSize({width:390,height:844});
        const menu=page.locator('[data-action="profile-menu"]');
        await visible(menu);
        assert.equal(await menu.getAttribute('aria-expanded'),'false');
        assert.equal(await page.locator('[data-profile-section="basic"]').isVisible(),false);
        assert(await basic.locator('[name="display_name"]').evaluate(el=>el.getBoundingClientRect().bottom<innerHeight));
        await page.locator('#themeBtn').click();
        await page.mouse.move(0,0);
        await screenshot(page,'ordinary-profile-mobile-dark.png');
        await menu.focus();await page.keyboard.press('Enter');
        assert.equal(await menu.getAttribute('aria-expanded'),'true');
        await page.locator('[data-profile-section="basic"]').click();
        await page.locator('[data-action="profile-logout"]').click();
        await page.locator('form[data-form="login"]').waitFor();
        assert.equal(await page.evaluate(()=>!state.me&&!state.dmSocket&&Object.keys(state.profileDrafts).length===0),true);
      } finally {releaseProfile(); releaseModels();}
    } else if (scenario === 'judges') {
      // Host creates a room and retains the AI judge management workflow.
      await page.getByRole('button', { name: '使用旧登录名', exact: true }).click();
      await page.locator('[name="username"]').fill('browser_admin');
      await page.locator('[name="password"]').fill('browser-password');
      await clickSubmit(page, 'login');
      await uidIs(page, 'TL00000001');
      await openCreateRoom(page);
      await page.locator('form[data-form="room"] [name="title"]').fill('真人裁判自助入房验收');
      const roomCreated = page.waitForResponse(response =>
        response.url().endsWith('/api/rooms') && response.request().method() === 'POST');
      await clickSubmit(page, 'room');
      const createdRoom = await roomCreated;
      assert.equal(createdRoom.status(), 200, await createdRoom.text());
      const info = await (await context.request.get(site + '/api/me')).json();
      const rid = info.rooms[0].id;
      const base = `/api/rooms/${rid}`;
      const room = await (await context.request.get(site + base)).json();
      assert(room.invite_code);

      await page.locator('[data-action="room-view"][data-view="human-judges"]').click();
      await page.locator('h2', { hasText: '真人裁判' }).waitFor();
      await page.locator('form[data-form="add-judge"]').count().then(n => assert.equal(n, 0));
      await page.locator('form[data-form="assign-judge"]').count().then(n => assert.equal(n, 0));
      await page.locator('.room-view-menu [data-view="ai"]').click();
      await page.locator('form[data-form="add-ai-judge"]').waitFor();
      await page.locator('form[data-form="add-ai-judge"] [name="name"]').fill('保留的手动 AI 裁判');
      await submitAiJudge(page, '保留的手动 AI 裁判');

      // A normal user self-registers, logs in by UID, and chooses the judge role in the lobby.
      const judgeContext = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
      const judgePage = await judgeContext.newPage();
      judgePage.setDefaultTimeout(10000);
      judgePage.on('pageerror', error => errors.push(String(error)));
      await judgePage.goto(site);
      await register(judgePage, '自助真人裁判');
      await uidIs(judgePage, 'TL00000002');
      await logout(judgePage);
      await judgePage.locator('[name="uid"]').fill('TL00000002');
      await judgePage.locator('[name="password"]').fill('browser-password');
      await clickSubmit(judgePage, 'login');
      await uidIs(judgePage, 'TL00000002');

      const join = judgePage.locator('form[data-form="join"]');
      assert.equal(await join.locator('select[name="role"] option[value="judge"]').count(), 1);
      await join.locator('[name="code"]').fill(room.invite_code);
      await join.locator('[name="role"]').selectOption('judge');
      await clickSubmit(judgePage, 'join');
      await judgePage.locator('.pagehead .pill').filter({ hasText: '独立裁判' }).waitFor();
      assert.equal(await judgePage.locator('.chat-card').count(), 0);
      assert.equal(await judgePage.getByText('公共聊天', { exact: true }).count(), 0);
      const blind = await (await judgeContext.request.get(site + base)).json();
      assert.equal(blind.is_judge, true);
      assert.equal(Object.hasOwn(blind, 'humans'), false);
      assert.equal(Object.hasOwn(blind, 'invite_code'), false);
      assert.equal(Object.hasOwn(blind, 'judges'), false);

      // Host sees the roster update; the self-service account is not exposed to judges.
      await page.reload();
      await page.locator('[data-action="room-view"][data-view="human-judges"]').click();
      await page.getByText('UID：TL00000002', { exact: true }).waitFor();
      assert.equal(await page.locator('form[data-form="add-judge"]').count(), 0);
      assert.equal(await page.locator('form[data-form="assign-judge"]').count(), 0);

      // Visual coverage: the independent human-judge management page in all requested viewport/theme combinations.
      await page.setViewportSize({ width: 1440, height: 1000 });
      assert.equal(await page.locator('body').getAttribute('data-theme'), 'light');
      await page.screenshot({ path: path.join(artifacts, 'human-judges-desktop-light.png'), fullPage: true, animations: 'disabled' });
      await page.locator('#themeBtn').click();
      assert.equal(await page.locator('body').getAttribute('data-theme'), 'dark');
      await page.screenshot({ path: path.join(artifacts, 'human-judges-desktop-dark.png'), fullPage: true, animations: 'disabled' });
      await page.setViewportSize({ width: 390, height: 844 });
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      await page.screenshot({ path: path.join(artifacts, 'human-judges-mobile-dark.png'), fullPage: true, animations: 'disabled' });
      await page.locator('#themeBtn').click();
      assert.equal(await page.locator('body').getAttribute('data-theme'), 'light');
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      await page.screenshot({ path: path.join(artifacts, 'human-judges-mobile-light.png'), fullPage: true, animations: 'disabled' });
      await page.setViewportSize({ width: 1440, height: 1000 });

      await page.locator('.room-view-menu [data-view="ai"]').click();
      assert.equal(await page.locator('form[data-form="add-ai-judge"]').count(), 1);
      await page.getByText('服务商可能按实际调用量计费。', { exact: false }).first().waitFor();

      // A repeated join from the same UID is idempotent.
      const judgeMe = await (await judgeContext.request.get(site + '/api/me')).json();
      const repeated = await judgeContext.request.post(site + '/api/join', {
        data: { code: room.invite_code, role: 'judge' },
        headers: { 'X-CSRF-Token': judgeMe.user.csrf },
      });
      assert.equal(repeated.status(), 200, await repeated.text());
      const hostRoom = await (await context.request.get(site + base)).json();
      assert.equal(hostRoom.judges.filter(j => j.kind === 'human').length, 1);

      // Personal center owns the profile, password, and model configuration sections.
      await page.locator('[data-action="personal-center"]').first().click();
      await page.locator('form[data-form="profile-name"]').waitFor();
      await page.locator('[data-profile-section="models"]').click();
      assert.equal(await page.locator('form[data-form="personal-model-create"]').count(),0);
      const modelText = await page.locator('#app').innerText();
      assert.equal(modelText.includes('Temperature'), false);
      assert.equal(modelText.includes('Base URL 填到'), false);
      assert.equal(modelText.includes('MODEL_CREDENTIAL_KEY'), false);
      assert.equal(modelText.includes('Fernet.generate_key'), false);
      assert.equal(modelText.includes('Railway'), false);
      const modelState = await (await context.request.get(site + '/api/me/models')).json();
      if (!modelState.model_api_enabled) {
        await page.getByText('模型 API 暂不可用，请联系管理员。', { exact: true }).waitFor();
        assert.equal(await page.locator('form[data-form="personal-model-create"]').count(), 0);
      } else {
        await page.locator('[data-action="toggle-model-create"]').click();
        await page.locator('form[data-form="personal-model-create"]').waitFor();
        await page.getByText('采样温度', { exact: true }).waitFor();
      }

      await page.locator('[data-profile-section="basic"]').click();
      assert.equal(await page.locator('.dimension-index').count(), 0);
      assert.equal(await page.getByText('ACCOUNT / PERSONAL CENTER', { exact: true }).count(), 1);
      // Personal center visual coverage in all requested viewport/theme combinations.
      assert.equal(await page.locator('body').getAttribute('data-theme'), 'light');
      await page.setViewportSize({ width: 1440, height: 1000 });
      await page.screenshot({ path: path.join(artifacts, 'personal-center-desktop-light.png'), fullPage: true, animations: 'disabled' });
      await page.locator('#themeBtn').click();
      assert.equal(await page.locator('body').getAttribute('data-theme'), 'dark');
      await page.screenshot({ path: path.join(artifacts, 'personal-center-desktop-dark.png'), fullPage: true, animations: 'disabled' });
      await page.setViewportSize({ width: 390, height: 844 });
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      await page.screenshot({ path: path.join(artifacts, 'personal-center-mobile-dark.png'), fullPage: true, animations: 'disabled' });
      await page.locator('#themeBtn').click();
      assert.equal(await page.locator('body').getAttribute('data-theme'), 'light');
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      await page.screenshot({ path: path.join(artifacts, 'personal-center-mobile-light.png'), fullPage: true, animations: 'disabled' });

      await judgePage.locator('[data-action="back"]').click();
      await judgePage.setViewportSize({ width: 390, height: 844 });
      const mobileJoin = judgePage.locator('form[data-form="join"]');
      const joinBox = await mobileJoin.boundingBox();
      const roleBox = await mobileJoin.locator('select[name="role"]').boundingBox();
      assert(roleBox.width > joinBox.width * 0.8, '移动端身份选择框应随表单宽度展开');
      assert(await judgePage.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      await judgePage.screenshot({ path: path.join(artifacts, 'self-service-judge-lobby-mobile.png'), fullPage: true, animations: 'disabled' });

      await judgeContext.close();
    } else if (scenario === 'models') {
      await page.getByRole('button', { name: '使用旧登录名', exact: true }).click();
      await page.locator('[name="username"]').fill('browser_admin');
      await page.locator('[name="password"]').fill('browser-password');
      await clickSubmit(page, 'login');
      await uidIs(page, 'TL00000001');
      await page.locator('[data-action="personal-center"]').click();
      await page.locator('[data-profile-section="models"]').click();
      await page.locator('details[data-model-config]').first().waitFor();

      const profiles = await (await context.request.get(site + '/api/me/models')).json();
      assert.equal(profiles.model_api_enabled, true);
      assert.equal(profiles.models.length, 4);
      const ids = profiles.models.map(p => p.id);
      const first = page.locator('details[data-model-config][data-id="' + ids[0] + '"]');
      const second = page.locator('details[data-model-config][data-id="' + ids[1] + '"]');
      const longName = page.locator('details[data-model-config][data-id="' + ids[2] + '"]');
      const repair = page.locator('details[data-model-config][data-id="' + ids[3] + '"]');
      assert.equal(await first.locator('summary strong').innerText(), '重复配置');
      assert.equal(await second.locator('summary strong').innerText(), '重复配置');
      for (const card of [first, second, longName, repair]) {
        assert.equal(await card.evaluate(el => el.open), false, '已有配置应默认收起');
        assert.equal(await card.locator('form[data-form="personal-model-edit"]').isVisible(), false);
      }
      await page.screenshot({ path: path.join(artifacts, 'model-config-desktop-collapsed-light.png'), fullPage: true, animations: 'disabled' });

      // Same-name cards are keyed by profile ID and expand independently.
      await first.locator('summary').click();
      await page.waitForFunction(id => state.personalModelExpanded[id] === true, ids[0]);
      await first.locator('form[data-form="personal-model-edit"]').waitFor({ state: 'visible' });
      assert.equal(await second.evaluate(el => el.open), false);

      // A real mocked connection test is separate from the stored credential status.
      assert.equal(await first.getByText('API Key 已保存（可解密）', { exact: true }).count(), 1);
      assert.equal(await first.getByText('API Key 已验证', { exact: true }).count(), 0);

      // Test the saved credential while a separate unsaved draft is being edited.
      await first.locator('[name="model"]').fill('draft-model-first');
      await first.locator('[name="api_key"]').fill('sk-unsaved-only');
      assert.equal(await first.locator('[data-model-test-result]').innerText(), '');
      await first.locator('[data-action="test-personal-model"]').click();
      await first.locator('[data-model-test-result]').getByText('已保存配置连接测试成功', { exact: false }).waitFor();
      assert.equal(await first.locator('[name="model"]').inputValue(), 'draft-model-first');
      assert.equal(await first.locator('[name="api_key"]').inputValue(), 'sk-unsaved-only');

      // Collapse / expand retains unsaved fields.
      await first.locator('summary').focus();
      await page.keyboard.press('Enter');
      await page.waitForFunction(id => state.personalModelExpanded[id] === false, ids[0]);
      await page.keyboard.press('Space');
      await page.waitForFunction(id => state.personalModelExpanded[id] === true, ids[0]);
      assert.equal(await first.locator('[name="model"]').inputValue(), 'draft-model-first');
      assert.equal(await first.locator('[name="api_key"]').inputValue(), 'sk-unsaved-only');

      // A second card may be edited independently while the first is saved.
      await second.locator('summary').click();
      await page.waitForFunction(id => state.personalModelExpanded[id] === true, ids[1]);
      await second.locator('[name="model"]').fill('second-unsaved-model');
      await second.locator('[name="api_key"]').fill('sk-second-draft');
      await first.locator('[name="model"]').fill('saved-model-first');
      await first.locator('[name="api_key"]').fill('sk-new-saved-key');

      // A slow test of the old saved profile must not overwrite the new profile
      // or a newer test started after the profile has been saved.
      const testUrl = '**/api/me/models/' + ids[0] + '/test';
      let releaseFirstTest, releaseSaveWindowTest, releaseNewTest;
      let firstTestStartedResolve, saveWindowTestStartedResolve, newTestStartedResolve;
      const firstTestGate = new Promise(resolve => { releaseFirstTest = resolve; });
      const saveWindowTestGate = new Promise(resolve => { releaseSaveWindowTest = resolve; });
      const newTestGate = new Promise(resolve => { releaseNewTest = resolve; });
      const firstTestStarted = new Promise(resolve => { firstTestStartedResolve = resolve; });
      const saveWindowTestStarted = new Promise(resolve => { saveWindowTestStartedResolve = resolve; });
      const newTestStarted = new Promise(resolve => { newTestStartedResolve = resolve; });
      let testRequestCount = 0;
      await page.route(testUrl, async route => {
        const index = ++testRequestCount;
        const response = await route.fetch();
        if (index === 1) {
          firstTestStartedResolve();
          await firstTestGate;
        } else if (index === 2) {
          saveWindowTestStartedResolve();
          await saveWindowTestGate;
        } else if (index === 3) {
          newTestStartedResolve();
          await newTestGate;
        }
        await route.fulfill({ response });
      });
      const oldTestResponsePromise = page.waitForResponse(response =>
        response.url().endsWith('/api/me/models/' + ids[0] + '/test') && response.request().method() === 'POST');
      await first.locator('[data-action="test-personal-model"]').click();
      await firstTestStarted;

      const saveUrl = '**/api/me/models/' + ids[0];
      let releaseSave, saveStartedResolve;
      const saveGate = new Promise(resolve => { releaseSave = resolve; });
      const saveStarted = new Promise(resolve => { saveStartedResolve = resolve; });
      await page.route(saveUrl, async route => {
        saveStartedResolve();
        await saveGate;
        const response = await route.fetch();
        await route.fulfill({ response });
      });
      const saveResponsePromise = page.waitForResponse(response =>
        response.url().endsWith('/api/me/models/' + ids[0]) && response.request().method() === 'PUT');
      await first.locator('form[data-form="personal-model-edit"] [type="submit"]').click();
      await saveStarted;

      const testButtonDuringSave = first.locator('[data-action="test-personal-model"]');
      assert.equal(await testButtonDuringSave.isDisabled(), true,
        '保存 API Key 期间必须禁用连接测试');
      assert.equal(await testButtonDuringSave.innerText(), '保存中…');
      assert.equal(await page.evaluate(id => beginPersonalModelTest(id), ids[0]), null,
        '保存期间不能创建新的模型测试请求');
      await testButtonDuringSave.evaluate(button =>
        button.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })));
      await page.waitForTimeout(30);
      assert.equal(testRequestCount, 1, '保存期间的点击不能发起新的测试请求');

      // Reproduce a request that slips into the save window through an already-
      // queued caller. Its server-side test uses the old credential and returns late.
      const saveWindowRequest = await page.evaluate(id => {
        const key = String(id), version = nextPersonalModelTestVersion(key);
        const request = { version, epoch: state.personalModelEpoch, uid: state.me?.user?.uid,
          profileSnapshot: personalModelTestFingerprint(state.personalModels.find(p => Number(p.id) === Number(id))) };
        state.personalModelTestPending[key] = version;
        return request;
      }, ids[0]);
      const saveWindowTestApiPromise = page.evaluate(id =>
        api('/api/me/models/' + id + '/test', { method: 'POST' }), ids[0]);
      await saveWindowTestStarted;
      assert.equal(testRequestCount, 2, '竞态探针应在保存请求尚未提交时发起第二个模型测试');

      // Keep both old-credential test responses pending until the new test starts.
      releaseSave();
      const saveResponse = await saveResponsePromise;
      assert.equal(saveResponse.status(), 200, await saveResponse.text());
      await page.locator('#toast').filter({ hasText: '个人模型配置已更新' }).waitFor();
      assert.equal(await page.evaluate(({id, request}) => isCurrentPersonalModelTest(id, request),
        { id: ids[0], request: saveWindowRequest }), false,
        '保存成功后必须使保存期间产生的测试请求失效');
      await page.unroute(saveUrl);

      const firstAfterSave = page.locator('details[data-model-config][data-id="' + ids[0] + '"]');
      const secondAfterSave = page.locator('details[data-model-config][data-id="' + ids[1] + '"]');
      const newTestResponsePromise = page.waitForResponse(response =>
        response.url().endsWith('/api/me/models/' + ids[0] + '/test') && response.request().method() === 'POST');
      await firstAfterSave.locator('[data-action="test-personal-model"]').click();
      await newTestStarted;

      // Both the pre-save request and the request started during save return
      // while the new-profile test is pending. Neither may write test state.
      releaseFirstTest();
      const oldTestResponse = await oldTestResponsePromise;
      assert.equal(oldTestResponse.status(), 200);
      releaseSaveWindowTest();
      const saveWindowTestResult = await saveWindowTestApiPromise;
      const saveWindowAccepted = await page.evaluate(({id, request, result}) =>
        updateModelTestResult(id, { ok: true, model: result.model, latency_ms: result.latency_ms }, request),
        { id: ids[0], request: saveWindowRequest, result: saveWindowTestResult });
      assert.equal(saveWindowAccepted, false,
        '保存期间发起的旧凭据测试结果必须被保存完成后的失效标记拒绝');
      await page.waitForTimeout(30);
      assert.equal(await page.evaluate(id => state.modelTestResults[id] ?? null, ids[0]), null,
        '旧配置的迟到测试结果不能写入新配置状态');
      assert.equal(await firstAfterSave.locator('[data-action="test-personal-model"]').isDisabled(), true,
        '旧请求结束不能提前解除新测试的加载状态');

      releaseNewTest();
      const newTestResponse = await newTestResponsePromise;
      assert.equal(newTestResponse.status(), 200);
      await firstAfterSave.locator('[data-model-test-result]').getByText('已保存配置连接测试成功', { exact: false }).waitFor();
      assert.equal(await page.evaluate(id => state.modelTestResults[id]?.profileSnapshot ===
        JSON.stringify([id, '重复配置', 'https://api.example.com/v1', 'saved-model-first', 0.7, 512, 30, true, 'ok']), ids[0]), true,
        '最新测试结果必须绑定到已保存的新配置快照');
      await page.unroute(testUrl);

      assert.equal(await firstAfterSave.evaluate(el => el.open), true, '保存后应保留第一条配置的展开状态');
      assert.equal(await secondAfterSave.evaluate(el => el.open), true, '保存其他配置时不应折叠第二条配置');
      assert.equal(await firstAfterSave.locator('[name="model"]').inputValue(), 'saved-model-first');
      assert.equal(await secondAfterSave.locator('[name="model"]').inputValue(), 'second-unsaved-model');
      assert.equal(await secondAfterSave.locator('[name="api_key"]').inputValue(), 'sk-second-draft');
      const savedProfiles = await (await context.request.get(site + '/api/me/models')).json();
      const savedFirst = savedProfiles.models.find(p => p.id === ids[0]);
      assert.equal(savedFirst.model, 'saved-model-first');
      assert.equal(savedFirst.has_api_key, true, '保存新 API Key 后仍应保留密钥状态');
      assert.equal(Object.hasOwn(savedFirst, 'api_key'), false);
      const localValues = await page.evaluate(() => Object.keys(localStorage).map(k => localStorage.getItem(k)).join('|'));
      assert.equal(localValues.includes('sk-unsaved-only'), false);
      assert.equal(localValues.includes('sk-new-saved-key'), false);
      assert.equal(localValues.includes('sk-second-draft'), false);

      // A credential-repair profile remains editable and requires a newly entered key.
      await repair.locator('summary').click();
      await page.waitForFunction(id => state.personalModelExpanded[id] === true, ids[3]);
      assert.equal(await repair.getByText('缺少 API Key', { exact: true }).count(), 1);
      assert.equal(await repair.locator('[name="api_key"]').getAttribute('required'), '');
      await repair.locator('[name="api_key"]').fill('sk-browser-repaired');
      const repairForm = repair.locator('form[data-form="personal-model-edit"]');
      const repairFormState = await repairForm.evaluate(form => ({
        valid: form.checkValidity(),
        invalidFields: Array.from(form.elements)
          .filter(field => !field.checkValidity())
          .map(field => ({
            name: field.name,
            type: field.type,
            required: field.required,
            hasValue: Boolean(field.value),
            validity: {
              valueMissing: field.validity.valueMissing,
              typeMismatch: field.validity.typeMismatch,
              rangeUnderflow: field.validity.rangeUnderflow,
              rangeOverflow: field.validity.rangeOverflow,
              stepMismatch: field.validity.stepMismatch
            }
          }))
      }));
      assert.equal(repairFormState.valid, true,
        '修复配置提交前必须通过浏览器原生表单校验：' + JSON.stringify(repairFormState));

      const repairPath = '/api/me/models/' + ids[3];
      const repairRequestPromise = page.waitForRequest(request =>
        request.url().endsWith(repairPath) && request.method() === 'PUT', { timeout: 20000 });
      const repairResponsePromise = page.waitForResponse(response =>
        response.url().endsWith(repairPath) && response.request().method() === 'PUT',
        { timeout: 30000 }).then(response => ({ response }), error => ({ error }));
      await repairForm.locator('[type="submit"]').click();
      let repairRequest;
      try {
        // The save flag may be set and cleared between browser polling frames
        // when the local API responds quickly. The PUT request itself is the
        // durable signal that the submit handler ran.
        repairRequest = await repairRequestPromise;
      } catch (error) {
        const diagnostic = await page.evaluate(id => ({
          savePending: Boolean(state.personalModelSavePending[String(id)]),
          profileStatus: state.personalModels.find(profile => Number(profile.id) === Number(id))?.credential_status,
          form: (() => {
            const form = document.querySelector('details[data-model-config][data-id="' + id + '"] form[data-form="personal-model-edit"]');
            if (!form) return null;
            return {
              valid: form.checkValidity(),
              fields: Array.from(form.elements).map(field => ({
                name: field.name,
                required: field.required,
                hasValue: Boolean(field.value),
                valid: field.checkValidity()
              }))
            };
          })()
        }), ids[3]);
        throw new Error('模型配置修复表单未发出预期 PUT 请求：' + error.message +
          '\n诊断：' + JSON.stringify(diagnostic) +
          '\n页面错误：' + errors.join(' | '));
      }
      const repairResponseResult = await repairResponsePromise;
      if (repairResponseResult.error) {
        throw new Error('模型配置修复 PUT 请求已发出，但 30 秒内没有收到响应：' +
          repairResponseResult.error.message + '\n请求：' + repairRequest.method() + ' ' + repairRequest.url() +
          '\n页面错误：' + errors.join(' | '));
      }
      const repairResponse = repairResponseResult.response;
      assert.equal(repairResponse.status(), 200, await repairResponse.text());
      await page.locator('#toast').filter({ hasText: '个人模型配置已更新' }).waitFor();
      const repaired = page.locator('details[data-model-config][data-id="' + ids[3] + '"]');
      const repairedState = await (await context.request.get(site + '/api/me/models')).json();
      const repairedProfile = repairedState.models.find(profile => profile.id === ids[3]);
      assert.equal(repairedProfile.credential_status, 'ok', JSON.stringify(repairedProfile));
      assert.equal(await repaired.getByText('API Key 已保存（可解密）', { exact: true }).count(), 1,
        '修复后的状态标签未更新：' + await repaired.innerText());
      assert.equal(await repaired.locator('[data-action="test-personal-model"]').isEnabled(), true);

      // Long profile names wrap inside the summary instead of widening the card.
      await longName.locator('summary').click();
      await page.waitForFunction(id => state.personalModelExpanded[id] === true, ids[2]);
      await page.setViewportSize({ width: 390, height: 844 });
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      const wrapStyle = await longName.locator('summary strong').evaluate(el => getComputedStyle(el).overflowWrap);
      assert.equal(wrapStyle, 'anywhere');
      await page.screenshot({ path: path.join(artifacts, 'model-config-mobile-light-expanded.png'), fullPage: true, animations: 'disabled' });

      // The same fold / expanded layout must remain readable in dark mode.
      await page.locator('#themeBtn').click();
      assert.equal(await page.locator('body').getAttribute('data-theme'), 'dark');
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      await page.screenshot({ path: path.join(artifacts, 'model-config-mobile-dark-expanded.png'), fullPage: true, animations: 'disabled' });
      await page.setViewportSize({ width: 1440, height: 1000 });
      await page.screenshot({ path: path.join(artifacts, 'model-config-desktop-dark-expanded.png'), fullPage: true, animations: 'disabled' });
      await page.locator('#themeBtn').click();
      assert.equal(await page.locator('body').getAttribute('data-theme'), 'light');
      await page.screenshot({ path: path.join(artifacts, 'model-config-desktop-light-expanded.png'), fullPage: true, animations: 'disabled' });

      // Delete remains available inside the expanded card.
      page.once('dialog', dialog => dialog.accept());
      await longName.locator('[data-action="delete-personal-model"]').click();
      await longName.waitFor({ state: 'detached' });
      const afterDelete = await (await context.request.get(site + '/api/me/models')).json();
      assert.equal(afterDelete.models.length, 3);

      // Logging out clears account-scoped drafts, expansion state and test results.
      await logout(page);
      const cleared = await page.evaluate(() => ({
        drafts: state.personalModelDrafts,
        expanded: state.personalModelExpanded,
        tests: state.modelTestResults,
        pending: state.personalModelTestPending,
        versions: state.personalModelTestVersions,
        saving: state.personalModelSavePending,
      }));
      assert.deepEqual(cleared, { drafts: {}, expanded: {}, tests: {}, pending: {}, versions: {}, saving: {} });
    } else if (scenario === 'card-sections') {
      await page.getByRole('button', { name: '使用旧登录名', exact: true }).click();
      await page.locator('[name="username"]').fill('browser_admin');
      await page.locator('[name="password"]').fill('browser-password');
      await clickSubmit(page, 'login');
      await uidIs(page, 'TL00000001');
      await page.locator('[data-action="personal-center"]').click();
      await page.locator('[data-profile-section="models"]').click();

      const firstModel = page.locator('details[data-model-config]').first();
      await firstModel.waitFor();
      assert.equal(await firstModel.evaluate(el => el.classList.contains('interactive')), true);
      assert.equal(await firstModel.evaluate(el => el.open), false, '个人模型默认折叠状态应保留');
      await page.emulateMedia({ reducedMotion: 'no-preference' });

      const profileSection = page.locator('#profileContent > .section');
      await assertStaticHover(page, profileSection, '普通个人中心分区');

      const modelSummary = firstModel.locator('summary');
      await prepareHover(page, modelSummary);
      const summaryBefore = await modelSummary.evaluate(el => getComputedStyle(el).backgroundColor);
      await modelSummary.hover();
      await settleHoverStyle(modelSummary);
      assert.equal(await modelSummary.evaluate(el => el.matches(':hover')), true);
      const summaryAfter = await modelSummary.evaluate(el => getComputedStyle(el).backgroundColor);
      assert.notEqual(summaryAfter, summaryBefore, '个人模型折叠入口应保留明确 hover');
      assert.equal(await firstModel.evaluate(el => getComputedStyle(el).transform), 'none');

      await modelSummary.focus();
      await page.keyboard.press('Shift+Tab');
      await page.keyboard.press('Tab');
      assert.equal(await modelSummary.evaluate(el => el.matches(':focus-visible')), true,
        '折叠入口应保留键盘焦点状态');
      assert.notEqual(await modelSummary.evaluate(el => getComputedStyle(el).outlineStyle), 'none',
        '折叠入口键盘焦点应有可见轮廓');
      await modelSummary.click();
      assert.equal(await firstModel.evaluate(el => el.open), true);
      await modelSummary.click();
      assert.equal(await firstModel.evaluate(el => el.open), false);
      await screenshot(page, 'card-section-profile-models.png');

      const me = (await (await context.request.get(site + '/api/me')).json()).user;
      const created = await context.request.post(site + '/api/rooms', {
        data: { title: 'PR36 Card Section 验收' },
        headers: { 'X-CSRF-Token': me.csrf },
      });
      assert.equal(created.status(), 200, await created.text());
      const room = await created.json();
      await page.goto(site + '/#room=' + room.room_id);
      await page.getByRole('heading', { name: 'PR36 Card Section 验收', exact: true }).waitFor();

      await page.locator('[data-action="room-view"][data-view="settings"]').click();
      const settings = page.locator('#roomWorkspace .section#roomSettings');
      await assertStaticHover(page, settings, '房间设置分区');

      await page.locator('[data-action="room-view"][data-view="ai"]').click();
      const aiCard = page.locator('#roomWorkspace .card').filter({
        hasText: 'AI 参赛者',
      }).first();
      await assertStaticHover(page, aiCard, 'AI 席位分组保持独立但不误示为整卡按钮');

      const addAi = page.locator('form[data-form="add-ai"]');
      await addAi.waitFor();
      const addAiButton = addAi.locator('button[type="submit"]');
      await prepareHover(page, addAiButton);
      const buttonBefore = await addAiButton.evaluate(el => getComputedStyle(el).backgroundColor);
      await addAiButton.hover();
      await settleHoverStyle(addAiButton);
      assert.equal(await addAiButton.evaluate(el => el.matches(':hover')), true);
      const buttonAfter = await addAiButton.evaluate(el => getComputedStyle(el).backgroundColor);
      assert.notEqual(buttonAfter, buttonBefore, '真实按钮仍应有 hover 反馈');
      assert.equal(await addAiButton.evaluate(el => getComputedStyle(el).transform), 'none');
      await addAi.locator('[name="name"]').fill('折叠状态验收 AI');
      await addAiButton.click();
      await page.waitForFunction(() => state.room?.ais?.length === 1);

      let persona = page.locator('details.persona-editor').first();
      await persona.waitFor();
      assert.equal(await persona.evaluate(el => el.classList.contains('interactive')), true);
      assert.equal(await persona.evaluate(el => el.open), false, 'AI 席位人设默认折叠状态应保留');
      await persona.locator('summary').click();
      assert.equal(await persona.evaluate(el => el.open), true);
      await page.locator('[data-action="room-view"][data-view="settings"]').click();
      await page.locator('[data-action="room-view"][data-view="ai"]').click();
      persona = page.locator('details.persona-editor').first();
      await persona.waitFor();
      assert.equal(await persona.evaluate(el => el.open), true, '切换房间分区后应恢复人设折叠状态');

      await page.locator('#fontSize').evaluate(el => {
        el.value = '22';
        el.dispatchEvent(new Event('input', { bubbles: true }));
      });
      for (const theme of ['light', 'dark']) {
        if ((await page.locator('body').getAttribute('data-theme')) !== theme) {
          await page.locator('#themeBtn').click();
        }
        for (const width of [390, 740, 900, 1440]) {
          await page.setViewportSize({ width, height: 980 });
          await page.waitForTimeout(40);
          assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
            theme + ' theme at ' + width + 'px / 22px must not overflow horizontally');
        }
        await page.setViewportSize({ width: 390, height: 844 });
        await page.screenshot({
          path: path.join(artifacts, 'card-section-' + theme + '-mobile.png'),
          fullPage: true,
          animations: 'disabled',
        });
        await page.setViewportSize({ width: 1440, height: 980 });
        await page.screenshot({
          path: path.join(artifacts, 'card-section-' + theme + '-desktop.png'),
          fullPage: true,
          animations: 'disabled',
        });
      }
    } else if (scenario === 'questions') {
      await page.getByRole('button', { name: '使用旧登录名', exact: true }).click();
      await page.locator('[name="username"]').fill('browser_admin');
      await page.locator('[name="password"]').fill('browser-password');
      await clickSubmit(page, 'login');
      await uidIs(page, 'TL00000001');
      await openCreateRoom(page);
      await page.locator('form[data-form="room"] [name="title"]').fill('AI 裁判出题链路验收');
      const roomCreated = page.waitForResponse(response =>
        response.url().endsWith('/api/rooms') && response.request().method() === 'POST');
      await clickSubmit(page, 'room');
      const createdRoom = await roomCreated;
      assert.equal(createdRoom.status(), 200, await createdRoom.text());

      const roomInfo = await (await context.request.get(site + '/api/me')).json();
      const roomId = roomInfo.rooms[0].id;
      const base = '/api/rooms/' + roomId;
      const room = await (await context.request.get(site + base)).json();
      const profiles = await (await context.request.get(site + '/api/me/models')).json();
      const usableProfile = profiles.models.find(profile => profile.credential_status === 'ok');
      assert(usableProfile, '出题验收需要一个有效的测试模型配置');

      await page.locator('.room-view-menu [data-view="ai"]').click();
      const addJudge = page.locator('form[data-form="add-ai-judge"]');
      await addJudge.waitFor();
      await addJudge.locator('[name="name"]').fill('自动出题 AI 裁判');
      await addJudge.locator('[name="model_profile_id"]').selectOption(String(usableProfile.id));
      await submitAiJudge(page, '自动出题 AI 裁判');

      const addManualJudge = page.locator('form[data-form="add-ai-judge"]');
      await addManualJudge.locator('[name="name"]').fill('手动转录 AI 裁判');
      await addManualJudge.locator('[name="model_profile_id"]').selectOption('');
      await submitAiJudge(page, '手动转录 AI 裁判');

      assert.equal(await page.locator('[data-action="generate-ai-questions"]').isDisabled(), true);
      await page.locator('[data-action="room-view"][data-view="prepare"]').click();
      await page.locator('[data-action="start-round"]').waitFor();
      assert.equal(await page.locator('[data-action="start-round"]').isDisabled(), true);
      assert((await page.locator('#app').innerText()).includes('当前仅有 0 位参赛者；至少需要两名在场参赛者才能开始统一作答。'));
      await screenshot(page, 'ai-question-zero-participants-blocked.png');

      const playerContexts = [];
      for (const username of ['question_human_a', 'question_human_b']) {
        const playerContext = await browser.newContext();
        playerContexts.push(playerContext);
        const joined = await playerContext.request.post(site + '/api/register', {
          data: { username, password: 'question-human-password', code: room.invite_code },
        });
        assert.equal(joined.status(), 200, await joined.text());
      }
      await page.reload();
      await page.waitForFunction(id => state.room?.id === id && state.room?.humans?.length === 2, roomId);
      await page.locator('[data-action="room-view"][data-view="prepare"]').click();
      await page.waitForFunction(() => {
        const button = document.querySelector('[data-action="start-round"]');
        return button && !button.disabled;
      });

      // Entry point 1: starting the round must generate the bound judge's question first.
      page.once('dialog', dialog => dialog.accept());
      await page.locator('[data-action="start-round"]').click();
      await page.locator('#toast').filter({ hasText: '服务端开局任务已提交' }).waitFor();
      await page.waitForFunction(() => {
        const round = state.room?.rounds?.find(x => x.number === state.room.current_round);
        return round?.status === 'collecting' && round.questions?.some(q => q.text === 'OK');
      });
      const firstRound = await page.evaluate(() => state.room.rounds.find(x => x.number === state.room.current_round));
      assert.equal(firstRound.questions.filter(q => q.kind === 'ai').length, 1,
        'the bound AI judge should be generated by the server workflow before the round starts');
      await screenshot(page, 'ai-question-start-round-autogeneration.png');

      // Complete round 1, then open round 2 directly so the explicit generation button can be tested.
      for (let index = 0; index < playerContexts.length; index++) {
        const playerContext = playerContexts[index];
        const me = await (await playerContext.request.get(site + '/api/me')).json();
        const answer = await playerContext.request.post(site + base + '/answers', {
          data: { text: '第二阶段验收回答 ' + (index + 1) },
          headers: {
            'X-CSRF-Token': me.user.csrf,
            'X-Match-Number': String(room.match_number),
          },
        });
        assert.equal(answer.status(), 200, await answer.text());
      }
      const adminMe = await (await context.request.get(site + '/api/me')).json();
      const next = await context.request.post(site + '/api/rooms/' + roomId + '/next', {
        data: {},
        headers: {
          'X-CSRF-Token': adminMe.user.csrf,
          'X-Match-Number': String(room.match_number),
        },
      });
      assert.equal(next.status(), 200, await next.text());
      await page.reload();
      await page.waitForFunction(() => {
        const round = state.room?.rounds?.find(x => x.number === 2);
        return state.room?.current_round === 2 && round?.status === 'draft' &&
          round.questions?.some(q => q.text === 'OK');
      });
      await page.locator('.room-view-menu [data-view="ai"]').click();

      // The next-round prepare-only workflow generates the bound AI judge's question
      // without opening the round; the unbound judge remains available for transcription.
      await page.locator('form[data-form="ai-judge-question"]').waitFor();
      await page.locator('form[data-form="ai-judge-question"] textarea[name="text"]').fill('第二轮手动转录问题。');
      const manualJudgeId = await page.locator('form[data-form="ai-judge-question"] select[name="judge_id"]').inputValue();
      const manualQuestionSaved = page.waitForResponse(response =>
        response.url().endsWith('/ai-judges/' + manualJudgeId + '/questions') && response.request().method() === 'POST');
      await page.locator('form[data-form="ai-judge-question"] [type="submit"]').click();
      const manualResponse = await manualQuestionSaved;
      assert.equal(manualResponse.status(), 200, await manualResponse.text());

      const finalRoom = await (await context.request.get(site + base)).json();
      const secondRound = finalRoom.rounds.find(round => round.number === 2);
      assert.equal(secondRound.questions.length, 2);
      assert(secondRound.questions.some(question => question.text === 'OK'));
      assert(secondRound.questions.some(question => question.text === '第二轮手动转录问题。'));
      await screenshot(page, 'ai-question-manual-generation-and-transcription.png');

      for (const playerContext of playerContexts) await playerContext.close();
    } else if (scenario === 'copy') {
      await page.getByRole('button', { name: '使用旧登录名', exact: true }).click();
      await page.locator('[name="username"]').fill('browser_admin');
      await page.locator('[name="password"]').fill('browser-password');
      await clickSubmit(page, 'login');
      await uidIs(page, 'TL00000001');
      await openCreateRoom(page);
      await page.locator('form[data-form="room"] [name="title"]').fill('P2-P7 文案验收');
      const roomCreated = page.waitForResponse(response =>
        response.url().endsWith('/api/rooms') && response.request().method() === 'POST');
      await clickSubmit(page, 'room');
      const createdRoom = await roomCreated;
      assert.equal(createdRoom.status(), 200, await createdRoom.text());

      const roomInfo = await (await context.request.get(site + '/api/me')).json();
      const roomId = roomInfo.rooms[0].id;
      const base = '/api/rooms/' + roomId;
      const room = await (await context.request.get(site + base)).json();
      const profiles = await (await context.request.get(site + '/api/me/models')).json();
      assert.equal(profiles.model_api_enabled, true);
      const usableProfile = profiles.models.find(profile => profile.credential_status === 'ok');
      assert(usableProfile, '文案验收需要一个有效的测试模型配置');

      await page.locator('.room-view-menu [data-view="ai"]').click();
      const addAi = page.locator('form[data-form="add-ai"]');
      await addAi.waitFor();
      assert.equal(await addAi.locator('[name="model_profile_id"] option[value="' + usableProfile.id + '"]').count(), 1);
      assert.equal(await addAi.locator('.hint').count(), 0, 'AI 参赛位模型选择框下不应再显示授权 / 计费说明');
      const initialAdminText = await page.locator('#app').innerText();
      for (const phrase of [
        '模型接入的 AI 参赛者可自动回答；AI 裁判可自动出题和判断。未接入模型的 AI 席位仍可手动转录。',
        '可以添加手动 AI 席位，也可以先在个人中心配置自己的模型 API。',
        '选择模型配置即授权本房间房主和全站管理员通过比赛操作触发调用；服务商可能按实际调用量计费。',
        '房主也可使用邀请码加入，以人类身份回答。',
        '点击轮次可查看历史记录。',
        '查看本轮问题与回答',
        '查看真人裁判名单',
        '配置 AI 裁判席位',
        '管理参赛者与比赛',
        '管理名字、密码和个人模型 API',
      ]) assert.equal(initialAdminText.includes(phrase), false, '不应显示已删除文案：' + phrase);
      const navButtons = await page.locator('.room-view-menu [data-action="room-view"]').all();
      assert.equal(navButtons.length, 6);
      for (let index = 0; index < navButtons.length; index++) {
        const expected = ['本轮','开局准备','参赛者','真人裁判','AI 席位','房间设置'][index];
        assert.equal((await navButtons[index].innerText()).trim(), expected);
      }
      await screenshot(page, 'copy-cleanup-admin-desktop-light.png');

      await addAi.locator('[name="name"]').fill('文案验收 AI 参赛者');
      await addAi.locator('[name="model_profile_id"]').selectOption(String(usableProfile.id));
      await addAi.locator('[type="submit"]').click();
      await page.locator('.roster-person').filter({ hasText: '文案验收 AI 参赛者' }).waitFor();
      const playerBindingText = await page.locator('#app').innerText();
      assert.equal(playerBindingText.includes('绑定模型配置后，本房间房主和全站管理员可通过比赛操作触发该配置的模型调用，服务商可能按实际调用量计费。'), false);
      assert(playerBindingText.includes('更换或解除绑定不会删除 AI 席位及其匿名代号、历史回答。'));

      await page.locator('[data-action="room-view"][data-view="human-judges"]').click();
      await page.getByRole('heading', { name: '真人裁判', exact: true }).waitFor();
      await page.getByText('0 位真人裁判', { exact: true }).waitFor();
      const humanJudgeText = await page.locator('#app').innerText();
      assert.equal(humanJudgeText.includes('尚无真人裁判。'), false);
      assert.equal(humanJudgeText.includes('真人裁判自行注册并使用 UID 登录，再从大厅输入本房间邀请码，选择“真人裁判”身份加入。房主不创建账号，也不绑定已有账号。'), false);
      assert.equal(humanJudgeText.includes('同一 UID 同时只能担任一个未完赛房间的真人裁判。裁判加入、出题和独立判断流程保持不变。'), false);
      await screenshot(page, 'copy-cleanup-empty-human-judges-desktop-light.png');

      await page.locator('.room-view-menu [data-view="ai"]').click();
      const addJudge = page.locator('form[data-form="add-ai-judge"]');
      await addJudge.waitFor();
      await addJudge.locator('[name="name"]').fill('文案验收 AI 裁判');
      await submitAiJudge(page, '文案验收 AI 裁判');
      await screenshot(page, 'copy-cleanup-ai-judges-desktop-light.png');

      await page.locator('[data-action="room-view"][data-view="prepare"]').click();
      await page.getByRole('heading', { name: '开局准备', exact: true }).waitFor();
      const workflowText = await page.locator('#app').innerText();
      for (const phrase of [
        '仍需完成全部轮次。',
        '等待所有裁判锁定最终判断。',
        '所有轮次已完成。',
        '所有裁判均已锁定判断。',
        '所有真人 / AI 裁判的问题会统一汇总；由房主在此开启作答。',
      ]) assert.equal(workflowText.includes(phrase), false, '不应显示已删除文案：' + phrase);
      assert.equal(await page.locator('[data-action="start-round"]').isDisabled(), true,
        '人数不足时必须保留统一作答的实际限制');
      assert(workflowText.includes('当前仅有 1 位参赛者；至少需要两名在场参赛者才能开始统一作答。'));
      assert.equal(await page.locator('[data-action="admin-join"]').count(),0);
      await page.locator('.room-view-menu [data-view="participants"]').click();
      assert.equal(await page.locator('[data-action="admin-join"]').count(), 1,
        '参赛者中的实际参赛入口必须保留');
      await screenshot(page, 'copy-cleanup-workflow-desktop-light.png');

      await page.locator('[data-action="room-view"][data-view="round"]').click();
      const matchText = await page.locator('#app').innerText();
      assert.equal(matchText.includes('人类玩家互相可见真实账号身份；裁判包仅含匿名代号。'), false);
      assert.equal(matchText.includes('房主若希望亲自参赛，请在右侧点击“作为人类玩家加入”（仅开局前）。'), false);
      assert.equal(matchText.includes('在「参赛者」选择以人类身份加入。'), true);
      assert.equal(matchText.includes('点击轮次可查看历史记录。'), false);
      assert.equal(await page.locator('.roster-person').count(), 1, '精简说明不能删除参赛者身份卡片');
      await screenshot(page, 'copy-cleanup-match-desktop-light.png');
    } else if (scenario === 'room-race') {
      await page.getByRole('button', { name: '使用旧登录名', exact: true }).click();
      await page.locator('[name="username"]').fill('browser_admin');
      await page.locator('[name="password"]').fill('browser-password');
      await clickSubmit(page, 'login');
      await uidIs(page, 'TL00000001');
      const me = await (await context.request.get(site + '/api/me')).json();
      const csrf = me.user.csrf;
      const adminApi = async (method, url, data, matchNumber) => {
        const headers = method === 'GET' ? {} : { 'X-CSRF-Token': csrf };
        if (matchNumber !== undefined) headers['X-Match-Number'] = String(matchNumber);
        const response = await context.request.fetch(site + url, { method, headers, data });
        const text = await response.text();
        assert(response.ok(), method + ' ' + url + ': ' + text);
        return text ? JSON.parse(text) : {};
      };
      const createReadyRoom = async (title, prefix) => {
        const room = await adminApi('POST', '/api/rooms', { title });
        for (const suffix of ['a', 'b']) {
          const player = await browser.newContext();
          const joined = await player.request.post(site + '/api/register', {
            data: {
              username: prefix + '_player_' + suffix,
              display_name: prefix + ' 玩家 ' + suffix,
              password: 'room-race-player-password',
              code: room.code,
            },
          });
          assert.equal(joined.status(), 200, await joined.text());
          await player.close();
        }
        const base = '/api/rooms/' + room.room_id;
        const roomDetails = await adminApi('GET', base);
        room.match_number = roomDetails.match_number;
        const judge = await adminApi('POST', base + '/ai-judges', { name: prefix + ' 手动裁判' }, room.match_number);
        await adminApi('POST', base + '/ai-judges/' + judge.id + '/questions',
          { text: prefix + ' 的已提交问题。' }, room.match_number);
        return room;
      };
      const roomA = await createReadyRoom('异步开局目标 A', 'race_a');
      const roomB = await createReadyRoom('异步开局目标 B', 'race_b');
      const writes = [];
      page.on('request', request => {
        if (request.method() === 'POST') writes.push(new URL(request.url()).pathname);
      });
      await page.goto(site + '/#room=' + roomA.room_id);
      await page.getByRole('heading', { name: '异步开局目标 A', exact: true }).waitFor();
      await page.locator('[data-action="room-view"][data-view="prepare"]').click();

      let releaseQuestion;
      let questionStarted;
      const questionGate = new Promise(resolve => { releaseQuestion = resolve; });
      const questionRequestStarted = new Promise(resolve => { questionStarted = resolve; });
      const questionPattern = '**/api/rooms/' + roomA.room_id + '/ai-judges/questions/generate';
      await page.route(questionPattern, async route => {
        const response = await route.fetch();
        const body = await response.body();
        questionStarted();
        await questionGate;
        await route.fulfill({ response, body });
      });
      page.once('dialog', dialog => dialog.accept());
      await page.locator('[data-action="start-round"]').click();
      await questionRequestStarted;
      await page.locator('[data-action="back"]').click();
      await page.locator('[data-action="open"][data-id="' + roomB.room_id + '"]').click();
      await page.getByRole('heading', { name: '异步开局目标 B', exact: true }).waitFor();
      releaseQuestion();
      await page.waitForTimeout(500);
      assert.equal(writes.includes('/api/rooms/' + roomB.room_id + '/start'), false,
        'A 的迟到出题响应不能继续开启当前页面上的 B 房间');
      assert.equal(writes.includes('/api/rooms/' + roomB.room_id + '/ai/answers/generate'), false,
        'A 的迟到出题响应不能为 B 房间触发模型回答');
      await page.unroute(questionPattern);

      // A failed response from room A must not show its stale error on room B.
      await page.locator('[data-action="back"]').click();
      await page.locator('[data-action="open"][data-id="' + roomA.room_id + '"]').click();
      await page.getByRole('heading', { name: '异步开局目标 A', exact: true }).waitFor();
      await page.locator('[data-action="room-view"][data-view="prepare"]').click();
      await page.evaluate(() => {
        const toast = document.querySelector('#toast');
        if (toast) { toast.textContent = ''; toast.classList.remove('visible'); }
      });
      let releaseFailedQuestion;
      let failedQuestionStarted;
      const failedQuestionGate = new Promise(resolve => { releaseFailedQuestion = resolve; });
      const failedQuestionRequestStarted = new Promise(resolve => { failedQuestionStarted = resolve; });
      await page.route(questionPattern, async route => {
        failedQuestionStarted();
        await failedQuestionGate;
        await route.fulfill({
          status: 503,
          contentType: 'application/json',
          body: JSON.stringify({ detail: 'A 房间的迟到请求失败' }),
        });
      });
      page.once('dialog', dialog => dialog.accept());
      await page.locator('[data-action="start-round"]').click();
      await failedQuestionRequestStarted;
      await page.locator('[data-action="back"]').click();
      await page.locator('[data-action="open"][data-id="' + roomB.room_id + '"]').click();
      await page.getByRole('heading', { name: '异步开局目标 B', exact: true }).waitFor();
      releaseFailedQuestion();
      await page.waitForTimeout(300);
      const staleToast = await page.locator('#toast').innerText();
      assert.equal(staleToast.includes('A 房间的迟到请求失败'), false,
        'A 的迟到失败响应不能把旧错误提示显示在 B 房间');
      await page.unroute(questionPattern);

      // A delayed room refresh must not overwrite a room opened after that request began.
      let releaseRefresh;
      let refreshStarted;
      const refreshGate = new Promise(resolve => { releaseRefresh = resolve; });
      const refreshRequestStarted = new Promise(resolve => { refreshStarted = resolve; });
      const refreshPattern = '**/api/rooms/' + roomB.room_id;
      await page.route(refreshPattern, async route => {
        if (route.request().method() !== 'GET') return route.continue();
        const response = await route.fetch();
        const body = await response.body();
        refreshStarted();
        await refreshGate;
        await route.fulfill({ response, body });
      });
      await page.locator('[data-action="sync"]').click();
      await refreshRequestStarted;
      await page.locator('[data-action="back"]').click();
      await page.locator('[data-action="open"][data-id="' + roomA.room_id + '"]').click();
      await page.getByRole('heading', { name: '异步开局目标 A', exact: true }).waitFor();
      releaseRefresh();
      await page.waitForTimeout(300);
      assert.equal(await page.evaluate(() => state.room?.id), roomA.room_id,
        'B 的迟到 GET 响应不能覆盖重新打开的 A 房间');
      await page.unroute(refreshPattern);
    } else if (scenario === 'model-account-race') {
      await page.getByRole('button', { name: '使用旧登录名', exact: true }).click();
      await page.locator('[name="username"]').fill('browser_admin');
      await page.locator('[name="password"]').fill('browser-password');
      await clickSubmit(page, 'login');
      await uidIs(page, 'TL00000001');

      const other = await browser.newContext();
      const registered = await other.request.post(site + '/api/register', {
        data: { username: 'model_race_account_b', display_name: '账号 B', password: 'model-race-password' },
      });
      assert.equal(registered.status(), 200, await registered.text());
      const otherMe = await (await other.request.get(site + '/api/me')).json();
      const otherProfile = await other.request.post(site + '/api/me/models', {
        headers: { 'X-CSRF-Token': otherMe.user.csrf },
        data: {
          name: 'B 专属模型',
          base_url: 'https://api.example.com/v1',
          model: 'account-b-model',
          api_key: 'sk-account-b-only',
          temperature: 0.4,
          max_tokens: 512,
          timeout_seconds: 30,
        },
      });
      assert.equal(otherProfile.status(), 200, await otherProfile.text());
      const profileB = await otherProfile.json();
      await other.close();

      let releaseOldList;
      let oldListStarted;
      const oldListGate = new Promise(resolve => { releaseOldList = resolve; });
      const oldListRequestStarted = new Promise(resolve => { oldListStarted = resolve; });
      let holdFirstList = true;
      await page.route('**/api/me/models', async route => {
        if (route.request().method() !== 'GET' || !holdFirstList) return route.continue();
        holdFirstList = false;
        const response = await route.fetch();
        const body = await response.body();
        oldListStarted();
        await oldListGate;
        await route.fulfill({ response, body });
      });
      await page.locator('[data-action="personal-center"]').first().click();
      await page.locator('[data-profile-section="models"]').click();
      await oldListRequestStarted;

      await logout(page);
      await page.locator('[name="uid"]').fill(otherMe.user.uid);
      await page.locator('[name="password"]').fill('model-race-password');
      await clickSubmit(page, 'login');
      await uidIs(page, otherMe.user.uid);
      await page.locator('[data-action="personal-center"]').first().click();
      await page.locator('[data-profile-section="models"]').click();
      await page.getByText('B 专属模型', { exact: true }).waitFor();
      const beforeRelease = await page.evaluate(() => state.personalModels.map(profile => profile.id));
      assert.deepEqual(beforeRelease, [profileB.id]);

      releaseOldList();
      await page.waitForTimeout(300);
      const afterRelease = await page.evaluate(() => state.personalModels.map(profile => profile.id));
      assert.deepEqual(afterRelease, [profileB.id],
        'A 的迟到模型列表不能覆盖 B 的个人配置');
      await page.unroute('**/api/me/models');
    } else if (scenario === 'model-page-race') {
      await page.getByRole('button', { name: '使用旧登录名', exact: true }).click();
      await page.locator('[name="username"]').fill('browser_admin');
      await page.locator('[name="password"]').fill('browser-password');
      await clickSubmit(page, 'login');
      await uidIs(page, 'TL00000001');
      await page.locator('[data-action="personal-center"]').click();
      await page.locator('[data-profile-section="models"]').click();
       await page.locator('[data-action="toggle-model-create"]').click();
       await page.locator('form[data-form="personal-model-create"]').waitFor();

      // Account A's create response is committed by the server, but delivered only
      // after account B has logged in. It must not render A's old page over B's lobby.
      const other = await browser.newContext();
      const registered = await other.request.post(site + '/api/register', {
        data: { username: 'model_page_race_b', display_name: '页面竞态账号 B', password: 'model-page-race-password' },
      });
      assert.equal(registered.status(), 200, await registered.text());
      const otherMe = await (await other.request.get(site + '/api/me')).json();
      const otherProfileResponse = await other.request.post(site + '/api/me/models', {
        headers: { 'X-CSRF-Token': otherMe.user.csrf },
        data: {
          name: 'B 的模型配置', base_url: 'https://api.example.com/v1', model: 'page-race-model',
          api_key: 'sk-page-race-b', temperature: 0.4, max_tokens: 512, timeout_seconds: 30,
        },
      });
      assert.equal(otherProfileResponse.status(), 200, await otherProfileResponse.text());
      const otherProfile = await otherProfileResponse.json();
      await other.close();

      const createForm = page.locator('form[data-form="personal-model-create"]');
      await createForm.locator('[name="name"]').fill('A 的迟到创建配置');
      await createForm.locator('[name="base_url"]').fill('https://api.example.com/v1');
      await createForm.locator('[name="model"]').fill('late-create-model');
      await createForm.locator('[name="api_key"]').fill('sk-late-create-a');
      await createForm.locator('[name="temperature"]').fill('0.3');
      await createForm.locator('[name="max_tokens"]').fill('512');
      await createForm.locator('[name="timeout_seconds"]').fill('30');
      let releaseCreate, createStartedResolve;
      const createGate = new Promise(resolve => { releaseCreate = resolve; });
      const createStarted = new Promise(resolve => { createStartedResolve = resolve; });
      await page.route('**/api/me/models', async route => {
        if (route.request().method() !== 'POST') return route.continue();
        const response = await route.fetch();
        createStartedResolve();
        await createGate;
        await route.fulfill({ response });
      });
      await clickSubmit(page, 'personal-model-create');
      await createStarted;
      await logout(page);
      await page.locator('[name="uid"]').fill(otherMe.user.uid);
      await page.locator('[name="password"]').fill('model-page-race-password');
      await clickSubmit(page, 'login');
      await uidIs(page, otherMe.user.uid);
      releaseCreate();
      await page.waitForTimeout(250);
      assert.equal(await page.locator('[data-action="personal-back"]').count(), 0,
        '账号 A 的迟到创建响应不能把账号 B 的大厅重绘成个人中心');
      assert.equal(await page.locator('form[data-form="personal-model-create"]').count(), 0);
      await page.unroute('**/api/me/models');

      // A delayed 401 from A's old request must not clear B's newly authenticated state.
      await logout(page);
      await page.getByRole('button', { name: '使用旧登录名', exact: true }).click();
      await page.locator('[name="username"]').fill('browser_admin');
      await page.locator('[name="password"]').fill('browser-password');
      await clickSubmit(page, 'login');
      await uidIs(page, 'TL00000001');
      let releaseExpiredList, expiredListStartedResolve;
      const expiredListGate = new Promise(resolve => { releaseExpiredList = resolve; });
      const expiredListStarted = new Promise(resolve => { expiredListStartedResolve = resolve; });
      await page.route('**/api/me/models', async route => {
        if (route.request().method() !== 'GET') return route.continue();
        expiredListStartedResolve();
        await expiredListGate;
        const headers = await route.request().allHeaders();
        const response = await route.fetch({ headers });
        assert.equal(response.status(), 401, '注销后的 A 会话必须得到 401');
        await route.fulfill({ response });
      });
      await page.locator('[data-action="personal-center"]').click();
      await page.locator('[data-profile-section="models"]').click();
      await expiredListStarted;
      await logout(page);
      await page.locator('[name="uid"]').fill(otherMe.user.uid);
      await page.locator('[name="password"]').fill('model-page-race-password');
      await clickSubmit(page, 'login');
      await uidIs(page, otherMe.user.uid);
      releaseExpiredList();
      await page.waitForTimeout(250);
      assert.equal(await page.evaluate(() => state.me?.user?.uid), otherMe.user.uid,
        'A 的迟到 401 不能清除 B 的当前登录状态');
      assert.equal(await page.locator('form[data-form="login"]').count(), 0);
      await page.unroute('**/api/me/models');

      // Same-account navigation must also invalidate delayed edit and delete renders.
      await page.locator('[data-action="personal-center"]').click();
      await page.locator('[data-profile-section="models"]').click();
      const profile = page.locator('details[data-model-config][data-id="' + otherProfile.id + '"]');
      await profile.waitFor();
      await profile.locator('summary').click();
      await profile.locator('[name="model"]').fill('edited-before-navigation');
      let releaseEdit, editStartedResolve;
      const editGate = new Promise(resolve => { releaseEdit = resolve; });
      const editStarted = new Promise(resolve => { editStartedResolve = resolve; });
      const profileUrl = '**/api/me/models/' + otherProfile.id;
      await page.route(profileUrl, async route => {
        if (route.request().method() !== 'PUT') return route.continue();
        const response = await route.fetch();
        editStartedResolve();
        await editGate;
        await route.fulfill({ response });
      });
      await profile.locator('form[data-form="personal-model-edit"] button[type="submit"]').click();
      await editStarted;
      await page.locator('[data-action="personal-back"]').click();
      await uidIs(page, otherMe.user.uid);
      releaseEdit();
      await page.waitForTimeout(250);
      assert.equal(await page.locator('[data-action="personal-back"]').count(), 0,
        '编辑响应返回时用户已离开个人中心，不应重绘旧页面');
      await page.unroute(profileUrl);

      await page.locator('[data-action="personal-center"]').click();
      await page.locator('[data-profile-section="models"]').click();
      const profileAfterEdit = page.locator('details[data-model-config][data-id="' + otherProfile.id + '"]');
      await profileAfterEdit.waitFor();
      assert.equal(await profileAfterEdit.locator('[name="model"]').inputValue(), 'edited-before-navigation');
      if (!await profileAfterEdit.evaluate(element => element.open)) await profileAfterEdit.locator('summary').click();
      let releaseDelete, deleteStartedResolve;
      const deleteGate = new Promise(resolve => { releaseDelete = resolve; });
      const deleteStarted = new Promise(resolve => { deleteStartedResolve = resolve; });
      await page.route(profileUrl, async route => {
        if (route.request().method() !== 'DELETE') return route.continue();
        const response = await route.fetch();
        deleteStartedResolve();
        await deleteGate;
        await route.fulfill({ response });
      });
      page.once('dialog', dialog => dialog.accept());
      await profileAfterEdit.locator('[data-action="delete-personal-model"]').click();
      await deleteStarted;
      await page.locator('[data-action="personal-back"]').click();
      await uidIs(page, otherMe.user.uid);
      releaseDelete();
      await page.waitForTimeout(250);
      assert.equal(await page.locator('[data-action="personal-back"]').count(), 0,
        '删除响应返回时用户已离开个人中心，不应重绘旧页面');
      const remaining = await (await context.request.get(site + '/api/me/models')).json();
      assert.equal(remaining.models.some(item => item.id === otherProfile.id), false);
      await page.unroute(profileUrl);
    } else if (scenario === 'personas') {
      await page.getByRole('button', { name: '使用旧登录名', exact: true }).click();
      await page.locator('[name="username"]').fill('browser_admin');
      await page.locator('[name="password"]').fill('browser-password');
      await clickSubmit(page, 'login');
      await uidIs(page, 'TL00000001');
      await openCreateRoom(page);
      await page.locator('form[data-form="room"] [name="title"]').fill('AI 席位人设浏览器验收');
      const roomCreated = page.waitForResponse(response =>
        response.url().endsWith('/api/rooms') && response.request().method() === 'POST');
      await clickSubmit(page, 'room');
      const createdRoom = await roomCreated;
      assert.equal(createdRoom.status(), 200, await createdRoom.text());

      const baseInfo = await (await context.request.get(site + '/api/me')).json();
      const roomId = baseInfo.rooms[0].id;
      const base = '/api/rooms/' + roomId;
      const room = await (await context.request.get(site + base)).json();
      const models = await (await context.request.get(site + '/api/me/models')).json();
      const profile = models.models.find(item => item.credential_status === 'ok');
      assert(profile, '人设浏览器验收需要有效的模型配置');
      const headers = { 'X-CSRF-Token': baseInfo.user.csrf };
      const addAI = await context.request.post(site + base + '/ai', {
        headers, data: { name: 'Persona Participant', model_profile_id: profile.id },
      });
      assert.equal(addAI.status(), 200, await addAI.text());
      const addJudge = await context.request.post(site + base + '/ai-judges', {
        headers, data: { name: 'Persona Judge', model_profile_id: profile.id },
      });
      const judgeSeat = await addJudge.json();
      assert.equal(addJudge.status(), 200, JSON.stringify(judgeSeat));

      const playerContexts = [];
      for (const username of ['persona_ui_human_a', 'persona_ui_human_b']) {
        const playerContext = await browser.newContext();
        playerContexts.push(playerContext);
        const joined = await playerContext.request.post(site + '/api/register', {
          data: { username, display_name: username, password: 'persona-ui-password', code: room.invite_code },
        });
        assert.equal(joined.status(), 200, await joined.text());
      }

      const judgeContext = await browser.newContext();
      const judgeRegistered = await judgeContext.request.post(site + '/api/register', {
        data: { username: 'persona_ui_human_judge', display_name: '人设验收裁判',
          password: 'persona-ui-password' },
      });
      assert.equal(judgeRegistered.status(), 200, await judgeRegistered.text());
      const judgeAccount = await (await judgeContext.request.get(site + '/api/me')).json();
      const judgeJoin = await judgeContext.request.post(site + '/api/join', {
        headers: { 'X-CSRF-Token': judgeAccount.user.csrf },
        data: { code: room.invite_code, role: 'judge' },
      });
      assert.equal(judgeJoin.status(), 200, await judgeJoin.text());
      const judgePage = await judgeContext.newPage();
      await judgePage.goto(site + '#room=' + roomId);
      await judgePage.locator('h1').waitFor();
      assert.equal(await judgePage.getByRole('heading', {
        name: '本场 AI 席位人设', exact: true,
      }).count(), 0, '正式揭晓前真人裁判界面不得展示 AI 人设');

      await page.locator('[data-action="sync"]').click();
      await page.locator('.room-view-menu [data-view="ai"]').click();
      const participantDetails = page.locator(
        'details.persona-editor:has(form[data-form="seat-persona"][data-seat-type="participant"])');
      await participantDetails.evaluate(element => { element.open = true; });
      const participantPersona = participantDetails.locator('form[data-form="seat-persona"]');
      await participantPersona.waitFor();
      assert.equal(await participantPersona.getByText('回答历史轮数（0～100）', { exact: true }).count(), 1);
      assert.equal(await participantPersona.locator('[data-custom-prompt-field]').isVisible(), false,
        '非自定义预设不应展示可编辑的自定义提示词');
      await participantPersona.locator('[name="preset_id"]').selectOption('custom');
      assert.equal(await participantPersona.locator('[data-custom-prompt-field]').isVisible(), true);
      assert.equal(await participantPersona.locator('[name="custom_system_prompt"]').evaluate(element => element.required), true);
      await participantPersona.locator('[name="custom_system_prompt"]').fill('临时自定义风格');
      await participantPersona.locator('[name="preset_id"]').selectOption('analytical');
      assert.equal(await participantPersona.locator('[name="custom_system_prompt"]').inputValue(), '',
        '切换到预设人设时应清空不适用的自定义提示词');
      assert.equal(await participantPersona.locator('[data-custom-prompt-field]').isVisible(), false);
      assert.equal(await participantPersona.locator('[name="custom_system_prompt"]').evaluate(element => element.required), false);
      assert.equal(await participantPersona.locator('[data-preset-description]').innerText(),
        '表达结构清晰，重视逻辑关系、事实依据和具体细节；区分事实、推测与不确定之处。');
      await participantPersona.locator('[name="output_length"]').selectOption('medium');
      await participantPersona.locator('[name="history_rounds"]').fill('12');
      const participantSaved = page.waitForResponse(response =>
        response.url().endsWith('/persona') && response.request().method() === 'PUT');
      await participantPersona.locator('[type="submit"]').click();
      const participantSaveResponse = await participantSaved;
      assert.equal(participantSaveResponse.status(), 200, await participantSaveResponse.text());

      await page.locator('.room-view-menu [data-view="ai"]').click();
      const judgeDetails = page.locator(
        'details.persona-editor:has(form[data-form="seat-persona"][data-seat-type="judge"])');
      await judgeDetails.evaluate(element => { element.open = true; });
      const judgePersona = judgeDetails.locator('form[data-form="seat-persona"]');
      await judgePersona.waitFor();
      assert.equal(await judgePersona.getByText('出题历史轮数（0～100）', { exact: true }).count(), 1);
      await judgePersona.locator('[name="preset_id"]').selectOption('language_detail');
      assert.equal(await judgePersona.locator('[data-custom-prompt-field]').isVisible(), false);
      assert.equal(await judgePersona.locator('[data-preset-description]').innerText(),
        '重点检查措辞、句式、语义衔接、表达细节及其在上下文中的一致性；不得把某个单独语言特征当作身份定论。');
      await judgePersona.locator('[name="output_length"]').selectOption('short');
      await judgePersona.locator('[name="history_rounds"]').fill('0');
      const judgeSaved = page.waitForResponse(response =>
        response.url().endsWith('/persona') && response.request().method() === 'PUT');
      await judgePersona.locator('[type="submit"]').click();
      const judgeSaveResponse = await judgeSaved;
      assert.equal(judgeSaveResponse.status(), 200, await judgeSaveResponse.text());

      // Keep a deliberately different, unsaved participant draft while the
      // server freezes the saved analytical configuration.
      await page.locator('.room-view-menu [data-view="ai"]').click();
      await participantPersona.locator('[name="preset_id"]').selectOption('minimal');
      await participantPersona.locator('[name="output_length"]').selectOption('long');
      await participantPersona.locator('[name="history_rounds"]').fill('99');
      await page.locator('.room-view-menu [data-view="ai"]').click();

      const generate = page.locator('[data-action="generate-ai-questions"]');
      await generate.waitFor();
      const generated = page.waitForResponse(response =>
        response.url().endsWith('/ai-judges/questions/generate') && response.request().method() === 'POST');
      await generate.click();
      const generatedResponse = await generated;
      assert.equal(generatedResponse.status(), 200, await generatedResponse.text());
      let frozenRoom = await (await context.request.get(site + base)).json();
      assert.equal(frozenRoom.personas_frozen, true);
      assert.equal(frozenRoom.ais[0].persona.preset_id, 'analytical');
      assert.equal(frozenRoom.judges.find(item => item.kind === 'ai').persona.preset_id, 'language_detail');
      await page.waitForFunction(() => {
        const field = document.querySelector('form[data-form="seat-persona"][data-seat-type="judge"] [name="preset_id"]');
        return field && field.disabled;
      });
      assert.equal(await judgePersona.locator('[name="preset_id"]').isDisabled(), true);

      await page.locator('.room-view-menu [data-view="ai"]').click();
      const resetButton = page.locator('[data-action="reset-persona-preparation"]');
      await resetButton.waitFor();
      assert.equal(await participantPersona.locator('[name="preset_id"]').isDisabled(), true);
      assert.equal(await participantPersona.locator('[name="preset_id"]').inputValue(), 'analytical',
        '冻结编辑器必须显示服务端保存的人设，而不是未保存草稿');
      assert((await participantDetails.locator('summary').innerText()).includes('严谨分析者'),
        '冻结状态标题必须以权威配置为准');
      const unappliedDraft = participantDetails.locator('.persona-unsaved-draft');
      await unappliedDraft.waitFor();
      const unappliedDraftText = await unappliedDraft.innerText();
      assert(unappliedDraftText.includes('未保存草稿（未生效）'));
      assert(unappliedDraftText.includes('极简交流者'));
      assert(unappliedDraftText.includes('99'));
      page.once('dialog', dialog => dialog.accept());
      const reset = page.waitForResponse(response =>
        response.url().endsWith('/personas/reset-preparation') && response.request().method() === 'POST');
      await resetButton.click();
      const resetResponse = await reset;
      assert.equal(resetResponse.status(), 200, await resetResponse.text());
      frozenRoom = await (await context.request.get(site + base)).json();
      assert.equal(frozenRoom.personas_frozen, false);
      assert.equal(frozenRoom.rounds[0].questions.length, 0);
      await page.waitForFunction(() => {
        const field = document.querySelector('form[data-form="seat-persona"][data-seat-type="participant"] [name="preset_id"]');
        return field && !field.disabled;
      });
      assert.equal(await participantDetails.evaluate(element => element.open), true,
        '取消准备和房间刷新后应保留已展开的人设编辑器');
      await participantPersona.locator('[name="preset_id"]').waitFor({ state: 'visible' });
      assert.equal(await participantPersona.locator('[name="preset_id"]').isDisabled(), false);
      // Restore the saved values before continuing the custom-prompt test.
      await participantPersona.locator('[name="preset_id"]').selectOption('analytical');
      await participantPersona.locator('[name="output_length"]').selectOption('medium');
      await participantPersona.locator('[name="history_rounds"]').fill('12');

      await participantPersona.locator('[name="preset_id"]').selectOption('custom');
      const customStyle = '用简短自然的口语直接回应，不使用分点列表。<img src=x onerror=alert(1)>';
      await participantPersona.locator('[name="custom_system_prompt"]').fill(customStyle);
      const customSaved = page.waitForResponse(response =>
        response.url().endsWith('/persona') && response.request().method() === 'PUT');
      await participantPersona.locator('[type="submit"]').click();
      const customResponse = await customSaved;
      assert.equal(customResponse.status(), 200, await customResponse.text());
      const finalRoom = await (await context.request.get(site + base)).json();
      assert.equal(finalRoom.ais[0].persona.preset_id, 'custom');
      assert.equal(finalRoom.ais[0].persona.custom_system_prompt, customStyle);

      // Complete the match and verify that a human judge sees the frozen
      // persona details only after formal reveal.
      const manualQuestion = await context.request.post(
        site + base + `/ai-judges/${judgeSeat.id}/questions`,
        { headers, data: { text: '请描述一次你修正错误判断的经历。' } });
      assert.equal(manualQuestion.status(), 200, await manualQuestion.text());
      const started = await context.request.post(site + base + '/start', { headers });
      assert.equal(started.status(), 200, await started.text());
      const liveRoom = await (await context.request.get(site + base)).json();
      for (let i = 0; i < playerContexts.length; i++) {
        const playerMe = await (await playerContexts[i].request.get(site + '/api/me')).json();
        const answer = await playerContexts[i].request.post(site + base + '/answers', {
          headers: { 'X-CSRF-Token': playerMe.user.csrf },
          data: { text: '这是第 ' + (i + 1) + ' 位人类参赛者的回答。' },
        });
        assert.equal(answer.status(), 200, await answer.text());
      }
      const aiAnswer = await context.request.post(site + base + '/ai/answers/generate', { headers });
      assert.equal(aiAnswer.status(), 200, await aiAnswer.text());
      const aliases = [...liveRoom.humans.map(item => item.alias), ...liveRoom.ais.map(item => item.alias)];
      const predictions = Object.fromEntries(aliases.map((alias, index) =>
        [alias, index === 0 ? 'Human' : 'AI']));
      const judgeVerdict = await judgeContext.request.post(site + base + '/judge-verdict', {
        headers: { 'X-CSRF-Token': judgeAccount.user.csrf },
        data: { predictions, evidence: '依据匿名回答作出判断。', confidence: 80 },
      });
      assert.equal(judgeVerdict.status(), 200, await judgeVerdict.text());
      const aiVerdict = await context.request.post(
        site + base + `/ai-judges/${judgeSeat.id}/verdict`,
        { headers, data: { predictions, evidence: '依据匿名回答作出判断。', confidence: 80 } });
      assert.equal(aiVerdict.status(), 200, await aiVerdict.text());
      const revealed = await context.request.post(site + base + '/reveal', { headers });
      assert.equal(revealed.status(), 200, await revealed.text());

      await judgePage.reload();
      await judgePage.getByRole('button', { name: 'AI 席位', exact: true }).click();
      await judgePage.getByRole('heading', { name: '本场 AI 席位人设', exact: true }).waitFor();
      const revealedJudgeText = await judgePage.locator('#app').innerText();
      assert(revealedJudgeText.includes(customStyle));
      assert(revealedJudgeText.includes(profile.model), '正式揭晓后应展示冻结的模型名称');
      assert(revealedJudgeText.includes('回答历史轮数：12'));
      assert(revealedJudgeText.includes('出题历史轮数：0'));
      assert.equal(revealedJudgeText.includes('api.example.com'), false);
      assert.equal(revealedJudgeText.includes('sk-browser-'), false);
      assert.equal(await judgePage.locator('#app img').count(), 0,
        '自定义 System Prompt 必须作为文本展示，不能执行 HTML');
      await judgePage.close();
      await judgeContext.close();

      await page.reload();
      await page.locator('#match-results-title').waitFor();
      for (const view of ['round', 'human-judges', 'participants']) {
        await page.locator(`.room-view-menu [data-view="${view}"]`).click();
        assert.equal(await page.getByRole('heading', { name: '本场 AI 席位人设', exact: true }).count(), 0);
      }
      await page.locator('.room-view-menu [data-view="ai"]').click();
      await page.getByRole('heading', { name: '本场 AI 席位人设', exact: true }).waitFor();
      assert.equal(await page.getByRole('heading', {
        name: '本场 AI 席位人设', exact: true,
      }).count(), 1, '多裁判模式应仅在 AI 席位展示一次人设详情');

      await screenshot(page, 'ai-seat-personas-desktop-light.png');
      await page.goto(site + '/#profile?room=' + roomId + '&view=ai-judges&round=1&match=1');
      await page.locator('form[data-form="profile-name"]').waitFor();
      assert.equal(await page.getByRole('heading',{name:'本场 AI 席位人设',exact:true}).count(),0);
      await page.locator('[data-action="personal-back"]').click();
      await page.locator('.room-view-menu [data-view="ai"][aria-current="page"]').waitFor();
      await page.setViewportSize({ width: 390, height: 844 });
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      await screenshot(page, 'ai-seat-personas-mobile-light.png');

      // Exercise the legacy external-judge path: the host manually records the
      // final verdict, so there is no multi-judge verdict array to render.
      await page.setViewportSize({ width: 1440, height: 1000 });
      const externalCreate = await context.request.post(site + '/api/rooms', {
        headers, data: { title: '外部裁判人设展示验收', judge: '外部裁判（手动转录）' },
      });
      assert.equal(externalCreate.status(), 200, await externalCreate.text());
      const externalRoom = await externalCreate.json();
      const externalBase = '/api/rooms/' + externalRoom.room_id;
      const externalAIResponse = await context.request.post(site + externalBase + '/ai', {
        headers, data: { name: '外部模式手动 AI' },
      });
      assert.equal(externalAIResponse.status(), 200, await externalAIResponse.text());
      const externalAI = await externalAIResponse.json();
      const externalPersonaResponse = await context.request.put(
        site + externalBase + '/ai/' + encodeURIComponent(externalAI.alias) + '/persona',
        { headers, data: {
          preset_id: 'analytical', custom_system_prompt: '',
          output_length: 'short', history_rounds: 7,
        } },
      );
      assert.equal(externalPersonaResponse.status(), 200, await externalPersonaResponse.text());

      const externalPlayerContexts = [];
      for (const username of ['external_persona_human_a', 'external_persona_human_b']) {
        const externalPlayerContext = await browser.newContext();
        externalPlayerContexts.push(externalPlayerContext);
        const registeredExternal = await externalPlayerContext.request.post(site + '/api/register', {
          data: {
            username, display_name: username,
            password: 'persona-ui-password', code: externalRoom.code,
          },
        });
        assert.equal(registeredExternal.status(), 200, await registeredExternal.text());
      }

      const externalQuestion = await context.request.post(site + externalBase + '/question', {
        headers, data: { text: '请描述一次你修正错误判断的经历。' },
      });
      assert.equal(externalQuestion.status(), 200, await externalQuestion.text());
      const externalLive = await (await context.request.get(site + externalBase)).json();
      assert.equal(externalLive.personas_frozen, true);
      for (let i = 0; i < externalPlayerContexts.length; i++) {
        const playerInfo = await (await externalPlayerContexts[i].request.get(site + '/api/me')).json();
        const submitted = await externalPlayerContexts[i].request.post(site + externalBase + '/answers', {
          headers: { 'X-CSRF-Token': playerInfo.user.csrf },
          data: { text: '外部裁判模式下的人类回答 ' + (i + 1) },
        });
        assert.equal(submitted.status(), 200, await submitted.text());
      }
      const externalAIAnswer = await context.request.post(
        site + externalBase + '/ai/' + encodeURIComponent(externalAI.alias) + '/answer',
        { headers, data: { text: '外部裁判模式下的手动 AI 回答。' } },
      );
      assert.equal(externalAIAnswer.status(), 200, await externalAIAnswer.text());
      const externalAnswered = await (await context.request.get(site + externalBase)).json();
      assert.equal(externalAnswered.rounds[0].status, 'revealed');
      const externalPredictions = Object.fromEntries([
        ...externalAnswered.humans.map(person => [person.alias, 'Human']),
        ...externalAnswered.ais.map(person => [person.alias, 'AI']),
      ]);
      const externalVerdict = await context.request.post(site + externalBase + '/verdict', {
        headers, data: {
          predictions: externalPredictions,
          evidence: '房主手动转录外部裁判的最终判断。',
          confidence: 88,
        },
      });
      assert.equal(externalVerdict.status(), 200, await externalVerdict.text());
      const externalReveal = await context.request.post(site + externalBase + '/reveal', { headers });
      assert.equal(externalReveal.status(), 200, await externalReveal.text());
      const externalRevealed = await (await context.request.get(site + externalBase)).json();
      assert.equal(externalRevealed.judges.length, 0, '该场必须走外部裁判手动转录模式');
      assert.equal(externalRevealed.personas_revealed, true);
      assert.equal((externalRevealed.verdicts || []).length, 1,
        '外部裁判模式应保留房主手动转录的单份 legacy 判决');
      assert.equal(externalRevealed.verdicts[0].legacy, true,
        '外部裁判模式的手动判决应标记为 legacy');

      await page.goto(site + '#room=' + externalRoom.room_id);
      await page.getByRole('heading', { name: '外部裁判人设展示验收', exact: true }).waitFor();
      await page.locator('#match-results-title').waitFor();
      await page.locator('.room-view-menu [data-view="ai"]').click();
      await page.getByRole('heading', { name: '本场 AI 席位人设', exact: true }).waitFor();
      const externalResultText = await page.locator('#app').innerText();
      assert(externalResultText.includes('严谨分析者'));
      assert(externalResultText.includes('回答历史轮数：7'));
      assert.equal(await page.getByRole('heading', {
        name: '本场 AI 席位人设', exact: true,
      }).count(), 1, '外部裁判手动转录模式应展示一次冻结人设详情');

      for (const externalPlayerContext of externalPlayerContexts) await externalPlayerContext.close();
      for (const playerContext of playerContexts) await playerContext.close();
    } else {
      throw new Error('Unknown scenario: ' + scenario);
    }
    assert.deepEqual(errors, []);
    console.log('Browser acceptance passed: ' + scenario);
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
