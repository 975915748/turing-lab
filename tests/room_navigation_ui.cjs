const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {chromium}=require('playwright-core');
const site=process.argv[2];

async function call(context,route,data={},method='POST',expected=200,extraHeaders={}){
 const me=await (await context.request.get(site+'/api/me')).json();
 const headers={...extraHeaders,...(me.user?{'X-CSRF-Token':me.user.csrf}:{})};
 const response=await context.request.fetch(site+route,{method,data,headers});
 assert.equal(response.status(),expected,route+': '+await response.text());
 return response.json();
}

(async()=>{
 const options={headless:true};
 if(process.env.PLAYWRIGHT_CHANNEL!=='default')options.channel=process.env.PLAYWRIGHT_CHANNEL||'msedge';
 const browser=await chromium.launch(options);
 const errors=[];
 const artifacts=path.resolve(__dirname,'../artifacts');
 fs.mkdirSync(artifacts,{recursive:true});
 const shot=(page,part)=>page.screenshot({path:path.join(artifacts,'room-navigation-'+part+'.png'),fullPage:true,animations:'disabled'});
 const pageFor=async context=>{const page=await context.newPage();page.setDefaultTimeout(6000);page.on('pageerror',e=>errors.push(e.message));return page;};
 const workspace=page=>page.locator('#roomWorkspace');
 const nav=page=>page.locator('.room-view-menu [data-action="room-view"]');
 const active=page=>nav(page).and(page.locator('[aria-current="page"]'));
 const at=(page,id)=>workspace(page).and(page.locator('[data-room-page="'+id+'"]')).waitFor();
 const navigateRoomFragment=async(page,fragment,id)=>{
  // Same-document navigation returns before openRoom has fetched and rendered.
  // The old workspace may already have the requested page ID.
  const previous=await workspace(page).elementHandle();
  try{
   await page.evaluate(hash=>{location.hash=hash;},fragment);
   await page.waitForFunction(({previous,id})=>{
    const current=document.getElementById('roomWorkspace');
    return current&&current!==previous&&current.dataset.roomPage===id;
   },{previous,id});
  }finally{await previous.dispose();}
 };
 const go=async(page,id)=>{
  const menu=page.locator('[data-action="room-menu"]');
  if(await menu.isVisible()&&await menu.getAttribute('aria-expanded')==='false')await menu.click();
  await nav(page).and(page.locator('[data-view="'+id+'"]')).click();
  await at(page,id);
 };
 try{
  const host=await browser.newContext({viewport:{width:1440,height:900},reducedMotion:'reduce'});
  const player=await browser.newContext();
  const judge=await browser.newContext();
  await call(host,'/api/register',{username:'导航房主',password:'test-password'});
  await call(player,'/api/register',{username:'导航玩家',password:'test-password'});
  await call(judge,'/api/register',{username:'匿名裁判',password:'test-password'});
  const room=await call(host,'/api/rooms',{title:'导航新界面验收'});
  const base='/api/rooms/'+room.room_id, hash='/#room='+room.room_id;
  await call(player,'/api/join',{code:room.code});
  const h=await pageFor(host),p=await pageFor(player),j=await pageFor(judge);
  await h.goto(site+hash);
  await h.getByRole('heading',{name:'导航新界面验收',exact:true}).waitFor();
  assert.deepEqual(await nav(h).allTextContents(),['本轮','开局准备','参赛者','真人裁判','AI 席位','房间设置']);
  await at(h,'round');
  assert.equal(await h.locator('.match-scene-menu').count(),0);
  assert.deepEqual(await h.locator('.room-nav-group-title').allTextContents(),['比赛','席位','管理']);
  assert(await h.evaluate(()=>document.querySelector('.room-view-menu').getBoundingClientRect().right<document.querySelector('#roomWorkspace').getBoundingClientRect().left));

  for(const [id,heading] of [['prepare','开局准备'],['participants','参赛者'],['human-judges','真人裁判'],['ai','AI 参赛者'],['settings','房间设置'],['round','裁判问题']]){
   await go(h,id);
   assert.equal(await active(h).getAttribute('data-view'),id);
   await workspace(h).getByRole('heading',{name:heading,exact:true}).waitFor();
   await h.waitForFunction(page=>document.body.dataset.roomView===page,id);
   assert.equal(await workspace(h).locator('.match-scene-menu').count(),0);
   await shot(h,'desktop-'+id);
  }
  for(const [legacy,id] of [['match&scene=round','round'],['match&scene=prepare','prepare'],['match&scene=settings','settings'],
    ['match&scene=results','round'],['admin','participants'],['ai-judges','ai'],['settings','settings'],['unexpected','round']]){
   await navigateRoomFragment(h,hash.slice(1)+'&view='+legacy+'&match=1',id);
   assert.equal(await h.evaluate(()=>location.hash.includes('scene=')),false);
   await h.reload();await at(h,id);
  }
  // The old writer omitted view=match for a non-default scene.
  for(const scene of ['prepare','settings']){
   await navigateRoomFragment(h,hash.slice(1)+'&scene='+scene+'&match=1',scene);
   assert.equal(await h.evaluate(()=>new URLSearchParams(location.hash.slice(1)).get('view')),scene);
  }
  await p.goto(site+hash+'&view=admin&match=1');await at(p,'round');
  assert.equal(await nav(p).count(),0);
  for(const width of [900,740,390]){
   await h.setViewportSize({width,height:850});
   await h.locator('#fontSize').fill('22');
   await go(h,'settings');
   assert(await h.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
   assert(await h.locator('details[data-room-auxiliary] > summary').isVisible());
   assert(await h.evaluate(()=>document.querySelector('#roomWorkspace').getBoundingClientRect().bottom<=
    document.querySelector('.room-page-layout > .aside').getBoundingClientRect().top),'auxiliary must not cover the workspace');
   if(width===390){
    await h.locator('#themeBtn').click();
    await h.locator('[data-action=room-menu]').click();
    assert(await nav(h).first().isVisible());
    await shot(h,'mobile-expanded-menu-dark-22');
    await h.locator('[data-action=room-menu]').click();
    await shot(h,'mobile-settings-dark-22');
    for(const page of ['prepare','participants','human-judges','ai','round']){
     await go(h,page);
     assert(await h.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
     await shot(h,'mobile-'+page+'-dark-22');
    }
   }
  }
  await h.setViewportSize({width:1440,height:900});
  await h.locator('#fontSize').fill('16');
  await h.locator('#themeBtn').click();
  await go(h,'settings');
  const description=h.locator('#publicDescriptionEdit');
  await description.fill('房间设置未保存简介');
  await description.evaluate(el=>{el.focus();el.setSelectionRange(0,4,'backward');});
  await go(h,'prepare');await go(h,'settings');
  assert.equal(await description.inputValue(),'房间设置未保存简介');
  assert.deepEqual(await description.evaluate(el=>[el===document.activeElement,el.selectionStart,el.selectionEnd,el.selectionDirection]),[true,0,4,'backward']);
  await h.evaluate(()=>{window.oldDescription=document.querySelector('#publicDescriptionEdit');});
  await call(host,base+'/round-timer',{seconds:45},'PUT');
  await h.waitForFunction(()=>window.oldDescription!==document.querySelector('#publicDescriptionEdit'));
  assert.equal(await description.inputValue(),'房间设置未保存简介');
  assert.deepEqual(await description.evaluate(el=>[el===document.activeElement,el.selectionStart,el.selectionEnd,el.selectionDirection]),[true,0,4,'backward']);
  await go(h,'prepare');
  await workspace(h).locator('[data-action="focus-manual-question"]').click();
  assert(await h.locator('#manual-question-form textarea').evaluate(el=>el===document.activeElement));
  await go(h,'ai');
  await h.locator('form[data-form="add-ai"] [name="name"]').fill('手工AI');
  await h.locator('form[data-form="add-ai"] button[type=submit]').click();
  await h.waitForFunction(()=>state.room?.ais?.length===1);
  const r=(await (await host.request.get(site+base)).json());
  const ai=r.ais[0].alias,human=r.humans[0].alias;
  await go(h,'prepare');
  await h.locator('#manual-question-form textarea').fill('第一轮实际问题');
  await h.locator('#manual-question-form button[type=submit]').click();
  await p.locator('form[data-form="answer"]').waitFor();
  await p.locator('form[data-form="answer"] textarea').fill('答题草稿保持');
  await p.locator('form[data-form="chat"] textarea').fill('聊天草稿保持');
  await p.locator('form[data-form="answer"] textarea').evaluate(el=>{el.focus();el.setSelectionRange(1,4,'backward');});
  await h.locator('[data-action=personal-center]').first().click();
  await h.locator('[data-action=personal-back]').click();
  await at(h,'prepare');
  await p.evaluate(()=>{window.regressionAnswer=document.querySelector('[data-draft=answer]');});
  await call(host,base+'/round-timer',{seconds:60},'PUT');
  await p.waitForFunction(()=>window.regressionAnswer!==document.querySelector('[data-draft=answer]'));
  assert.deepEqual(await p.locator('[data-draft=answer]').evaluate(el=>[el===document.activeElement,el.selectionStart,el.selectionEnd,el.selectionDirection]),[true,1,4,'backward']);
  assert.equal(await p.locator('form[data-form="answer"] textarea').inputValue(),'答题草稿保持');
  assert.equal(await p.locator('form[data-form="chat"] textarea').inputValue(),'聊天草稿保持');
  await p.locator('form[data-form="answer"] button[type=submit]').click();
  await go(h,'ai');
  const aiAnswer=h.locator('form[data-form="ai-answer"] textarea');
  await aiAnswer.fill('手工录入第一轮');
  await aiAnswer.evaluate(el=>{el.focus();el.setSelectionRange(1,3,'forward');});
  await go(h,'settings');await go(h,'ai');
  assert.equal(await aiAnswer.inputValue(),'手工录入第一轮');
  assert.deepEqual(await aiAnswer.evaluate(el=>[el===document.activeElement,el.selectionStart,el.selectionEnd,el.selectionDirection]),[true,1,3,'forward']);
  await h.locator('form[data-form="ai-answer"] button[type=submit]').click();
  await h.locator('#judgeNotice[open]').waitFor();await h.locator('#judgeNoticeClose').click();
  await go(h,'prepare');
  h.once('dialog',dialog=>dialog.accept());
  await h.locator('[data-action="next-round"]').click();
  await h.waitForFunction(()=>state.room?.current_round===2);
  await h.locator('[data-action="round"][data-id="1"]').click();await at(h,'round');
  await h.getByText('第一轮实际问题',{exact:true}).waitFor();
  await h.goto(site+'/#profile?room='+room.room_id+'&view=match&scene=prepare&round=1&match=1&section=search');
  await h.locator('[data-action=personal-back]').click();
  await at(h,'prepare');
  assert.equal(await h.locator('#manual-question-form label').first().innerText(),'录入裁判的第 2 轮问题');
  await navigateRoomFragment(h,hash.slice(1)+'&view=match&scene=round&round=1&match=1','round');
  await h.getByText('第一轮实际问题',{exact:true}).waitFor();
  await h.locator('[data-action=personal-center]').first().click();
  await h.locator('[data-action=personal-back]').click();
  await at(h,'round');await h.getByText('第一轮实际问题',{exact:true}).waitFor();
  assert(await h.evaluate(()=>new URLSearchParams(location.hash.slice(1)).get('round')==='1'));
  await go(h,'prepare');
  assert.equal(await h.locator('#manual-question-form label').first().innerText(),'录入裁判的第 2 轮问题');
  await navigateRoomFragment(h,hash.slice(1)+'&view=settings&round=1&match=99','round');
  assert.equal(await h.evaluate(()=>new URLSearchParams(location.hash.slice(1)).get('round')),null);

  await call(host,base+'/question',{text:'第二轮实际问题'});
  await call(player,base+'/answers',{text:'第二轮玩家回答'});
  await call(host,base+'/ai/'+ai+'/answer',{text:'第二轮 AI 回答'});
  await h.locator('#judgeNotice[open]').waitFor();await h.locator('#judgeNoticeClose').click();
  await go(h,'prepare');
  const verdict=h.locator('form[data-form=verdict]');
  await verdict.locator('[name=pred-'+human+']').selectOption('Human');
  await verdict.locator('[name=pred-'+ai+']').selectOption('AI');
  await verdict.locator('[name=evidence]').fill('实际手动裁判依据');
  h.once('dialog',dialog=>dialog.accept());
  await verdict.locator('button[type=submit]').click();
  h.once('dialog',dialog=>dialog.accept());
  await h.locator('[data-action=reveal]').click();
  await at(h,'results');await at(p,'results');
  await workspace(h).getByText('实际手动裁判依据',{exact:true}).waitFor();
  assert.equal(await workspace(p).getByRole('heading',{name:'本场 AI 席位人设'}).count(),0);
  await workspace(p).locator('[data-action="room-view"][data-view="ai"]').click();
  await at(p,'ai');
  assert.equal(await workspace(p).getByRole('heading',{name:'本场 AI 席位人设'}).count(),1);
  assert.equal(await workspace(p).locator('form').count(),0);
  await shot(h,'desktop-results');
  await h.setViewportSize({width:390,height:850});
  await shot(h,'mobile-results');
  await navigateRoomFragment(h,hash.slice(1)+'&view=match&scene=results&match=1','results');
  assert.equal(await h.evaluate(()=>location.hash.includes('scene=')),false);

  const blind=await call(host,'/api/rooms',{title:'专用盲评导航'});
  await call(judge,'/api/join',{code:blind.code,role:'judge'});
  await j.goto(site+'/#room='+blind.room_id+'&view=results');
  await j.getByRole('heading',{name:'匿名参赛者',exact:true}).waitFor();
  assert.equal(await j.locator('#match-results,#communityRoomSettings,[data-action=remove-human]').count(),0);
  assert.equal(await j.locator('form[data-form=judge-question]').count(),1);
  await shot(j,'desktop-judge');
  await j.setViewportSize({width:390,height:850});
  assert(await j.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  await shot(j,'mobile-judge');

  const flowBase='/api/rooms/'+blind.room_id;
  await call(host,'/api/join',{code:blind.code});
  await call(player,'/api/join',{code:blind.code});
  const queued=await call(host,flowBase+'/round-workflows',{
   match_number:1,round_number:1,include_ai_questions:false,mode:'prepare_only'
  },'POST',202,{'Idempotency-Key':'navigation-workflow-cancel'});
  await h.setViewportSize({width:1440,height:900});
  await navigateRoomFragment(h,'#room='+blind.room_id+'&view=prepare&match=1','prepare');
  await h.waitForFunction(()=>state.room?.round_workflow?.state==='waiting_input');
  assert.equal(await workspace(h).locator('[data-action=resume-round-workflow]').count(),0,'待提交人工题目不允许手动恢复');
  const cancel=workspace(h).locator('[data-action=cancel-round-workflow]');
  assert.equal(Number(await cancel.getAttribute('data-id')),queued.workflow.id);
  h.once('dialog',dialog=>dialog.accept());
  await cancel.click();
  await h.waitForFunction(()=>state.room?.round_workflow?.state==='cancelled');
  await cancel.waitFor({state:'detached'});
  assert.equal(await j.locator('[data-action=cancel-round-workflow]').count(),0);
  assert.deepEqual(errors,[]);
 }finally{await browser.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});
