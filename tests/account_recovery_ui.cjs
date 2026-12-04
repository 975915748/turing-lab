const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright-core');
const [site, scenario] = process.argv.slice(2);

async function me(context) {
  return (await (await context.request.get(site + '/api/me')).json()).user;
}
async function send(context, path, data = {}, method = 'POST') {
  const user = await me(context);
  const response = await context.request.fetch(site + path, {
    method, data, headers: user ? { 'X-CSRF-Token': user.csrf } : {},
  });
  assert.equal(response.status(), 200, await response.text());
  return response.json();
}
async function register(context, name) {
  return (await send(context, '/api/register', { username:name, password:'test-only-password' })).uid;
}
async function befriend(sender, receiver, recipientUid) {
  const { request_id } = await send(sender, '/api/friends/requests', { uid:recipientUid });
  await send(receiver, '/api/friends/requests/' + request_id + '/accept');
}
function watchError(page, errors) {
  page.setDefaultTimeout(8000);
  page.on('pageerror', e => errors.push(String(e)));
}
async function profile(page, tab) {
  await page.goto(site + '/#profile' + (tab ? '?section='+tab : ''));
  await page.locator('#profileContent').waitFor();
  await page.waitForFunction(() => state.dmSocket?.__sessionReady);
}
async function dropConnection(page) {
  await page.evaluate(() => state.dmSocket.close());
  await page.waitForFunction(() => !state.dmSocket);
  await page.evaluate(() => { clearTimeout(state.dmReconnect); state.dmReconnect=null; });
}
async function inConversation(page, otherUid) {
  await profile(page, 'friends');
  await page.locator('#socialFriends [data-action="dm-open"][data-uid="' + otherUid + '"]').click();
  await page.locator('[data-form="dm-send"]').waitFor();
}
async function pauseAccountSocketCheck(page) {
  let release, requested;
  const gate = new Promise(resolve => { release=resolve; });
  const received = new Promise(resolve => { requested=resolve; });
  const frames = [];
  page.on('websocket', socket => {
    if (!socket.url().includes('/ws/messages?')) return;
    socket.on('framereceived', ({payload}) => frames.push(JSON.parse(payload)));
  });
  await page.evaluate(() => {
    window.accountNotices=[];
    const original=toast;
    toast=message=>{window.accountNotices.push(message);original(message);};
  });
  await page.route('**/api/me', async route => {
    requested();
    await gate;
    await route.continue();
  },{times:1});
  await page.evaluate(() => connectDmWs());
  await received;
  await page.waitForFunction(() => state.dmSocket?.readyState===WebSocket.OPEN&&!state.dmSocket.__sessionReady);
  return {frames, release};
}

async function sendDuringSocketCheck(b,third,uidA,frameProbe) {
  await send(b,'/api/messages/'+uidA,{text:'会话核验期间的私信',client_message_id:'during-session-check'});
  await send(third,'/api/friends/requests',{uid:uidA});
  const deadline=Date.now()+5000;
  while(!frameProbe.frames.some(m=>m.type==='dm_message')||!frameProbe.frames.some(m=>m.friend_request)){
    if(Date.now()>deadline)throw new Error('The account socket did not actually receive both notifications');
    await new Promise(resolve=>setTimeout(resolve,25));
  }
}

async function cachedSocialWithoutSocket(browser, a, b, page, uidA, uidB) {
  const c = await browser.newContext();
  const uidC = await register(c, '无长连接的好友申请');
  const socialPath = '/api/me/social';
  const getSocial = async () => {
    const response = await a.request.get(site+socialPath);
    assert.equal(response.status(),200);
    return response.json();
  };
  const unread = social => social?.conversations.find(row=>row.uid===uidB)?.unread_count||0;
  const section = id => page.locator('[data-profile-section="'+id+'"]').click();
  const messageBadge = page.locator('[data-profile-badge="messages"]');
  const requestBadge = page.locator('[data-profile-badge="friends"]');
  const message = text => send(b,'/api/messages/'+uidA,{text,client_message_id:'ws-blocked-'+text});
  const waitForSummary = () => page.waitForFunction(() => state.social&&!state.socialLoad);
  await profile(page,'friends');
  await waitForSummary();
  let holdSocket;
  const refuseSocket = ws => ws.close({ code: 1001, reason: 'test blocks account WS' });
  await page.routeWebSocket('**/ws/messages?*', ws => {
    if(!holdSocket)return refuseSocket(ws);
    const report=holdSocket;holdSocket=null;report(ws);
  });
  await dropConnection(page);
  assert.equal(await page.evaluate(() => !!state.dmSocket?.__sessionReady),false);

  await message('离线私信一');
  assert.equal(unread(await getSocial()),1);
  assert.equal(await page.evaluate(unread=>state.social.conversations.some(x=>x.unread_count===unread),1),false);
  let release, intercepted;
  const gate=new Promise(resolve=>{release=resolve;});
  const pending=new Promise(resolve=>{intercepted=resolve;});
  await page.route('**'+socialPath, async route => {
    const snapshot=await route.fetch();
    intercepted();
    await gate;
    await route.fulfill({response:snapshot});
  },{times:1});
  try{
    const fetched=page.waitForRequest(r=>r.url()===site+socialPath,{timeout:4000});
    await section('messages');
    await fetched;
    await pending;
    // Cached content remains usable while the HTTP refresh is in flight.
    const cachedConversation=page.locator('#socialConversations [data-action="dm-open"][data-uid="'+uidB+'"]');
    await cachedConversation.waitFor();
    assert.doesNotMatch(await cachedConversation.innerText(),/未读/);
    assert.equal(await page.locator('#profileContent [data-profile-load]').count(),0);
    await send(c,'/api/friends/requests',{uid:uidA});
    assert((await getSocial()).incoming.some(row=>row.uid===uidC));
    await section('friends');
    await section('messages');
    const responses=[];
    const watch = response => {
      if(response.url()===site+socialPath)responses.push(response);
    };
    page.on('response',watch);
    release();
    await messageBadge.filter({hasText:'1 未读'}).waitFor();
    await requestBadge.filter({hasText:'1 待处理'}).waitFor();
    await page.locator('#socialConversations button').filter({hasText:'1 未读'}).waitFor();
    await waitForSummary();
    page.off('response',watch);
    assert.equal(responses.length,2,'two entries during refresh coalesce into one follow-up GET');
  }finally{release();}

  await section('friends');
  await page.locator('#socialRequests').getByText(uidC,{exact:false}).waitFor();
  await waitForSummary();
  await page.locator('[data-action="personal-back"]').click();
  await page.locator('[data-action="personal-center"]').waitFor();
  await message('离开个人中心期间的私信');
  assert.equal(unread(await getSocial()),2);
  await page.locator('[data-action="personal-center"]').click();
  await page.locator('form[data-form="profile-name"]').waitFor();
  await messageBadge.filter({hasText:'2 未读'}).waitFor();
  await section('messages');
  const artifacts=path.resolve(__dirname,'../artifacts');
  fs.mkdirSync(artifacts,{recursive:true});
  await page.screenshot({path:path.join(artifacts,'social-cache-offline-reentry.png'),fullPage:true,animations:'disabled'});

  const clickDm=page.locator('#socialConversations [data-action="dm-open"][data-uid="'+uidB+'"]');
  await clickDm.click();
  await page.locator('#dmFeed').getByText('离开个人中心期间的私信',{exact:true}).waitFor();
  await messageBadge.waitFor({state:'hidden'});
  assert.equal(unread(await getSocial()),0);
  const draft=page.locator('#dmMessageInput');
  await draft.fill('继续编辑未发送草稿');
  await section('friends');
  await waitForSummary();
  await message('返回已打开会话时通过 HTTP 补拉');
  let releaseDm, startDm;
  const dmGate=new Promise(resolve=>{releaseDm=resolve;});
  const dmStarted=new Promise(resolve=>{startDm=resolve;});
  await page.route('**/api/messages/'+uidB,async route=>{
    startDm();
    await dmGate;
    await route.continue();
  },{times:1});
  try{
    await section('messages');
    await dmStarted;
    assert.equal(await draft.inputValue(),'继续编辑未发送草稿');
    await draft.evaluate(el=>{
      el.focus();el.setSelectionRange(2,6,'backward');window.cachedSocialDraft=el;
    });
    releaseDm();
    await page.locator('#dmFeed').getByText('返回已打开会话时通过 HTTP 补拉',{exact:true}).waitFor();
    await messageBadge.waitFor({state:'hidden'});
    await waitForSummary();
    assert.equal(unread(await getSocial()),0);
    assert.equal(await draft.inputValue(),'继续编辑未发送草稿');
    assert.deepEqual(await draft.evaluate(el=>[
      el===window.cachedSocialDraft,document.activeElement===el,el.selectionStart,el.selectionEnd,el.selectionDirection
    ]),[true,true,2,6,'backward']);
  }finally{releaseDm();}

  let redrawRequests=0;
  const track = request => { if(request.url()===site+socialPath)redrawRequests++; };
  page.on('request',track);
  await section('messages'); // Same section, not a new entry.
  await page.evaluate(()=>{refreshSocialPanel();refreshSocialPanel();});
  assert.equal(await page.evaluate(()=>state.socialLoad),null);
  assert.equal(redrawRequests,0);
  assert.equal(await page.evaluate(() => !!state.dmSocket?.__sessionReady),false);
  page.off('request',track);

  // Taking the URL route back into the messages section also syncs an
  // already-open conversation without relying on socket reconnection.
  await section('friends');
  await waitForSummary();
  await message('通过个人中心链接返回的私信');
  assert.equal(unread(await getSocial()),1);
  await page.waitForFunction(() => !state.dmSocket);
  await page.evaluate(() => { clearTimeout(state.dmReconnect); state.dmReconnect=null; });
  const socketAttempt=new Promise(resolve=>{holdSocket=resolve;});
  let releaseRoutedDm;
  const routedDmGate=new Promise(resolve=>{releaseRoutedDm=resolve;});
  await page.route('**/api/messages/'+uidB,async route=>{
    await routedDmGate;
    await route.continue();
  },{times:1});
  try{
    const requested=page.waitForRequest(request=>request.url()===site+'/api/messages/'+uidB);
    await page.goto(site+'/#profile?section=messages');
    await requested;
    const catchupVersion=await page.evaluate(()=>state.dmSync.catchupVersion);
    await refuseSocket(await socketAttempt);
    await page.waitForFunction(version=>state.dmCatchupVersion>version,catchupVersion);
    const response=page.waitForResponse(r=>r.url()===site+'/api/messages/'+uidB&&r.request().method()==='GET');
    releaseRoutedDm();
    const latest=await response;
    assert.equal(latest.status(),200);
    assert((await latest.json()).messages.some(m=>m.text==='通过个人中心链接返回的私信'));
    await page.locator('#dmFeed').getByText('通过个人中心链接返回的私信',{exact:true}).waitFor();
    assert.equal(await draft.inputValue(),'继续编辑未发送草稿');
    await messageBadge.waitFor({state:'hidden'});
    await waitForSummary();
    assert.equal(unread(await getSocial()),0);
    assert.equal(await page.evaluate(() => !!state.dmSocket?.__sessionReady),false);
  }finally{releaseRoutedDm();}
}

async function holdNextDmHistory(page, uid, {fail=false}={}) {
  let captured, release;
  const pending = new Promise(resolve => { captured=resolve; });
  const gate = new Promise(resolve => { release=resolve; });
  await page.route('**/api/messages/'+uid, async route => {
    const response = !fail && await route.fetch();
    captured(response ? await response.json() : null);
    await gate;
    if(response)await route.fulfill({response});
    else await route.abort('failed');
  },{times:1});
  return {pending,release};
}

async function dmNavigationWithoutSocket(browser, a, b, page, uidA, uidB) {
  const firstPath='/api/messages/'+uidB;
  const historyRequests=[];
  const reads=[];
  page.on('request',request=>{
    const path=new URL(request.url()).pathname;
    if(request.method()==='GET'&&path===firstPath)historyRequests.push(request);
    if(request.method()==='POST'&&path===firstPath+'/read')reads.push(request);
  });
  const section=id=>page.locator('[data-profile-section="'+id+'"]').click();
  const dmFrom=(list,uid)=>page.locator('#'+list+' [data-action="dm-open"][data-uid="'+uid+'"]');
  const getUnread=async()=> (await (await a.request.get(site+'/api/me/social')).json())
    .conversations.find(row=>row.uid===uidB).unread_count;
  const sendB=async text=>send(b,'/api/messages/'+uidA,{text,client_message_id:'nav-'+text});
  const draft=page.locator('#dmMessageInput');
  const feed=page.locator('#dmFeed');
  const idle=()=>page.waitForFunction(()=>!state.dmSync);
  const first=await holdNextDmHistory(page,uidB);
  let next;
  await profile(page,'friends');
  await page.waitForFunction(()=>state.social&&!state.socialLoad);
  await page.routeWebSocket('**/ws/messages?*',ws=>ws.close({code:1001,reason:'test blocks account WS'}));
  await dropConnection(page);
  try{
    await dmFrom('socialFriends',uidB).click();
    assert.deepEqual((await first.pending).messages,[]);
    await section('friends');
    await sendB('导航期间到达的私信');
    assert.equal(await getUnread(),1);

    // Observe the actual navigation callers' completion without causing a refresh.
    await page.evaluate(()=>{
      const original=syncOpenDm;
      syncOpenDm=(...args)=>{
        const result=original(...args);
        if(result){
          window.navigationDmResult=result;
          window.navigationDmSettled=false;
          result.then(()=>{
            if(window.navigationDmResult===result)window.navigationDmSettled=true;
          },()=>{});
        }
        return result;
      };
    });
    // Multiple real entries queue one newer snapshot rather than parallel GETs.
    await section('messages');
    await page.locator('#socialConversations').getByText('1 未读',{exact:true}).waitFor();
    await feed.getByText('暂无消息',{exact:true}).waitFor();
    await section('friends');
    await section('messages');
    await draft.fill('保留未发出的草稿');
    await draft.evaluate(el=>{
      el.focus();el.setSelectionRange(2,5,'backward');window.navigationDmDraft=el;
      Object.defineProperty(document,'visibilityState',{configurable:true,get:()=> 'hidden'});
      Object.defineProperty(document,'hidden',{configurable:true,get:()=>true});
    });
    assert.equal(historyRequests.length,1);
    next=await holdNextDmHistory(page,uidB);
    const navigated=await page.evaluateHandle(()=>({promise:window.navigationDmResult}));
    const followup=page.waitForRequest(request=>request.method()==='GET'&&request.url()===site+firstPath,{timeout:4000});
    first.release();
    await followup;
    assert((await next.pending).messages.some(m=>m.text==='导航期间到达的私信'));
    assert.equal(await page.evaluate(()=>window.navigationDmSettled),false);
    next.release();
    await navigated.evaluate(({promise})=>promise);
    await navigated.dispose();
    await feed.getByText('导航期间到达的私信',{exact:true}).waitFor();
    await page.waitForFunction(()=>window.navigationDmSettled);
    await idle();
    assert.equal(historyRequests.length,2);
    assert.equal(reads.length,0,'a hidden tab must not mark recovered messages read');
    assert.equal(await getUnread(),1);
    assert.equal(await draft.inputValue(),'保留未发出的草稿');
    assert.deepEqual(await draft.evaluate(el=>[
      el===window.navigationDmDraft,el===document.activeElement,el.selectionStart,el.selectionEnd,el.selectionDirection
    ]),[true,true,2,5,'backward']);
    const artifacts=path.resolve(__dirname,'../artifacts');
    fs.mkdirSync(artifacts,{recursive:true});
    await page.screenshot({path:path.join(artifacts,'dm-navigation-http-recovery.png'),fullPage:true,animations:'disabled'});
  }finally{
    first.release();next?.release();
  }

  await page.evaluate(()=>{
    delete document.visibilityState;delete document.hidden;
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await page.locator('[data-profile-badge="messages"]').waitFor({state:'hidden'});
  assert.equal(await getUnread(),0);
  assert.equal(reads.length,1);
  await idle();

  // A failed old request still rejects its original waiter; the queued
  // navigation gets its own attempt rather than stalling on the failed one.
  await section('friends');
  const failed=await holdNextDmHistory(page,uidB,{fail:true});
  const beforeFailure=historyRequests.length;
  try{
    await section('messages');
    await failed.pending;
    await page.evaluate(()=>{
      window.oldDmRequestFailed=state.dmSync.promise.then(()=>false,error=>error.networkFailure===true);
    });
    await section('friends');
    await sendB('旧请求失败后的新私信');
    await section('messages');
    failed.release();
    assert.equal(await page.evaluate(()=>window.oldDmRequestFailed),true);
    await feed.getByText('旧请求失败后的新私信',{exact:true}).waitFor();
    await idle();
    assert.equal(historyRequests.length,beforeFailure+2);
  }finally{failed.release();}

  await section('friends');
  const older=await holdNextDmHistory(page,uidB);
  const beforeFollowupFailure=historyRequests.length;
  let failedFollowup;
  try{
    await section('messages');
    await older.pending;
    await section('friends');
    await section('messages');
    await page.evaluate(()=>{
      window.followupDmFailed=window.navigationDmResult.then(()=>false,error=>error.networkFailure===true);
    });
    failedFollowup=await holdNextDmHistory(page,uidB,{fail:true});
    older.release();
    await failedFollowup.pending;
    failedFollowup.release();
    assert.equal(await page.evaluate(()=>window.followupDmFailed),true);
    await idle();
    assert.equal(historyRequests.length,beforeFollowupFailure+2,'a failed follow-up does not retry itself');
    await section('friends');
    await sendB('下一次进入仍可补拉');
    await section('messages');
    await feed.getByText('下一次进入仍可补拉',{exact:true}).waitFor();
    await idle();
  }finally{older.release();failedFollowup?.release();}

  const c=await browser.newContext();
  const uidC=await register(c,'私信导航测试 C');
  await befriend(c,a,uidA);
  await befriend(c,b,uidB);
  await send(c,'/api/messages/'+uidA,{text:'A 与 C 的独立私信',client_message_id:'nav-c-to-a'});
  await send(b,'/api/messages/'+uidC,{text:'C 与 B 的独立私信',client_message_id:'nav-b-to-c'});
  await section('friends');
  await sendB('仅 A 与 B 的旧响应');
  const stale=await holdNextDmHistory(page,uidB);
  try{
    await section('messages');
    assert((await stale.pending).messages.some(m=>m.text==='仅 A 与 B 的旧响应'));
    await section('friends');
    await section('messages');
    const displaced=await page.evaluateHandle(()=>({promise:window.navigationDmResult}));
    await dmFrom('socialConversations',uidC).click();
    await feed.getByText('A 与 C 的独立私信',{exact:true}).waitFor();
    const beforeSwitch=historyRequests.length;
    stale.release();
    await displaced.evaluate(({promise})=>promise);
    await displaced.dispose();
    assert.equal(historyRequests.length,beforeSwitch,'switching conversations cancels queued work for the old conversation');
    assert.equal(await feed.getByText('仅 A 与 B 的旧响应',{exact:true}).count(),0);
    assert(await feed.getByText('A 与 C 的独立私信',{exact:true}).isVisible());
    assert.equal(await getUnread(),1);
  }finally{stale.release();}

  const signedOut=await holdNextDmHistory(page,uidB);
  try{
    await dmFrom('socialConversations',uidB).click();
    assert((await signedOut.pending).messages.some(m=>m.text==='仅 A 与 B 的旧响应'));
    await section('friends');
    await section('messages');
    const previousAccount=await page.evaluateHandle(()=>({promise:window.navigationDmResult}));
    await logout(page);
    const form=page.locator('[data-form="login"]');
    await form.locator('[name=uid]').fill(uidC);
    await form.locator('[name=password]').fill('test-only-password');
    await form.locator('[type=submit]').click();
    await page.locator('[data-action="personal-center"]').click();
    await section('friends');
    await dmFrom('socialFriends',uidB).click();
    await feed.getByText('C 与 B 的独立私信',{exact:true}).waitFor();
    await idle();
    const beforeSwitch=historyRequests.length,readsBeforeSwitch=reads.length;
    signedOut.release();
    await previousAccount.evaluate(({promise})=>promise);
    await previousAccount.dispose();
    assert.equal(historyRequests.length,beforeSwitch,'sign-out cancels queued work even when the new account opens the same UID');
    assert.equal(await feed.getByText('仅 A 与 B 的旧响应',{exact:true}).count(),0);
    assert(await feed.getByText('C 与 B 的独立私信',{exact:true}).isVisible());
    assert.equal(reads.length,readsBeforeSwitch,'late responses cannot mark an old account message read');
    assert.equal(await getUnread(),0);
  }finally{signedOut.release();}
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
  const options={headless:true};
  if(process.env.PLAYWRIGHT_CHANNEL!=='default')options.channel=process.env.PLAYWRIGHT_CHANNEL||'msedge';
  const browser=await chromium.launch(options);
  const errors = [];
  try {
    const a = await browser.newContext();
    const b = await browser.newContext();
    const page = await a.newPage();
    watchError(page, errors);
    const uidA = await register(a, '恢复测试 A');
    const uidB = await register(b, '恢复测试 B');
    await befriend(a,b,uidB);
    if(scenario==='dm-navigation'){
      await dmNavigationWithoutSocket(browser,a,b,page,uidA,uidB);
    } else if(scenario==='cached-social'){
      await cachedSocialWithoutSocket(browser,a,b,page,uidA,uidB);
    } else if (scenario==='account') {
      const c = await browser.newContext();
      const uidC = await register(c,'新会话 C');
      const cOnly = await browser.newContext();
      const uidFriend = await register(cOnly,'只有 C 好友可见');
      await befriend(c,cOnly,uidFriend);
      // Both tabs share A's cookie. Leave the first with A's private data and
      // a password draft, but without its account subscription.
      const otherTab = await a.newPage();
      watchError(otherTab,errors);
      await otherTab.goto(site);
      await profile(page,'password');
      await page.locator('[data-form="change-password"] [name="new_password"]').fill('A-unsent-password');
      await page.waitForFunction(() => state.social?.friends?.length === 1);
      await dropConnection(page);
      await logout(otherTab);
      const form = otherTab.locator('[data-form="login"]');
      await form.locator('[name=uid]').fill(uidC);
      await form.locator('[name=password]').fill('test-only-password');
      await form.locator('[type=submit]').click();
      await otherTab.waitForFunction(uid => document.querySelector('#accountUid')?.textContent===uid,uidC);
      await page.evaluate(({oldUid,foreignUid}) => {
        let value=state.social;
        window.mismatchedSocial=false;
        Object.defineProperty(state,'social',{configurable:true,get:()=>value,set(next){
          if(state.me?.user?.uid===oldUid&&next?.friends?.some(f=>f.uid===foreignUid))window.mismatchedSocial=true;
          value=next;
        }});
        window.dispatchEvent(new Event('focus'));
      },{oldUid:uidA,foreignUid:uidFriend});
      await page.waitForFunction(uid => document.querySelector('#accountUid')?.textContent===uid,uidC);
      assert.equal(await page.evaluate(()=>window.mismatchedSocial),false);
      assert.deepEqual(await page.evaluate(()=>state.profileDrafts),{});
      assert.equal(await page.locator('[data-form="change-password"]').count(),0);
      await profile(page,'friends');
      await page.locator('#socialFriends').getByText('只有 C 好友可见',{exact:true}).first().waitFor();
    } else if (scenario==='pending-events' || scenario==='pending-account') {
      const third=await browser.newContext();
      const uidC=await register(third,'会话核验测试 C');
      const otherTab=scenario==='pending-account'?await a.newPage():null;
      if(otherTab){watchError(otherTab,errors);await otherTab.goto(site);}
      await profile(page,'basic');
      await dropConnection(page);
      const probe=await pauseAccountSocketCheck(page);
      try{
        await sendDuringSocketCheck(b,third,uidA,probe);
        assert.deepEqual(await page.evaluate(()=>window.accountNotices),[]);
        if(otherTab){
          await logout(otherTab);
          const form=otherTab.locator('[data-form="login"]');
          await form.locator('[name=uid]').fill(uidC);
          await form.locator('[name=password]').fill('test-only-password');
          await form.locator('[type=submit]').click();
          await otherTab.waitForFunction(uid=>document.querySelector('#accountUid')?.textContent===uid,uidC);
          probe.release();
          await page.waitForFunction(uid=>document.querySelector('#accountUid')?.textContent===uid,uidC);
          await page.waitForFunction(()=>state.dmSocket?.__sessionReady&&state.social);
          assert.deepEqual(await page.evaluate(()=>window.accountNotices),[]);
          assert.deepEqual(await page.evaluate(()=>state.social.incoming),[]);
        }else{
          const alerts=probe.frames.filter(message=>message.type==='dm_message'||message.friend_request);
          // Replay both acknowledged wire messages before releasing verification.
          await page.evaluate(events=>{
            for(const data of events)state.dmSocket.onmessage({data:JSON.stringify(data)});
          },alerts);
          probe.release();
          await page.waitForFunction(()=>window.accountNotices.length>=2);
          await page.locator('[data-profile-badge="friends"]').filter({hasText:'1 待处理'}).waitFor();
          await page.locator('[data-profile-badge="messages"]').filter({hasText:'1 未读'}).waitFor();
          assert.deepEqual((await page.evaluate(()=>window.accountNotices)).sort(),['收到新的好友申请。','收到新的私信。'].sort());
        }
      }finally{probe.release();}
    } else if (['gap','gap-before','gap-empty'].includes(scenario)) {
      const seeded = scenario==='gap-before'?52:scenario==='gap-empty'?0:1;
      // Alternate senders for the longer test so each stays below 60/min.
      for(let i=1;i<=seeded;i++){
        const fromB=seeded<=1||i%2===1;
        await send(fromB?b:a,'/api/messages/'+(fromB?uidA:uidB),{
          text:'恢复消息 '+i,client_message_id:'seed-'+i,
        });
      }
      const dmPath='**/api/messages/'+uidB+'*';
      const shortPage = async route => {
        if(route.request().method()!=='GET')return route.continue();
        const url=new URL(route.request().url());
        url.searchParams.set('limit','20');
        await route.continue({url:url.href});
      };
      if(seeded===52)await page.route(dmPath,shortPage);
      await inConversation(page,uidB);
      if(seeded===0){
        await page.locator('#dmFeed').getByText('暂无消息',{exact:true}).waitFor();
        await page.waitForFunction(()=>state.dmHistoryLoaded&&state.dmSyncedThrough===0);
      }else await page.getByText('恢复消息 '+seeded,{exact:true}).waitFor();
      if(seeded===52){
        await page.locator('[data-action="dm-older"]').click();
        await page.getByText('恢复消息 13',{exact:true}).waitFor();
        assert.equal(await page.getByText('恢复消息 1',{exact:true}).count(),0);
        assert.equal(await page.locator('[data-action="dm-older"]').count(),1);
        await page.unroute(dmPath,shortPage);
      }
      const draft = page.locator('[data-form="dm-send"] textarea');
      await draft.fill('重连前尚未发送的草稿');
      await dropConnection(page);
      await page.evaluate(() => {
        Object.defineProperty(document,'visibilityState',{configurable:true,get:()=> 'hidden'});
        Object.defineProperty(document,'hidden',{configurable:true,get:()=>true});
      });
      const newest=seeded+51;
      for(let i=seeded+1;i<=newest;i++){
        const fromB=seeded<=1||i%2===1;
        await send(fromB?b:a,'/api/messages/'+(fromB?uidA:uidB),{
          text:'恢复消息 '+i,client_message_id:'offline-'+i,
        });
      }
      await page.evaluate(() => connectDmWs());
      await page.getByText('恢复消息 '+newest,{exact:true}).waitFor();
      // The oldest missed message is just outside the first returned page.
      await page.getByText('恢复消息 '+(seeded+1),{exact:true}).waitFor();
      if(seeded===52){
        assert.equal(await page.getByText('恢复消息 1',{exact:true}).count(),0);
        await page.locator('[data-action="dm-older"]').click();
        await page.getByText('恢复消息 1',{exact:true}).waitFor();
      }
      assert.equal(await page.locator('.dm-message').count(),newest);
      assert.equal(await draft.inputValue(),'重连前尚未发送的草稿');
      const unread = () => a.request.get(site+'/api/me/social').then(r=>r.json())
        .then(data=>data.conversations.find(row=>row.uid===uidB).unread_count);
      assert((await unread())>0,'Hidden conversation must not acknowledge offline messages');
      await page.evaluate(()=>{
        delete document.visibilityState;delete document.hidden;
        document.dispatchEvent(new Event('visibilitychange'));
      });
      await page.waitForFunction(async uid => {
        const response=await fetch('/api/me/social');
        return (await response.json()).conversations.some(row=>row.uid===uid&&row.unread_count===0);
      },uidB);
    } else throw new Error('Unknown recovery scenario: '+scenario);
    assert.deepEqual(errors,[]);
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode=1; });
