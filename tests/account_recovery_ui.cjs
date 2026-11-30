const assert = require('node:assert/strict');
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
    if (scenario==='account') {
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
      await otherTab.locator('#logoutBtn').click();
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
          await otherTab.locator('#logoutBtn').click();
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
          await page.locator('[data-profile-badge="requests"]').filter({hasText:'1 待处理'}).waitFor();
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
