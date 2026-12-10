'use strict';
const $ = (selector) => document.querySelector(selector);
const app = $('#app');
const state = {me:null,room:null,roomId:null,selectedRound:null,ws:null,reconnect:null,tab:'login',legacyLogin:false,recoveryMode:false,accountRecoveryStatus:null,accountRecoveryRequestVersion:0,accountRecoveryOperation:null,accountRecoveryOperationVersion:0,accountRecoveryViewVersion:0,roomPage:null,drafts:{},roomEditorPositions:{},typing:{},lastTyping:null,accounts:[],profileSection:'basic',personalModelCreateOpen:false,friendSearchOpen:false,profileFocusTarget:'',profileDrafts:{},profileLoads:{},profileMeVersion:0,dmDrafts:{},dmPendings:{},dmReadPositions:{},dmCatchupVersion:0,dmEventIds:new Set(),friendEventIds:new Set(),packetPanels:{},chat:[],chatDraft:'',personalModels:[],modelApiEnabled:true,personalReturn:null,personalModelExpanded:{},personalModelDrafts:{},personalModelUrlErrors:{},modelTestResults:{},personalModelTestVersions:{},personalModelTestPending:{},personalModelSavePending:{},social:null,blocks:[],blocksBeforeId:null,blocksHasMore:false,blocksLoaded:false,blocksLoading:false,blocksLoad:null,blocksRequestVersion:0,dmMessages:[],dmBeforeId:null,dmHasMore:false,dmSocket:null,personalModelEpoch:0,modelOperationRecords:[],modelOperationStats:{},modelOperationProfileOptions:[],modelOperationTotal:0,modelOperationOffset:0,modelOperationFilters:{profile_id:'',purpose:'',status:''},modelOperationRequestVersion:0,modelOperationHistoryPanels:{},personaDrafts:{},personaEditorOpen:{},serverTimeOffset:0,dmUid:null,dmOtherName:'',dmCanSend:false,dmBlockedByMe:false,dmPending:null,dmDraft:'',dmReconnect:null,dmLoadVersion:0,socialEpoch:0,pointsLedgerEntries:[],pointsLedgerBeforeId:null,pointsLedgerHasMore:false,pointsLedgerLoaded:false,roomContextEpoch:0,roomRefreshVersion:0,personalModelListRequestVersion:0,pendingIdempotencyKeys:{}};
;
const esc = (v) => String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const shortDate = s => s ? new Date(s).toLocaleString('zh-CN',{hour12:false}) : '';
const val = (id) => document.getElementById(id)?.value??'';
const D = (txt='暂无记录') => `<p class="muted hint">${esc(txt)}</p>`;
let toastTimer;
function formError(form,message=''){
 if(!form.isConnected)return;
 let error=form.querySelector('[data-form-error]');
 if(!error&&message){
  error=document.createElement('p');error.className='form-error';error.dataset.formError='';error.setAttribute('role','alert');
  form.append(error);
 }
 if(error){error.textContent=message;error.hidden=!message;}
}
function requestErrorMessage(error){return error.networkFailure?'网络连接失败，请重试。':error.message;}
function clearPersonalModelState(){
 state.accountRecoveryStatus=null;state.accountRecoveryRequestVersion=(state.accountRecoveryRequestVersion||0)+1;state.accountRecoveryOperation=null;state.accountRecoveryOperationVersion=(state.accountRecoveryOperationVersion||0)+1;state.accountRecoveryViewVersion=(state.accountRecoveryViewVersion||0)+1;
 state.accountSessionCheck=null;state.accounts=[];state.accountsRequestVersion=(state.accountsRequestVersion||0)+1;state.profileSection='basic';state.personalModelCreateOpen=false;state.friendSearchOpen=false;state.profileFocusTarget='';state.profileDrafts={};state.profileLoads={};state.profileMeVersion++;
 state.dmDrafts={};state.dmPendings={};state.dmReadPositions={};state.dmSync=null;state.dmEventIds.clear();state.friendEventIds.clear();state.friendSearchResult=null;state.socialLoad=null;
 state.blocks=[];state.blocksBeforeId=null;state.blocksHasMore=false;state.blocksLoaded=false;state.blocksLoading=false;state.blocksLoad=null;state.blocksRequestVersion++;
 state.personalModels=[];state.personalModelsLoaded=false;state.modelApiEnabled=true;state.chatPending=null;state.revealIntent=null;
 stopAccountSocket();state.social=null;state.roomInvites={received:[],sent:[],pending_count:0};state.communityPublicRooms=[];state.communityPublicBeforeId=null;state.communityPublicHasMore=false;state.communityPublicLoading=false;state.dmUid=null;state.dmMessages=[];state.dmBeforeId=null;state.dmHasMore=false;state.dmOtherName='';state.dmCanSend=false;state.dmBlockedByMe=false;state.dmPending=null;state.dmDraft='';state.dmLoadVersion++;state.socialEpoch++;state.pointsLedgerEntries=[];state.pointsLedgerBeforeId=null;state.pointsLedgerHasMore=false;state.pointsLedgerLoaded=false;
 state.personalModelEpoch=(state.personalModelEpoch||0)+1;state.personalModelListRequestVersion=(state.personalModelListRequestVersion||0)+1;state.modelOperationRequestVersion=(state.modelOperationRequestVersion||0)+1;state.roomContextEpoch=(state.roomContextEpoch||0)+1;state.roomRefreshVersion=(state.roomRefreshVersion||0)+1;state.pendingIdempotencyKeys={};
 state.personalModelExpanded={};state.personalModelDrafts={};state.personalModelUrlErrors={};state.modelTestResults={};state.personalModelTestVersions={};state.personalModelTestPending={};state.personalModelSavePending={};state.modelOperationRecords=[];state.modelOperationStats={};state.modelOperationProfileOptions=[];state.modelOperationTotal=0;state.modelOperationOffset=0;state.modelOperationFilters={profile_id:'',purpose:'',status:''};state.modelOperationHistoryPanels={};state.personaDrafts={};state.personaEditorOpen={};
}
function toast(message){const el=$('#toast');el.textContent=message;el.classList.add('visible');clearTimeout(toastTimer);toastTimer=setTimeout(()=>el.classList.remove('visible'),4200)}
function setConnection(txt,online){const el=$('#connection');el.textContent=(online?'● ':'○ ')+txt;el.className='connection'+(online?' online':'')}
function syncGlobalNavigation(){
 const nav=$('#globalNav');if(!nav)return;
 const logged=!!state.me?.user?.uid,inProfile=location.hash.startsWith('#profile');
 const lobby=$('#globalLobby'),room=$('#globalCurrentRoom'),profile=$('#globalProfile');
 const roomId=state.personalReturn?.roomId||(state.room&&state.roomId===state.room.id?state.roomId:null);
 nav.hidden=!logged;
 if(lobby){lobby.disabled=!logged||(!inProfile&&!state.roomId);if(!inProfile&&!state.roomId)lobby.setAttribute('aria-current','page');else lobby.removeAttribute('aria-current');}
 if(room){room.hidden=!logged||!roomId;room.disabled=!inProfile;room.title=state.room?.title||'';if(!inProfile&&roomId)room.setAttribute('aria-current','page');else room.removeAttribute('aria-current');}
 if(profile){profile.disabled=!logged||inProfile;if(inProfile)profile.setAttribute('aria-current','page');else profile.removeAttribute('aria-current');}
}
function applyPrefs(){let theme=localStorage.getItem('turing_theme')||'light';document.body.dataset.theme=theme;$('#themeBtn').textContent=theme==='light'?'☾ 深色':'☀ 日间';let f=Number(localStorage.getItem('turing_font')||16);if(f<12||f>22)f=15;document.documentElement.style.setProperty('--font',f+'px');$('#fontSize').value=f;$('#fontValue').textContent=f;}
$('#themeBtn').addEventListener('click',()=>{localStorage.setItem('turing_theme',document.body.dataset.theme==='light'?'dark':'light');applyPrefs()});
$('#fontSize').addEventListener('input',e=>{localStorage.setItem('turing_font',e.target.value);applyPrefs()});
$('#globalNav').addEventListener('click',async e=>{
 const b=e.target.closest('[data-global-action]');if(!b||b.disabled)return;
 try{
  if(b.dataset.globalAction==='lobby'){
   if(state.roomId||state.personalReturn?.roomId)await leaveCurrentRoom();else await loadLobby();
  }else if(b.dataset.globalAction==='room'){
   if(location.hash.startsWith('#profile'))await returnFromPersonalCenter();
   else if(state.roomId&&state.room)await openRoom(state.roomId,{view:state.roomPage,round:state.selectedRound,matchNumber:state.room.match_number});
  }else if(b.dataset.globalAction==='profile'){
   if(!location.hash.startsWith('#profile'))openPersonalCenter();
  }
 }catch(error){toast(requestErrorMessage(error));}
});
function discardAccount(){
 state.me=null;state.room=null;state.roomId=null;state.selectedRound=null;
 clearPersonalModelState();stopWs();state.chat=[];state.chatDraft='';state.drafts={};state.roomEditorPositions={};state.typing={};state.packetPanels={};
 state.personalReturn=null;state.tab='login';state.legacyLogin=false;state.recoveryMode=false;$('#toast').classList.remove('visible');$('#toast').textContent='';
 const dialog=$('#judgeNotice');if(dialog?.open)dialog.close();
 history.replaceState(null,'',location.pathname);
}
function finishSignOut(){discardAccount();renderAuth();}
async function readSession(){
 const me=await api('/api/me',{unboundSession:true});
 if(!me.user?.uid||!me.user?.csrf)throw new Error('无法读取账号资料，请重试。');
 return me;
}
function confirmAccountSession(){
 const context=capturePersonalCenterContext();
 if(!context.uid)return Promise.resolve(false);
 if(state.accountSessionCheck&&isCurrentPersonalModelAccountContext(state.accountSessionCheck.context))return state.accountSessionCheck.promise;
 const profileVersion=state.profileMeVersion,check={context};
 state.accountSessionCheck=check;
 check.promise=readSession().then(me=>{
  if(!isCurrentPersonalModelAccountContext(context))return false;
  if(me.user.uid!==context.uid||me.user.csrf!==context.csrf){
   discardAccount();state.me=me;renderLobby();connectDmWs();
   return false;
  }
  if(state.profileMeVersion===profileVersion){state.me=me;updateProfileName();}
  return true;
 }).finally(()=>{if(state.accountSessionCheck===check)state.accountSessionCheck=null;});
 return check.promise;
}
async function logout(){
 if(state.loggingOut||!state.me)return;
 const context=capturePersonalCenterContext();state.loggingOut=true;
 try{await api('/api/logout',{method:'POST'});if(isCurrentPersonalModelAccountContext(context))finishSignOut();}
 catch(error){if(isCurrentPersonalModelAccountContext(context))toast(requestErrorMessage(error));}
 finally{state.loggingOut=false;}
}
async function api(path,{method='GET',body,raw=false,headers:extraHeaders={},matchNumber,roundNumber,idempotencyKey,unboundSession=false}={}){
 const requestAccount=capturePersonalCenterContext();
 const opts={method,headers:{...extraHeaders}};
 if(requestAccount.csrf&&!unboundSession)opts.headers['X-Session-Guard']=requestAccount.csrf;
 if(body!==undefined){opts.headers['Content-Type']='application/json';opts.body=JSON.stringify(body)}
 if(method!=='GET'&&state.me?.user?.csrf)opts.headers['X-CSRF-Token']=state.me.user.csrf;
 if(method!=='GET'&&matchNumber!==undefined)opts.headers['X-Match-Number']=String(matchNumber);
 else if(method!=='GET'&&state.room&&path.startsWith(`/api/rooms/${state.room.id}/`))opts.headers['X-Match-Number']=String(state.room.match_number);
 if(method!=='GET'&&roundNumber!==undefined)opts.headers['X-Round-Number']=String(roundNumber);
 if(method!=='GET'&&idempotencyKey)opts.headers['Idempotency-Key']=idempotencyKey;
 let response;try{response=await fetch(path,opts)}catch(error){error.networkFailure=true;throw error}
 if(state.me&&isCurrentPersonalModelAccountContext(requestAccount)){
  if(response.status===401)finishSignOut();
  if(response.headers.get('X-Session-Changed')==='1')await confirmAccountSession().catch(()=>{});
 }
 if(raw){if(!response.ok){const error=new Error('下载失败');error.status=response.status;throw error;}return response.blob()}
 const data=await response.json().catch(()=>({detail:'网络连接错误'}));
 if(!response.ok){
  const error=new Error(typeof data.detail==='string'?data.detail:'请求失败');
  error.status=response.status;error.field=response.headers.get('X-Validation-Field');throw error;
 }
 return data;
}
function newIdempotencyKey(){return globalThis.crypto?.randomUUID?.()||('op-'+Date.now().toString(36)+'-'+Math.random().toString(36).slice(2));}
async function idempotentApi(scope,path,options={}){
 const key=state.pendingIdempotencyKeys[scope]||newIdempotencyKey();
 state.pendingIdempotencyKeys[scope]=key;
 try{
  const result=await api(path,{...options,idempotencyKey:key});
  if(state.pendingIdempotencyKeys[scope]===key)delete state.pendingIdempotencyKeys[scope];
  return result;
 }catch(error){
  if(!error.networkFailure&&state.pendingIdempotencyKeys[scope]===key)delete state.pendingIdempotencyKeys[scope];
  throw error;
 }
}
function captureRoomOperationContext(){
 const room=state.room;
 return {roomId:state.roomId,matchNumber:room?.match_number,roundNumber:room?.current_round,
  uid:state.me?.user?.uid,csrf:state.me?.user?.csrf,epoch:state.roomContextEpoch};
}
function isCurrentRoomContext(context,checkRound=true){
 return !!context&&state.roomId===context.roomId&&state.room?.id===context.roomId&&
  state.roomContextEpoch===context.epoch&&state.me?.user?.uid===context.uid&&
  state.me?.user?.csrf===context.csrf&&state.room?.match_number===context.matchNumber&&
  (!checkRound||state.room?.current_round===context.roundNumber);
}
function stopWs(){state.lastTyping=null;if(state.reconnect)clearTimeout(state.reconnect);state.reconnect=null; if(state.ws){const ws=state.ws;state.ws=null;ws.onclose=null;ws.close();}setConnection('未连接',false)}
function connectWs(roomId){stopWs();if(state.roomId!==roomId)return;
 const proto=location.protocol==='https:'?'wss:':'ws:';
 const ws=new WebSocket(`${proto}//${location.host}/ws/rooms/${roomId}?uid=${encodeURIComponent(state.me?.user?.uid||'')}`);state.ws=ws;
 ws.onopen=()=>{setConnection('在线',true);sendTypingFromDraft();if(!state.room?.is_judge)loadRoomChat().catch(()=>{})};
 ws.onmessage=async e=>{if(state.exitingRoom||state.ws!==ws)return;let m;try{m=JSON.parse(e.data)}catch{return}
 if(m.type==='room_updated' && state.roomId===roomId){
  if(m.reason==='room_closed'){await loadLobby();toast('房主已关闭房间，记录已保留。');return;}
  await refreshRoom();
 }
 if(m.type==='chat_message'&&state.roomId===roomId&&!state.room?.is_judge&&m.match_number===state.room?.match_number&&state.room?.status==='open'){addChatMessage(m.message)}
 if(m.type==='chat_cleared'&&state.roomId===roomId&&m.match_number===state.room?.match_number){state.chat=[];state.chatDraft='';if(!state.room?.revealed_at)renderRoom()}
 if(m.type==='typing_status'&&state.roomId===roomId){state.typing=m.round===state.room?.current_round&&m.match_number===state.room?.match_number?(m.states||{}):{};updateTypingBadges()}};
 ws.onclose=e=>{if(state.exitingRoom||state.roomId!==roomId||state.ws!==ws)return;if(e.code===1008){state.roomId=null;state.room=null;state.typing={};history.replaceState(null,'',location.pathname);loadLobby().then(()=>toast(e.reason==='房间已删除'?'房间已删除':'房间访问权限已失效或你已被移出')).catch(err=>toast(err.message));return;}setConnection('重连中',false);state.reconnect=setTimeout(()=>connectWs(roomId),3000)};
 ws.onerror=()=>setConnection('连接异常',false);
}
async function refreshRoom(expectedContext=null){
 const roomId=expectedContext?.roomId??state.roomId;
 if(!roomId||location.hash.startsWith('#profile'))return false;
 const context=expectedContext||captureRoomOperationContext(),requestVersion=++state.roomRefreshVersion;
 const current=()=>!state.exitingRoom&&state.roomId===roomId&&state.room?.id===roomId&&state.roomContextEpoch===context.epoch&&
  state.me?.user?.uid===context.uid&&state.me?.user?.csrf===context.csrf&&state.roomRefreshVersion===requestVersion;
 try{
  const r=await api(`/api/rooms/${roomId}`);
  if(!current())return false;
  state.serverTimeOffset=Date.parse(r.server_now||new Date().toISOString())-Date.now();
  const previous=state.room;
  const newMatch=previous&&(r.match_number!==previous.match_number||(!previous.records_deleted&&r.records_deleted));
  const revealed=r.revealed_at&&!previous?.revealed_at;
  if(!previous||r.current_round!==previous.current_round||newMatch){state.lastTyping=null;state.typing={};}
  if(newMatch)clearRoomDrafts(r.id);
  if(newMatch||revealed){const dialog=$('#judgeNotice');if(dialog?.open)dialog.close();}
  const round=previous&&state.selectedRound!==previous.current_round?state.selectedRound:null;
  state.room=r;
  applyRoomRoute(r,newMatch||revealed?{}:{view:state.roomPage,round});
  if(r.is_judge||r.status==='finished'){state.chat=[];state.chatDraft='';}else await loadRoomChat().catch(()=>{});
  if(!current())return false;
  if(r.can_manage&&!r.revealed_at)await loadPersonalModels().catch(()=>{});
  if(!current())return false;
  renderRoom();maybeNotifyJudge();
  if(r.revealed_at&&state.revealIntent&&isCurrentRoomContext(state.revealIntent,false)){
   state.revealIntent=null;focusMatchResults();
  }
  return true;
 }catch(e){
  if(!current())return false;
  if(/不属于这个房间|公共聊天/.test(e.message)){state.roomId=null;state.room=null;state.chat=[];await loadLobby();toast('你已不在该房间');}
  else toast(e.message);
  return false;
 }
}
async function enterSession(me){
 state.me=me;connectDmWs();syncGlobalNavigation();
 const route=roomRouteFromHash();
 if(location.hash.startsWith('#profile'))openPersonalCenter({fromHash:true,refreshAccount:false});
 else if(route)await openRoom(route.roomId,route);
 else renderLobby();
}
async function init(){
 applyPrefs();
 try{await enterSession(await readSession());}
 catch(error){state.me=null;state.roomId=null;renderAuth();}
}
function renderAuth(){
 clearDmState();state.social=null;state.roomInvites={received:[],sent:[],pending_count:0};state.communityPublicRooms=[];state.communityPublicBeforeId=null;state.communityPublicHasMore=false;stopAccountSocket();stopWs();setConnection('未登录',false);syncGlobalNavigation();
 const reg=state.tab==='register',recovery=!!state.recoveryMode&&!reg,legacy=!!state.legacyLogin;
 const heading=recovery?'使用恢复码重置密码':reg?'创建你的账号':'登录图灵实验室';
 const tabs=recovery?'':'<div class="tabs"><button data-action="tab-login" class="'+(reg?'':'active')+'">已有账号登录</button><button data-action="tab-register" class="'+(reg?'active':'')+'">注册账号</button></div>';
 const form=recovery
  ? '<form data-form="account-recovery-reset"><label class="field" for="recoveryUid">UID</label><input id="recoveryUid" name="uid" type="text" autocomplete="username" maxlength="40" spellcheck="false" required placeholder="例如 TL00000001"><label class="field" for="recoveryCode">一次性恢复码</label><input id="recoveryCode" name="recovery_code" type="text" autocomplete="off" autocapitalize="characters" spellcheck="false" maxlength="100" required placeholder="粘贴此前保存的恢复码"><label class="field" for="recoveryNewPassword">新密码（8～200 位）</label><input id="recoveryNewPassword" name="new_password" type="password" autocomplete="new-password" minlength="8" maxlength="200" required placeholder="输入新密码"><label class="field" for="recoveryConfirmPassword">确认新密码</label><input id="recoveryConfirmPassword" name="confirm_password" type="password" autocomplete="new-password" minlength="8" maxlength="200" required placeholder="再次输入新密码"><button class="primary" type="submit">重置密码</button></form>'
  : '<form data-form="'+(reg?'register':'login')+'">'+
    (reg?'<label class="field" for="authUsername">用户名</label><input id="authUsername" name="username" type="text" autocomplete="nickname" required maxlength="40" placeholder="请输入用户名。"><p class="hint">注册后平台会分配唯一 UID。</p>':
    '<label class="field" for="authIdentity">'+(legacy?'旧登录名':'UID')+'</label><input id="authIdentity" name="'+(legacy?'username':'uid')+'" type="text" autocomplete="username" required maxlength="'+(legacy?30:21)+'" spellcheck="false" placeholder="'+(legacy?'输入升级前使用的登录名':'例如 TL00000001')+'">')+
    '<label class="field" for="authPassword">密码'+(reg?'（至少 8 位）':'')+'</label><input id="authPassword" name="password" type="password" autocomplete="'+(reg?'new-password':'current-password')+'" '+(reg?'minlength="8"':'')+' required maxlength="200" placeholder="输入密码"><button class="primary" type="submit">'+(reg?'注册':'登录')+'</button></form>';
 const help=recovery
  ? '<p class="hint spaced">恢复码需要提前在个人中心生成并保存。没有保存有效恢复码的账号，请联系管理员人工处理。</p><button class="small" data-action="back-to-login">返回登录</button>'
  : reg?'<p class="hint spaced">注册无需邀请码。加入比赛时，再输入房主提供的房间邀请码。</p>'
  : '<p class="hint spaced">'+(legacy?'仅升级前的账号支持旧登录名；登录后可在大厅查看 UID。':'旧账号也已分配 UID，可先用原登录名登录查看。')+'</p><div class="buttonrow"><button class="small" data-action="toggle-legacy-login">'+(legacy?'使用 UID 登录':'使用旧登录名')+'</button><button class="small" data-action="toggle-account-recovery">忘记密码？使用恢复码</button></div>';
 app.innerHTML='<div class="auth"><div class="intro"><div class="hero-mark">T.</div><div class="overline">HUMAN × AI / ANONYMOUS JUDGING</div><h1>在同一个房间里，<br>验证谁更像人类。</h1><p class="muted">支持真人裁判独立登录与 AI 裁判由房主手动转录；各裁判独立判断。AI 回答仍由房主手动录入；全部参赛者提交后统一公布回答。</p><div class="stat-row"><div class="stat">◈ 自由注册</div><div class="stat">◈ 匿名裁判包</div><div class="stat">◈ 完整轮次日志</div></div></div>'+
  '<section class="card"><div class="overline">欢迎加入</div><h2 style="margin:7px 0 0">'+heading+'</h2>'+tabs+form+help+'</section></div>';
}
function renderLobby(){
 state.roomContextEpoch=(state.roomContextEpoch||0)+1;state.roomRefreshVersion=(state.roomRefreshVersion||0)+1;
 stopWs();state.roomId=null;state.room=null;state.roomPage=null;state.typing={};setConnection('大厅',false);
 const isAdmin=!!state.me?.user?.is_admin;
 const rooms=state.me.rooms||[],completed=state.me.finished_rooms||[];
 const identity=esc(state.me.user.display_name),uid=esc(state.me.user.uid);
 const roomRows=rooms.map(r=>'<article class="lobby-room-row"><div class="lobby-room-title"><div class="overline">ROOM '+esc(r.id)+'</div><h3>'+esc(r.title)+'</h3></div><div class="lobby-room-meta"><span class="pill '+(r.status==='finished'?'ok':r.status==='closed'?'':'warn')+'">'+(r.status==='closed'?'房间已关闭':r.status==='finished'?'比赛已结束':'第 '+esc(r.current_round)+' 轮进行中')+'</span><span class="pill">'+(r.role==='judge'?'真人裁判席':r.role==='owner'?'房主':'参赛者')+'</span></div><div class="lobby-room-actions"><button data-action="open" data-id="'+esc(r.id)+'">进入房间 →</button>'+(r.can_manage?'<details class="lobby-more interactive"><summary>更多</summary><button class="small danger" data-action="delete-room" data-id="'+esc(r.id)+'" data-match="'+esc(r.match_number)+'">删除房间</button></details>':'')+'</div></article>').join('');
 const myMatches=rooms.length?'<section id="lobbyMyMatches" class="lobby-room-section"><div class="label-line lobby-section-heading"><div><div class="overline">MY MATCHES</div><h2>'+(isAdmin?'可访问的比赛':'我的比赛')+'</h2></div><span class="pill">'+rooms.length+' 个</span></div><div class="lobby-room-list">'+roomRows+'</div></section>':'';
 const joinTitle=rooms.length?'加入其他比赛':'加入比赛';
 const joinSection='<section id="lobbyJoinSection" class="lobby-join-section"><div class="label-line lobby-section-heading"><div><div class="overline">JOIN A MATCH</div><h2 id="lobbyJoinTitle">'+joinTitle+'</h2></div></div><section class="card lobby-join-card" aria-labelledby="lobbyJoinTitle"><form id="joinRoomForm" data-form="join"><label class="field" for="joinRoomCode">房间邀请码</label><input id="joinRoomCode" name="code" maxlength="20" required type="text" autocomplete="off" placeholder="输入房主提供的邀请码"><label class="field" for="joinRoomRole">加入身份</label><select id="joinRoomRole" name="role"><option value="player">参赛者</option>'+(isAdmin?'':'<option value="judge">真人裁判</option>')+'</select><div class="form-actions"><button class="primary" type="submit">加入比赛 →</button></div></form></section></section>';
 const createSection='<section class="lobby-create-section"><details id="createRoomDetails" class="lobby-create-details interactive"><summary><span><span class="overline">SECONDARY ACTION</span><strong>创建房间</strong></span><span class="lobby-create-indicator" aria-hidden="true">＋</span></summary><div class="lobby-create-body"><form data-form="room"><label class="field" for="createRoomTitle">比赛名称</label><input id="createRoomTitle" type="text" name="title" maxlength="80" required placeholder="例如 人机辨识实验 #1"><label class="field" for="createRoomJudge">旧版手工转录裁判名（多裁判模式不使用）</label><input id="createRoomJudge" type="text" name="judge" maxlength="40" value="裁判" required><div class="form-actions"><button class="primary" type="submit">创建房间</button></div></form></div></details></section>';
 const communityAnchor='<div data-lobby-community-anchor></div>';
 const mainSections=rooms.length?myMatches+joinSection+communityAnchor+createSection:joinSection+createSection+communityAnchor;
 const accountStrip='<div class="lobby-account-strip"><span class="tiny muted">当前账号</span><strong>'+identity+'</strong><span class="lobby-account-uid"><span class="tiny muted">UID</span> <strong class="code" id="accountUid">'+uid+'</strong></span><button class="small" data-action="copy-uid" data-uid="'+uid+'">复制 UID</button><span class="hint">下次使用 UID 和密码登录</span></div>';
 const completedSection=completed.length?'<details class="lobby-completed-records interactive"><summary><span>可管理的已完赛记录</span><span class="pill">'+completed.length+' 条</span></summary><p class="hint">清空记录后房间保留，但所有人都无法再查看原比赛记录。</p><div class="lobby-room-list">'+completed.map(r=>'<article class="lobby-room-row completed-record-row"><div class="lobby-room-title"><div class="overline">ROOM '+esc(r.id)+' · 第 '+esc(r.match_number)+' 场</div><h3>'+esc(r.title)+'</h3></div><div class="lobby-room-actions"><details class="lobby-more interactive"><summary>更多</summary><button class="small danger" data-action="delete-records" data-id="'+esc(r.id)+'" data-match="'+esc(r.match_number)+'">清空比赛记录</button></details></div></article>').join('')+'</div></details>':'';
 app.innerHTML='<div class="pagehead lobby-pagehead"><div><div class="overline">比赛大厅 / MATCH LOBBY</div><h1>欢迎，'+identity+'</h1><p class="muted">'+(isAdmin?'管理员账号 · 可管理所有房间及用户账号':'选择一场比赛加入，或创建自己的实验房间')+'</p></div></div>'+mainSections+accountStrip+completedSection;
 syncGlobalNavigation();
}
async function loadAccounts(){
 const context=capturePersonalCenterContext(),version=state.accountsRequestVersion=(state.accountsRequestVersion||0)+1;
 const data=await api('/api/admin/users');
 if(isCurrentPersonalModelAccountContext(context)&&version===state.accountsRequestVersion)state.accounts=data.users;
}
function renderAccounts(){
 return `<section class="section"><h2>用户管理</h2><p class="hint">按 UID 管理账号。修改密码或删除账号后，其原有登录会话立即失效。</p></section><div class="account-list">${state.accounts.map(u=>`<article class="row account-row" data-account-uid="${esc(u.uid)}"><div class="account-row-main"><div class="label-line"><h2>${esc(u.display_name)}</h2><span class="pill">${u.is_admin?'管理员':'用户'}</span></div><div class="code">${esc(u.uid)}</div><p class="hint">用户名：${esc(u.username)}</p><div class="buttonrow"><button class="small" data-action="toggle-password-reset" data-uid="${esc(u.uid)}">修改密码</button><button class="small danger" data-action="delete-account" data-uid="${esc(u.uid)}">删除账号</button></div></div>
 <form data-form="reset-password" data-uid="${esc(u.uid)}" class="hide spaced"><label class="field" for="password-${u.id}">新密码（至少 8 位）</label><input id="password-${u.id}" type="password" name="password" required minlength="8" maxlength="200" autocomplete="new-password"><div class="form-actions"><button type="submit">确认修改密码</button></div></form></article>`).join('')}</div>`;
}
function finishedActions(r){
 if(r.status!=='finished'||!r.can_manage)return '';
 return `<div class="buttonrow spaced" style="margin-bottom:20px"><button class="primary" data-action="restart-match">再次开赛</button>${r.records_deleted?'':`<button class="danger" data-action="delete-records" data-id="${r.id}" data-match="${r.match_number}">清空比赛记录</button>`}</div>`;
}
function renderMyPointsResult(r){
 const x=r.my_points_result;if(!x)return '';
 const delta=String(x.delta),change=delta==='0'?'0':delta.startsWith('-')?delta:'+'+delta;
 return `<section class="card compact account-points-result"><div class="overline">ACCOUNT POINTS / MATCH RESULT</div><h2>本场账号积分</h2><div class="label-line"><strong>${x.outcome==='win'?'胜利':'失败'}</strong><span class="pill ${x.outcome==='win'?'ok':'warn'}">${esc(change)} 分</span></div><div class="stat-row"><div class="stat">更新后总积分 <strong>${esc(x.points_after)}</strong></div><div class="stat">当前连胜 <strong>${esc(x.streak_after)}</strong></div></div></section>`;
}
async function leaveCurrentRoom(){
 if(state.exitingRoom)return false;
 const back=state.personalReturn;
 const r=state.room||(back?.roomId?await api('/api/rooms/'+back.roomId):null);
 if(r?.is_owner&&r.status==='open'&&!confirm('返回大厅将关闭房间，所有人退出当前比赛；记录保留，不结算积分。仅想退出参赛请取消，并到参赛者选择退赛。确定关闭房间？'))return false;
 state.exitingRoom=true;
 try{
  if(r)await api('/api/rooms/'+r.id+'/leave',{method:'POST',body:{match_number:back?.matchNumber??r.match_number,confirm:true}});
  if(r)clearRoomDrafts(r.id);
  const notice=$('#judgeNotice');if(notice?.open)notice.close();
  await loadLobby();
  return true;
 }finally{state.exitingRoom=false;}
}
function renderClosedRoom(r){
 const rounds=r.rounds.map(round=>'<section class="section"><h2>第 '+round.number+' 轮</h2><div class="question">'+esc(round.question||(round.questions||[]).map(q=>q.text).join('\n\n')||'尚未开启作答')+'</div><div class="feed spaced">'+Object.entries(round.answers||{}).map(([alias,a])=>'<article class="feed-item"><strong>'+esc(alias)+'</strong><div class="feed-text">'+esc(a.text)+'</div></article>').join('')+'</div><button class="small" data-action="closed-round-log" data-round="'+round.number+'">下载本轮 Log</button></section>').join('');
 const packets=r.can_manage&&r.packets?.length?'<section class="section"><details class="interactive"><summary>单轮裁判包快照（'+r.packets.length+'）</summary><div class="feed spaced">'+r.packets.map(p=>'<div class="label-line"><strong>第 '+p.through_round+' 轮 · v'+p.version+'</strong><button class="small" data-action="view-packet" data-id="'+p.id+'">查看 / 复制</button></div>').join('')+'</div></details></section>':'';
 app.innerHTML='<div class="pagehead" data-room-ui="closed"><div><h1>'+esc(r.title)+'</h1><h2>房间已关闭</h2><p class="muted">比赛已停止，记录保留，未结算积分。</p></div><div class="buttonrow"><button data-action="back">← 返回大厅</button></div></div><div class="buttonrow spaced"><button data-action="download-full-log">下载整场 Log</button>'+(r.can_manage?'<button class="primary" data-action="restart-match">再次开赛</button>':'')+'</div><div class="stack spaced">'+rounds+packets+(r.is_judge?'':renderPublicChat(r))+'</div>';
}
function renderReadyRoom(r){
 app.innerHTML=`<div class="pagehead" data-room-ui="cleared"><div><div class="overline">ROOM ${r.id} · 第 ${r.match_number} 场</div><h1>${esc(r.title)}</h1></div><div class="buttonrow"><button data-action="back">← 返回大厅</button></div></div>${renderMyPointsResult(r)}<section class="section"><h2>${r.can_manage?'开始下一场比赛':'等待再次开赛'}</h2>${finishedActions(r)}</section>`;
}
function normalizeRoomPage(view,scene){
 if(!view||view==='match'){
  if(['round','prepare','settings','results'].includes(scene))return scene;
  return view==='match'?'round':null;
 }
 if(view==='admin')return 'participants';
 if(view==='ai-judges')return 'ai';
 return view||null;
}
function defaultRoomPage(r){return !r.is_judge&&r.revealed_at?'results':'round';}
function applyRoomRoute(r,{view,scene,round,matchNumber}={}){
 const sameMatch=!matchNumber||matchNumber===r.match_number;
 const page=sameMatch?normalizeRoomPage(view,scene):null;
 state.roomPage=page&&roomNavigation(r).some(entry=>entry.id===page)?page:defaultRoomPage(r);
 state.selectedRound=sameMatch&&r.rounds.some(item=>item.number===round)?round:r.current_round;
}
function readRoomRoute(params){
 return {roomId:Number(params.get('room')),view:normalizeRoomPage(params.get('view'),params.get('scene')),
  round:Number(params.get('round'))||null,matchNumber:Number(params.get('match'))||null};
}
function roomRouteFromHash(){
 return /^#room=\d+(?:&|$)/.test(location.hash)?readRoomRoute(new URLSearchParams(location.hash.slice(1))):null;
}
function writeRoomHash(){
 const r=state.room;if(!r||!location.hash.startsWith('#room='))return;
 const params=new URLSearchParams({room:r.id});
 if(!r.records_deleted&&r.status!=='closed'){
  if(state.roomPage!==defaultRoomPage(r))params.set('view',state.roomPage);
  if(state.selectedRound!==r.current_round)params.set('round',state.selectedRound);
 }
 if(params.size>1)params.set('match',r.match_number);
 const next='#'+params.toString();
 if(location.hash!==next)history.replaceState(null,'',next);
}
function clearRoomDrafts(roomId){
 for(const drafts of [state.drafts,state.roomEditorPositions,state.personaDrafts,state.personaEditorOpen]){
  for(const key of Object.keys(drafts))if(key.startsWith(roomId+':'))delete drafts[key];
 }
 state.chat=[];state.chatDraft='';
}
function hasRevealedPersonas(r){return !!(r.personas_revealed&&r.seat_personas?.length);}
function focusMatchResults(){
 const title=$('#match-results-title');
 if(title){title.focus({preventScroll:true});title.scrollIntoView({block:'start',behavior:'instant'});}
}
async function openRoom(id,options={}){
 clearDmState();const epoch=++state.roomContextEpoch,accountEpoch=state.personalModelEpoch,uid=state.me?.user?.uid,csrf=state.me?.user?.csrf;
 const previous=state.room;
 state.roomRefreshVersion++;state.roomId=id;state.room=null;state.roomPage=null;state.selectedRound=null;state.chat=[];
 if(previous?.id!==id)state.chatDraft='';
 const current=()=>state.roomContextEpoch===epoch&&state.personalModelEpoch===accountEpoch&&state.roomId===id&&state.me?.user?.uid===uid&&state.me?.user?.csrf===csrf;
 try{
  const r=await api(`/api/rooms/${id}`);if(!current())return;
  state.serverTimeOffset=Date.parse(r.server_now||new Date().toISOString())-Date.now();state.room=r;state.typing={};
  if((previous?.id===id&&previous.match_number!==r.match_number)||(options.matchNumber&&options.matchNumber!==r.match_number))clearRoomDrafts(id);
  applyRoomRoute(r,options);history.replaceState(null,'',`#room=${id}`);syncGlobalNavigation();
  if(r.can_manage&&!r.revealed_at)await loadPersonalModels().catch(()=>{});if(!current())return;
  if(!r.is_judge&&r.status!=='finished')await loadRoomChat().catch(()=>{});if(!current())return;
  renderRoom({returnToEditor:!!options.returnToEditor});connectWs(id);maybeNotifyJudge();
 }catch(e){if(!current())return;state.roomId=null;state.room=null;state.chat=[];history.replaceState(null,'',location.pathname);toast(e.message);await loadLobby();}
}
async function loadLobby(){
 stopWs();clearDmState();state.roomId=null;state.room=null;history.replaceState(null,'',location.pathname);
 const epoch=++state.roomContextEpoch,accountEpoch=state.personalModelEpoch,uid=state.me?.user?.uid,csrf=state.me?.user?.csrf;
 state.roomRefreshVersion=(state.roomRefreshVersion||0)+1;
 const me=await api('/api/me');
 if(state.roomContextEpoch!==epoch||state.personalModelEpoch!==accountEpoch||state.me?.user?.uid!==uid||state.me?.user?.csrf!==csrf)return;
 state.me=me;state.chat=[];state.chatDraft='';state.personalReturn=null;connectDmWs();renderLobby();
 if(typeof loadRoomInvites==='function')loadRoomInvites().catch(()=>{});
 if(typeof loadPublicRooms==='function')loadPublicRooms().catch(()=>{});
}

async function loadPersonalModels(){
 const uid=state.me?.user?.uid,epoch=state.personalModelEpoch;
 if(!uid)return state.personalModels;
 const version=++state.personalModelListRequestVersion;
 const data=await api('/api/me/models');
 if(state.personalModelEpoch!==epoch||state.me?.user?.uid!==uid||
    state.personalModelListRequestVersion!==version)return state.personalModels;
 const next=data.models||[];
 for(const previous of state.personalModels||[]){
  const current=next.find(p=>Number(p.id)===Number(previous.id));
  if(!current||personalModelTestFingerprint(previous)!==personalModelTestFingerprint(current))invalidatePersonalModelTest(previous.id);
 }
 for(const [id,result] of Object.entries(state.modelTestResults)){
  const current=next.find(p=>Number(p.id)===Number(id));
  if(!current||result.profileSnapshot!==personalModelTestFingerprint(current))invalidatePersonalModelTest(Number(id));
 }
 state.personalModels=next;state.personalModelsLoaded=true;state.modelApiEnabled=data.model_api_enabled!==false;return state.personalModels;
}

async function loadModelOperationRecords(){
 const uid=state.me?.user?.uid,epoch=state.personalModelEpoch;
 if(!uid)return;
 const version=++state.modelOperationRequestVersion;
 const params=new URLSearchParams({limit:'20',offset:String(state.modelOperationOffset)});
 for(const [key,value] of Object.entries(state.modelOperationFilters||{}))if(value)params.set(key,value);
 const data=await api('/api/me/model-operations?'+params.toString());
 if(state.personalModelEpoch!==epoch||state.me?.user?.uid!==uid||
    state.modelOperationRequestVersion!==version)return;
 state.modelOperationRecords=data.records||[];
 state.modelOperationStats=data.stats||{};
 state.modelOperationProfileOptions=data.profile_options||[];
 state.modelOperationTotal=data.total||0;
}
async function loadRoomChat(){
 const r=state.room;if(!r||r.is_judge||r.status==='finished'){state.chat=[];return;}
 const context=captureRoomOperationContext();
 const data=await api(`/api/rooms/${r.id}/chat?match_number=${r.match_number}`);
 if(isCurrentRoomContext(context,false)&&state.room.match_number===data.match_number&&state.room.status!=='finished'&&!state.room.is_judge){
  // Messages broadcast while the snapshot was in flight may already be on screen.
  state.chat=mergeMessages(data.messages,state.chat);
 }
}
function chatMessageHtml(m){return `<article class="chat-message"><div class="chat-meta"><strong>${esc(m.sender_name)}</strong><span class="chat-uid">${esc(m.sender_uid)}</span><time>${esc(shortDate(m.created_at))}</time></div><div class="chat-body">${esc(m.text)}</div></article>`;}
function addChatMessage(message){
 if(!message||state.chat.some(x=>x.id===message.id))return;
 state.chat.push(message);state.chat.sort((a,b)=>a.id-b.id);
 const list=$('#chatMessages');
 if(list){list.innerHTML=state.chat.map(chatMessageHtml).join('')||D('暂无聊天消息');list.scrollTop=list.scrollHeight;}
 const count=$('#chatMessageCount');if(count)count.textContent=state.chat.length+' 条消息';
}
const messageLength=text=>Array.from(text).length;
function messageValidation(text){
 return messageLength(text)>2000?'消息不能超过 2000 字':/^[\p{White_Space}\u001c-\u001f]*$/u.test(text)?'请输入消息，不能只包含空白。':'';
}
function messageComposer(type,id,text,placeholder,extra=''){
 const count=messageLength(text);
 return `<form data-form="${type}"${extra} class="chat-compose"><label class="field" for="${id}">${type==='chat'?'发送消息':'私信内容'}</label><textarea id="${id}" name="text" ${type==='chat'?'data-chat-draft':''} placeholder="${placeholder}" aria-describedby="${id}Count">
${esc(text)}</textarea><div class="form-actions"><span id="${id}Count" class="hint message-length" data-message-length>${count} / 2000 字</span><button class="primary" type="submit">发送</button></div>${count>2000?'<p class="form-error" data-form-error role="alert">消息不能超过 2000 字</p>':''}</form>`;
}
function updateMessageLength(form){
 if(!form)return;
 const length=form.querySelector('[data-message-length]');
 if(!length)return;
 const count=messageLength(form.elements.text.value);
 length.textContent=count+' / 2000 字';
 formError(form,count>2000?'消息不能超过 2000 字':'');
}
function renderPublicChat(r){
 const messages=state.chat||[];
 return `<section class="section chat-card"><div class="label-line"><div><div class="overline">ROOM CHAT / MATCH ${r.match_number}</div><h2>公共聊天</h2></div><span class="pill" id="chatMessageCount">${messages.length} 条消息</span></div>
 
 <div id="chatMessages" class="chat-list" aria-live="polite" aria-relevant="additions text">${messages.map(chatMessageHtml).join('')||D('暂无聊天消息')}</div>
 ${r.status==='open'?messageComposer('chat','roomChatInput',state.chatDraft,'输入公共聊天消息'):'<p class="hint spaced">'+(r.status==='closed'?'房间已关闭，聊天记录保留。':'本场比赛已完赛，公共聊天已关闭。')+'</p>'}
 </section>`;
}
function roomDraftKey(name,round=state.selectedRound){
 return `${state.roomId}:${state.room?.match_number}:${round}:${name}`;
}
const myDraft=(name,defaultText='',round=state.selectedRound)=>esc(state.drafts[roomDraftKey(name,round)]??defaultText);
const selectedDraftOption=(name,value,round)=>state.drafts[roomDraftKey(name,round)]===value?'selected':'';
function currentEditorRound(){
 return ['ai','prepare','settings'].includes(state.roomPage)?state.room?.current_round:state.selectedRound;
}
function sendTypingFromDraft(){
 const r=state.room;
 if(!r?.mine||r.status!=='open'||r.rounds.find(x=>x.number===r.current_round)?.status!=='collecting')return;
 const answer=state.drafts[`${r.id}:${r.match_number}:${r.current_round}:answer`]||'';
 sendTyping(answer.trim().length>0);
}
function sendTyping(active){
 if(!state.room?.mine||!state.ws||state.ws.readyState!==WebSocket.OPEN)return;
 if(state.lastTyping===!!active)return;
 state.lastTyping=!!active;
 state.ws.send(JSON.stringify({type:'typing',active:!!active,round:state.room.current_round,match_number:state.room.match_number}));
}
function updateTypingBadges(){
 const r=state.room;if(!r?.mine)return;
 const current=r.rounds.find(x=>x.number===state.selectedRound);
 if(!current)return;
 const submitted=new Set(current.submitted);
 for(const el of app.querySelectorAll('[data-typing-alias]')){
  const alias=el.dataset.typingAlias;
  const completed=submitted.has(alias);
  el.textContent=completed?'√':(current.status==='collecting'&&state.typing[alias]?'....':'X');
  el.title=completed?'已提交':(state.typing[alias]?'输入中':'未输入');
  el.classList.toggle('ok',completed);
 }
}
function maybeNotifyJudge(){
 const r=state.room;
 // 真人裁判可直接查看匿名回复；AI 裁判需主持人代录，因此主持人也要收到提醒。
 if(!r||r.records_deleted||r.revealed_at||(!r.is_judge&&!r.can_manage))return;
 const rd=r.rounds?.find(x=>x.number===r.current_round);
 if(!rd || rd.status!=='revealed')return;
 const key=`judge-ready-v1.5-${r.id}-${r.match_number}-${rd.number}-${state.me?.user?.id||0}-${r.is_judge?'human-judge':'host'}`;
 if(sessionStorage.getItem(key))return;
 const dialog=$('#judgeNotice');
 const message=r.is_judge
  ? `第 ${rd.number} 轮全部参赛者已提交，可以查看匿名回答并继续裁判。`
  : `第 ${rd.number} 轮全部参赛者已提交。如有 AI 裁判，请将本轮匿名回答转发给对应 AI 裁判。`;
 if(!dialog){toast(message);return;}
 if(dialog.open)return;
 const label=$('#judgeNoticeText');
 if(label)label.textContent=message;
 try{
  dialog.showModal();
  // 只有确认显示成功才标记，避免弹窗异常后永远不再提醒。
  sessionStorage.setItem(key,'1');
 }catch(e){toast(message);}
}
function makeRoster(r){
 const submitted=new Set(r.rounds.find(x=>x.number===state.selectedRound)?.submitted||[]);
 const people=[...r.humans.map(h=>({...h,role:'人类',label:h.name})),...r.ais.map(a=>({...a,role:'AI',label:a.name}))].sort((a,b)=>a.alias.localeCompare(b.alias));
 return people.map(p=>`<div class="roster-person"><div class="person-left"><span class="alias">${esc(p.alias)}</span><div style="min-width:0"><span class="person-name" title="${esc(p.label)}">${esc(p.label)}</span><span class="roster-role">${p.role==='人类'?'人类 · '+esc(p.uid):'AI 参赛位'}${p.alias===r.mine?' · 我':''}</span></div></div><span class="pill ${submitted.has(p.alias)?'ok':''}" ${p.role==='人类'&&p.alias===r.mine?`data-typing-alias="${esc(p.alias)}"`:''} title="本轮提交状态">${submitted.has(p.alias)?'√':p.role==='人类'&&p.alias===r.mine?(state.selectedRound===r.current_round&&state.typing[p.alias]?'....':'X'):'—'}</span>${p.role==='人类'&&p.alias!==r.mine?`<button class="small" data-action="friend-from-room" data-uid="${esc(p.uid)}">加好友</button>`:''}</div>`).join('')||D('等待人类玩家加入');
}
function profileHashParams(){return new URLSearchParams(location.hash.split('?')[1]||'');}
function profileReturnFromHash(){
 const route=readRoomRoute(profileHashParams());
 return Number.isSafeInteger(route.roomId)&&route.roomId>0?route:null;
}
function writeProfileHash(){
  const params=new URLSearchParams(),back=state.personalReturn;
  if(back?.roomId){
   params.set('room',back.roomId);if(back.view)params.set('view',back.view);
   if(back.round)params.set('round',back.round);if(back.matchNumber)params.set('match',back.matchNumber);
  }
  if(state.profileSection!=='basic')params.set('section',state.profileSection);
  if(state.profileFocusTarget)params.set('focus',state.profileFocusTarget);
  history.replaceState(null,'','#profile'+(params.size?'?'+params:''));
 }
function stopAccountSocket(){
 if(state.dmReconnect)clearTimeout(state.dmReconnect);state.dmReconnect=null;
 if(state.dmSocket){
  const ws=state.dmSocket;state.dmSocket=null;ws.onclose=null;
  if(ws.__pendingAccountEvents)ws.__pendingAccountEvents.length=0;
  try{ws.close();}catch{}
 }
}
function clearDmState(){
 state.dmUid=null;state.dmMessages=[];state.dmBeforeId=null;state.dmHasMore=false;state.dmHistoryLoaded=false;
 state.dmSyncedThrough=0;state.dmCatchupNeeded=false;state.dmSync=null;
 state.dmOtherName='';state.dmCanSend=false;state.dmBlockedByMe=false;state.dmPending=null;state.dmDraft='';state.dmLoadVersion++;
}
function loadSocial({afterCurrent=false}={}){
 if(!state.me)return Promise.resolve(null);
 if(state.socialLoad){
  if(afterCurrent)state.socialLoad.again=true;
  return state.socialLoad.promise;
 }
 const context=capturePersonalCenterContext(),job={again:false};
 state.socialLoad=job;
 job.promise=(async()=>{
  while(true){
   job.again=false;
   const version=++state.socialEpoch,data=await api('/api/me/social');
   if(!isCurrentPersonalModelAccountContext(context)||state.socialEpoch!==version)return null;
   state.social=data;state.socialAppliedEpoch=version;
   if(job.again)continue;
   // Clear the in-flight marker before resolving. A refresh arriving between the
   // last loop check and the old finally handler must start a new request, not be lost.
   if(state.socialLoad===job)state.socialLoad=null;
   return state.social;
  }
 })().finally(()=>{if(state.socialLoad===job)state.socialLoad=null;});
 return job.promise;
}
function loadBlocks({afterCurrent=false,append=false}={}){
 if(!state.me)return Promise.resolve(null);
 if(state.blocksLoad){
  if(afterCurrent)state.blocksLoad.again=true;
  return state.blocksLoad.promise;
 }
 const context=capturePersonalCenterContext(),job={again:false,append};
 state.blocksLoad=job;state.blocksLoading=true;renderSocialBlocks();
 job.promise=(async()=>{
  while(true){
   job.again=false;
   const version=++state.blocksRequestVersion,before=job.append?state.blocksBeforeId:null;
   const params=new URLSearchParams({limit:'50'});if(before)params.set('before_id',String(before));
   const data=await api('/api/me/blocks?'+params.toString());
   if(!isCurrentPersonalModelAccountContext(context)||state.blocksRequestVersion!==version)return null;
   const incoming=data.blocks||[];
   state.blocks=job.append?[...state.blocks,...incoming.filter(item=>!state.blocks.some(old=>old.id===item.id))]:incoming;
   state.blocksBeforeId=data.next_before_id||null;state.blocksHasMore=!!data.has_more;state.blocksLoaded=true;
   job.append=false;renderSocialBlocks();
   if(job.again)continue;
   // Close the coalescing window before this promise settles.
   if(state.blocksLoad===job)state.blocksLoad=null;
   if(isCurrentPersonalModelAccountContext(context)){state.blocksLoading=false;renderSocialBlocks();}
   return state.blocks;
  }
 })().finally(()=>{
  if(state.blocksLoad===job){
   state.blocksLoad=null;
   if(isCurrentPersonalModelAccountContext(context)){state.blocksLoading=false;renderSocialBlocks();}
  }
 });
 return job.promise;
}
function mergeMessages(...groups){
 const map=new Map();for(const group of groups)for(const message of group||[])map.set(Number(message.id),message);
 return [...map.values()].sort((a,b)=>Number(a.id)-Number(b.id));
}
function mergeLedgerEntries(...groups){
 const map=new Map();for(const group of groups)for(const entry of group||[])map.set(Number(entry.id),entry);
 return [...map.values()].sort((a,b)=>Number(b.id)-Number(a.id));
}
function dmMessageHtml(m){
 return `<div class="feed-item dm-message ${m.mine?'mine':''}" data-message-id="${esc(m.id)}"><strong>${m.mine?'我':esc(m.sender_name)}</strong><div class="feed-text">${esc(m.text)}</div><div class="tiny muted">${esc(shortDate(m.created_at))}</div></div>`;
}
function renderDmPanel(){
 const box=$('#dmPanel');if(!box)return;
 const uid=state.dmUid;
 if(!uid){box.replaceChildren();delete box.dataset.uid;return;}
 if(box.dataset.uid!==uid){
  box.dataset.uid=uid;
  box.innerHTML='<div class="divider"></div><div class="label-line"><h3 id="dmTitle"></h3><div class="buttonrow"><button class="small danger" data-action="social-block" data-uid="'+esc(uid)+'">拉黑</button><button class="small" data-action="dm-close">收起</button></div></div>'+
   '<div class="feed" id="dmFeed" aria-live="polite" aria-relevant="additions"></div><div id="dmOlder"></div><div id="dmCompose"></div>';
 }
 const friend=state.social?.friends?.find(x=>x.uid===uid);
 const conv=state.social?.conversations?.find(x=>x.uid===uid);
 const title=(friend?.note||conv?.note||state.dmOtherName||uid);
 const heading=$('#dmTitle'),text='与 '+title+'（'+uid+'）私信';if(heading.textContent!==text)heading.textContent=text;
 const blockButton=box.querySelector('[data-action="social-block"],[data-action="social-unblock"]');
 if(blockButton){blockButton.dataset.action=state.dmBlockedByMe?'social-unblock':'social-block';blockButton.textContent=state.dmBlockedByMe?'解除拉黑':'拉黑';}
 const feed=$('#dmFeed'),follow=feed.scrollHeight-feed.clientHeight-feed.scrollTop<20;
 reconcileDmFeed(feed);
 if(follow)feed.scrollTop=feed.scrollHeight;
 updateSocialRegion('#dmOlder',state.dmHasMore?`<button class="small" data-action="dm-older" data-uid="${esc(uid)}">加载更早消息</button>`:'');
 const compose=$('#dmCompose'),canSend=conv?!!conv.can_send:state.dmCanSend;
 if(!canSend){
  const currentForm=compose.querySelector('form[data-form="dm-send"]');
  if(currentForm){
   const draft=currentForm.elements.text?.value??state.dmDraft;
   state.dmDraft=draft;state.dmDrafts[uid]=draft;
  }
 }
 if(canSend&&!compose.querySelector('form')){
  const draft=state.dmDrafts[uid]??state.dmDraft;
  compose.innerHTML=messageComposer('dm-send','dmMessageInput',draft,'输入私信',` data-uid="${esc(uid)}"`);
 }else if(!canSend&&(compose.querySelector('form')||!compose.querySelector('.hint'))){
  compose.innerHTML=state.dmOtherName||conv?D('当前无法发送私信，只能查看历史消息。拉黑仅阻止私信、申请和邀请，房间管理请联系房主。'):'';
 }
}
function reconcileDmFeed(feed){
 const existing=new Map([...feed.querySelectorAll('[data-message-id]')].map(el=>[Number(el.dataset.messageId),el]));
 if(!state.dmMessages.length){if(!feed.firstChild)feed.innerHTML=D('暂无消息');return;}
 feed.querySelector('.hint')?.remove();
 let previous=null;
 for(const entry of state.dmMessages){
  const id=Number(entry.id);let node=existing.get(id);
  if(!node){const template=document.createElement('template');template.innerHTML=dmMessageHtml(entry);node=template.content.firstElementChild;}
  const expected=previous?previous.nextElementSibling:feed.firstElementChild;
  if(node!==expected)feed.insertBefore(node,expected);
  existing.delete(id);previous=node;
 }
 for(const node of existing.values())node.remove();
}
function isDmOpen(uid){
 return location.hash.startsWith('#profile')&&state.profileSection==='messages'&&state.dmUid===uid&&$('#dmPanel')?.dataset.uid===uid;
}
function isDmVisible(uid){return isDmOpen(uid)&&document.visibilityState==='visible';}
async function markDmRead(uid,messageId){
 if(!isDmVisible(uid)||!messageId||messageId<=(state.dmReadPositions[uid]||0))return;
 const context=capturePersonalCenterContext();
 await api('/api/messages/'+encodeURIComponent(uid)+'/read',{method:'POST',body:{last_read_message_id:Number(messageId)}});
 if(isCurrentPersonalModelAccountContext(context)){
  state.dmReadPositions[uid]=Math.max(Number(messageId),state.dmReadPositions[uid]||0);
  // The read was committed even when the account socket cannot deliver its update.
  refreshSocialUi({afterCurrent:true}).catch(()=>{});
 }
}
async function openDm(uid){
 if(state.dmUid!==uid){
  clearDmState();state.dmUid=uid;state.dmDraft=state.dmDrafts[uid]||'';state.dmPending=state.dmPendings[uid]||null;
 }
 renderDmPanel();await syncOpenDm({afterCurrent:true});
}
function syncOpenDm({afterCurrent=false}={}){
 const uid=state.dmUid;
 if(!uid||!isDmOpen(uid))return;
 const version=state.dmLoadVersion,catchupVersion=state.dmCatchupVersion,context=capturePersonalCenterContext();
 const active=state.dmSync;
 const sameConversation=()=>isCurrentPersonalModelAccountContext(context)&&state.dmLoadVersion===version&&state.dmUid===uid;
 if(active?.uid===uid&&active.version===version&&(afterCurrent||active.catchupVersion===catchupVersion)){
  if(afterCurrent&&!active.followup){
   // The in-flight snapshot can predate this navigation. Multiple entries share
   // one follow-up and its result, even if the earlier caller's request failed.
   const continueSync=()=>{if(sameConversation()&&isDmOpen(uid))return syncOpenDm();};
   active.followup=active.promise.then(continueSync,continueSync);
  }
  return active.followup||active.promise;
 }
 const job={uid,version,catchupVersion},path='/api/messages/'+encodeURIComponent(uid);
 const current=()=>sameConversation()&&state.dmSync===job;
 const boundary=state.dmHistoryLoaded?state.dmSyncedThrough:null;
 state.dmSync=job;
 job.promise=(async()=>{
  const latest=await api(path);
  if(!current())return;
  let earliest=latest;
  const pages=[latest.messages];
  // A recent WebSocket message is not proof that earlier messages arrived.
  // A null boundary means first open (load one page); zero is a
  // confirmed empty history and must be fully caught up on recovery.
  while(boundary!==null&&earliest.has_more&&Number(earliest.next_before_id)>boundary){
   earliest=await api(path+'?before_id='+encodeURIComponent(earliest.next_before_id));
   if(!current())return;
   pages.push(earliest.messages);
  }
  state.dmOtherName=latest.other_name;state.dmCanSend=!!latest.can_send;state.dmBlockedByMe=!!latest.blocked_by_me;
  if(boundary===null||!state.dmMessages.length||Number(earliest.messages[0]?.id)<Number(state.dmMessages[0]?.id)){
   state.dmBeforeId=earliest.next_before_id;state.dmHasMore=!!earliest.has_more;
  }
  state.dmHistoryLoaded=true;
  state.dmSyncedThrough=Math.max(boundary??0,Number(latest.messages.at(-1)?.id||0));
  // A socket closing cannot invalidate an otherwise current HTTP response,
  // but the next subscription still needs to catch up since that close.
  if(state.dmCatchupVersion===catchupVersion)state.dmCatchupNeeded=false;
  state.dmMessages=mergeMessages(...pages,state.dmMessages);
  renderDmPanel();
  await markDmRead(uid,latest.last_received_message_id);
 })().finally(()=>{if(state.dmSync===job)state.dmSync=null;});
 return job.promise;
}
async function loadOlderDm(uid){
 if(uid!==state.dmUid||!state.dmBeforeId)return;
 const accountUid=state.me?.user?.uid,accountCsrf=state.me?.user?.csrf,accountEpoch=state.personalModelEpoch,version=state.dmLoadVersion;
 const first=state.dmMessages[0]?.id;if(!first)return;
 const feed=$('#dmFeed'),oldHeight=feed?.scrollHeight||0,oldTop=feed?.scrollTop||0;
 const page=await api('/api/messages/'+encodeURIComponent(uid)+'?before_id='+encodeURIComponent(state.dmBeforeId));
 if(uid!==state.dmUid||state.me?.user?.uid!==accountUid||state.me?.user?.csrf!==accountCsrf||state.personalModelEpoch!==accountEpoch||state.dmLoadVersion!==version)return;
 state.dmMessages=mergeMessages(page.messages,state.dmMessages);
 state.dmBeforeId=page.next_before_id;state.dmHasMore=!!page.has_more;
 renderDmPanel();
 const next=$('#dmFeed');if(next)next.scrollTop=next.scrollHeight-oldHeight+oldTop;
}
async function loadPointsLedger({reset=false}={}){
 const context=capturePersonalCenterContext(),before=reset?null:state.pointsLedgerBeforeId;
 const params=new URLSearchParams({limit:'20'});if(before)params.set('before_id',String(before));
 const data=await api('/api/me/points/ledger?'+params.toString());
 if(!isCurrentPersonalModelAccountContext(context))return;
 state.pointsLedgerEntries=reset?data.entries:mergeLedgerEntries(state.pointsLedgerEntries,data.entries);
 state.pointsLedgerBeforeId=data.next_before_id;state.pointsLedgerHasMore=!!data.has_more;state.pointsLedgerLoaded=true;
 renderPointsLedger();
}
function renderPointsLedger(){
 const el=$('#pointsLedger');if(!el)return;
 if(!state.pointsLedgerLoaded){el.innerHTML='';return;}
 const rows=state.pointsLedgerEntries.map(x=>{
  const delta=String(x.delta),sign=delta==='0'||delta.startsWith('-')?'':'+'; 
  return `<div class="feed-item">${x.outcome==='win'?'胜利':'失败'} · 房间 ${esc(x.room_id)} 第 ${esc(x.match_number)} 场 · ${sign}${esc(delta)} · 积分 ${esc(x.points_after)} · 连胜 ${esc(x.streak_after)} · ${esc(shortDate(x.settled_at))}</div>`;
 }).join('')||D('暂无积分流水');
 el.innerHTML=rows+(state.pointsLedgerHasMore?'<button class="small spaced" data-action="points-ledger-more">加载更多</button>':'');
}
function updateSocialRegion(selector,html){
 const target=$(selector);if(!target||target.dataset.rendered===html)return;
 const active=target.contains(document.activeElement)?document.activeElement.dataset:null,scroll=target.scrollTop;
 const focusAction=active?.action,focusKey=active?.uid||active?.id;
 target.innerHTML=html;target.dataset.rendered=html;target.scrollTop=scroll;
 if(focusAction){
  [...target.querySelectorAll('[data-action]')].find(el=>el.dataset.action===focusAction&&(el.dataset.uid||el.dataset.id)===focusKey)?.focus({preventScroll:true});
 }
}
function refreshSocialPanel(){
  if(!$('#profileContent'))return;
  const requests=state.social?.incoming?.length||0;
  const unread=(state.social?.conversations||[]).reduce((sum,c)=>sum+Number(c.unread_count||0),0);
  app.querySelectorAll('[data-profile-badge]').forEach(b=>{
   const kind=b.dataset.profileBadge, pending=kind==='requests'||kind==='friends',group=kind==='social';
   const count=pending?requests:group?unread+requests:unread;
   const text=pending?requests+' 待处理':group?[unread?unread+' 未读':'',requests?requests+' 待处理':''].filter(Boolean).join(' · '):unread+' 未读';
   b.hidden=!count;if(b.textContent!==text)b.textContent=text;
  });
  if(state.social&&profileSectionResources[state.profileSection]==='social'&&$('#profileContent [data-profile-load]')){
   renderProfileContent();return;
  }
  const regions={friends:'#socialFriends',messages:'#socialConversations',points:'#socialPoints'};
  const currentRegion=regions[state.profileSection];
  if(currentRegion)updateSocialRegion(currentRegion,renderSocialSection(state.profileSection));
  if(state.profileSection==='friends'&&state.social){
   updateSocialRegion('#socialRequests',renderFriendRequests());
   renderSocialBlocks();
   const result=state.friendSearchResult;
   // A positive relationship in the latest social summary should immediately
   // supersede a stale UID-search result, even when both requests share an epoch.
   if(result&&state.social){
    if(state.social.friends.some(f=>f.uid===result.uid))result.status='friend';
    else if(state.social.incoming.some(f=>f.uid===result.uid))result.status='incoming';
    else if(state.social.outgoing.some(f=>f.uid===result.uid))result.status='outgoing';
    else if(state.socialAppliedEpoch>result.socialEpoch)result.status='none';
   }
   renderFriendSearchResult();
  }
  if(state.profileSection==='messages')renderDmPanel();
}
async function refreshSocialUi(options={}){
 const context=capturePersonalCenterContext();
 await loadSocial(options);
 if(!isCurrentPersonalModelAccountContext(context))return;
 if(options.refreshBlocks||state.profileSection==='friends')await loadBlocks({afterCurrent:true}).catch(()=>{});
 if(isCurrentPersonalModelAccountContext(context))refreshSocialPanel();
}
function receiveOnce(seen,id){
 if(seen.has(id))return false;
 seen.add(id);return true;
}
function connectDmWs(){
 const uid=state.me?.user?.uid,csrf=state.me?.user?.csrf,epoch=state.personalModelEpoch;
 if(!uid)return;
 if(state.dmSocket&&state.dmSocket.__accountUid===uid&&state.dmSocket.__accountCsrf===csrf&&state.dmSocket.__accountEpoch===epoch&&state.dmSocket.readyState!==WebSocket.CLOSED)return;
 stopAccountSocket();
 const proto=location.protocol==='https:'?'wss:':'ws:';
 const ws=new WebSocket(`${proto}//${location.host}/ws/messages?uid=${encodeURIComponent(uid)}`);state.dmSocket=ws;
 ws.__accountUid=uid;ws.__accountCsrf=csrf;ws.__accountEpoch=epoch;
 const current=()=>state.dmSocket===ws&&state.me?.user?.uid===uid&&state.me?.user?.csrf===csrf&&state.personalModelEpoch===epoch;
 const pending=ws.__pendingAccountEvents=[];
 let confirming=false;
 async function deliver(message){
  if(!current())return;
  if(message.type==='social_updated'){
   const request=message.friend_request;
   if(request&&receiveOnce(state.friendEventIds,request.id+':'+request.created_at))toast('收到新的好友申请。');
   await refreshSocialUi({afterCurrent:true,refreshBlocks:true}).catch(()=>{});
   if(!current())return;
   if(state.dmUid&&state.profileSection==='messages')await syncOpenDm({afterCurrent:true})?.catch(()=>{});
   if(!current())return;
   if(typeof loadRoomInvites==='function')await loadRoomInvites().catch(()=>{});
   if(!current())return;
   if(typeof refreshCommunityRoomControls==='function')refreshCommunityRoomControls();
   return;
  }
  if(message.type==='room_invite_created'||message.type==='room_invite_updated'){
   if(typeof loadRoomInvites==='function')await loadRoomInvites().catch(()=>{});
   if(!current())return;
   if(typeof loadPublicRooms==='function')await loadPublicRooms().catch(()=>{});
   if(!current())return;
   if(message.type==='room_invite_created')toast('收到新的好友房间邀请，可在大厅查看。');
   return;
  }
  if(message.type==='points_updated'){
   await refreshSocialUi({afterCurrent:true}).catch(()=>{});
   if(!current())return;
   if(state.pointsLedgerLoaded)await loadPointsLedger({reset:true}).catch(()=>{});
   return;
  }
  if(message.type==='name_lock_updated'){
   if($('#profileContent'))await refreshProfileAccount();
   return;
  }
  if(message.type==='dm_message'){
   const otherUid=message.other_uid,entry=message.message;
   if(!otherUid||!entry||!receiveOnce(state.dmEventIds,entry.id))return;
   const visible=isDmVisible(otherUid);
   if(state.dmUid===otherUid){
    state.dmMessages=mergeMessages(state.dmMessages,[entry]);renderDmPanel();
   }
   if(!entry.mine){
    if(visible){
     try{
      if(!state.dmHistoryLoaded||state.dmCatchupNeeded||state.dmSync)await syncOpenDm();
      if(current()&&!state.dmCatchupNeeded)await markDmRead(otherUid,entry.id);
     }catch{}
    }else toast('收到新的私信。');
   }
   if(current())await refreshSocialUi({afterCurrent:true}).catch(()=>{});
  }
 }
 ws.onmessage=async event=>{
  if(!current())return;
  let message;try{message=JSON.parse(event.data)}catch{return;}
  if(message.type!=='connected'){
   if(ws.__sessionReady)await deliver(message);
   else pending.push(message);
   return;
  }
  if(confirming)return;
  confirming=true;
  try{
   if(!await confirmAccountSession()||!current())return;
  }catch{if(current())ws.close();return;}
  // Reconnect is a catch-up boundary: force a fresh social read after any
  // in-flight request, then refresh room controls before replaying queued events.
  await refreshSocialUi({afterCurrent:true,refreshBlocks:true}).catch(()=>{});
  if(!current())return;
  if(typeof refreshCommunityRoomControls==='function')await refreshCommunityRoomControls().catch(()=>{});
  if(!current())return;
  await syncOpenDm({afterCurrent:true})?.catch(()=>{});
  if(!current())return;
  if(typeof loadRoomInvites==='function')await loadRoomInvites().catch(()=>{});
  if(!current())return;
  ws.__sessionReady=true;
  // Replay only after the cookie and social state are current, through the same
  // visibility and deduplication path as notifications received on a ready socket.
  while(current()&&pending.length)await deliver(pending.shift());
 };
 ws.onclose=async event=>{
  pending.length=0;
  if(state.dmSocket!==ws)return;
  const context=capturePersonalCenterContext();state.dmSocket=null;
  state.dmCatchupNeeded=true;state.dmCatchupVersion++;
  if(event.code===1008){
   try{if(!await confirmAccountSession())return;}
   catch{if(!isCurrentPersonalModelAccountContext(context))return;}
  }
  if(!isCurrentPersonalModelAccountContext(context)||state.dmSocket)return;
  state.dmReconnect=setTimeout(async()=>{
   try{if(await confirmAccountSession()&&isCurrentPersonalModelAccountContext(context))connectDmWs();}
   catch{if(isCurrentPersonalModelAccountContext(context))connectDmWs();}
  },3000);
 };
 ws.onerror=()=>{};
}
function capturePersonalCenterContext(){
 return {accountEpoch:state.personalModelEpoch,pageEpoch:state.roomContextEpoch,
  uid:state.me?.user?.uid,csrf:state.me?.user?.csrf};
}
function isCurrentPersonalModelAccountContext(context){
 return !!context&&state.personalModelEpoch===context.accountEpoch&&
  state.me?.user?.uid===context.uid&&state.me?.user?.csrf===context.csrf;
}
function isCurrentPersonalCenterContext(context){
 return isCurrentPersonalModelAccountContext(context)&&
  state.roomContextEpoch===context.pageEpoch&&location.hash.startsWith('#profile');
}
async function refreshProfileAccount(){
 const context=capturePersonalCenterContext(),version=++state.profileMeVersion;
 const current=()=>isCurrentPersonalCenterContext(context)&&version===state.profileMeVersion;
 try{
  const me=await api('/api/me');if(!current()||me.user?.uid!==context.uid||me.user?.csrf!==context.csrf)return;
  state.me=me;updateProfileName();
  const status=$('#profileAccountRefresh');if(status)status.hidden=true;
 }catch(error){
  if(!current())return;
  const status=$('#profileAccountRefresh');if(status){status.hidden=false;status.querySelector('span').textContent=requestErrorMessage(error);}
 }
}
function openPersonalCenter(options={}){
  if(!state.me||location.hash.startsWith('#profile')&&!options.fromHash)return;
  ++state.roomContextEpoch;++state.roomRefreshVersion;
  state.personalReturn=options.fromHash?profileReturnFromHash():state.roomId&&state.room?{
   roomId:state.roomId,view:state.roomPage,round:state.selectedRound,matchNumber:state.room.match_number}:null;
  const params=options.fromHash?profileHashParams():null,rawRequested=options.fromHash?params.get('section'):options.section;
  const requested=normalizeProfileSection(rawRequested);
  const legacyFocus={friends:'friend-list',requests:'friend-requests',search:'friend-search','model-create':'model-create'};
  state.profileFocusTarget=params?.get('focus')||legacyFocus[rawRequested]||'';
  if(rawRequested==='model-create')state.personalModelCreateOpen=true;
  if(rawRequested==='search')state.friendSearchOpen=true;
  else if(rawRequested==='requests')state.friendSearchOpen=false;
  state.profileSection=profileNavigation().some(g=>g.items.some(([id])=>id===requested))?requested:'basic';
  stopWs();writeProfileHash();syncGlobalNavigation();loadProfileSection({enteringProfile:true});renderPersonalCenter();connectDmWs();
  if(state.profileSection==='messages')syncOpenDm({afterCurrent:true})?.catch(()=>{});
  if(options.refreshAccount!==false)refreshProfileAccount();
 }
async function returnFromPersonalCenter(){
 const back=state.personalReturn;state.personalReturn=null;clearDmState();
 if(back?.roomId){await openRoom(back.roomId,{...back,returnToEditor:true});return;}
 history.replaceState(null,'',location.pathname);state.roomId=null;state.room=null;await loadLobby();
}
function credentialStatusLabel(p){if(!state.modelApiEnabled)return '模型 API 暂不可用，请联系管理员。';return ({ok:'API Key 已保存（可解密）',missing:'缺少 API Key',needs_repair:'需要重新录入 API Key',key_unavailable:'服务器密钥不可用',owner_unavailable:'配置所属账号不可用'})[p.credential_status]||'状态未知';}
function personalModelDraftKey(form){return form.dataset.form==='personal-model-create'?'create':'model:'+Number(form.dataset.id);}
function setModelBaseUrlError(form,message=''){
 const field=form.elements.base_url,error=form.querySelector('[data-base-url-error]');
 error.textContent=message?'未保存：'+message:'';
 error.hidden=!message;
 if(message)field.setAttribute('aria-invalid','true');else field.removeAttribute('aria-invalid');
}
function personalModelFields(p={},draft={}){
 const field=(name,fallback)=>Object.prototype.hasOwnProperty.call(draft,name)?draft[name]:fallback;
 const status=p.credential_status||'missing',editing=!!p.id,repair=editing&&status!=='ok';
 const keyLabel=!editing?'API Key':status==='needs_repair'?'API Key（无法解密，必须重新录入）':status==='key_unavailable'?'API Key（服务器密钥不可用）':status==='missing'?'API Key（缺少密钥）':p.has_api_key?'API Key（已保存，留空保持不变）':'API Key';
 const keyRequired=!editing||repair||!p.has_api_key;
 const baseId=editing?'modelBaseUrl-'+p.id:'modelBaseUrlCreate';
 const baseError=state.personalModelUrlErrors[editing?'model:'+p.id:'create'];
 return (editing?'<p class="hint" data-model-edit-draft '+(Object.keys(draft).length?'':'hidden')+'>以下是未保存的修改。测试连接仍使用已保存的配置。</p>':'')+
 '<label class="field">配置名称</label><input name="name" type="text" maxlength="60" required value="'+esc(field('name',p.name||''))+'" placeholder="例如 DeepSeek 主力">'+
 '<label class="field" for="'+baseId+'">Base URL</label><input class="model-base-url" id="'+baseId+'" name="base_url" type="text" maxlength="500" required value="'+esc(field('base_url',p.base_url||'https://api.openai.com/v1'))+'" placeholder="https://api.openai.com/v1" aria-describedby="'+baseId+'Hint '+baseId+'Error" '+(baseError?'aria-invalid="true"':'')+'>'+
 '<p class="hint" id="'+baseId+'Hint">仅支持公网 HTTPS 地址，不支持本机或局域网地址。</p>'+
 '<p class="form-error" id="'+baseId+'Error" data-base-url-error role="alert" '+(baseError?'':'hidden')+'>'+(baseError?'未保存：'+esc(baseError):'')+'</p>'+
 '<label class="field">模型名称</label><input name="model" type="text" maxlength="120" required value="'+esc(field('model',p.model||''))+'" placeholder="例如 gpt-4.1-mini">'+
 '<label class="field">'+keyLabel+'</label><input name="api_key" type="password" maxlength="2000" autocomplete="new-password" '+(keyRequired?'required':'')+' value="'+esc(field('api_key',''))+'" placeholder="'+(editing&&p.has_api_key&&status==='ok'?'不修改时留空':'填写 API Key')+'">'+
 '<div class="grid2"><div><label class="field">采样温度</label><input name="temperature" type="number" min="0" max="2" step="0.1" value="'+esc(field('temperature',p.temperature??0.7))+'" required></div><div><label class="field">最大输出 Token</label><input name="max_tokens" type="number" min="64" max="8192" step="1" value="'+esc(field('max_tokens',p.max_tokens??2048))+'" required></div></div>'+
 '<label class="field">请求超时（秒）</label><input name="timeout_seconds" type="number" min="10" max="120" step="1" value="'+esc(field('timeout_seconds',p.timeout_seconds??60))+'" required>';
}
function personalModelTestFingerprint(profile){
 if(!profile)return '';
 return JSON.stringify([profile.id,profile.name,profile.base_url,profile.model,profile.temperature,
  profile.max_tokens,profile.timeout_seconds,profile.has_api_key,profile.credential_status]);
}
function nextPersonalModelTestVersion(id){
 const key=String(id),version=(state.personalModelTestVersions[key]||0)+1;
 state.personalModelTestVersions[key]=version;return version;
}
function invalidatePersonalModelTest(id){
 const key=String(id);nextPersonalModelTestVersion(key);
 delete state.pendingIdempotencyKeys['profile:'+key+':connection_test'];
 delete state.personalModelTestPending[key];delete state.modelTestResults[key];
 const result=app.querySelector('[data-model-test-result="'+Number(id)+'"]');
 if(result){result.textContent='';result.className='model-test-result';}
 const button=app.querySelector('[data-action="test-personal-model"][data-id="'+Number(id)+'"]');
 if(button){
  const profile=state.personalModels.find(p=>Number(p.id)===Number(id)),saving=!!state.personalModelSavePending[key];
  button.disabled=profile?.credential_status!=='ok'||saving;button.textContent=saving?'保存中…':'测试连接';
 }
}
function setPersonalModelSavePending(id,pending){
 const key=String(id);
 if(pending)state.personalModelSavePending[key]=true;else delete state.personalModelSavePending[key];
 const button=app.querySelector('[data-action="test-personal-model"][data-id="'+Number(id)+'"]');
 if(button){
  const profile=state.personalModels.find(p=>Number(p.id)===Number(id)),saving=!!state.personalModelSavePending[key],testing=state.personalModelTestPending[key]!==undefined;
  button.disabled=profile?.credential_status!=='ok'||saving||testing;
  button.textContent=saving?'保存中…':testing?'测试中…':'测试连接';
 }
}
function beginPersonalModelTest(id){
 const key=String(id);
 if(state.personalModelSavePending[key])return null;
 const profile=state.personalModels.find(p=>Number(p.id)===Number(id));
 if(!profile)return null;
 const version=nextPersonalModelTestVersion(key);
 const request={version,epoch:state.personalModelEpoch,uid:state.me?.user?.uid,
  csrf:state.me?.user?.csrf,pageEpoch:state.roomContextEpoch,
  profileSnapshot:personalModelTestFingerprint(profile)};
 state.personalModelTestPending[key]=version;return request;
}
function isCurrentPersonalModelTest(id,request){
 if(!request)return false;
 const key=String(id),profile=state.personalModels.find(p=>Number(p.id)===Number(id));
 return state.personalModelEpoch===request.epoch&&state.personalModelTestVersions[key]===request.version&&
  state.personalModelTestPending[key]===request.version&&state.me?.user?.uid===request.uid&&
  !!profile&&personalModelTestFingerprint(profile)===request.profileSnapshot;
}
function modelTestResultText(result){
 if(!result)return '';
 return result.ok?'已保存配置连接测试成功 · '+esc(result.model)+' · '+esc(result.latency_ms)+' ms':'已保存配置连接测试失败：'+esc(result.error);
}
function updateModelTestResult(id,result,request){
 if(!isCurrentPersonalModelTest(id,request))return false;
 const stored={...result,profileSnapshot:request.profileSnapshot};
 state.modelTestResults[id]=stored;
 const node=app.querySelector('[data-model-test-result="'+id+'"]');
 if(node){node.textContent=stored.ok?'已保存配置连接测试成功 · '+stored.model+' · '+stored.latency_ms+' ms':'已保存配置连接测试失败：'+stored.error;
  node.className='model-test-result '+(stored.ok?'success':'failed');}
 return true;
}
function renderPersonalModelManager(){
  if(!state.modelApiEnabled)return '<section class="notice"><strong>模型 API 暂不可用，请联系管理员。</strong></section>';
  const open=!!state.personalModelCreateOpen;
  let html='<div class="label-line model-config-toolbar"><p class="hint">配置归当前账号所有，可在自己管理的多个房间中复用。</p><button type="button" class="small" data-action="toggle-model-create" aria-expanded="'+String(open)+'" aria-controls="personalModelCreateRegion">'+(open?'收起新增配置':'＋ 新增配置')+'</button></div>';
  html+='<div id="personalModelCreateRegion"'+(open?'':' hidden')+'>'+(open?'<form id="personalModelCreateForm" data-form="personal-model-create" class="model-form">'+personalModelFields({},state.personalModelDrafts.create||{})+'<div class="form-actions"><button class="primary" type="submit">保存配置</button></div></form>':'')+'</div>';
  html+='<div class="label-line"><h3>已有配置</h3><span class="pill">'+state.personalModels.length+' 个配置</span></div>';
  if(!state.personalModels.length)return html+D('尚无个人模型配置。');
  html+=state.personalModels.map(p=>{
   const storedTest=state.modelTestResults[p.id];
   const test=storedTest?.profileSnapshot===personalModelTestFingerprint(p)?storedTest:null;
   const testing=state.personalModelTestPending[String(p.id)]!==undefined;
   const saving=!!state.personalModelSavePending[String(p.id)];
   const expanded=!!state.personalModelExpanded[p.id];
   let card='<details class="personal-model-card interactive" data-model-config data-id="'+p.id+'" '+(expanded?'open':'')+'><summary class="model-config-summary"><strong>'+esc(p.name)+'</strong><span class="model-config-chevron" aria-hidden="true"></span></summary><div class="model-config-details">'+
    '<div class="label-line"><span class="pill '+(p.credential_status==='ok'?'ok':'warn')+'">'+credentialStatusLabel(p)+'</span></div>'+
    '<div class="tiny muted">模型标识：'+esc(p.model)+'<br><span>已保存的 Base URL：'+esc(p.base_url)+'</span></div>';
   if(p.credential_status==='needs_repair')card+='<p class="hint">此配置无法解密，请重新录入服务商 API Key 并保存。</p>';
   if(p.credential_status==='missing')card+='<p class="hint">此配置缺少 API Key，请重新录入后保存。</p>';
   card+='<form data-form="personal-model-edit" data-id="'+p.id+'" class="spaced">'+personalModelFields(p,state.personalModelDrafts['model:'+p.id]||{})+'<div class="form-actions"><button type="submit">保存修改</button></div></form>'+
    '<div class="buttonrow spaced"><button class="small" data-action="test-personal-model" data-id="'+p.id+'" '+(p.credential_status==='ok'&&!testing&&!saving?'':'disabled')+'>'+(saving?'保存中…':testing?'测试中…':'测试连接')+'</button><button class="small danger" data-action="delete-personal-model" data-id="'+p.id+'">删除配置</button></div>'+
    '<p class="model-test-result '+(test?(test.ok?'success':'failed'):'')+'" data-model-test-result="'+p.id+'" aria-live="polite">'+modelTestResultText(test)+'</p></div></details>';
   return card;
  }).join('');
  return html;
}
function operationPurposeLabel(purpose){
 return ({connection_test:'连接测试',judge_question:'AI 裁判出题',ai_answer:'AI 参赛者回答',judge_verdict:'AI 裁判最终判断'})[purpose]||purpose;
}
function operationStateLabel(state){
 return ({queued:'排队中',requesting:'请求中',completed:'已完成',failed:'失败',blocked:'已阻止',stale:'已作废',interrupted:'已中断'})[state]||state;
}
function operationTokens(value){return value===null||value===undefined?'未返回':Number(value).toLocaleString('zh-CN');}
function renderModelOperationRecords(){
 const stats=state.modelOperationStats||{},records=state.modelOperationRecords||[];
 const known=Number(stats.known_usage_records||0);
 const uniqueProfiles=[];
 for(const p of state.modelOperationProfileOptions||[]){
  if(!uniqueProfiles.some(x=>Number(x.profile_id)===Number(p.profile_id)))uniqueProfiles.push(p);
 }
 const profileOptions=uniqueProfiles.map(p=>'<option value="'+esc(p.profile_id)+'" '+(String(state.modelOperationFilters.profile_id)===String(p.profile_id)?'selected':'')+'>'+esc(p.profile_name)+' · '+esc(p.model_name)+'</option>').join('');
 const purposeOptions=[['connection_test','连接测试'],['judge_question','AI 裁判出题'],['ai_answer','AI 参赛者回答'],['judge_verdict','AI 裁判最终判断']]
  .map(([value,label])=>'<option value="'+value+'" '+(state.modelOperationFilters.purpose===value?'selected':'')+'>'+label+'</option>').join('');
 const stateOptions=[['queued','排队中'],['requesting','请求中'],['completed','已完成'],['failed','失败'],['blocked','已阻止'],['stale','已作废'],['interrupted','已中断']]
  .map(([value,label])=>'<option value="'+value+'" '+(state.modelOperationFilters.status===value?'selected':'')+'>'+label+'</option>').join('');
 const recordHtml=records.map(r=>{
  const requestStatus=r.request_succeeded===true?'请求成功':r.request_succeeded===false?'请求失败':r.request_started_at?'请求结果待确认':'未进入请求阶段';
  const resultStatus=r.result_applied?'结果已写入比赛':r.request_succeeded===true?'请求成功但结果未应用':'结果未应用';
  const location=r.room_id?'ROOM '+r.room_id+' · 第 '+r.match_number+' 场'+(r.round_number?' · 第 '+r.round_number+' 轮':''):'独立测试';
  const usage=r.usage_known?'输入 '+operationTokens(r.prompt_tokens)+' · 输出 '+operationTokens(r.completion_tokens)+' · 总计 '+operationTokens(r.total_tokens):'服务商未返回 Token 用量';
  return '<article class="operation-record row"><div class="label-line"><strong>'+esc(r.profile_name)+' · '+esc(r.model_name)+'</strong><span class="operation-status '+esc(r.state)+'">'+operationStateLabel(r.state)+'</span></div>'+
   '<div class="tiny muted">'+esc(shortDate(r.queued_at))+' · '+operationPurposeLabel(r.purpose)+' · '+esc(location)+'</div>'+
   '<div class="operation-meta"><span>'+requestStatus+'</span><span>'+resultStatus+'</span></div>'+
   '<div class="tiny muted">等待 '+(r.queue_ms===null?'—':esc(r.queue_ms)+' ms')+' · 请求 '+(r.duration_ms===null?'—':esc(r.duration_ms)+' ms')+'</div>'+
   '<div class="tiny muted">'+usage+'</div>'+
   (r.trigger_uid?'<div class="tiny muted">配置所有者：当前账号 · 触发者：'+esc(r.trigger_name||r.trigger_uid)+' ('+esc(r.trigger_uid)+')</div>':'')+
   (r.retry_of?'<div class="tiny muted">重试自任务 #'+esc(r.retry_of)+'</div>':'')+
   (r.error_message?'<p class="operation-error">'+esc(r.error_message)+'</p>':'')+'</article>';
 }).join('');
 const pages=Math.max(1,Math.ceil(state.modelOperationTotal/20)),page=Math.floor(state.modelOperationOffset/20)+1;
 return '<section class="section" data-model-operations-panel><div class="label-line"><h2>模型调用记录</h2><span class="pill">'+state.modelOperationTotal+' 条</span></div><div class="model-operations-body">'+
  '<div class="stat-row operation-stats"><div class="stat">任务尝试 <strong>'+Number(stats.task_attempts||0)+'</strong></div><div class="stat">已发起请求 <strong>'+Number(stats.request_attempts||0)+'</strong></div><div class="stat">请求成功 <strong>'+Number(stats.request_successes||0)+'</strong></div><div class="stat">失败 <strong>'+Number(stats.failures||0)+'</strong></div><div class="stat">结果已应用 <strong>'+Number(stats.applied_results||0)+'</strong></div></div>'+
  '<p class="hint">当前保留记录的用量。已知 Token 合计：'+(known?operationTokens(stats.total_tokens)+'（'+known+' 条记录有用量）':'服务商未返回可汇总的 Token 用量')+'；清理比赛记录后，相应用量会同步清除。</p>'+
  '<form data-form="model-operation-filters" class="operation-filters"><select name="profile_id"><option value="">全部模型配置</option>'+profileOptions+'</select><select name="purpose"><option value="">全部用途</option>'+purposeOptions+'</select><select name="status"><option value="">全部状态</option>'+stateOptions+'</select><button class="small" type="submit">筛选</button></form>'+
  '<div class="operation-list">'+(recordHtml||D('没有符合筛选条件的调用记录。'))+'</div>'+
  '<div class="label-line operation-pagination"><span class="tiny muted">第 '+page+' / '+pages+' 页</span><div class="buttonrow"><button class="small" data-action="model-operations-page" data-direction="prev" '+(state.modelOperationOffset<=0?'disabled':'')+'>上一页</button><button class="small" data-action="model-operations-page" data-direction="next" '+(state.modelOperationOffset+20>=state.modelOperationTotal?'disabled':'')+'>下一页</button></div></div>'+
  '</div></section>';
}
function renderSocialSection(section){
  const x=state.social||{friends:[],incoming:[],outgoing:[],conversations:[],points:{total_points:'0',current_streak:'0'}};
  if(section==='friends')return x.friends.map(f=>'<div class="row"><strong>'+esc(f.note)+'</strong> <span class="code">'+esc(f.uid)+'</span><div class="hint">'+esc(f.display_name)+' · 积分 '+esc(f.total_points)+' · 连胜 '+esc(f.current_streak)+'</div><div class="buttonrow"><button class="small" data-action="dm-open" data-uid="'+esc(f.uid)+'">私信</button><button class="small" data-action="friend-note" data-uid="'+esc(f.uid)+'">修改备注</button><button class="small" data-action="friend-reset-note" data-uid="'+esc(f.uid)+'">恢复默认</button><button class="small danger" data-action="friend-delete" data-uid="'+esc(f.uid)+'">删除好友</button><button class="small danger" data-action="social-block" data-uid="'+esc(f.uid)+'">拉黑</button></div></div>').join('')||D('暂无好友');
  if(section==='requests')return renderFriendRequests();
  if(section==='messages')return x.conversations.map(c=>'<button class="room-view-link" data-action="dm-open" data-uid="'+esc(c.uid)+'"><strong>'+esc(c.note||c.display_name)+'</strong> · '+esc(c.uid)+' '+(c.unread_count?'<span class="pill">'+c.unread_count+' 未读</span>':'')+'</button>').join('')||D('暂无私信会话');
  return '<div class="stat">总积分 <strong>'+esc(x.points.total_points)+'</strong></div><div class="stat">当前连胜 <strong>'+esc(x.points.current_streak)+'</strong></div>';
}
function renderSocialBlocks(){
 const box=$('#socialBlocks');if(!box)return;
 if(!state.blocksLoaded){updateSocialRegion('#socialBlocks',D(state.blocksLoading?'正在加载黑名单…':'黑名单尚未加载。'));return;}
 const rows=(state.blocks||[]).map(item=>'<div class="row"><strong>'+esc(item.display_name)+'</strong> <span class="code">'+esc(item.uid)+'</span><div class="hint">加入时间 '+esc(shortDate(item.created_at))+'</div><div class="buttonrow"><button class="small" data-action="social-unblock" data-uid="'+esc(item.uid)+'">解除拉黑</button></div></div>').join('')||D('黑名单为空。');
 updateSocialRegion('#socialBlocks',rows+(state.blocksHasMore?'<button class="small spaced" data-action="blocks-more">加载更多</button>':''));
}
function renderFriendRequests(){
 const x=state.social||{incoming:[],outgoing:[]};
 const incoming=(x.incoming||[]).map(f=>'<div class="row">'+esc(f.display_name)+' · '+esc(f.uid)+' <button class="small" data-action="friend-accept" data-id="'+f.id+'">接受</button> <button class="small" data-action="friend-reject" data-id="'+f.id+'">拒绝</button></div>').join('')||D('没有收到的申请');
 const outgoing=(x.outgoing||[]).map(f=>'<div class="row">'+esc(f.display_name)+' · '+esc(f.uid)+' <button class="small" data-action="friend-withdraw" data-id="'+f.id+'">撤回</button></div>').join('')||D('没有发出的申请');
 return '<h4>收到的申请</h4>'+incoming+'<h4 class="spaced">发出的申请</h4>'+outgoing;
}
function normalizeProfileSection(section){
  if(['password','signout'].includes(section))return 'basic';
  if(section==='model-create')return 'models';
  if(['requests','search'].includes(section))return 'friends';
  return section;
 }
function profileNavigation(){
  return [
   ...(state.me?.user?.is_admin?[{label:'用户管理',items:[['users','用户列表']]}]:[]),
   {label:'账号',items:[['basic','账号设置'],['points','积分与流水']]},
   {label:'模型 API',items:[['models','模型配置'],['operations','调用记录']]},
   {label:'社交',badge:'social',items:[['friends','好友'],['messages','私信']]},
  ];
}
const profileSectionResources={users:'users',models:'models',operations:'operations',
 points:'social',friends:'social',messages:'social'};
function profileResourceReady(key){
 return key==='social'?!!state.social:key==='models'?!!state.personalModelsLoaded:state.profileLoads[key]?.status==='ready';
}
function profileSectionRefreshes(section){return ['users','models','operations'].includes(section);}
function loadProfileSection({retry=false,enteringProfile=false}={}){
 const key=profileSectionResources[state.profileSection];
 if(enteringProfile&&key!=='social'){
  // Refresh badges in the background without delaying the selected resource page.
  refreshSocialUi({afterCurrent:true}).catch(()=>{});
 }
 if(key==='social'&&state.social){
  // Keep the cached content mounted while refreshing the shared social resource.
  return refreshSocialUi({afterCurrent:true}).catch(()=>{});
 }
 if(!key)return;
 const existing=state.profileLoads[key];
 if(existing?.status==='loading')return existing.promise;
 if(!retry&&(existing?.status==='error'||(!profileSectionRefreshes(state.profileSection)&&profileResourceReady(key))))return;
 const context=capturePersonalCenterContext(),job={status:'loading'};
 const loader={users:loadAccounts,models:loadPersonalModels,operations:loadModelOperationRecords,social:()=>loadSocial({afterCurrent:true})}[key];
 state.profileLoads[key]=job;
 job.promise=loader().then(()=>{job.status='ready';},error=>{job.status='error';job.error=requestErrorMessage(error);}).finally(()=>{
  if(!isCurrentPersonalModelAccountContext(context)||state.profileLoads[key]!==job)return;
  if(location.hash.startsWith('#profile')&&profileSectionResources[state.profileSection]===key&&$('#profileContent [data-profile-load]'))renderProfileContent();
  refreshSocialPanel();
 });
 return job.promise;
}
async function retryProfileSection(){
 const pending=loadProfileSection({retry:true});renderProfileContent();
 if(pending)await pending;
}
function toggleProfileNavigation(open){
 const toggle=$('[data-action="profile-menu"]');
 if(toggle)toggle.setAttribute('aria-expanded',String(open??toggle.getAttribute('aria-expanded')!=='true'));
}
function setProfileSection(section,{syncConversation=true}={}){
  section=normalizeProfileSection(section);
  const group=profileNavigation().find(g=>g.items.some(([id])=>id===section));
  if(!group||!$('#profileContent'))return;
  if(matchMedia('(max-width: 900px)').matches){
   toggleProfileNavigation(false);$('[data-action="profile-menu"]')?.focus({preventScroll:true});
  }
  if(section===state.profileSection)return;
  state.accountRecoveryViewVersion=(state.accountRecoveryViewVersion||0)+1;state.profileSection=section;state.profileFocusTarget='';writeProfileHash();
  const active=app.querySelector('[data-profile-section].active');
  if(active){active.classList.remove('active');active.removeAttribute('aria-current');}
  const next=app.querySelector('[data-profile-section="'+section+'"]');
  next?.classList.add('active');next?.setAttribute('aria-current','page');
  if(next)next.closest('details').open=true;
  $('#profileCurrent').textContent=group.items.find(([id])=>id===section)[1];
  loadProfileSection();
  renderProfileContent();
  if(section==='messages'&&syncConversation)syncOpenDm({afterCurrent:true})?.catch(()=>{});
 }
function applyProfileFocusTarget(){
  const targetId=({'friend-list':'friendListSection','friend-search':'friendSearchSection','friend-requests':'friendRequestsSection','model-create':'personalModelCreateForm'})[state.profileFocusTarget];
  if(!targetId)return;
  const target=document.getElementById(targetId);if(!target)return;
  target.scrollIntoView({block:'start',behavior:'auto'});
  if(state.profileFocusTarget==='friend-search')target.querySelector('input[name="uid"]')?.focus({preventScroll:true});
  if(state.profileFocusTarget==='model-create')target.querySelector('input[name="name"]')?.focus({preventScroll:true});
  state.profileFocusTarget='';writeProfileHash();
}

function renderAccountRecoveryRegion(){
 const region=$('#accountRecoveryRegion'),u=state.me?.user;if(!region||!u)return;
 const status=state.accountRecoveryStatus,busy=!!state.accountRecoveryOperation;
 if(!status){region.innerHTML='<h3>账号恢复</h3><p class="hint" role="status">正在加载恢复码状态…</p>';return;}
 if(status.error){region.innerHTML='<h3>账号恢复</h3><p class="form-error" role="alert">'+esc(status.error)+'</p><button type="button" class="small" data-action="retry-account-recovery">重试</button>';return;}
 const exists=!!status.has_code;
 region.innerHTML='<h3>账号恢复</h3>'+
  '<p class="hint">恢复码用于忘记密码时自行重置账号。恢复码长期有效，仅可消费一次；使用、重新生成、撤销、管理员重置密码或删除账号都会使旧码失效。完整恢复码只在生成成功后展示一次，遗失后无法再次查看。</p>'+
  '<p class="hint">'+(exists?'当前已有有效恢复码，生成时间：'+esc(shortDate(status.created_at))+'。':'尚未生成恢复码。建议现在生成并离线保存。')+'</p>'+
  '<label class="field" for="accountRecoveryCurrentPassword">当前密码（生成、轮换或撤销前验证）</label>'+
  '<div aria-busy="'+String(busy)+'">'+
  '<input id="accountRecoveryCurrentPassword" type="password" autocomplete="current-password" maxlength="200" placeholder="输入当前密码" '+(busy?'disabled':'')+'>'+
  '<div class="buttonrow spaced"><button type="button" class="primary" data-action="recovery-generate" '+(busy?'disabled':'')+'>'+(busy?(state.accountRecoveryOperation.action==='recovery-generate'?'正在生成…':'正在处理…'):(exists?'重新生成恢复码':'生成恢复码'))+'</button>'+
  (exists?'<button type="button" class="danger" data-action="recovery-revoke" '+(busy?'disabled':'')+'>'+(busy&&state.accountRecoveryOperation.action==='recovery-revoke'?'正在撤销…':'撤销恢复码')+'</button>':'')+'</div></div>';
}
async function loadAccountRecoveryStatus(){
 const region=$('#accountRecoveryRegion');if(!region||!state.me?.user||state.accountRecoveryOperation)return;
 const context=capturePersonalCenterContext(),version=++state.accountRecoveryRequestVersion;
 try{
  const result=await api('/api/me/recovery');
  if(!isCurrentPersonalCenterContext(context)||version!==state.accountRecoveryRequestVersion||!$('#accountRecoveryRegion'))return;
  state.accountRecoveryStatus=result;renderAccountRecoveryRegion();
 }catch(error){
  if(!isCurrentPersonalCenterContext(context)||version!==state.accountRecoveryRequestVersion)return;
  state.accountRecoveryStatus={error:requestErrorMessage(error)};renderAccountRecoveryRegion();
 }
}
function showOneTimeRecoveryCode(code,uid){
 const region=$('#accountRecoveryRegion');if(!region)return;
 const panel=document.createElement('section');panel.className='notice spaced';
 const heading=document.createElement('strong');heading.textContent='恢复码只显示这一次';
 const note=document.createElement('p');note.className='hint';note.textContent='请立即复制或手动保存下方完整凭证。刷新页面、切换账号或离开此页面后，平台不会再次展示原码。';
 const field=document.createElement('textarea');field.id='accountRecoverySaveText';field.readOnly=true;field.rows=5;field.autocomplete='off';field.spellcheck=false;
 field.value='图灵实验室账号恢复凭证\nUID：'+uid+'\n恢复码：'+code+'\n说明：此恢复码长期有效，仅可使用一次。请离线妥善保存；重新生成或撤销后旧码立即失效。';
 const actions=document.createElement('div');actions.className='form-actions';
 const copy=document.createElement('button');copy.type='button';copy.className='small primary';copy.dataset.action='recovery-copy';copy.textContent='复制保存凭证';
 actions.append(copy);panel.append(heading,note,field,actions);region.append(panel);
}

function renderProfileContent(){
 const box=$('#profileContent'),u=state.me?.user;if(!box||!u)return;
 const socialBlockDetailsOpen=state.profileSection==='friends'&&!!$('#socialBlockDetails')?.open;
 box.dataset.section=state.profileSection;
 const section=state.profileSection,key=profileSectionResources[section],job=state.profileLoads[key];
 const ready=profileResourceReady(key);
 if(key&&!(key==='social'&&ready)&&(!ready||job?.status==='error'||(job?.status==='loading'&&profileSectionRefreshes(section)))){
  box.innerHTML='<section class="section" data-profile-load><h2>'+esc(profileNavigation().flatMap(g=>g.items).find(([id])=>id===section)?.[1])+'</h2>'+
    (job?.status==='error'?'<p role="alert" class="form-error">'+esc(job.error)+'</p><button class="small spaced" data-action="retry-profile-section">重试</button>':'<p class="hint" role="status">正在加载…</p>')+'</section>';
  return;
 }
 const full=html=>'<section class="section">'+html+'</section>';
 const d=state.profileDrafts;
 const views={
   basic:()=>full('<h2>账号设置</h2><section><h3>基本资料</h3><div class="uid-row"><div><div class="field">UID（不可修改）</div><div class="code">'+esc(u.uid)+'</div></div><button class="small" data-action="copy-uid" data-uid="'+esc(u.uid)+'">复制 UID</button></div><form data-form="profile-name" class="spaced"><label class="field" for="profileDisplayName">名字</label><input id="profileDisplayName" name="display_name" type="text" maxlength="40" required value="'+esc(d.display_name??u.display_name)+'"><div class="form-actions"><button class="primary" type="submit">保存名字</button></div><p class="hint" id="profileNameLocked" hidden>比赛进行中，暂不能修改名字</p></form></section>'+
    '<section class="spaced"><h3>修改密码</h3><p class="hint">修改成功后，当前账号的所有登录会话都会退出，需要用新密码登录。</p><form data-form="change-password">'+
     [['current_password','当前密码','current-password'],['new_password','新密码（8～200 位）','new-password'],['confirm_password','确认新密码','new-password']]
       .map(([name,label,autocomplete])=>'<label class="field" for="profile-'+name+'">'+label+'</label><input id="profile-'+name+'" name="'+name+'" type="password" autocomplete="'+autocomplete+'" maxlength="200" '+(autocomplete==='new-password'?'minlength="8" ':'')+'required value="'+esc(d[name]??'')+'">').join('')+
     '<div class="form-actions"><button class="primary" type="submit">修改密码并退出登录</button></div></form></section>'+
     '<section id="accountRecoveryRegion" class="spaced"><h3>账号恢复</h3><p class="hint" role="status">正在加载恢复码状态…</p></section>'+
     '<section class="spaced"><h3>退出登录</h3><button class="danger" data-action="profile-logout">退出登录</button></section>'),
   points:()=>full('<h2>积分与流水</h2><div id="socialPoints" class="stat-row"></div><div id="pointsLedger" class="feed spaced"></div><button class="small" data-action="points-ledger">查看 / 刷新积分流水</button>'),
   users:renderAccounts,
   models:()=>full('<h2>模型配置</h2>'+renderPersonalModelManager()),
   operations:renderModelOperationRecords,
   friends:()=>full('<h2>好友</h2><section id="friendListSection"><div id="socialFriends" class="feed"></div></section><section id="friendSearchSection" class="spaced"><div class="label-line"><h3>添加好友</h3><button type="button" class="small" data-action="toggle-friend-search" aria-expanded="'+String(!!state.friendSearchOpen)+'" aria-controls="friendSearchRegion">'+(state.friendSearchOpen?'收起搜索':'＋ 添加好友')+'</button></div><div id="friendSearchRegion"'+(state.friendSearchOpen?'':' hidden')+'>'+(state.friendSearchOpen?'<form data-form="friend-search"><label class="field" for="friendSearchUid">好友的 UID</label><input id="friendSearchUid" name="uid" maxlength="40" required value="'+esc(d.friendUid??'')+'" placeholder="TL00000001"><div class="form-actions"><button class="primary" type="submit">搜索</button></div></form><div id="friendSearchResult"></div>':'')+'</div></section><section id="friendRequestsSection" class="spaced"><div class="label-line"><h3>好友申请</h3><span data-profile-badge="requests" class="pill" hidden></span></div><div id="socialRequests" class="feed"></div></section><section class="spaced"><details id="socialBlockDetails"><summary>黑名单</summary><div id="socialBlocks" class="feed spaced"></div></details></section>'),
   messages:()=>full('<h2>私信</h2><div id="socialConversations" class="feed"></div><div id="dmPanel"></div>')
  };
box.innerHTML=views[section]();
 if(section==='basic'){if(state.accountRecoveryStatus)renderAccountRecoveryRegion();else loadAccountRecoveryStatus();}
 if(section==='friends'&&socialBlockDetailsOpen)$('#socialBlockDetails').open=true;
 if(section==='friends'&&!state.blocksLoaded&&!state.blocksLoading)loadBlocks().catch(()=>{});
 updateProfileName();renderFriendSearchResult();refreshSocialPanel();renderPointsLedger();applyProfileFocusTarget();
}
function renderPersonalCenter(){
 if(!state.me?.user)return;
 const current=profileNavigation().flatMap(g=>g.items).find(([id])=>id===state.profileSection)?.[1]||'账号设置';
  app.innerHTML='<div class="pagehead"><div><div class="overline">ACCOUNT / PERSONAL CENTER</div><h1>个人中心</h1></div><div class="buttonrow"><button data-action="personal-back">← 返回'+(state.personalReturn?.roomId?'房间':'大厅')+'</button></div></div>'+
   '<div id="profileAccountRefresh" class="notice spaced" hidden><span></span> <button class="small" data-action="retry-profile-account">重试刷新账号</button></div>'+
   '<div class="personal-layout"><nav class="card flat profile-nav" aria-label="个人中心菜单"><button type="button" class="profile-nav-toggle" data-action="profile-menu" aria-controls="profile-nav-groups" aria-expanded="false"><strong>个人中心菜单</strong><span id="profileCurrent">'+esc(current)+'</span><span data-profile-badge="social" class="pill" hidden></span></button><div class="profile-nav-groups" id="profile-nav-groups">'+
   profileNavigation().map(g=>'<details class="profile-nav-group interactive" open><summary>'+g.label+(g.badge?'<span data-profile-badge="'+g.badge+'" class="pill" hidden></span>':'')+'</summary>'+
    g.items.map(([id,label])=>'<button type="button" class="room-view-link '+(state.profileSection===id?'active':'')+'" data-action="profile-section" data-profile-section="'+id+'" '+(state.profileSection===id?'aria-current="page"':'')+'><span>'+label+'</span>'+(['friends','messages'].includes(id)?'<span data-profile-badge="'+id+'" class="pill" hidden></span>':'')+'</button>').join('')+'</details>').join('')+
   '</div></nav><div id="profileContent" class="stack"></div></div>';
 renderProfileContent();
}
function updateProfileName(){
 const form=$('[data-form="profile-name"]'),u=state.me?.user;if(!form||!u)return;
 const name=form.elements.display_name;
 if(state.profileDrafts.display_name===undefined&&name.value!==u.display_name)name.value=u.display_name;
 if(state.profileDrafts.display_name!==undefined&&name.value!==state.profileDrafts.display_name)name.value=state.profileDrafts.display_name;
 name.disabled=!!u.name_change_locked;form.querySelector('[type=submit]').disabled=!!u.name_change_locked||form.dataset.submitting==='true';
 $('#profileNameLocked').hidden=!u.name_change_locked;
}
function renderFriendSearchResult(){
 const box=$('#friendSearchResult');if(!box)return;
 const result=state.friendSearchResult;
 const canBlock=!!result&&result.uid!==state.me?.user?.uid;
 const blockAction=!canBlock?'':result.blocked_by_me
  ?'<button class="small" data-action="social-unblock" data-uid="'+esc(result.uid)+'">解除拉黑</button>'
  :'<button class="small danger" data-action="social-block" data-uid="'+esc(result.uid)+'">拉黑</button>';
 const friendAction=!result?'':result.blocked_by_me
  ?'已拉黑该账号，解除后才能重新申请'
  :result.status==='none'
   ?'<button class="small primary" data-action="friend-add" data-uid="'+esc(result.uid)+'">发送好友申请</button>'
   :result.status==='incoming'?'对方已向你发送申请，请处理收到的申请'
   :result.status==='outgoing'?'申请已发送':'已经是好友';
 updateSocialRegion('#friendSearchResult',result?'<div class="row spaced"><strong>'+esc(result.display_name)+'</strong> · '+esc(result.uid)+'<div class="hint">积分 '+esc(result.total_points)+' · 连胜 '+esc(result.current_streak)+'</div><div class="buttonrow">'+friendAction+blockAction+'</div></div>':'');
}
function modelProfileOptions(r){
 const profiles=(state.personalModels||[]).filter(p=>p.credential_status==='ok');
 return `<option value="">手动转录（不调用 API）</option>${profiles.map(p=>`<option value="${p.id}">${esc(p.name)} · ${esc(p.model)}</option>`).join('')}`;
}
function modelBindingOptions(current=null){
 const profiles=(state.personalModels||[]).filter(p=>p.credential_status==='ok');
 const currentId=current?.model_profile_id??null;
 let html='';
 if(currentId&&!profiles.some(p=>p.id===currentId))html+='<option value="__unchanged__" selected>保持当前已授权绑定</option>';
 html+='<option value="" '+(!currentId?'selected':'')+'>手动转录（不调用 API）</option>';
 html+=profiles.map(p=>'<option value="'+p.id+'" '+(p.id===currentId?'selected':'')+'>'+esc(p.name)+' · '+esc(p.model)+'</option>').join('');
 return html;
}
function bindingLabel(item){
 if(!state.modelApiEnabled&&item.model_profile_id)return '模型 API 暂不可用，请联系管理员。';
 if(!item.model_profile_id)return '手动转录';
 const p=item.model_profile;if(!p)return '配置不可用';
 return `${p.name} · ${p.model}（${p.owned_by_me?'我的配置':'其他账号的已授权配置'} · ${credentialStatusLabel(p)}）`;
}

function renderHumanJudgeAdminPanel(r){
 const judges=(r.judges||[]).filter(j=>j.kind==='human');
 const reason=r.status!=='open'?'比赛已结束，不能移除裁判。':roomVerdictLocked(r)?'裁判已锁定最终判断，不能移除裁判。':'';
 return '<section class="section compact"><div class="label-line"><h2>真人裁判</h2><span class="pill">'+judges.length+' 位真人裁判</span></div>'+
 (judges.length?'<div class="feed">'+judges.map(j=>'<div class="row"><div class="label-line"><strong>'+esc(j.label)+'</strong><span class="pill '+(j.locked?'ok':'')+'">'+(j.locked?'✓ 已锁定':'未锁定')+'</span></div><div class="tiny muted">UID：'+esc(j.uid||'不可用')+'</div><div class="buttonrow"><button class="small" data-action="copy-uid" data-uid="'+esc(j.uid||'')+'">复制 UID</button><button class="small danger" data-action="remove-human-judge" data-id="'+j.id+'" '+(reason?'disabled':'')+'>移除裁判</button></div></div>').join('')+'</div>':D('尚无真人裁判席。'))+
 (reason?'<p class="hint">'+esc(reason)+'</p>':'<p class="hint">移除后该裁判不能继续参与本场；已提交的问题和记录保留。</p>')+'</section>';
}
function personaDraftKey(type,key,roomId=state.roomId,matchNumber=state.room?.match_number){
 return `${roomId}:${matchNumber}:${type}:${key}`;
}
function rememberSeatPersonaDraft(target){
 const form=target?.closest?.('form[data-form="seat-persona"]');
 if(!form)return false;
 state.personaDrafts[personaDraftKey(form.dataset.seatType,form.dataset.seatKey)]=Object.fromEntries(new FormData(form).entries());
 return true;
}
function personaEditor(type,key,p,disabled){
 p=p||{};const presets=type==='participant'?[
  ['default','默认风格','保持自然、直接，不刻意套用固定表达模板。'],
  ['minimal','极简交流者','优先使用短句，少作解释，直接回应问题；不为简短而遗漏必要信息。'],
  ['casual','日常闲聊者','使用自然口语，可以适度联想和承接对话；避免机械套用固定开场或结尾。'],
  ['analytical','严谨分析者','表达结构清晰，重视逻辑关系、事实依据和具体细节；区分事实、推测与不确定之处。'],
  ['emotional','情绪表达者','更关注语气、情绪和交流对象的感受；表达自然，不刻意夸大情绪或迎合对方。'],
  ['custom','自定义','填写本席位希望采用的风格提示词；正式揭晓后会展示。']
 ]:[
  ['balanced','默认均衡','综合衡量全部可用匿名证据，不因单一措辞或某种表达风格直接下结论。'],
  ['language_detail','语言细节','重点检查措辞、句式、语义衔接、表达细节及其在上下文中的一致性；不得把某个单独语言特征当作身份定论。'],
  ['cross_round','跨轮一致性','重点比较同一匿名代号跨轮回答中的立场、知识运用、表达习惯与自我修正；考虑正常变化，不把变化本身等同于 AI。'],
  ['custom','自定义','填写本席位希望采用的判断风格提示词；正式揭晓后会展示。']
 ];
 const editorKey=personaDraftKey(type,key),draft=state.personaDrafts[editorKey];
 const expanded=!!state.personaEditorOpen[editorKey];
 const unappliedDraft=disabled&&draft?draft:null;
 if(draft&&!disabled)p={...p,...draft};
 const selectedPreset=presets.find(x=>x[0]===p.preset_id)||presets[0];
 const presetLabel=selectedPreset[1]||p.display_name||p.preset_id||'默认风格';
 const customSelected=selectedPreset[0]==='custom';
 const lengths=[['default','沿用模型上限'],['short','短（约 80 字 / 最多 256 Token）'],['medium','中（约 300 字 / 最多 768 Token）'],['long','长（约 800 字 / 最多 2048 Token）']];
 const opts=presets.map(x=>'<option value="'+x[0]+'" data-description="'+esc(x[2])+'" '+(selectedPreset[0]===x[0]?'selected':'')+'>'+x[1]+'</option>').join('');
 const lens=lengths.map(x=>'<option value="'+x[0]+'" '+((p.output_length||'default')===x[0]?'selected':'')+'>'+x[1]+'</option>').join('');
 const draftPreset=unappliedDraft?(presets.find(x=>x[0]===unappliedDraft.preset_id)||presets[0]):null;
 const draftLength=unappliedDraft?(lengths.find(x=>x[0]===unappliedDraft.output_length)?.[1]||lengths[0][1]):'';
 const draftPreview=unappliedDraft?
  '<div class="notice persona-unsaved-draft"><strong>未保存草稿（未生效）</strong>'+
  '<div class="hint">人设：'+esc(draftPreset[1])+' · '+esc(draftPreset[2])+'</div>'+
  '<div class="hint">输出长度：'+esc(draftLength)+' · '+(type==='participant'?'回答':'出题')+'历史轮数：'+esc(unappliedDraft.history_rounds??5)+'</div>'+
  (unappliedDraft.custom_system_prompt?'<div class="hint">自定义 System Prompt（未生效）</div><div class="question spaced">'+esc(unappliedDraft.custom_system_prompt)+'</div>':'')+
  '</div>':'';
 return '<details class="persona-editor interactive" data-persona-editor data-key="'+esc(editorKey)+'" '+(expanded?'open':'')+'><summary>人设与回答策略 · '+esc(presetLabel)+' · '+(disabled?'已冻结 / 锁定':'可编辑')+'</summary><form data-form="seat-persona" data-seat-type="'+type+'" data-seat-key="'+esc(key)+'" class="stack spaced">'+
 '<label class="field">人设预设</label><select name="preset_id" '+(disabled?'disabled':'')+'>'+opts+'</select>'+
 '<p class="hint" data-preset-description>'+esc(selectedPreset[2])+'</p>'+
 '<div class="persona-custom-prompt" data-custom-prompt-field '+(customSelected?'':'hidden')+'><label class="field">自定义 System Prompt（最多 8000 字；选择自定义时必填）</label><textarea name="custom_system_prompt" maxlength="8000" '+(customSelected?'required ':'')+(disabled?'disabled':'')+'>'+esc(p.custom_system_prompt||'')+'</textarea></div>'+
 '<div class="grid2"><div><label class="field">输出长度</label><select name="output_length" '+(disabled?'disabled':'')+'>'+lens+'</select></div><div><label class="field">'+(type==='participant'?'回答历史轮数':'出题历史轮数')+'（0～100）</label><input name="history_rounds" type="number" min="0" max="100" required value="'+esc(p.history_rounds??5)+'" '+(disabled?'disabled':'')+'></div></div>'+
 '<p class="tiny muted">短 / 中 / 长的 Token 上限分别为 256 / 768 / 2048，实际不超过绑定模型上限；最终裁判 JSON 始终沿用冻结模型上限。历史轮数只影响回答和出题；正式揭晓后会展示自定义提示词，请勿填写密钥。</p><button class="small" type="submit" '+(disabled?'disabled':'')+'>保存人设</button></form>'+draftPreview+'</details>';
}
function renderAIBindingControls(r){
 if(!r.ais?.length)return '';
 const disabled=r.status!=='open'||r.verdict_locked||r.personas_frozen||(r.judges||[]).some(j=>j.locked);
 return '<div class="divider"></div><h3>AI 参赛席模型绑定</h3><p class="hint">更换或解除绑定不会删除 AI 席位及其匿名代号、历史回答。你只能选择自己拥有的配置；其他账号授权的现有绑定可以保留或解除。</p>'+
 r.ais.map(a=>'<form class="binding-row" data-form="bind-ai-player-model" data-alias="'+esc(a.alias)+'"><div><strong>'+esc(a.alias)+' · '+esc(a.name)+'</strong><div class="tiny muted">当前：'+esc(bindingLabel(a))+'</div></div><select name="model_profile_id" '+(disabled?'disabled':'')+'>'+modelBindingOptions(a)+'</select><button class="small" type="submit" '+(disabled?'disabled':'')+'>更新绑定</button></form>'+personaEditor('participant',a.alias,a.persona,disabled)).join('');
}
function aiQuestionFeedback(result){
 const details=(result.results||[]).filter(x=>x.status==='failed'||x.status==='skipped'||x.status==='blocked').map(x=>{
  const who=x.label||('AI 裁判 '+(x.judge_id??''));
  return who+'：'+(x.error||x.reason||'未生成问题');
 });
 if(!details.length&&(result.failed||[]).length)details.push(...result.failed.map(x=>(x.label||'AI 裁判')+'：'+x.error));
 const prefix=result.generated?('成功生成 '+result.generated+' 个 AI 裁判问题'):(result.message||'没有 AI 裁判成功生成问题');
 return details.length?prefix+'；'+details.join('；'):prefix;
}
function judgeAdminPanel(r){
 const judges=(r.judges||[]).filter(j=>j.kind==='ai');
 const pendingRound=r.rounds.find(x=>x.number===r.current_round);
 const hasQuestion=j=>pendingRound?.questions?.some(q=>q.kind==='ai'&&q.judge_id===j.id);
 const usable=j=>j.model_profile?.credential_status==='ok';
 const pendingAis=judges.filter(j=>!usable(j)&&!hasQuestion(j));
 const autoPending=judges.filter(j=>usable(j)&&!hasQuestion(j));
 const participantCount=(r.humans||[]).length+(r.ais||[]).length;
 const awaiting=judges.filter(j=>!j.locked);
 const manualAwaiting=awaiting.filter(j=>!usable(j));
 const autoAwaiting=awaiting.filter(j=>usable(j));
 const aliases=[...r.humans,...r.ais].map(x=>x.alias).sort();
 const canEdit=r.status==='open'&&!r.verdict_locked&&!r.personas_frozen&&!judges.some(j=>j.locked);
  const canRemove=r.status==='open'&&!roomVerdictLocked(r)&&!(r.personas_frozen&&!r.match_started);
 let html='<section class="card compact"><div class="label-line"><h2>AI 裁判</h2><span class="pill">'+judges.length+' 位 AI 裁判</span></div>'+
 '<p class="hint">AI 裁判可绑定你自己的个人模型配置自动出题和判断，也可手动转录。绑定后，本房间房主和全站管理员可通过比赛操作触发该配置的模型调用，服务商可能按实际调用量计费。绑定他人配置时，只能看到当前席位的必要摘要，不能读取或编辑对方的个人配置。</p>';
 if(r.personas_frozen&&!r.match_started)html+='<p class="hint">本场 AI 席位人设已冻结；如需移除席位，请先取消准备并重置配置。</p>';
 if(judges.length){
  html+=judges.map(j=>'<div class="row"><div class="label-line"><strong>'+esc(j.label)+'</strong><span class="pill '+(j.locked?'ok':'')+'">'+(j.locked?'✓ 已锁定':'未锁定')+'</span>'+(canRemove?'<button class="small danger" data-action="remove-ai-judge" data-id="'+j.id+'">移除裁判席</button>':'')+'</div>'+
   '<div class="tiny muted">当前绑定：'+esc(bindingLabel(j))+'</div><form data-form="bind-ai-judge-model" data-id="'+j.id+'" class="binding-row"><select name="model_profile_id" '+(canEdit?'':'disabled')+'>'+modelBindingOptions(j)+'</select><button class="small" type="submit" '+(canEdit?'':'disabled')+'>更新绑定</button></form>'+personaEditor('judge',j.id,j.persona,!canEdit)+'</div>').join('');
 }else html+=D('尚无 AI 裁判席。');
 if(r.model_request_limit!==null&&r.model_request_limit!==undefined&&
    Number(r.model_request_count)>=Number(r.model_request_limit)){
  html+='<p class="hint">本场模型请求次数已达上限；可提高上限或手动转录。</p>';
 }
 if(r.status==='open'&&pendingRound?.status==='draft'&&autoPending.length){
  html+='<div class="divider"></div><p class="hint">'+autoPending.length+' 位模型 AI 裁判尚未提交第 '+r.current_round+' 轮问题。</p>';
  if(participantCount<2)html+='<p class="hint">当前仅有 '+participantCount+' 位参赛者；至少需要两名在场参赛者才能出题，请先让两位参赛者加入。</p><button class="primary" data-action="generate-ai-questions" disabled>让模型自动生成本轮问题</button>';
  else html+='<button class="primary" data-action="generate-ai-questions">让模型自动生成本轮问题</button>';
 }
 if(pendingRound?.status==='draft'&&pendingAis.length){
  html+='<div class="divider"></div><form data-form="ai-judge-question"><h3>代录 AI 裁判的第 '+r.current_round+' 轮问题</h3><p class="hint">手动转录或配置暂不可用的 AI 裁判，每席每轮只能提交一次。</p><select name="judge_id">'+pendingAis.map(j=>'<option value="'+j.id+'">'+esc(j.label)+'</option>').join('')+'</select><textarea name="text" data-draft="ai-judge-question" maxlength="3000" required placeholder="粘贴 AI 裁判提出的问题原文…">'+myDraft('ai-judge-question')+'</textarea><div class="form-actions"><button class="primary" type="submit">提交 AI 裁判问题</button></div></form>';
 }
 if(!r.revealed_at&&!r.verdict_locked&&canEdit){
  html+='<div class="divider"></div><form data-form="add-ai-judge"><h3>添加 AI 裁判</h3><label class="field">AI 裁判名称</label><input type="text" name="name" required maxlength="60" placeholder="例如 DeepSeek-R1"><label class="field">个人模型配置</label><select name="model_profile_id">'+modelProfileOptions(r)+'</select><div class="form-actions"><button class="primary" type="submit">＋ 添加 AI 裁判</button></div></form>';
 }
 if(!r.revealed_at&&r.rounds.every(x=>x.status==='revealed')&&autoAwaiting.length){
  html+='<div class="divider"></div><p class="hint">'+autoAwaiting.length+' 位模型 AI 裁判尚未完成最终判断。</p><button class="primary" data-action="generate-ai-verdicts">让模型自动完成最终判断</button>';
 }
 if(!r.revealed_at&&r.rounds.every(x=>x.status==='revealed')&&manualAwaiting.length){
  html+='<div class="divider"></div><form data-form="ai-judge-verdict"><h3>代录 AI 裁判最终判断</h3><label class="field">选择 AI 裁判</label><select name="judge_id">'+manualAwaiting.map(j=>'<option value="'+j.id+'">'+esc(j.label)+'</option>').join('')+'</select>'+
   aliases.map(a=>'<div class="label-line" style="margin:8px 0"><label>匿名参赛者 '+esc(a)+'</label><select name="pred-'+esc(a)+'" required style="max-width:130px"><option value="">请选择</option><option value="Human">人类</option><option value="AI">AI</option></select></div>').join('')+
   '<label class="field">AI 裁判判断依据</label><textarea name="evidence" maxlength="5000" required placeholder="复制 AI 裁判的判断依据…"></textarea><label class="field">置信度（0～100）</label><input name="confidence" type="number" min="0" max="100" value="50" required><label class="field">最弱环节（可选）</label><textarea name="weakness" maxlength="5000"></textarea><label class="field">可能误判原因（可选）</label><textarea name="possible_error" maxlength="5000"></textarea><div class="form-actions"><button class="primary" type="submit">锁定该 AI 裁判判断</button></div></form>';
 }
 return html+'</section>';
}

function workflowStateText(value){
 const labels={queued:'排队中',generating_questions:'正在生成裁判问题',starting_round:'正在开启作答',
  generating_answers:'正在生成 AI 回答',waiting_input:'等待输入或人工确认',blocked:'等待处理阻塞',
  failed:'执行失败',completed:'自动步骤已完成',cancelled:'已取消',stale:'已作废'};
 return labels[value]||value||'未知';
}
function renderPersonaPreparationControl(r){
 if(!r.can_manage||!r.personas_frozen||r.match_started||r.current_round!==1)return '';
 return '<section class="section compact"><div class="label-line"><h2>人设配置已冻结</h2><span class="pill">首轮尚未开始</span></div><p class="hint">如需修改 AI 席位或人设，或因账号删除需要补位，先取消准备。旧 AI 裁判题目和在途任务会作废，真人裁判问题保留。</p><button class="small danger" data-action="reset-persona-preparation">取消准备并编辑人设</button></section>';
}
function renderRoundRecovery(r){
 const wf=r.round_workflow;if(!wf)return '';
 const actions=[];
 if(wf.can_resume&&(wf.state!=='waiting_input'||wf.requires_unknown_confirmation))actions.push('<button class="small primary" data-action="resume-round-workflow" data-id="'+wf.id+'">继续准备或作答</button>');
 if(wf.can_cancel)actions.push('<button class="small danger" data-action="cancel-round-workflow" data-id="'+wf.id+'">取消本轮准备</button>');
 if(!actions.length)return '';
 const message=wf.error_message||wf.waiting_reason;
 return (message?'<p class="hint role-feedback">'+esc(message)+'</p>':'')+'<div class="buttonrow spaced">'+actions.join('')+'</div>';
}
function renderRoundTimerSettings(r){
 if(!r.can_manage||r.status!=='open')return '';
 const value=r.round_duration_seconds===null||r.round_duration_seconds===undefined?'':esc(r.round_duration_seconds);
 return '<section class="section compact"><div class="label-line"><h2>单轮答题限时</h2><span class="pill">'+(value?'已启用':'已关闭')+'</span></div>'+
  '<p class="hint">留空表示关闭；启用范围为 30～3600 秒。当前轮次开始后，修改只影响后续轮次。</p>'+
  '<form data-form="round-timer" class="operation-limit-form"><label class="field" for="roundDurationSeconds">作答时间（秒）</label><input id="roundDurationSeconds" name="seconds" type="number" min="30" max="3600" step="1" value="'+value+'" placeholder="关闭">'+
  '<button class="small" type="submit">保存限时</button></form></section>';
}
function serverNowMs(){return Date.now()+(Number(state.serverTimeOffset)||0)}
function formatCountdown(ms){
 const seconds=Math.max(0,Math.ceil(ms/1000));
 const hours=Math.floor(seconds/3600),minutes=Math.floor((seconds%3600)/60),rest=seconds%60;
 return hours?String(hours).padStart(2,'0')+':'+String(minutes).padStart(2,'0')+':'+String(rest).padStart(2,'0'):
  String(minutes).padStart(2,'0')+':'+String(rest).padStart(2,'0');
}
function renderRoundTimer(r,round,active){
 if(round.duration_seconds===null||round.duration_seconds===undefined)return '';
 const manager=!!r.can_manage&&active&&round.status==='collecting';
 return '<div class="notice round-timer" data-round-timer><div class="label-line"><strong>本轮限时 · '+Math.round(round.duration_seconds/60*10)/10+' 分钟</strong>'+
  '<strong id="roundCountdown" data-deadline="'+esc(round.deadline_at||'')+'">计算中…</strong></div>'+
  (manager?'<div class="buttonrow spaced"><button class="small danger" id="finishRoundTimeoutBtn" data-action="finish-round-timeout" data-round="'+round.number+'" disabled>结束本轮</button></div>':'')+
  '</div>';
}
function updateRoundCountdown(){
 const el=$('#roundCountdown');if(!el)return;
 const deadline=Date.parse(el.dataset.deadline||'');
 if(!Number.isFinite(deadline))return;
 const remaining=deadline-serverNowMs();
 const round=state.room?.rounds?.find(x=>x.number===state.room.current_round);
 const expired=remaining<=0;
 el.textContent=expired?'时间已到':formatCountdown(remaining);
 const button=$('#finishRoundTimeoutBtn');
 if(button)button.disabled=!expired||round?.status!=='collecting';
 const notice=el.closest('[data-round-timer]');
 if(notice&&expired&&round?.status==='collecting'){
  const hint=notice.querySelector('[data-timeout-hint]');
  if(!hint){const p=document.createElement('p');p.className='hint';p.dataset.timeoutHint='1';p.textContent='已到截止时间；本轮不会自动结束，请房主确认结束。';notice.appendChild(p);}
 }
}
function renderReadinessPanel(r){
 const recovery=renderRoundRecovery(r);
 const x=r.readiness;
 if(!x||x.phase!=='draft')return '<section class="section compact"><h2>开局准备</h2>'+D(x?.phase==='collecting'?'本轮已开始，参赛者正在作答。':'本轮回答已公开，可处理裁判判断或开启下一轮。')+recovery+'</section>';
 const limit=x.model_request_limit===null?'不限':x.model_request_limit;
 const blockers=(x.blockers||[]).map(message=>'<li>'+esc(message)+'</li>').join('');
 const notices=(x.notices||[]).map(message=>'<li>'+esc(message)+'</li>').join('');
 const wf=r.round_workflow;
 const workflowBlocksNew=wf&&['queued','generating_questions','starting_round','generating_answers',
  'waiting_input','blocked','failed'].includes(wf.state);
 let actions='';
 if(workflowBlocksNew)actions+='<button class="primary" disabled>正在准备本轮</button>';
 else if(x.can_generate_and_start)actions+='<button class="primary" data-action="start-round" data-generate-questions="true">生成问题并开始</button>';
 else if(x.can_start)actions+='<button data-action="start-round" data-generate-questions="false">按已提交问题开始</button>';
 else actions+='<button data-action="start-round" disabled>开始本轮</button>';
 if(!workflowBlocksNew&&!x.can_start&&!x.can_generate_and_start){
  const suggested=roomNavigation(r).find(page=>page.id===normalizeRoomPage(x.suggested_view));
  if(x.participant_count<2)actions+=(suggested?roomPageButton(suggested.id,'前往'+suggested.label):'')+roomPageButton('ai','去 AI 席位补充人数');
  if(x.manual_question_required)actions+='<button class="small" data-action="focus-manual-question">前往外部裁判问题录入</button>';
  else if(x.participant_count>=2&&suggested&&suggested.id!=='prepare')actions+=roomPageButton(suggested.id,'前往'+suggested.label);
 }
 return '<section class="section compact readiness-card"><div class="label-line"><h2>开局准备</h2><span class="pill">'+(x.can_start?'可以开始':'尚未就绪')+'</span></div>'+
  '<div class="readiness-grid"><div><span class="tiny muted">参赛者</span><strong>'+x.participant_count+' 人已加入</strong></div>'+
  '<div><span class="tiny muted">裁判问题</span><strong>已提交 '+x.submitted_judges+' / '+x.total_judges+' 位裁判 · '+x.question_count+' 份</strong></div>'+
  '<div><span class="tiny muted">自动席位</span><strong>'+x.auto_pending+' 位可用模型 AI 裁判待出题'+(x.unavailable_ai_pending?' · '+x.unavailable_ai_pending+' 位配置不可用':'')+'</strong></div>'+
  '<div><span class="tiny muted">本场请求</span><strong>已尝试 '+x.model_request_count+' / '+limit+'</strong></div></div>'+
  (blockers?'<ul class="readiness-messages danger-text">'+blockers+'</ul>':'')+
  (notices?'<ul class="readiness-messages">'+notices+'</ul>':'')+
  '<div class="buttonrow spaced">'+actions+'</div>'+recovery+'</section>';
}
function renderRoomSettings(r){
 const manager=r.can_manage;
 if(!manager)return '';
 const limit=r.readiness?.model_request_limit??r.model_request_limit??null;
 return '<section class="section compact" id="roomSettings"><h2>房间设置</h2>'+
  (r.invite_code?`<div class="notice"><div class="muted tiny">房间邀请码（房主 / 管理员可见）</div><div class="label-line"><strong class="code">${esc(r.invite_code)}</strong><button class="small" data-action="copy-code">复制</button></div></div>`:'')+
  '<div id="communityRoomSettings"></div></section>'+renderRoundTimerSettings(r)+
  (r.status==='open'?'<section class="section compact"><h2>本场模型请求上限</h2><p class="hint">每个实际进入模型请求阶段的席位尝试计 1 次；失败和超时也计入。留空表示不限。</p>'+
  '<form data-form="model-request-limit" class="operation-limit-form"><label class="field" for="modelRequestLimit">请求上限（次）</label><input id="modelRequestLimit" name="limit" type="number" min="1" max="1000000" step="1" value="'+(limit===null?'':esc(limit))+'" placeholder="不限"><button class="small" type="submit">保存上限</button></form></section>':'');
}
function renderModelOperationPanel(r,{allowRetry=false}={}){
 const tasks=r.model_operations||[],history=r.model_operation_history||[];
 const historyKey=String(r.id)+':'+String(r.match_number);
 const renderTask=(t,allowRetry)=>{
  const retryable=allowRetry&&!t.workflow_id&&['failed','interrupted','blocked'].includes(t.state);
  const request=t.request_succeeded===true?'请求成功':t.request_succeeded===false?'请求失败':t.request_started_at?'请求结果待确认':'尚未开始请求';
  const applied=t.result_applied?'已写入比赛':t.request_succeeded===true?'结果未应用':'未写入比赛';
  const usage=t.usage_known?'Token：'+operationTokens(t.total_tokens):'Token：未返回';
  return '<article class="operation-record row"><div class="label-line"><strong>'+esc(t.target_label)+' · '+operationPurposeLabel(t.purpose)+'</strong><span class="operation-status '+esc(t.state)+'">'+operationStateLabel(t.state)+'</span></div>'+
   '<div class="tiny muted">'+esc(t.profile_name)+' · '+esc(t.model_name)+'</div>'+
   '<div class="operation-meta"><span>'+request+'</span><span>'+applied+'</span></div>'+
   (t.credential_version_changed?'<div class="tiny muted">本次调用使用了轮换后的 API Key；模型与请求参数仍采用本场冻结版本。</div>':'')+
   '<div class="tiny muted">等待 '+(t.queue_ms===null?'—':esc(t.queue_ms)+' ms')+' · 请求 '+(t.duration_ms===null?'—':esc(t.duration_ms)+' ms')+' · '+usage+'</div>'+
   (t.retry_of?'<div class="tiny muted">重试自任务 #'+esc(t.retry_of)+'</div>':'')+
   (t.error_message?'<p class="operation-error">'+esc(t.error_message)+'</p>':'')+
   (retryable?'<div class="buttonrow spaced"><button class="small" data-action="retry-model-operation" data-id="'+t.id+'">重试此席位</button></div>':'')+
   '</article>';
 };
 const currentHtml=tasks.length?'<section class="section compact"><div class="label-line"><h2>模型调用状态</h2><span class="pill">'+tasks.length+' 个任务</span></div><p class="hint">显示本场当前阶段的模型任务。</p><div class="operation-list">'+tasks.map(t=>renderTask(t,allowRetry)).join('')+'</div></section>':'';
 const historyHtml=history.length?'<section class="section compact"><details class="operation-history interactive" data-model-operation-history data-key="'+esc(historyKey)+'" '+(state.modelOperationHistoryPanels[historyKey]?'open':'')+'><summary class="label-line"><strong>历史模型调用</strong><span class="pill">'+history.length+' 条</span></summary><div class="operation-history-body"><p class="hint">本场此前阶段的调用记录；旧阶段任务不能在这里重试。</p><div class="operation-list">'+history.map(t=>renderTask(t,false)).join('')+'</div></div></details></section>':'';
 return currentHtml+historyHtml;
}
function renderMatchCloseout(r){
 if(r.revealed_at)return '<section class="notice match-closeout"><div><strong>比赛已正式揭晓</strong><div class="hint">查看裁判的判断、评分和依据。</div></div><button class="primary" data-action="match-results">查看比赛结果 ↓</button></section>';
 if(!r.can_manage||r.status!=='open')return '';
 const pendingRounds=r.rounds.filter(x=>x.status!=='revealed').length;
 const judges=r.judges||[],pendingJudges=judges.length?judges.filter(j=>!j.locked).length:Number(!r.verdict_locked);
 return '<section class="notice match-closeout" '+(pendingRounds||pendingJudges?'data-pending-closeout':'')+'><div><strong>比赛收尾</strong><div class="hint">'+
  (pendingRounds||pendingJudges?('待公开回答 '+pendingRounds+' 轮 · 待锁定判决 '+pendingJudges+' 位裁判'):'轮次与裁判判决均已完成。')+
  '</div></div>'+(!pendingRounds&&!pendingJudges?'<button class="danger" data-action="reveal">正式揭晓</button>':'')+'</section>';
}
function renderJudgeRound(r){
 const n=state.selectedRound||r.current_round;
 const round=r.rounds.find(x=>x.number===n)||r.rounds[r.rounds.length-1];
 const active=n===r.current_round;
 const finished=r.status==='finished';
 const questionSubmitted=round.questions?.some(x=>x.mine);
 const ready=r.rounds.every(x=>x.status==='revealed');
 const aliases=r.aliases||[];
 const historicalAliases=[...new Set([...Object.keys(round.answers||{}),...(round.timed_out||[])])].sort();
 const canLock=!finished&&!r.my_verdict&&ready;
 const pending=r.rounds.find(x=>x.number===r.current_round)?.status==='draft';
 const questions=(round.questions||[]).map(q=>`<div class="feed-item"><strong>${esc(q.judge)}</strong><div class="feed-text">${esc(q.text)}</div></div>`).join('')||D('尚无裁判提交问题');
 const answers=round.status==='revealed'?historicalAliases.map(a=>`<div class="answer-card"><strong>匿名参与者 ${esc(a)}</strong>${round.timed_out?.includes(a)?'<span class="pill">超时未提交</span>':''}${round.answers[a]?.edited_at?'<span class="pill">本轮答复已修订</span>':''}<div class="answer-content">${esc(round.answers[a]?.text||(round.timed_out?.includes(a)?'（超时未提交）':'（未提交）'))}</div></div>`).join(''):
 `<div class="notice">🔒 尚未全部提交：${round.submitted.length}/${aliases.length}。在所有回答统一公开前，裁判同样不能读取任何回答正文。</div>`;
 const form=canLock?`<form data-form="judge-verdict"><p class="hint">只根据匿名回答判断。所有预测只保存在你的独立记录中，其他裁判始终无法通过网站读取。</p>${aliases.map(a=>`<div class="label-line" style="margin:8px 0"><label>参与者 ${esc(a)}</label><select name="pred-${esc(a)}" required><option value="">选择</option><option value="Human">人类</option><option value="AI">AI</option></select></div>`).join('')}<label class="field">判断依据</label><textarea name="evidence" data-draft="judge-evidence" required maxlength="5000">${myDraft('judge-evidence')}</textarea><label class="field">置信度 (0-100)</label><input name="confidence" type="number" min="0" max="100" value="50" required><label class="field">最弱环节（可选）</label><textarea name="weakness" maxlength="5000"></textarea><label class="field">可能误判原因（可选）</label><textarea name="possible_error" maxlength="5000"></textarea><div class="form-actions"><button class="primary" type="submit">锁定我自己的判断</button></div></form>`:
 r.my_verdict?`<div class="locked">🔒 你的判决已锁定，不能修改。其他裁判的判断对你保密。</div><div class="answer-card"><strong>我的判断</strong><div class="answer-content">${aliases.map(a=>a+'：'+predictionLabel(r.my_verdict.predictions?.[a])).join('\n')}</div><div class="hint">置信度 ${esc(r.my_verdict.confidence)}%</div><div class="question spaced">${esc(r.my_verdict.evidence)}</div>${renderVerdictNotes(r.my_verdict)}</div>`:
 '';
 return `<section class="section"><div class="label-line"><h2>第 ${n} 轮问题</h2><span class="pill">${round.status==='draft'?'收集问题中':round.status==='collecting'?'等待答复':'回答已公开'}</span></div><div class="feed">${questions}</div>${round.question?`<div class="question spaced">${esc(round.question)}</div>${renderRoundTimer(r,round,active)}`:''}<div class="buttonrow spaced"><button data-action="download-log" class="small">↓ 下载匿名 Log</button>${finished?'<button data-action="download-full-log" class="small">↓ 下载整场匿名 Log</button>':''}</div></section>
 <section class="section"><h2>匿名回答</h2>${answers}</section>
 <section class="section"><h2>我的裁判操作</h2>${active&&pending&&!questionSubmitted?`<form data-form="judge-question" data-round="${round.number}"><p class="hint">每位裁判每轮最多提交一个问题，房主统一开启本轮作答。</p><textarea name="text" data-draft="judge-question" maxlength="3000" required placeholder="输入你要向所有参赛者提出的问题…">
${myDraft('judge-question')}</textarea><div class="form-actions"><button class="primary" type="submit">提交并实时同步问题</button></div></form>`:pending?D('你已提交本轮问题，等待房主开启作答。'):D('本轮已经开始作答，不能再添加新问题。')}
 ${form?'<div class="divider"></div><h3>独立身份判决</h3>'+form:''}</section>`;
}
function renderRevealedSeatPersonas(r){
 if(!r.personas_revealed||!r.seat_personas?.length)return '';
 return `<section class="card"><h2>本场 AI 席位人设</h2><p class="hint">以下内容来自本场冻结快照，不是个人中心当前配置。</p>${r.seat_personas.map(p=>`<div class="answer-card"><strong>${esc(p.seat_key)} · ${esc(p.persona_name)}</strong><div class="hint">${p.seat_type==='participant'?'AI 参赛者':'AI 裁判'} · 输出：${esc(p.output_length)} · ${p.seat_type==='participant'?'回答历史轮数':'出题历史轮数'}：${p.history_rounds}${p.model_name?' · 模型：'+esc(p.model_name)+' · 采样温度：'+esc(p.model_temperature)+' · 模型上限：'+esc(p.model_max_tokens)+' · '+(p.seat_type==='participant'?'回答':'出题')+' Token 上限：'+esc(p.effective_output_max_tokens)+(p.seat_type==='judge'?' · 最终判断 JSON 上限：'+esc(p.verdict_max_tokens):'')+' · 超时：'+esc(p.model_timeout_seconds)+' 秒':' · 手动席位'}</div>${p.custom_system_prompt?`<div class="hint">自定义 System Prompt</div><div class="question spaced">${esc(p.custom_system_prompt)}</div>`:p.style_prompt?`<div class="hint">预设风格</div><div class="question spaced">${esc(p.style_prompt)}</div>`:''}</div>`).join('')}</section>`;
}
function predictionLabel(value){return value==='Human'?'人类':value==='AI'?'AI':'未判定';}
function renderVerdictNotes(v){
 return (v.weakness?'<p class="hint">最弱环节：'+esc(v.weakness)+'</p>':'')+
  (v.possible_error?'<p class="hint">可能误判：'+esc(v.possible_error)+'</p>':'');
}
function renderMultiResults(r,roster){
 const verdicts=r.verdicts?.length?r.verdicts:r.verdict?[{...r.verdict,judge:r.judge,legacy:true}]:[];
 const title=verdicts.some(v=>!v.legacy)?'多裁判独立判决结果':'最终判决与真实身份';
 return `<section class="card" id="match-results"><div class="overline">MATCH ACCURACY / 比赛识别统计</div><h2 id="match-results-title" tabindex="-1">${title}</h2>${verdicts.map(v=>{
  const correct=p=>v.predictions?.[p.alias]===(p.role==='AI'?'AI':'Human');
  const count=roster.filter(correct).length;
  return `<div class="answer-card"><div class="label-line"><h3>${esc(v.judge)} <span class="tiny muted">${v.kind==='ai'?'AI 裁判':v.kind==='human'?'真人裁判':''}</span></h3><span class="pill ok">${count} / ${roster.length} 正确</span></div><div class="hint">置信度 ${esc(v.confidence)}%</div>${roster.map(p=>`<div class="hint">${esc(p.alias)} · ${esc(p.label)} · 真实身份：${p.role} · 判断：${predictionLabel(v.predictions?.[p.alias])} ${correct(p)?'✓':'✗'}</div>`).join('')}<div class="question spaced">${esc(v.evidence)}</div>${renderVerdictNotes(v)}</div>`;
 }).join('')||D('本场没有保存的裁判判决。')}</section>`;
}
function roomNavigation(r){
 const live=!r.records_deleted&&r.status!=='closed';
 const manage=live&&!r.is_judge&&r.can_manage;
 return [
  {group:'比赛',id:'round',label:r.is_judge?'独立裁判':'本轮',visible:live,render:r.is_judge?renderJudgeRound:renderRoomRound},
  {group:'比赛',id:'prepare',label:'开局准备',visible:manage&&r.status==='open',render:renderRoomPreparation},
  {group:'比赛',id:'results',label:'赛后结果',visible:live&&!r.is_judge&&!!r.revealed_at,render:renderRoomResults},
  {group:'席位',id:'participants',label:'参赛者',visible:manage,render:renderRoomParticipants},
  {group:'席位',id:'human-judges',label:'真人裁判',visible:manage,render:renderHumanJudgeAdminPanel},
  {group:'席位',id:'ai',label:'AI 席位',visible:manage||(live&&hasRevealedPersonas(r)),render:renderRoomAi},
  {group:'管理',id:'settings',label:'房间设置',visible:manage,render:renderRoomSettings}
 ].filter(page=>page.visible);
}
function roomPageButton(page,label){
 return '<button type="button" class="small" data-action="room-view" data-view="'+page+'">'+esc(label)+'</button>';
}
function renderRoomNav(pages){
 const groups=new Map();for(const entry of pages){if(!groups.has(entry.group))groups.set(entry.group,[]);groups.get(entry.group).push(entry);}
 return '<nav class="card flat room-view-menu" aria-label="房间页面导航">'+
  '<button type="button" class="room-menu-toggle" data-action="room-menu" aria-controls="roomNavGroups" aria-expanded="'+String(!!state.roomMenuOpen)+'"><strong>房间菜单</strong><span data-room-current></span></button>'+
  '<div id="roomNavGroups">'+[...groups].map(([label,entries])=>
   '<div class="room-nav-group"><h2 class="room-nav-group-title">'+label+'</h2>'+entries.map(({id,label})=>
    '<button type="button" class="room-view-link" data-action="room-view" data-view="'+id+'"><strong>'+label+'</strong></button>').join('')+'</div>').join('')+'</div></nav>';
}
function setRoomPage(view,{round}={}){
 const r=state.room,page=normalizeRoomPage(view);
 if(!r||!roomNavigation(r).some(entry=>entry.id===page))return false;
 storeRoomEditorFocus();
 const selected=round&&r.rounds.some(rd=>rd.number===round)?round:state.selectedRound;
 const changed=state.roomPage!==page||selected!==state.selectedRound;
 applyRoomRoute(r,{view:page,round:selected});
 if(changed)renderRoom({workspaceOnly:true,returnToEditor:true,roundChanged:!!round});
 return true;
}
function roomRound(r,number=r.current_round){return r.rounds.find(round=>round.number===number);}
function roomRoster(r){
 return [...r.humans.map(p=>({...p,role:'人类',label:p.name})),...r.ais.map(p=>({...p,role:'AI',label:p.name}))].sort((a,b)=>a.alias.localeCompare(b.alias));
}
function roomVerdictLocked(r){return !!r.verdict_locked||(r.judges||[]).some(j=>j.locked);}
function renderHumanRemoval(r,locked){
 const reason=r.status!=='open'?'比赛已结束，不能移除参赛者。':locked?'裁判已锁定判断，不能移除参赛者。':
  r.match_started&&r.humans.length+r.ais.length<=2?'开赛后须保留至少两名参赛者。':'';
 return '<h3>人类参赛者</h3>'+(r.humans.length?r.humans.map(h=>{
  const self=h.alias===r.mine;
  return `<div class="row member-management-row"><div><strong>${esc(h.alias)} · ${esc(h.name)}${self?' · 我':''}</strong><div class="tiny muted">${esc(h.uid)}</div></div>${self?'':`<button class="small danger" data-action="remove-human" data-id="${h.user_id}" ${reason?'disabled aria-describedby="roomRemovalReason"':''}>移出房间</button>`}</div>`;
 }).join(''):D('当前没有人类参赛者。'))+
  (reason?'<p class="hint" id="roomRemovalReason">'+esc(reason)+'</p>':'<p class="hint">移除后该账号本场无法重新加入；已有回答保留。</p>');
}
function renderSavedPackets(r){
 if(!r.can_manage||!r.packets.length)return '';
 return '<section class="section compact">'+(r.packets.length?`<details class="packet-panel interactive" data-packet-panel data-key="${r.id}:${r.match_number}" ${state.packetPanels[`${r.id}:${r.match_number}`]?'open':''}><summary><strong>单轮裁判包快照</strong><span class="pill">${r.packets.length} 份</span></summary><div class="packet-panel-body"><p class="hint">每份快照仅包含该轮裁判问题和参赛者答复，生成后内容固定；修订回复后请重新生成快照。</p>${r.packets.slice(0,6).map(p=>`<div class="row" style="margin-top:7px"><div class="label-line"><strong>仅第 ${p.through_round} 轮 · v${p.version}</strong><span class="pill ${p.sent_at?'ok':''}">${p.sent_at?'已确认发送':'待发送'}</span></div><div class="tiny muted">SHA256: ${esc(p.sha256.slice(0,16))}…</div><div class="buttonrow spaced"><button class="small" data-action="view-packet" data-id="${p.id}">查看 / 复制</button>${p.sent_at?'':`<button class="small" data-action="mark-sent" data-id="${p.id}">标记已发送</button>`}</div></div>`).join('')}</div></details>`:'')+'</section>';
}
function renderRoomAi(r){
 if(!r.can_manage||r.is_judge)return renderRevealedSeatPersonas(r);
 const round=roomRound(r),finished=r.status==='finished',locked=roomVerdictLocked(r);
 const submitted=new Set(round.submitted),ais=r.ais.length;
 const aiParticipantBox=`<section class="card compact"><div class="label-line"><h2>AI 参赛者</h2><span class="pill">${ais} 个席位</span></div>
 ${round.status==='collecting'&&!finished&&r.ais.some(a=>a.model_profile_id&&a.model_profile?.credential_status==='ok'&&!submitted.has(a.alias))?`<div class="divider"></div><button class="primary" data-action="generate-ai-answers">自动生成模型 AI 回复</button>`:''}
  ${round.status==='collecting'&&!finished&&r.ais.some(a=>(!a.model_profile_id||a.model_profile?.credential_status!=='ok')&&!submitted.has(a.alias))?`<div class="divider"></div><form data-form="ai-answer"><label class="field">录入 AI 原始回答</label><select name="alias" data-draft="ai-answer-alias">${r.ais.filter(a=>(!a.model_profile_id||a.model_profile?.credential_status!=='ok')&&!submitted.has(a.alias)).map(a=>`<option value="${a.alias}" ${selectedDraftOption('ai-answer-alias',a.alias,r.current_round)}>${a.alias} · ${esc(a.name)}</option>`).join('')}</select><label class="field">AI 回答（复制原文）</label><textarea name="answer" data-draft="ai-answer" maxlength="12000" required placeholder="请粘贴 AI 原样回答，不做修改…">
${myDraft('ai-answer', '', r.current_round)}</textarea><div class="form-actions"><button class="primary" type="submit">录入 AI 回答</button></div></form>`:''}
 ${(r.rounds[0].status==='draft'||r.roster_recovery)&&!finished&&(!r.personas_frozen||(r.roster_recovery&&r.match_started))?`<div class="divider"></div><label class="field">${r.roster_recovery?'补足本轮参赛者（至少 2 人）':'增加 AI 参赛位（最多总计 8 人）'}</label><form data-form="add-ai"><input type="text" name="name" maxlength="60" placeholder="AI 来源，如 GPT-6" required>${r.personas_frozen?'<p class="hint">比赛已经开始；账号删除导致人数不足时，只能补入使用默认人设的手动 AI 席位。</p>':'<label class="field">模型配置</label><select name="model_profile_id">'+modelProfileOptions(r)+'</select>'}<div class="form-actions"><button type="submit">＋ 添加 AI</button></div></form>${r.roster_recovery?'<p class="hint">账号退赛后人数不足，可补齐至 2 人再开启本轮；历史代号和回答保留。</p>':''}`:''}
 ${renderAIBindingControls(r)}
 ${!finished&&!locked&&['collecting','revealed'].includes(round.status)&&r.ais.some(a=>submitted.has(a.alias))?`<div class="divider"></div><form data-form="edit-ai-answer"><h3>修订 AI 参赛者回复</h3><p class="hint">仅能修改当前轮、下一轮开始之前的 AI 回复。已公开的修改将实时通知裁判，历史修订保留供审计；已锁定判决时不可修改。</p><label class="field">AI 参赛者</label><select name="alias" data-ai-edit-select data-draft="ai-edit-alias">${r.ais.filter(a=>submitted.has(a.alias)).map(a=>`<option value="${esc(a.alias)}" ${selectedDraftOption('ai-edit-alias',a.alias,r.current_round)}>${esc(a.alias)} · ${esc(a.name)}</option>`).join('')}</select><label class="field">修改后的回复</label><textarea name="text" data-ai-edit-text data-draft="ai-edit-text" maxlength="12000" required>
${myDraft('ai-edit-text',r.ai_edits?.[r.ais.find(a=>submitted.has(a.alias))?.alias]||'',r.current_round)}</textarea><div class="form-actions"><button type="submit">保存修订并同步</button></div></form>`:''}</section>`;
 return renderPersonaPreparationControl(r)+aiParticipantBox+judgeAdminPanel(r)+renderModelOperationPanel(r,{allowRetry:true})+renderRevealedSeatPersonas(r);
}
function renderRoomParticipants(r){
 const finished=r.status==='finished',locked=roomVerdictLocked(r);
 const aiRemovalReason=r.status!=='open'?'比赛已结束，不能移除 AI 参赛者。':locked?'裁判已锁定最终判断，不能移除 AI 参赛者。':
  (r.can_manage&&r.personas_frozen&&!r.match_started?'本场准备已冻结，请先取消准备并编辑。':
   (r.match_started&&r.humans.length+r.ais.length<=2?'移除后必须保留至少两名参赛者。':''));
 const aiRows=r.ais.length?'<ul>'+r.ais.map(a=>'<li class="row member-management-row"><span>'+esc(a.alias)+' · '+esc(a.name)+'</span>'+
  (r.can_manage?'<button class="small danger" data-action="remove-ai-player" data-alias="'+esc(a.alias)+'" '+(aiRemovalReason?'disabled aria-describedby="aiRemovalReason"':'')+'>移除 AI</button>':'')+'</li>').join('')+'</ul>':D('尚无 AI 参赛席。');
 return `<section class="section compact"><div class="label-line"><h2>参赛者</h2><span class="pill">${r.is_owner?'房主':'管理员'}</span></div>
 ${renderHumanRemoval(r,locked)}
 <div class="divider"></div><h3>AI 参赛者 · ${r.ais.length} 席</h3>
 ${aiRows}
 ${r.can_manage&&aiRemovalReason&&r.ais.length?'<p class="hint" id="aiRemovalReason">'+esc(aiRemovalReason)+'</p>':''}
 ${r.roster_recovery?D('人数不足，补齐至两名参赛者后才能继续；已有记录保留。'):''}
 ${!finished?roomPageButton('ai','前往 AI 席位') :''}
 ${!r.mine&&(!r.self_withdrawn||!r.match_started)&&(r.rounds[0].status==='draft'||r.roster_recovery)&&(!r.personas_frozen||r.roster_recovery)&&!finished?`<button class="small" data-action="admin-join">作为人类玩家加入</button>`:''}
 ${r.mine&&!finished?'<div class="divider"></div><button class="danger" data-action="withdraw">退赛（保留管理权限）</button>':''}
 </section>`;
}
function renderRoomPreparation(r){
 const n=r.current_round,round=roomRound(r),roster=roomRoster(r),locked=roomVerdictLocked(r);
 const preparationControls=`
 ${round.status==='draft'&&!round.questions?.length&&!(r.judges||[]).length?`<form id="manual-question-form" data-form="question"><label class="field">录入裁判的第 ${n} 轮问题</label><textarea name="question" data-draft="question" maxlength="6000" required placeholder="从裁判聊天窗口复制原文…">
${myDraft('question','',n)}</textarea><div class="form-actions"><button class="primary" type="submit">向所有玩家发布问题</button></div></form>`:''}
 ${round.status==='revealed'&&!locked?`<div class="buttonrow"><button class="primary" data-action="next-round">＋ 开启下一轮</button><button data-action="packet">生成匿名裁判包</button></div>`:''}
 ${!(r.judges||[]).length&&(locked||r.rounds.every(x=>x.status==='revealed'))?`<div class="divider"></div><h3>裁判最终判断</h3>${locked?`<p class="locked">🔒 结论已锁定，揭晓后所有玩家都能查看。</p>`: (r.rounds.every(x=>x.status==='revealed')?`<form data-form="verdict"><p class="hint">手动录入裁判的最终判断。锁定前不能修改身份判决；请勿提前公布真实身份。</p>${roster.map(p=>`<div class="label-line" style="margin:8px 0"><label for="pred-${p.alias}">参与者 ${p.alias}</label><select required style="max-width:120px" name="pred-${p.alias}" id="pred-${p.alias}"><option value="">选择</option><option value="Human">人类</option><option value="AI">AI</option></select></div>`).join('')}<label class="field">裁判主要依据（必填）</label><textarea name="evidence" data-draft="evidence" required maxlength="5000" placeholder="裁判的判断依据…">${myDraft('evidence','',n)}</textarea><label class="field">置信度（0–100）</label><input type="text" name="confidence" inputmode="numeric" pattern="[0-9]{1,3}" value="50" required><label class="field">最弱环节（可选）</label><textarea name="weakness" data-draft="weakness" maxlength="5000">${myDraft('weakness','',n)}</textarea><label class="field">如果判断错误可能错在哪（可选）</label><textarea name="possible_error" data-draft="possible_error" maxlength="5000">${myDraft('possible_error','',n)}</textarea><div class="form-actions"><button class="primary" type="submit">锁定裁判结论</button></div></form>`:``)}`:''}
 `.trim();
 const preparation=preparationControls?'<section class="section compact"><h2>问题与裁判流程</h2>'+preparationControls+'</section>':'';
 return renderReadinessPanel(r)+preparation+renderSavedPackets(r);
}
function renderRoomResults(r){
 return renderMultiResults(r,roomRoster(r))+renderMyPointsResult(r)+
  '<section class="section compact"><h2>赛后资料</h2><div class="buttonrow">'+
  '<button class="small" data-action="download-full-log">↓ 下载整场 Log (.md)</button>'+
  (hasRevealedPersonas(r)?roomPageButton('ai','查看本场 AI 席位人设'):'')+'</div></section>'+renderSavedPackets(r);
}
function renderRoomRound(r){
 const n=state.selectedRound,round=roomRound(r,n),roster=roomRoster(r),active=n===r.current_round,finished=r.status==='finished';
 const submitted=new Set(round.submitted);
 const activeAliases=new Set(roster.map(p=>p.alias));
 const removedAnswers=round.status==='revealed'?Object.entries(round.answers||{}).filter(([alias])=>!activeAliases.has(alias)).map(([alias,answer])=>`<div class="answer-card"><strong>${esc(alias)} · 已移除席位</strong><div class="tiny muted">${esc(shortDate(answer.submitted_at))}</div>${answer.edited_at?'<span class="pill">主持人已修订</span>':''}<div class="answer-content">${esc(answer.text||'（无回答）')}</div></div>`).join(''):'';
 const answerView=round.status==='revealed'?roster.map(p=>`<div class="answer-card"><strong>${esc(p.alias)} · ${esc(p.label)}</strong><span class="pill" style="margin-left:7px">${p.role}</span>${round.timed_out?.includes(p.alias)?'<span class="pill">超时未提交</span>':''}<div class="tiny muted">${esc(shortDate(round.answers[p.alias]?.submitted_at))}</div>${round.answers[p.alias]?.edited_at?'<span class="pill">主持人已修订</span>':''}<div class="answer-content">${esc(round.answers[p.alias]?.text||(round.timed_out?.includes(p.alias)?'（超时未提交）':'（无回答）'))}</div></div>`).join('')+removedAnswers:
   `<div class="notice">🔒 回答暂时隐藏。已提交 ${round.submitted.length} / ${roster.length}；全部参赛者（含 AI）提交后，服务器会自动向所有在线玩家公布。</div>${round.answers[r.mine]?.text?`<div class="answer-card"><strong>我已提交的回答</strong><div class="answer-content">${esc(round.answers[r.mine].text)}</div></div>`:''}`;
 const canAnswer=active&&!finished&&round.status==='collecting'&&r.mine&&!submitted.has(r.mine);
 return `<section class="section"><div class="label-line"><div><div class="overline">JUDGE / ROUND ${n}</div><h2 style="margin:5px 0 0">裁判问题</h2></div><span class="pill ${round.status==='revealed'?'ok':'warn'}">${round.status==='draft'?'等待发布':round.status==='collecting'?'正在收集回答':'本轮已揭晓'}</span></div><div class="question spaced">${esc(round.question||'管理员尚未开启本轮作答。')}</div>${renderRoundTimer(r,round,active)}${(round.status==='draft'||finished)&&round.questions?.length?`<div class="feed spaced">${round.questions.map(q=>`<div class="feed-item"><strong>${esc(q.judge)}</strong><div class="feed-text">${esc(q.text)}</div></div>`).join('')}</div>`:''}<div class="buttonrow spaced"><button class="small" data-action="download-log">↓ 下载本轮 Log (.md)</button>${finished?'<button class="small" data-action="download-full-log">↓ 下载整场 Log (.md)</button>':''}</div></section>
 <section class="section"><div class="label-line"><h2>参赛者回答</h2><span class="pill">${round.submitted.length}/${roster.length} 已提交</span></div>${answerView}
 ${canAnswer?`<form data-form="answer" class="spaced"><label class="field">我的本轮回答 · ${esc(r.mine)}</label><textarea name="answer" data-draft="answer" maxlength="12000" required placeholder="在这里回答裁判的问题。提交后不可修改，直到全员提交才统一公开。">
${myDraft('answer')}</textarea><div class="form-actions"><button class="primary" type="submit">提交本轮回答</button></div></form>`:''}
 ${!r.mine&&!finished&&r.can_manage?D('在「参赛者」选择以人类身份加入。'):''}</section>
${renderPublicChat(r)}
`;
}
function renderRoomAuxiliary(r){
 const rounds=r.rounds.map(x=>`<button class="small" data-action="round" data-id="${x.number}">第 ${x.number} 轮${x.status==='revealed'?' ✓':''}</button>`).join('');
 const anonymous=(r.aliases||[]).map(alias=>'<div class="roster-person"><span class="alias">'+esc(alias)+'</span><span>匿名参赛者</span></div>').join('');
 const open=!matchMedia('(max-width: 1150px)').matches||!!state.roomAuxiliaryOpen;
 return '<aside class="aside"><details class="room-auxiliary interactive" data-room-auxiliary '+(open?'open':'')+'><summary>名单与轮次</summary><div class="room-auxiliary-content">'+
  '<section class="section flat"><h2>'+(r.is_judge?'匿名参赛者':'参赛者身份')+'</h2>'+
  (r.is_judge?'<p class="hint">仅显示固定代号，隐藏所有账号、昵称和真实身份。即使比赛结束，此视图也不显示真实身份。</p>':'')+
  '<div class="roster">'+(r.is_judge?anonymous:makeRoster(r))+'</div></section>'+
  '<section class="section flat"><h2>比赛轮次</h2><div class="round-tags">'+rounds+'</div></section></div></details></aside>';
}
function renderRoomHeader(r){
 const finished=r.status==='finished';
 const counts=r.is_judge
  ?'<span class="pill">独立裁判 · '+esc(r.my_judge_label)+'</span><span class="pill">'+(r.aliases||[]).length+' 位匿名参赛者</span>'
  :'<span class="pill">'+r.humans.length+' 位人类 · '+r.ais.length+' 位 AI</span><span class="pill">'+
   (r.judges?.length?r.judges.length+' 位裁判（真人 / AI）':'外部裁判：'+esc(r.judge))+'</span>';
 return `<div class="pagehead"><div><div class="overline">${r.is_judge?'INDEPENDENT JUDGE / ROOM ':'ROOM '}${r.id}</div><h1>${esc(r.title)}</h1><div class="stat-row"><span class="pill ${finished?'ok':'warn'}">${finished?'比赛已结束':r.is_judge?'匿名盲测中':'比赛进行中'}</span>${counts}</div></div><div class="buttonrow"><button class="ghost" data-action="back">← ${r.is_judge?'返回大厅':'比赛大厅'}</button><button data-action="sync">↻ 刷新</button></div></div>`+
  finishedActions(r)+(r.is_judge?'':renderMatchCloseout(r));
}
function roomEditorKey(r,page,round){
 return r.id+':'+r.match_number+':'+page+':'+(['round','ai','prepare'].includes(page)?round:'');
}
function roomEditorFocus(element=document.activeElement){
 const workspace=element?.closest('#roomWorkspace');
 if(!workspace)return null;
 const form=element.closest('form'),field=element.name;
 let selector;
 if(element.id)selector='#'+CSS.escape(element.id);
 else if(element.matches('[data-community-question-search]'))selector='[data-community-question-search]';
 else if(element.matches('[data-community-question-category]'))selector='[data-community-question-category]';
 else if(form?.dataset.form==='seat-persona'&&field)selector='[data-persona-editor][data-key="'+CSS.escape(form.closest('details').dataset.key)+'"] [name="'+CSS.escape(field)+'"]';
 else if(element.dataset.draft)selector='[data-draft="'+CSS.escape(element.dataset.draft)+'"]';
 if(!selector)return null;
 const range=typeof element.selectionStart==='number'?[element.selectionStart,element.selectionEnd,element.selectionDirection]:null;
 return {key:workspace.dataset.editorKey,selector,range};
}
function storeRoomEditorFocus(element){
 const position=roomEditorFocus(element);
 if(position)state.roomEditorPositions[position.key]=position;
 return position;
}
function restoreRoomEditorFocus(workspace,position){
 if(!position||workspace.dataset.editorKey!==position.key)return;
 const view=workspace.dataset.roomPage;
 const restore=()=>{
  if(!workspace.isConnected||workspace.dataset.editorKey!==position.key||workspace.dataset.roomPage!==view)return;
  const next=workspace.querySelector(position.selector);
  if(!next||typeof next.focus!=='function'||next.disabled||next.closest('[hidden]')||!next.getClientRects().length)return;
  next.focus({preventScroll:true});
  if(position.range&&typeof next.setSelectionRange==='function')next.setSelectionRange(...position.range);
 };
 // The community observer mounts the settings controls and question bank.
 if(position.selector.startsWith('[data-community-')||position.selector==='#publicDescriptionEdit')queueMicrotask(restore);
 else restore();
}
function renderRoom({workspaceOnly=false,returnToEditor=false,roundChanged=false}={}){
 const r=state.room;if(!r)return;
 const editor=storeRoomEditorFocus(),resultFocused=document.activeElement?.id==='match-results-title';
 const activeNav=document.activeElement?.closest('.room-view-menu [data-view]')?.dataset.view;
 const menuFocused=document.activeElement?.matches('[data-action="room-menu"]');
 applyRoomRoute(r,{view:state.roomPage,round:state.selectedRound});writeRoomHash();
 if(r.status==='closed'){renderClosedRoom(r);return;}
 if(r.records_deleted){renderReadyRoom(r);return;}
 const pages=roomNavigation(r),page=pages.find(entry=>entry.id===state.roomPage);
 const shell=$('#roomShell');
 if(!workspaceOnly||shell?.dataset.roomIdentity!==r.id+':'+r.match_number){
  app.innerHTML='<div id="roomShell" data-room-ui="active" data-room-identity="'+r.id+':'+r.match_number+'">'+renderRoomHeader(r)+
   '<div class="room-layout room-page-layout '+(pages.length>1?'admin-room-layout':'participant-room-layout')+'">'+
   (pages.length>1?renderRoomNav(pages):'')+'<section id="roomWorkspace" class="stack" aria-label="房间工作区" tabindex="-1"></section>'+
   renderRoomAuxiliary(r)+'</div></div>';
  if(menuFocused)$('[data-action="room-menu"]')?.focus({preventScroll:true});
  else if(activeNav)app.querySelector('.room-view-menu [data-view="'+activeNav+'"]')?.focus({preventScroll:true});
 }
 const workspace=$('#roomWorkspace'),key=roomEditorKey(r,page.id,currentEditorRound());
 if(workspaceOnly&&roundChanged&&!r.is_judge){
  const roster=app.querySelector('.room-auxiliary-content .roster');
  roster.innerHTML=makeRoster(r);
 }
 $('#roomShell').dataset.roomPage=page.id;workspace.dataset.roomPage=page.id;workspace.dataset.editorKey=key;workspace.innerHTML=page.render(r);
 app.querySelectorAll('.room-view-menu [data-view]').forEach(button=>{
  const active=button.dataset.view===page.id;button.classList.toggle('active',active);
  if(active)button.setAttribute('aria-current','page');else button.removeAttribute('aria-current');
 });
 const currentLabel=$('[data-room-current]');if(currentLabel)currentLabel.textContent=page.label;
 app.querySelectorAll('[data-action="round"]').forEach(button=>{
  const active=Number(button.dataset.id)===state.selectedRound;
  button.classList.toggle('active',active);button.setAttribute('aria-pressed',String(active));
 });
 updateTypingBadges();updateRoundCountdown();
 if(workspaceOnly)window.turingDimensionUI?.refreshView({animate:true,workspace});
 window.refreshCommunityRoomUi?.();
 if(resultFocused)$('#match-results-title')?.focus({preventScroll:true});
 restoreRoomEditorFocus(workspace,returnToEditor?state.roomEditorPositions[key]:editor);
}
app.addEventListener('pointerdown',event=>{
 if(event.target.closest('[data-action="room-menu"],[data-action="room-view"],[data-action="round"],[data-action="personal-center"]')){
  storeRoomEditorFocus();
 }
},true);
app.addEventListener('keydown',event=>{if(event.key==='Tab')storeRoomEditorFocus();});
setInterval(updateRoundCountdown,1000);
async function downloadLog(){const id=state.roomId,n=state.selectedRound;const file=await api(`/api/rooms/${id}/rounds/${n}/log`,{raw:true});const href=URL.createObjectURL(file);const a=document.createElement('a');a.href=href;a.download=`room-${id}-round-${n}.md`;document.body.appendChild(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(href),1500)}
async function downloadFullLog(){const id=state.roomId;const file=await api(`/api/rooms/${id}/log`,{raw:true});const href=URL.createObjectURL(file);const a=document.createElement('a');a.href=href;a.download=`room-${id}-full-log.md`;document.body.appendChild(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(href),1500)}
app.addEventListener('click',e=>{
 const summary=e.target.closest('details[data-room-auxiliary] > summary');
 if(!summary)return;
 state.roomAuxiliaryUserToggled=true;
 state.roomAuxiliaryOpen=!summary.parentElement.open;
});
window.addEventListener('resize',()=>{
 const details=app.querySelector('details[data-room-auxiliary]');
 if(!details)return;
 const compact=matchMedia('(max-width: 1150px)').matches;
 details.open=compact?(state.roomAuxiliaryUserToggled?!!state.roomAuxiliaryOpen:false):true;
},{passive:true});
app.addEventListener('toggle',e=>{
 if(e.target.matches('details[data-packet-panel]'))state.packetPanels[e.target.dataset.key]=e.target.open;
 if(e.target.matches('details[data-persona-editor]'))state.personaEditorOpen[e.target.dataset.key]=e.target.open;
 if(e.target.matches('details[data-model-config]'))state.personalModelExpanded[Number(e.target.dataset.id)]=e.target.open;
 if(e.target.matches('details[data-model-operation-history]'))state.modelOperationHistoryPanels[e.target.dataset.key]=e.target.open;
},true);
app.addEventListener('input',e=>{
 const form=e.target.closest('form[data-form]');
 if(form){
  form.dataset.inputVersion=Number(form.dataset.inputVersion||0)+1;formError(form);
  if(form.dataset.form==='profile-name'||form.dataset.form==='change-password')state.profileDrafts[e.target.name]=e.target.value;
  if(form.dataset.form==='friend-search'){
   state.profileDrafts.friendUid=e.target.value;state.friendSearchResult=null;renderFriendSearchResult();
  }
  if(form.dataset.form.startsWith('personal-model-')){
   const key=personalModelDraftKey(form),draftNotice=form.querySelector('[data-model-edit-draft]');
   state.personalModelDrafts[key]=Object.fromEntries(new FormData(form));
   if(draftNotice)draftNotice.hidden=false;
   if(e.target.name==='base_url'){
    delete state.personalModelUrlErrors[key];setModelBaseUrlError(form);
   }
  }
 }
 const dmInput=e.target.closest('form[data-form="dm-send"] textarea[name="text"]');
 if(dmInput){state.dmDraft=dmInput.value;state.dmDrafts[state.dmUid]=dmInput.value;updateMessageLength(form);return;}
 if(rememberSeatPersonaDraft(e.target))return;
 const modelForm=e.target.closest('form[data-form="personal-model-edit"]');
 if(modelForm)invalidatePersonalModelTest(Number(modelForm.dataset.id));
 if(e.target.dataset?.chatDraft!==undefined){state.chatDraft=e.target.value;updateMessageLength(form);return;}
 if(e.target.dataset?.draft&&state.roomId){
  state.drafts[roomDraftKey(e.target.dataset.draft,currentEditorRound())]=e.target.value;
  if(e.target.dataset.draft==='answer')sendTyping(e.target.value.trim().length>0);
 }
});
app.addEventListener('change',e=>{
 const personaPreset=e.target.closest('form[data-form="seat-persona"] select[name="preset_id"]');
 if(personaPreset){
  const customPrompt=personaPreset.form.elements.namedItem('custom_system_prompt');
  const customField=personaPreset.form.querySelector('[data-custom-prompt-field]');
  const customSelected=personaPreset.value==='custom';
  if(customPrompt){if(!customSelected)customPrompt.value='';customPrompt.required=customSelected;}
  if(customField)customField.hidden=!customSelected;
  const description=personaPreset.selectedOptions[0]?.dataset.description||'';
  const descriptionField=personaPreset.form.querySelector('[data-preset-description]');
  if(descriptionField)descriptionField.textContent=description;
 }
 if(rememberSeatPersonaDraft(e.target))return;
 if(e.target.matches('[data-ai-edit-select]')){
  const area=app.querySelector('[data-ai-edit-text]');if(area){area.value=state.room?.ai_edits?.[e.target.value]||'';state.drafts[roomDraftKey('ai-edit-text',currentEditorRound())]=area.value;}
 }
});
$('#judgeNoticeClose').addEventListener('click',()=>$('#judgeNotice').close());
app.addEventListener('click',async e=>{const b=e.target.closest('[data-action]');if(!b)return;const action=b.dataset.action;let roomErrorGuard=null;
 const accountContext=capturePersonalCenterContext(),accountCurrent=()=>isCurrentPersonalModelAccountContext(accountContext);
 try{
  if(action==='focus-join-form'){const input=$('#joinRoomCode');input?.scrollIntoView({behavior:matchMedia('(prefers-reduced-motion: reduce)').matches?'auto':'smooth',block:'center'});input?.focus({preventScroll:true});}
  if(action==='show-create-form'){const details=$('#createRoomDetails');if(details){details.open=true;details.scrollIntoView({behavior:matchMedia('(prefers-reduced-motion: reduce)').matches?'auto':'smooth',block:'center'});details.querySelector('input[name="title"]')?.focus({preventScroll:true});}}
  if(action==='profile-menu')toggleProfileNavigation();
  if(action==='profile-section')setProfileSection(b.dataset.profileSection);
   if(action==='toggle-model-create'){
    state.personalModelCreateOpen=!state.personalModelCreateOpen;state.profileFocusTarget=state.personalModelCreateOpen?'model-create':'';renderProfileContent();
   }
   if(action==='toggle-friend-search'){
    state.friendSearchOpen=!state.friendSearchOpen;state.profileFocusTarget=state.friendSearchOpen?'friend-search':'';renderProfileContent();
   }
  if(action==='profile-logout')await logout();
  if(action==='toggle-account-recovery'){state.recoveryMode=true;state.tab='login';state.legacyLogin=false;renderAuth();}
  if(action==='back-to-login'){state.recoveryMode=false;state.tab='login';renderAuth();}
  if(action==='retry-account-recovery'){
   if(state.accountRecoveryOperation)return;
   state.accountRecoveryStatus=null;renderAccountRecoveryRegion();await loadAccountRecoveryStatus();
  }
  if(action==='recovery-copy'){
   if(state.accountRecoveryOperation)return;
   const field=$('#accountRecoverySaveText');if(!field)throw new Error('当前没有可复制的恢复凭证。');
   try{await navigator.clipboard.writeText(field.value);toast('恢复凭证已复制，请离线妥善保存。');}
   catch{field.focus();field.select();toast('复制失败，请手动选中下方完整凭证并复制。');}
  }
  if(action==='recovery-generate'||action==='recovery-revoke'){
   if(state.accountRecoveryOperation)return;
   const password=$('#accountRecoveryCurrentPassword')?.value||'';
   if(!password){toast('请先输入当前密码。');$('#accountRecoveryCurrentPassword')?.focus();return;}
   if(action==='recovery-generate'&&state.accountRecoveryStatus?.has_code&&!confirm('重新生成会立即使旧恢复码失效。继续？'))return;
   if(action==='recovery-revoke'&&!confirm('撤销后当前恢复码立即失效，且无法恢复。确定继续？'))return;
   const operation={
    id:++state.accountRecoveryOperationVersion,
    action,
    context:capturePersonalCenterContext(),
    viewVersion:state.accountRecoveryViewVersion
   };
   state.accountRecoveryOperation=operation;
   state.accountRecoveryRequestVersion++;
   renderAccountRecoveryRegion();
   let applied=false,staleResponse=false;
   try{
    const result=action==='recovery-generate'
     ?await api('/api/me/recovery',{method:'POST',body:{current_password:password}})
     :await api('/api/me/recovery',{method:'DELETE',body:{current_password:password}});
    const current=state.accountRecoveryOperation===operation&&
     isCurrentPersonalCenterContext(operation.context)&&
     state.profileSection==='basic'&&
     state.accountRecoveryViewVersion===operation.viewVersion;
    if(!current){staleResponse=true;return;}
    state.accountRecoveryStatus=action==='recovery-generate'
     ?{has_code:true,created_at:result.created_at}
     :{has_code:false,created_at:null};
    renderAccountRecoveryRegion();
    if(action==='recovery-generate'){showOneTimeRecoveryCode(result.recovery_code,state.me.user.uid);toast('恢复码已生成，请立即保存。');}
    else toast(result.revoked?'恢复码已撤销。':'当前没有有效恢复码。');
    applied=true;
   }catch(error){
    const current=state.accountRecoveryOperation===operation&&
     isCurrentPersonalCenterContext(operation.context)&&
     state.profileSection==='basic'&&
     state.accountRecoveryViewVersion===operation.viewVersion;
    if(current)toast(requestErrorMessage(error));
    else staleResponse=true;
   }finally{
    if(state.accountRecoveryOperation===operation){
     state.accountRecoveryOperation=null;
     if(applied){
      const region=$('#accountRecoveryRegion');
      region?.querySelector('[aria-busy]')?.setAttribute('aria-busy','false');
      const passwordField=$('#accountRecoveryCurrentPassword');
      if(passwordField)passwordField.disabled=false;
      const generateButton=region?.querySelector('[data-action="recovery-generate"]');
      if(generateButton){
       generateButton.disabled=false;
       generateButton.textContent=state.accountRecoveryStatus?.has_code?'重新生成恢复码':'生成恢复码';
      }
      const revokeButton=region?.querySelector('[data-action="recovery-revoke"]');
      if(revokeButton){revokeButton.disabled=false;revokeButton.textContent='撤销恢复码';}
     }
     if(staleResponse&&isCurrentPersonalModelAccountContext(operation.context))state.accountRecoveryStatus=null;
     if(!applied&&isCurrentPersonalModelAccountContext(operation.context)&&
        location.hash.startsWith('#profile')&&state.profileSection==='basic'){
      if(staleResponse)loadAccountRecoveryStatus();
      else renderAccountRecoveryRegion();
     }
    }
   }
   return;
  }
  if(action==='retry-profile-account')await refreshProfileAccount();
  if(action==='retry-profile-section')await retryProfileSection();

  if(action==='tab-login'||action==='tab-register'){state.recoveryMode=false;state.tab=action==='tab-login'?'login':'register';renderAuth()}
  if(action==='toggle-legacy-login'){state.legacyLogin=!state.legacyLogin;renderAuth()}
  if(action==='copy-uid'){if(!b.dataset.uid)throw new Error('UID 不可用');await navigator.clipboard.writeText(b.dataset.uid);toast('UID 已复制')}
  if(action==='dm-open'){setProfileSection('messages',{syncConversation:false});await openDm(b.dataset.uid);}
  if(action==='dm-close'){clearDmState();renderDmPanel();}
  if(action==='dm-older')await loadOlderDm(b.dataset.uid);
  if(action==='friend-accept'||action==='friend-reject'||action==='friend-withdraw'){
   const id=Number(b.dataset.id),suffix=action==='friend-accept'?'accept':action==='friend-reject'?'reject':'withdraw';
   await api('/api/friends/requests/'+id+'/'+suffix,{method:'POST'});if(accountCurrent())await refreshSocialUi({afterCurrent:true});if(accountCurrent())toast('好友申请状态已更新');
  }
  if(action==='social-block'||action==='social-unblock'){
   const uid=b.dataset.uid;if(!uid)throw new Error('账号 UID 不可用。');
   if(action==='social-block'&&!confirm('拉黑该账号？双方好友关系将解除，待处理好友申请和房间邀请会失效，双方不能再互发私信、申请或邀请。历史私信保留且可查看；同房比赛不受影响。'))return;
   await api('/api/me/blocks/'+encodeURIComponent(uid),{method:action==='social-block'?'POST':'DELETE'});
   if(!accountCurrent())return;
   if(state.friendSearchResult?.uid===uid)state.friendSearchResult.blocked_by_me=action==='social-block';
   if(state.dmUid===uid){state.dmBlockedByMe=action==='social-block';if(action==='social-block')state.dmCanSend=false;}
   await refreshSocialUi({afterCurrent:true});
   if(accountCurrent()&&state.dmUid===uid)await syncOpenDm({afterCurrent:true})?.catch(()=>{});
   if(accountCurrent())toast(action==='social-block'?'已拉黑该账号':'已解除拉黑；好友关系不会自动恢复');
  }
  if(action==='blocks-more')await loadBlocks({append:true});
  if(action==='friend-delete'){
   const uid=b.dataset.uid;if(confirm('删除好友关系？双方原有私信仍可查看。')){await api('/api/friends/'+encodeURIComponent(uid),{method:'DELETE',body:{confirm:true}});if(accountCurrent())await refreshSocialUi();}
  }
  if(action==='friend-note'){
   const uid=b.dataset.uid,current=state.social?.friends?.find(x=>x.uid===uid)?.note||'';const note=prompt('设置仅自己可见的好友备注（1～40 字）',current);
   if(note!==null){await api('/api/friends/'+encodeURIComponent(uid)+'/note',{method:'PUT',body:{note}});if(accountCurrent())await refreshSocialUi();}
  }
  if(action==='friend-reset-note'){
   await api('/api/friends/'+encodeURIComponent(b.dataset.uid)+'/note',{method:'PUT',body:{reset_default:true}});
   if(accountCurrent())await refreshSocialUi();if(accountCurrent())toast('已恢复为对方当前名字');
  }
  if(action==='points-ledger')await loadPointsLedger({reset:true});
  if(action==='points-ledger-more')await loadPointsLedger();
  if(action==='friend-add'){
   await api('/api/friends/requests',{method:'POST',body:{uid:b.dataset.uid}});
   if(!accountCurrent())return;
   if(state.friendSearchResult?.uid===b.dataset.uid){state.friendSearchResult.status='outgoing';state.friendSearchResult.socialEpoch=state.socialEpoch;renderFriendSearchResult();}
   await refreshSocialUi({afterCurrent:true});if(accountCurrent())toast('好友申请已发送');
  }
  if(action==='friend-from-room'){
   const uid=b.dataset.uid,result=await api('/api/users/search?uid='+encodeURIComponent(uid));
   if(result.status==='none'){await api('/api/friends/requests',{method:'POST',body:{uid}});await loadSocial();toast('好友申请已发送');}
   else if(result.status==='friend')toast('已经是好友');
   else if(result.status==='incoming')toast('对方已向你发送好友申请，请在个人中心处理');
   else toast('好友申请已经发送');
  }
  if(action==='personal-center')await openPersonalCenter();

  if(action==='personal-back')await returnFromPersonalCenter();
  if(action==='back')await leaveCurrentRoom();
  if(action==='closed-round-log'){state.selectedRound=Number(b.dataset.round);await downloadLog();}
  if(action==='toggle-password-reset'){const form=b.closest('[data-account-uid]').querySelector('form');form.classList.toggle('hide');if(!form.classList.contains('hide'))form.querySelector('input').focus();}
  if(action==='delete-account'){
   const uid=b.dataset.uid;
   if(confirm(`确定删除账号 ${uid}？该账号将立即退出登录且无法再使用，未完赛参与者将退赛；已有比赛历史署名保留。`)){
    const result=await api(`/api/admin/users/${uid}`,{method:'DELETE',body:{confirm:true}});
    if(!accountCurrent())return;
    if(result.signed_out)finishSignOut();
    else {await loadAccounts();if(isCurrentPersonalCenterContext(accountContext)&&state.profileSection==='users')renderProfileContent();}
    if(result.signed_out||accountCurrent())toast('账号已删除');
   }
  }
  if(action==='delete-room'){
   const id=Number(b.dataset.id),match=Number(b.dataset.match);
   if(confirm(`永久删除房间 ${id}？所有比赛记录、回答、快照和房间配置都会删除，无法恢复；房间内所有人将退出，进行中的比赛也会终止。用户账号不受影响。`)){
    await api(`/api/rooms/${id}`,{method:'DELETE',body:{match_number:match,confirm:true}});await loadLobby();toast('房间已删除');
   }
  }
  if(action==='delete-records'){
   const id=Number(b.dataset.id),match=Number(b.dataset.match);
   if(confirm(`永久删除房间 ${id} 第 ${match} 场所有人的比赛记录？问题、回答、判决、日志和裁判快照都会清空，无法恢复。房间本身保留。建议先下载 Log。`)){
    await api(`/api/rooms/${id}/records`,{method:'DELETE',body:{match_number:match,confirm:true}});
    if(state.roomId===id)await refreshRoom();else await loadLobby();
   }
  }
  if(action==='restart-match'){
   const r=state.room;
   if(confirm('再次开赛将清空上一场所有人的日志、回答、判决与快照，无法恢复。房间、邀请码和在场名单保留。确定开始新比赛？')){
    await api(`/api/rooms/${r.id}/restart`,{method:'POST',body:{match_number:r.match_number,confirm:true}});await refreshRoom();toast('已重新开赛，上一场记录已清空');
   }
  }
  if(action==='open')await openRoom(Number(b.dataset.id));
  if(action==='round'&&setRoomPage('round',{round:Number(b.dataset.id)})&&matchMedia('(max-width: 1150px)').matches){
   $('#roomWorkspace')?.scrollIntoView({block:'start'});
  }
  if(action==='room-menu'){
   state.roomMenuOpen=b.getAttribute('aria-expanded')==='false';
   b.setAttribute('aria-expanded',String(state.roomMenuOpen));
  }
  if(action==='room-view'){
   if(!setRoomPage(b.dataset.view))return;
   if(b.closest('.room-view-menu')&&matchMedia('(max-width: 900px)').matches){
    state.roomMenuOpen=false;
    const toggle=$('[data-action="room-menu"]');
    toggle?.setAttribute('aria-expanded','false');
    if(!$('#roomWorkspace').contains(document.activeElement))toggle?.focus({preventScroll:true});
   }
   const workspace=$('#roomWorkspace');
   if(!workspace.contains(document.activeElement)){
    if(!b.isConnected)workspace.focus({preventScroll:true});
    workspace.scrollIntoView({block:'nearest'});
   }
  }
  if(action==='match-results'){if(setRoomPage('results'))focusMatchResults();}
   if(action==='sync')await refreshRoom();
  if(action==='reset-persona-preparation'){
   if(confirm('取消本场准备并编辑人设？在途任务和已生成的 AI 裁判问题会作废；真人裁判已提交的问题保留。')){
    await api('/api/rooms/'+state.roomId+'/personas/reset-preparation',{method:'POST',body:{confirm:true}});await refreshRoom();toast('准备已取消，可以修改人设');
   }
  }
  if(action==='generate-ai-questions'){
   const context=captureRoomOperationContext();roomErrorGuard=()=>isCurrentRoomContext(context);if(!isCurrentRoomContext(context))return;
   b.disabled=true;b.textContent='模型正在出题…';
   const base=`/api/rooms/${context.roomId}`;
   const result=await idempotentApi(`room:${context.roomId}:match:${context.matchNumber}:round:${context.roundNumber}:judge_question`,
    base+'/ai-judges/questions/generate',{method:'POST',matchNumber:context.matchNumber,roundNumber:context.roundNumber});
   if(!isCurrentRoomContext(context))return;
   await refreshRoom(context);if(!isCurrentRoomContext(context))return;toast(aiQuestionFeedback(result));
  }
  if(action==='generate-ai-answers'){
   const context=captureRoomOperationContext();roomErrorGuard=()=>isCurrentRoomContext(context);if(!isCurrentRoomContext(context))return;
   b.disabled=true;b.textContent='模型正在回答…';
   const base=`/api/rooms/${context.roomId}`;
   const result=await idempotentApi(`room:${context.roomId}:match:${context.matchNumber}:round:${context.roundNumber}:ai_answer`,
    base+'/ai/answers/generate',{method:'POST',matchNumber:context.matchNumber,roundNumber:context.roundNumber});
   if(!isCurrentRoomContext(context))return;
   await refreshRoom(context);if(!isCurrentRoomContext(context))return;
   const detail=result.failed?.length?'；失败：'+result.failed.map(x=>x.alias+' '+x.error).join('；'):'';
   toast(`模型 AI 已提交 ${result.generated||0} 个回答${detail}`);
  }
  if(action==='generate-ai-verdicts'){
   const context=captureRoomOperationContext();roomErrorGuard=()=>isCurrentRoomContext(context,false);if(!isCurrentRoomContext(context,false))return;
   b.disabled=true;b.textContent='模型正在判断…';
   const base=`/api/rooms/${context.roomId}`;
   const result=await idempotentApi(`room:${context.roomId}:match:${context.matchNumber}:judge_verdict`,
    base+'/ai-judges/verdicts/generate',{method:'POST',matchNumber:context.matchNumber,roundNumber:context.roundNumber});
   if(!isCurrentRoomContext(context,false))return;
   await refreshRoom(context);if(!isCurrentRoomContext(context,false))return;
   const detail=result.failed?.length?'；失败：'+result.failed.map(x=>x.error).join('；'):'';
   toast(`AI 裁判已锁定 ${result.generated||0} 份最终判断${detail}`);
  }
  if(action==='focus-manual-question'){
   let form=app.querySelector('#manual-question-form');
   if(!form){setRoomPage('prepare');form=app.querySelector('#manual-question-form');}
   if(form){form.scrollIntoView({behavior:'smooth',block:'center'});form.querySelector('textarea')?.focus();}
  }
  if(action==='retry-model-operation'){
   if(state.roomPage!=='ai'||!state.room?.can_manage)return;
   const context=captureRoomOperationContext();roomErrorGuard=()=>isCurrentRoomContext(context,false);if(!isCurrentRoomContext(context,false))return;
   const taskId=Number(b.dataset.id),base=`/api/rooms/${context.roomId}`;b.disabled=true;b.textContent='正在重试…';
   const result=await idempotentApi(`room:${context.roomId}:match:${context.matchNumber}:retry:${taskId}`,
    base+'/model-operations/'+taskId+'/retry',{method:'POST',matchNumber:context.matchNumber});
   if(!isCurrentRoomContext(context,false))return;
   await refreshRoom(context);if(!isCurrentRoomContext(context,false))return;
   const summary=(result.results||[]).map(x=>(x.label||x.alias||('席位 '+(x.judge_id||'')))+'：'+(x.status==='generated'?'已完成':x.error||x.reason||x.status)).join('；');
   toast('已重试指定席位'+(summary?'；'+summary:''));
  }

  if(action==='model-operations-page'){
   const context=capturePersonalCenterContext();
   state.modelOperationOffset=Math.max(0,state.modelOperationOffset+(b.dataset.direction==='next'?20:-20));
   await loadModelOperationRecords();
   if(isCurrentPersonalCenterContext(context)&&state.profileSection==='operations')renderProfileContent();
  }
  if(action==='test-personal-model'){
   const id=Number(b.dataset.id);
   if(state.personalModelSavePending[String(id)])throw new Error('模型配置正在保存，请保存完成后再测试连接。');
   const request=beginPersonalModelTest(id);
   if(!request)throw new Error('模型配置已不存在，请刷新后重试。');
   b.disabled=true;b.textContent='测试中…';
   try{
    const result=await idempotentApi('profile:'+id+':connection_test','/api/me/models/'+id+'/test',{method:'POST'});
    if(!isCurrentPersonalModelTest(id,request))return;
    updateModelTestResult(id,{ok:true,model:result.model,latency_ms:result.latency_ms},request);
    toast('连接测试成功 · '+result.model+' · '+result.latency_ms+' ms');
   }catch(err){
    if(!isCurrentPersonalModelTest(id,request))return;
    updateModelTestResult(id,{ok:false,error:err.message},request);toast(err.message);
   }finally{
    if(isCurrentPersonalModelTest(id,request)){
     delete state.personalModelTestPending[String(id)];
     const currentButton=app.querySelector('[data-action="test-personal-model"][data-id="'+id+'"]');
     if(currentButton){currentButton.disabled=false;currentButton.textContent='测试连接';}
    }
    const pageContext={accountEpoch:request.epoch,pageEpoch:request.pageEpoch,
     uid:request.uid,csrf:request.csrf};
    if(isCurrentPersonalModelAccountContext(pageContext)){
     if(isCurrentPersonalCenterContext(pageContext)&&state.profileSection==='operations'){
      await loadModelOperationRecords();
      if(isCurrentPersonalCenterContext(pageContext)&&state.profileSection==='operations')renderProfileContent();
     }else if(state.profileLoads.operations?.status==='ready')delete state.profileLoads.operations;
    }
   }
   return;
  }
  if(action==='delete-personal-model'){
   const id=Number(b.dataset.id),draftKey='model:'+id,context=capturePersonalCenterContext();
   if(confirm('删除此个人模型配置？所有房间中引用它的 AI 席位会解除模型绑定并转为手动转录；席位、匿名代号和比赛历史都会保留。')){
    invalidatePersonalModelTest(id);delete state.personalModelExpanded[id];
    await api('/api/me/models/'+id,{method:'DELETE'});
    if(!isCurrentPersonalModelAccountContext(context))return;
    await loadPersonalModels();
    if(!isCurrentPersonalModelAccountContext(context))return;
    delete state.personalModelDrafts[draftKey];delete state.personalModelUrlErrors[draftKey];delete state.profileLoads.operations;
    if(!isCurrentPersonalCenterContext(context))return;
    if(state.profileSection==='models')renderProfileContent();
    if(state.profileSection==='operations')loadProfileSection();
    toast('个人模型配置已删除，关联席位已解除绑定');
   }
  }  if(action==='delete-model'){const id=Number(b.dataset.id);if(confirm('删除此模型配置？关联的 AI 参赛者和 AI 裁判将改为手动转录，比赛记录不会删除。')){await api(`/api/rooms/${state.roomId}/models/${id}`,{method:'DELETE'});await refreshRoom();toast('模型配置已删除')}}
  if(action==='download-log')await downloadLog();
  if(action==='download-full-log')await downloadFullLog();
  if(action==='copy-code'){await navigator.clipboard.writeText(state.room.invite_code);toast('邀请码已复制')}
  if(action==='remove-human'){
   const person=state.room.humans.find(h=>h.user_id===Number(b.dataset.id));
   if(person&&confirm(`确定将 ${person.alias} · ${person.name} 移出房间吗？历史回答会保留，但对方不能重新加入。`)){
    await api(`/api/rooms/${state.roomId}/members/${person.user_id}/remove`,{method:'POST'});await refreshRoom();toast('已移出参赛者');
   }
  }
  if(action==='remove-human-judge'){
   const judge=(state.room.judges||[]).find(j=>j.kind==='human'&&j.id===Number(b.dataset.id));
   if(judge&&confirm(`确定移除真人裁判「${judge.label}」吗？已提交的问题和记录会保留。`)){
    await api(`/api/rooms/${state.roomId}/judges/${judge.id}/remove`,{method:'POST'});await refreshRoom();toast('已移除真人裁判');
   }
  }
  if(action==='remove-ai-judge'){
   const judge=(state.room.judges||[]).find(j=>j.kind==='ai'&&j.id===Number(b.dataset.id));
   if(judge&&confirm(`确定移除 AI 裁判席「${judge.label}」吗？历史问题和记录会保留。`)){
    await api(`/api/rooms/${state.roomId}/ai-judges/${judge.id}/remove`,{method:'POST'});await refreshRoom();toast('已移除 AI 裁判席');
   }
  }
  if(action==='remove-ai-player'){
   const seat=state.room.ais.find(a=>a.alias===b.dataset.alias);
   if(seat&&confirm(`确定移除 AI 参赛席 ${seat.alias} · ${seat.name} 吗？历史回答会保留。`)){
    await api(`/api/rooms/${state.roomId}/ai/${encodeURIComponent(seat.alias)}/remove`,{method:'POST'});await refreshRoom();toast('已移除 AI 参赛席');
   }
  }
  if(action==='withdraw'){
   if(confirm('仅退出自己的参赛身份？房间将继续运行，管理权限保留。本场已开赛则不能重新参赛。')){
    await api('/api/rooms/'+state.roomId+'/withdraw',{method:'POST',body:{match_number:state.room.match_number,confirm:true}});
    await refreshRoom();toast('已退赛，仍可管理比赛');
   }
  }
  if(action==='admin-join'){await api('/api/join',{method:'POST',body:{code:state.room.invite_code}});await refreshRoom();toast('已作为玩家加入')}
  if(action==='next-round'){
   const context=captureRoomOperationContext();roomErrorGuard=()=>isCurrentRoomContext(context,false);
   if(!isCurrentRoomContext(context,false))throw new Error('房间状态已变化，请刷新后重试。');
   if(confirm('确定创建下一轮？服务器会在后台准备可用 AI 裁判问题，但不会自动开放作答。')){
    const result=await api(`/api/rooms/${context.roomId}/next`,{method:'POST',matchNumber:context.matchNumber,roundNumber:context.roundNumber});
    if(!isCurrentRoomContext(context,false))return;
    const refreshed=await refreshRoom(context);
    if(!isCurrentRoomContext(context,false))return;
    toast('第 '+result.number+' 轮已创建；服务端正在准备问题，准备完成后仍需单独开始答题。');
   }
  }
  if(action==='start-round'){
   const context=captureRoomOperationContext(),shouldGenerate=b.dataset.generateQuestions==='true';roomErrorGuard=()=>isCurrentRoomContext(context);
   if(!isCurrentRoomContext(context))throw new Error('房间状态已变化，请刷新后重试。');
   const readiness=state.room?.readiness;
   if(!readiness||!(readiness.can_start||readiness.can_generate_and_start)){
    const reasons=(readiness?.blockers||[]).filter(Boolean);throw new Error(reasons.join('；')||'本轮尚未满足开局条件，请刷新后重试。');
   }
   const prompt=shouldGenerate?'提交一次服务端开局任务？服务器会先生成可用 AI 裁判问题，再检查条件、开启作答并自动生成 AI 回答。':'提交一次服务端开局任务？服务器会按当前已提交问题检查条件、开启作答并自动生成 AI 回答。';
   if(confirm(prompt)){
    const originalText=b.textContent;b.disabled=true;b.textContent='已提交…';
    try{
     const result=await idempotentApi(`room:${context.roomId}:match:${context.matchNumber}:round:${context.roundNumber}:workflow_start`,
      `/api/rooms/${context.roomId}/round-workflows`,{
       method:'POST',matchNumber:context.matchNumber,roundNumber:context.roundNumber,
       body:{match_number:context.matchNumber,round_number:context.roundNumber,include_ai_questions:shouldGenerate,mode:'start'}
      });
     if(!isCurrentRoomContext(context))return;
     await refreshRoom(context);if(!isCurrentRoomContext(context))return;
     toast('服务端开局任务已提交：'+workflowStateText(result.workflow?.state));
    }finally{if(b.isConnected){b.disabled=false;b.textContent=originalText}}
   }
  }
  if(action==='finish-round-timeout'){
   if(confirm('答题期限已到。结束本轮后，未提交席位会标记为“超时未提交”，已有回答将统一公开；不会自动开启下一轮或结算积分。')){
    await api('/api/rooms/'+state.roomId+'/rounds/'+Number(b.dataset.round)+'/finish-timeout',{
     method:'POST',body:{match_number:state.room.match_number,confirm:true}
    });
    await refreshRoom();toast('本轮已结束，超时状态和已有回答已公开');
   }
  }
  if(action==='cancel-round-workflow'){
   if(confirm('确定取消本次服务端准备？已发出的第三方模型请求可能仍会产生费用，但迟到结果不会写入比赛。')){
    await api('/api/rooms/'+state.roomId+'/round-workflows/'+Number(b.dataset.id)+'/cancel',{
     method:'POST',body:{confirm:true}
    });
    await refreshRoom();toast('服务端工作流已取消');
   }
  }
  if(action==='resume-round-workflow'){
   const wf=state.room?.round_workflow;
   const unknown=!!wf?.requires_unknown_confirmation;
   const prompt=unknown?'存在结果未知的模型请求。请先核对比赛内容；确认再次请求可能产生费用后继续？':'恢复此服务端工作流？服务器会只补齐尚未完成的席位。';
   if(confirm(prompt)){
    await api('/api/rooms/'+state.roomId+'/round-workflows/'+Number(b.dataset.id)+'/resume',{
     method:'POST',body:{confirm_unknown_attempts:unknown}
    });
    await refreshRoom();toast('已请求恢复服务端工作流');
   }
  }
  if(action==='packet'){await api(`/api/rooms/${state.roomId}/packets`,{method:'POST'});await refreshRoom();toast('已生成匿名裁判包快照')}
  if(action==='view-packet'){const pack=await api(`/api/rooms/${state.roomId}/packets/${b.dataset.id}`);const win=window.open('','_blank');if(win){win.document.title='裁判匿名消息包';const pre=win.document.createElement('pre');pre.style.cssText='white-space:pre-wrap;overflow-wrap:anywhere;font:15px/1.7 sans-serif;padding:24px';pre.textContent=pack.content;win.document.body.appendChild(pre);}else{await navigator.clipboard.writeText(pack.content);toast('弹窗被阻止，已复制裁判包');}}
  if(action==='mark-sent'){if(confirm('确认已亲自发送此版本到裁判窗口？标记并不代表系统已自动发送。')){await api(`/api/rooms/${state.roomId}/packets/${b.dataset.id}/sent`,{method:'POST'});await refreshRoom();toast('已记录手动发送时间')}}
  if(action==='reveal'){
   const context=captureRoomOperationContext();
   roomErrorGuard=()=>isCurrentRoomContext(context,false)&&!location.hash.startsWith('#profile');
   if(!roomErrorGuard()||!state.room.can_manage)return;
   if(confirm('揭晓后将向参赛者公开身份、裁判判决和计分。确定结束比赛并揭晓？')){
    b.disabled=true;state.revealIntent=context;
    try{
     await api(`/api/rooms/${context.roomId}/reveal`,{method:'POST',matchNumber:context.matchNumber});
     if(!roomErrorGuard())return;
     await refreshRoom(context);if(roomErrorGuard())toast('已结束并揭晓比赛');
    }catch(err){if(state.revealIntent===context)state.revealIntent=null;throw err;}
    finally{b.disabled=false;}
   }
  }
 }catch(err){if(!accountCurrent()||(roomErrorGuard&&!roomErrorGuard()))return;toast(requestErrorMessage(err))}
});
app.addEventListener('submit',async e=>{const form=e.target.closest('form[data-form]');if(!form)return;e.preventDefault();const type=form.dataset.form;const data=Object.fromEntries(new FormData(form));const btn=form.querySelector('[type=submit]');if(btn?.disabled)return;form.dataset.submitting='true';if(btn)btn.disabled=true;
 const accountContext=capturePersonalCenterContext();
 const inputVersion=form.dataset.inputVersion, formCurrent=()=>form.isConnected&&inputVersion===form.dataset.inputVersion;
 const accountCurrent=()=>isCurrentPersonalModelAccountContext(accountContext);
 let roomErrorGuard=null;
 formError(form);
 try{
  if(type==='friend-search'){
   state.friendSearchResult=null;renderFriendSearchResult();
   const result=await api('/api/users/search?uid='+encodeURIComponent(data.uid.trim()));
   if(!accountCurrent()||!formCurrent())return;
   state.friendSearchResult={...result,socialEpoch:state.socialEpoch};renderFriendSearchResult();
   refreshSocialUi({afterCurrent:true}).catch(()=>{});
   return;
  }
  if(type==='dm-send'){
   const uid=form.dataset.uid,textValue=String(data.text||'');
   const validation=messageValidation(textValue);if(validation)throw new Error(validation);
   let pending=state.dmPendings[uid];
   if(!pending||pending.text!==textValue){
    pending={uid,text:textValue,client_message_id:newIdempotencyKey()};state.dmPendings[uid]=pending;
   }
   state.dmPending=pending;
   const sent=await api('/api/messages/'+encodeURIComponent(uid),{method:'POST',body:{text:pending.text,client_message_id:pending.client_message_id}});
   if(!accountCurrent())return;
   if(state.dmPendings[uid]===pending)delete state.dmPendings[uid];
   if(state.dmDrafts[uid]===pending.text)delete state.dmDrafts[uid];
   if(state.dmUid===uid){
    if(state.dmPending===pending)state.dmPending=null;
    if(state.dmDraft===pending.text){
     state.dmDraft='';
     const currentForm=$('#dmPanel form[data-form="dm-send"]');
     if(currentForm){currentForm.elements.text.value='';updateMessageLength(currentForm);}
    }
    if(sent.message){state.dmMessages=mergeMessages(state.dmMessages,[sent.message]);renderDmPanel();}
   }
   return;
  }
  if(type==='account-recovery-reset'){
   if(data.new_password!==data.confirm_password)throw new Error('两次输入的新密码不一致。');
   await api('/api/account-recovery/reset',{method:'POST',body:{
    uid:String(data.uid||'').trim(),recovery_code:String(data.recovery_code||''),
    new_password:data.new_password,confirm_password:data.confirm_password
   }});
   if(!formCurrent())return;
   state.recoveryMode=false;state.tab='login';state.legacyLogin=false;renderAuth();
   toast('密码已恢复，请使用新密码登录。');return;
  }
  if(type==='login'){
   const login=await api('/api/login',{method:'POST',body:data});
   try{
    const me=await readSession();
    if(!accountCurrent()||!form.isConnected)return;
    if(me.user.uid!==login.uid)throw new Error('登录会话已在其他标签页变更，请重试。');
    await enterSession(me);
    if(state.me?.user?.uid===login.uid&&state.me?.user?.csrf===me.user.csrf)toast('登录成功');
   }catch(error){if(accountCurrent()&&formCurrent())formError(form,requestErrorMessage(error));}
   return;
  }
  if(type==='register'){const result=await api('/api/register',{method:'POST',body:data});history.replaceState(null,'',location.pathname);await loadLobby();toast(`注册成功，你的 UID 是 ${result.uid}`);return}
  if(type==='join'){const result=await api('/api/join',{method:'POST',body:{code:data.code,role:data.role||'player'}});await openRoom(result.room_id);toast(result.role==='judge'?'已作为真人裁判加入':'已加入比赛');return}
  if(type==='room'){const result=await api('/api/rooms',{method:'POST',body:data});await openRoom(result.room_id);toast('房间创建成功，可以分享邀请码');return}
  if(type==='profile-name'){
   const result=await api('/api/me/profile',{method:'PUT',body:{display_name:data.display_name}});
   if(!accountCurrent()||result.user?.uid!==accountContext.uid)return;
   state.profileMeVersion++;state.me.user=result.user;
   if(state.profileDrafts.display_name===data.display_name)delete state.profileDrafts.display_name;
   updateProfileName();if(isCurrentPersonalCenterContext(accountContext))toast('名字已更新');return;
  }
  if(type==='change-password'){
   if(data.new_password!==data.confirm_password)throw new Error('两次输入的新密码不一致。');
   if(!confirm('修改密码后，当前账号的所有登录会话都会失效。确定继续？'))return;
   const result=await api('/api/me/password',{method:'POST',body:data});
   if(result.signed_out&&accountCurrent()){finishSignOut();toast(result.recovery_code_preserved?'密码已修改，请重新登录。原恢复码仍有效，如需更新可在账号设置中轮换。':'密码已修改，请重新登录。建议登录后生成并保存恢复码。');}return;
  }
  if(type==='model-operation-filters'){
    const context=capturePersonalCenterContext();
    state.modelOperationFilters={profile_id:data.profile_id||'',purpose:data.purpose||'',status:data.status||''};
    state.modelOperationOffset=0;await loadModelOperationRecords();
    if(isCurrentPersonalCenterContext(context)&&state.profileSection==='operations')renderProfileContent();return;
   }
   if(type==='round-timer'){
    const context=captureRoomOperationContext();roomErrorGuard=()=>isCurrentRoomContext(context,false);
    const raw=String(data.seconds||'').trim();
    const seconds=raw===''?null:Number(raw);
    if(seconds!==null&&(!Number.isSafeInteger(seconds)||seconds<30||seconds>3600))throw new Error('单轮限时必须为 30～3600 秒，或留空表示关闭。');
    await api('/api/rooms/'+state.roomId+'/round-timer',{method:'PUT',body:{seconds}});
    await refreshRoom();toast(seconds===null?'单轮限时已关闭':'单轮限时已设置为 '+seconds+' 秒');return;
   }
   if(type==='model-request-limit'){
    const context=captureRoomOperationContext();roomErrorGuard=()=>isCurrentRoomContext(context,false);
    const value=String(data.limit||'').trim()===''?null:Number(data.limit);
    if(value!==null&&(!Number.isSafeInteger(value)||value<1||value>1000000))throw new Error('请求上限必须为正整数，或留空表示不限。');
    await api('/api/rooms/'+state.roomId+'/model-request-limit',{method:'PUT',body:{limit:value}});
    await refreshRoom();toast(value===null?'本场模型请求上限已设为不限':'本场模型请求上限已更新为 '+value);return;
   }
   if(type==='personal-model-create'||type==='personal-model-edit'){
   const payload={name:data.name,base_url:data.base_url,model:data.model,api_key:data.api_key||'',temperature:Number(data.temperature),max_tokens:Number(data.max_tokens),timeout_seconds:Number(data.timeout_seconds)};
   const draftKey=personalModelDraftKey(form),profileId=Number(form.dataset.id||0);
   const context=capturePersonalCenterContext();
   if(type==='personal-model-edit'){
    invalidatePersonalModelTest(profileId);
    setPersonalModelSavePending(profileId,true);
   }
   try{
    if(type==='personal-model-create')await api('/api/me/models',{method:'POST',body:payload});
    else await api('/api/me/models/'+profileId,{method:'PUT',body:payload});
    if(!isCurrentPersonalModelAccountContext(context))return;
    if(type==='personal-model-create')state.personalModelCreateOpen=false;
    delete state.personalModelUrlErrors[draftKey];
    if(type==='personal-model-edit'){
     // Invalidate again after the server has committed the new credential. This
     // also kills any request that slipped into the save window.
     invalidatePersonalModelTest(profileId);
    }
    await loadPersonalModels();
    if(!isCurrentPersonalModelAccountContext(context))return;
    if(type==='personal-model-edit')setPersonalModelSavePending(profileId,false);
    const currentDraft=state.personalModelDrafts[draftKey];
    if(!currentDraft||Object.keys(data).every(key=>currentDraft[key]===data[key]))delete state.personalModelDrafts[draftKey];
    if(!isCurrentPersonalCenterContext(context))return;
    if(state.profileSection==='models')renderProfileContent();
    toast(type==='personal-model-create'?'个人模型配置已保存':'个人模型配置已更新');return;
   }catch(error){
    if(error.field!=='base_url')throw error;
    if(!isCurrentPersonalModelAccountContext(context))return;
    const draft=state.personalModelDrafts[draftKey];
    if(draft&&draft.base_url!==payload.base_url)return;
    const message=requestErrorMessage(error);
    state.personalModelUrlErrors[draftKey]=message;
    const currentForm=app.querySelector('form[data-form="'+type+'"]'+(profileId?'[data-id="'+profileId+'"]':''));
    if(currentForm?.elements.base_url.value===payload.base_url){
     setModelBaseUrlError(currentForm,message);
     if(currentForm===form&&formCurrent())currentForm.elements.base_url.focus();
    }
   }finally{
    if(type==='personal-model-edit'&&isCurrentPersonalModelAccountContext(context))setPersonalModelSavePending(profileId,false);
   }
  }
  if(type==='reset-password'){
   const uid=form.dataset.uid;
   if(confirm(`确定修改 ${uid} 的密码并使其所有登录会话失效？`)){
    const result=await api(`/api/admin/users/${uid}/password`,{method:'POST',body:{password:data.password,confirm:true}});
    if(!accountCurrent())return;
    if(result.signed_out)finishSignOut();
    else {await loadAccounts();if(isCurrentPersonalCenterContext(accountContext)&&state.profileSection==='users')renderProfileContent();}
    if(result.signed_out||accountCurrent())toast('密码已修改，原登录会话已失效');
   }
   return;
  }
  const id=state.roomId,roomContext=captureRoomOperationContext();
  roomErrorGuard=()=>isCurrentRoomContext(roomContext,type!=='chat');
  if(type==='chat'){
   const textValue=String(data.text||''),validation=messageValidation(textValue);
   if(validation)throw new Error(validation);
   const requestRoomId=id,requestMatch=roomContext.matchNumber,requestDraft=state.chatDraft;
   let pending=state.chatPending;
   if(!pending||pending.roomId!==id||pending.matchNumber!==requestMatch||pending.text!==textValue){
    pending={roomId:id,matchNumber:requestMatch,text:textValue,client_message_id:newIdempotencyKey()};state.chatPending=pending;
   }
   const sent=await api(`/api/rooms/${requestRoomId}/chat`,{method:'POST',body:{match_number:requestMatch,text:pending.text,client_message_id:pending.client_message_id}});
   if(!roomErrorGuard()||state.room?.status!=='open')return;
   if(state.chatPending===pending)state.chatPending=null;
   addChatMessage(sent.message);
   // If the input changed while the POST was in flight, leave the newer draft in place.
   if(state.chatDraft===requestDraft){
    state.chatDraft='';
    const currentForm=$('[data-form="chat"]');if(currentForm){currentForm.elements.text.value='';updateMessageLength(currentForm);}
   }
   toast('消息已发送');
   return;
  }
  if(type==='seat-persona'){
   const requestRoomId=id,requestMatch=state.room?.match_number,requestUid=state.me?.user?.uid,
    requestCsrf=state.me?.user?.csrf,requestEpoch=state.personalModelEpoch;
   const seatType=form.dataset.seatType,seatKey=form.dataset.seatKey;
   const draftKey=personaDraftKey(seatType,seatKey,requestRoomId,requestMatch);
   const submittedDraft={...data};
   const payload={preset_id:data.preset_id,custom_system_prompt:data.custom_system_prompt||'',output_length:data.output_length,history_rounds:Number(data.history_rounds)};
   if(!Number.isSafeInteger(payload.history_rounds)||payload.history_rounds<0||payload.history_rounds>100)throw new Error('历史上下文轮数必须为 0～100 的整数');
   if(seatType==='participant')await api('/api/rooms/'+requestRoomId+'/ai/'+encodeURIComponent(seatKey)+'/persona',{method:'PUT',body:payload});
   else await api('/api/rooms/'+requestRoomId+'/ai-judges/'+Number(seatKey)+'/persona',{method:'PUT',body:payload});
   if(state.roomId!==requestRoomId||state.room?.match_number!==requestMatch||
      state.me?.user?.uid!==requestUid||state.me?.user?.csrf!==requestCsrf||
      state.personalModelEpoch!==requestEpoch)return;
   const latestDraft=state.personaDrafts[draftKey];
   if(!latestDraft||Object.keys(submittedDraft).every(k=>String(latestDraft[k]??'')===String(submittedDraft[k]??'')))delete state.personaDrafts[draftKey];
   await refreshRoom();
   if(state.roomId!==requestRoomId||state.room?.match_number!==requestMatch||
      state.me?.user?.uid!==requestUid||state.personalModelEpoch!==requestEpoch)return;
   toast('席位人设已保存');return;
  }
  if(type==='bind-ai-player-model'||type==='bind-ai-judge-model'){
   const keep=data.model_profile_id==='__unchanged__';
   const payload=keep?{keep_existing:true}:{model_profile_id:data.model_profile_id?Number(data.model_profile_id):null};
   if(type==='bind-ai-player-model')await api(`/api/rooms/${id}/ai/${encodeURIComponent(form.dataset.alias)}/model`,{method:'PUT',body:payload});
   else await api(`/api/rooms/${id}/ai-judges/${Number(form.dataset.id)}/model`,{method:'PUT',body:payload});
   await refreshRoom();toast(keep?'保持原模型绑定':'模型绑定已更新');return;
  }
  if(type==='add-ai'){const profileId=data.model_profile_id?Number(data.model_profile_id):null;await api(`/api/rooms/${id}/ai`,{method:'POST',body:{name:data.name,model_profile_id:profileId}});await refreshRoom();toast('AI 参赛位已创建')}
  if(type==='add-ai-judge'){const profileId=data.model_profile_id?Number(data.model_profile_id):null;await api(`/api/rooms/${id}/ai-judges`,{method:'POST',body:{name:data.name,model_profile_id:profileId}});await refreshRoom();toast(profileId?'已添加模型 AI 裁判':'已添加手动 AI 裁判')}
  if(type==='ai-judge-question'){
   const {matchNumber,roundNumber}=roomContext,key=`${id}:${matchNumber}:${roundNumber}:ai-judge-question`;
   await api(`/api/rooms/${id}/ai-judges/${Number(data.judge_id)}/questions`,{method:'POST',body:{text:data.text},matchNumber,roundNumber});
   if(!isCurrentRoomContext(roomContext,false))return;
   if(state.drafts[key]===data.text)delete state.drafts[key];
   await refreshRoom(roomContext);if(isCurrentRoomContext(roomContext,false))toast('AI 裁判问题已实时同步');
   return;
  }
  if(type==='ai-judge-verdict'){const predictions={};for(const p of [...state.room.humans,...state.room.ais])predictions[p.alias]=data[`pred-${p.alias}`];if(!Object.values(predictions).every(Boolean))throw new Error('请填写所有匿名参赛者的判断');if(confirm('确认已从对应 AI 裁判获取判决？锁定后不可修改。')){await api(`/api/rooms/${id}/ai-judges/${Number(data.judge_id)}/verdict`,{method:'POST',body:{predictions,evidence:data.evidence,confidence:Number(data.confidence),weakness:data.weakness||'',possible_error:data.possible_error||''}});await refreshRoom();toast('AI 裁判独立判断已锁定')}}
  
  if(type==='judge-question'){
   const {matchNumber,roundNumber}=roomContext,key=`${id}:${matchNumber}:${roundNumber}:judge-question`;
   await api(`/api/rooms/${id}/judge-questions`,{method:'POST',body:{text:data.text},matchNumber,roundNumber});
   if(!isCurrentRoomContext(roomContext,false))return;
   if(state.drafts[key]===data.text)delete state.drafts[key];
   await refreshRoom(roomContext);if(isCurrentRoomContext(roomContext,false))toast('裁判问题已发送，等待主持人统一开始作答');
   return;
  }
  if(type==='judge-verdict'){
   const predictions={};for(const alias of state.room.aliases)predictions[alias]=data[`pred-${alias}`];
   if(!Object.values(predictions).every(Boolean))throw new Error('请给全部参赛者做出判断');
   if(confirm('锁定后不能修改，其他裁判不会看到你的判断内容。确定提交？')){await api(`/api/rooms/${id}/judge-verdict`,{method:'POST',body:{predictions,evidence:data.evidence,confidence:Number(data.confidence),weakness:data.weakness||'',possible_error:data.possible_error||''}});await refreshRoom();toast('已独立锁定裁判判断')}
  }
  if(type==='question'){
   const {matchNumber,roundNumber}=roomContext,key=`${id}:${matchNumber}:${roundNumber}:question`;
   await api(`/api/rooms/${id}/question`,{method:'POST',body:{text:data.question},matchNumber,roundNumber});
   if(!isCurrentRoomContext(roomContext,false))return;
   if(state.drafts[key]===data.question)delete state.drafts[key];
   await refreshRoom(roomContext);if(isCurrentRoomContext(roomContext,false))toast('裁判问题已同步给所有玩家');
   return;
  }
  if(type==='answer'){
   const {matchNumber,roundNumber}=roomContext,key=`${id}:${matchNumber}:${roundNumber}:answer`;
   await api(`/api/rooms/${id}/answers`,{method:'POST',body:{text:data.answer},matchNumber,roundNumber});
   if(!isCurrentRoomContext(roomContext,false))return;
   if(state.drafts[key]===data.answer)delete state.drafts[key];
   await refreshRoom(roomContext);if(isCurrentRoomContext(roomContext,false))toast('回答已提交，等待其他玩家');
   return;
  }
  if(type==='edit-ai-answer'){
   if(confirm('确定保存 AI 回复修订吗？如果答案已公开，裁判会收到更新。')){
    await api(`/api/rooms/${id}/ai/${data.alias}/answer`,{method:'PUT',body:{text:data.text}});
    await refreshRoom();toast('AI 回复已修订，旧版本保留在服务器审计记录中');
   }
  }
  if(type==='ai-answer'){
   const {matchNumber,roundNumber}=roomContext,key=`${id}:${matchNumber}:${roundNumber}:ai-answer`;
   await api(`/api/rooms/${id}/ai/${data.alias}/answer`,{method:'POST',body:{text:data.answer},matchNumber,roundNumber});
   if(!isCurrentRoomContext(roomContext,false))return;
   if(state.drafts[key]===data.answer)delete state.drafts[key];
   await refreshRoom(roomContext);if(isCurrentRoomContext(roomContext,false))toast('AI 回答已录入');
   return;
  }
  if(type==='verdict'){
   const predictions={};for(const p of [...state.room.humans,...state.room.ais])predictions[p.alias]=data[`pred-${p.alias}`];
   if(!Object.values(predictions).every(Boolean))throw new Error('请填写全部参赛者的身份判断');
   if(!/^\d{1,3}$/.test(data.confidence)||Number(data.confidence)>100)throw new Error('置信度必须为 0–100');
   if(confirm('确定锁定裁判结论？一旦锁定就不能修改！')){await api(`/api/rooms/${id}/verdict`,{method:'POST',body:{predictions,evidence:data.evidence,confidence:Number(data.confidence),weakness:data.weakness,possible_error:data.possible_error}});await refreshRoom();toast('裁判结论已锁定')}}
 }catch(err){
  if(!accountCurrent()||(roomErrorGuard&&!roomErrorGuard()))return;
  if(type==='login'||type==='register'||type==='friend-search'){
   if(!formCurrent())return;
   const message=type==='login'&&[401,422].includes(err.status)?'账号或密码错误。':
    type==='friend-search'&&err.status===409?'不能添加自己为好友。':
    type==='friend-search'&&err.status===404?'未找到该用户。':requestErrorMessage(err);
   formError(form,message);
  }else if(formCurrent()){formError(form,requestErrorMessage(err));}
  else if(!form.isConnected&&roomErrorGuard&&!location.hash.startsWith('#profile')){toast(requestErrorMessage(err));}
 }finally{delete form.dataset.submitting;if(btn)btn.disabled=type==='profile-name'&&!!state.me?.user?.name_change_locked}
});
// 页面在后台休眠、网络断线或切回标签页时，重新核对轮次完成状态。
let activationRefresh;
function refreshOnActivation(){
 if(document.hidden||!state.me)return;
 const context=capturePersonalCenterContext();
 clearTimeout(activationRefresh);activationRefresh=setTimeout(async()=>{
  if(!isCurrentPersonalModelAccountContext(context)||document.hidden)return;
  try{if(!await confirmAccountSession())return;}catch{return;}
  if(!isCurrentPersonalModelAccountContext(context)||document.hidden)return;
  if(state.roomId&&!location.hash.startsWith('#profile'))refreshRoom();
  refreshSocialUi().catch(()=>{});syncOpenDm()?.catch(()=>{});
 },100);
}
document.addEventListener('visibilitychange',refreshOnActivation);
window.addEventListener('focus',refreshOnActivation);
window.addEventListener('hashchange',async event=>{
 if(!state.me)return;
 if(location.hash.startsWith('#profile')){openPersonalCenter({fromHash:true});return;}
 const route=roomRouteFromHash();
 if(route){await openRoom(route.roomId,route);return;}
 if(state.roomId||state.personalReturn?.roomId){
  const oldHash=new URL(event.oldURL).hash;
  try{if(!await leaveCurrentRoom())history.replaceState(null,'',oldHash);}
  catch(err){history.replaceState(null,'',oldHash);toast(err.message);}
 }
});
setInterval(()=>{if(state.roomId && state.me && (!state.ws||state.ws.readyState!==WebSocket.OPEN))refreshRoom()},15000);
init();


