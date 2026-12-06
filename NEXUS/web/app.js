const $=id=>document.getElementById(id);
const toast=(s)=>{const t=$('toast');t.textContent=s;t.classList.add('show');clearTimeout(window.toastTimer);window.toastTimer=setTimeout(()=>t.classList.remove('show'),3000)};
const statsPrevious=new Map();
const state={ws:null,id:null,room:null,name:null,peers:new Map(),pcs:new Map(),mic:null,screen:null,micOn:false,sharing:false,joined:false};
let ice={iceServers:[{urls:["stun:stun.l.google.com:19302"]}]};
let authToken=localStorage.getItem('nexus_token')||null;
let authUser=null;
function apiBase(){const raw=$('serverUrl').value.trim();return raw.replace(/^wss:/,'https:').replace(/^ws:/,'http:').replace(/\/ws\/?$/,'').replace(/\/$/,'')}
async function authRequest(path){const username=$('authUser').value.trim(),password=$('authPass').value;const res=await fetch(apiBase()+path,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({username,password})});const data=await res.json();if(!res.ok)throw new Error(data.error||'Ошибка авторизации');authToken=data.token;authUser=data.user;localStorage.setItem('nexus_token',authToken);$('userName').value=authUser.username;$('myName').textContent=authUser.username;$('accountLabel').textContent=authUser.username;$('authState').textContent='Авторизован';$('authState').style.color='#55d99a';toast('Вход выполнен: '+authUser.username)}
async function loadIce(){const res=await fetch(apiBase()+'/api/ice');if(!res.ok)throw new Error('Не удалось получить ICE-конфигурацию');ice=await res.json()}
function setStatus(s,good=false){$('connectionState').textContent=s;$('connectionState').style.color=good?'#55d99a':'#858594'}
function send(obj){if(state.ws?.readyState===WebSocket.OPEN)state.ws.send(JSON.stringify(obj))}
function escapeText(s){return String(s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]))}
function addSystem(text){const d=document.createElement('div');d.className='system-note';d.textContent=text;$('messages').append(d);$('messages').scrollTop=$('messages').scrollHeight}
function addChat(name,text,mine=false){const d=document.createElement('div');d.className='chat-message';const av=document.createElement('div');av.className='avatar';av.textContent=(name||'?').slice(0,1).toUpperCase();const body=document.createElement('div');const who=document.createElement('div');who.className='who';who.textContent=(mine?'Вы · ':'')+name;const p=document.createElement('p');p.textContent=text;body.append(who,p);d.append(av,body);$('messages').append(d);$('messages').scrollTop=$('messages').scrollHeight}
function renderMembers(){const list=$('memberList');list.innerHTML='';const all=[{id:state.id,name:state.name,mine:true},...state.peers.values()];$('memberCount').textContent=`${all.length} / 8`;if(!all.length){list.innerHTML='<div class="empty">Участники появятся здесь</div>';return}for(const p of all){const el=document.createElement('div');el.className='member';const av=document.createElement('div');av.className='avatar';av.textContent=(p.name||'?').slice(0,1).toUpperCase();const info=document.createElement('div');const b=document.createElement('b');b.textContent=p.name+(p.mine?' (вы)':'');const sm=document.createElement('small');sm.textContent=(p.mic?'Микрофон включён':'Без микрофона')+(p.sharing?' · Демонстрирует экран':'');info.append(b,sm);el.append(av,info);list.append(el)}}
function tile(id,name,local=false){let el=document.getElementById('tile-'+id);if(el)return el;el=document.createElement('div');el.className='video-tile';el.id='tile-'+id;const video=document.createElement('video');video.autoplay=true;video.playsInline=true;video.muted=local;video.id='video-'+id;const label=document.createElement('div');label.className='video-label';label.textContent=name;el.append(video,label);$('streamGrid').querySelector('.empty-stage')?.remove();$('streamGrid').append(el);return el}
function removeTile(id){document.getElementById('tile-'+id)?.remove();if(!$('streamGrid').children.length){const d=document.createElement('div');d.className='empty-stage';d.innerHTML='<div class="n-mark">N</div><b>Ожидание трансляции</b><span>Запусти демонстрацию экрана, чтобы поделиться изображением</span>';$('streamGrid').append(d)}}
function addLocalTracks(pc){const audio=pc.addTransceiver('audio',{direction:'sendrecv'});const video=pc.addTransceiver('video',{direction:'sendrecv'});return {audio,video}}
async function makePeer(id,name,initiator){if(state.pcs.has(id))return state.pcs.get(id);const pc=new RTCPeerConnection(ice);const senders=addLocalTracks(pc);const rec={pc,senders,name};state.pcs.set(id,rec);
 pc.onicecandidate=e=>{if(e.candidate)send({type:'signal',to:id,data:{candidate:e.candidate}})};
 pc.ontrack=e=>{const el=tile(id,name);const v=el.querySelector('video');if(e.streams[0])v.srcObject=e.streams[0];else{let s=v.srcObject;if(!s){s=new MediaStream();v.srcObject=s}s.addTrack(e.track)}};
 pc.onconnectionstatechange=()=>{if(['failed','closed','disconnected'].includes(pc.connectionState)){if(pc.connectionState!=='disconnected')dropPeer(id)}};
 if(state.mic)await sendTrack(rec,'audio',state.mic.getAudioTracks()[0]||null);
 if(state.screen)await sendTrack(rec,'video',state.screen.getVideoTracks()[0]||null);
 if(initiator){try{const offer=await pc.createOffer();await pc.setLocalDescription(offer);send({type:'signal',to:id,data:{description:pc.localDescription}})}catch(e){toast('Не удалось создать P2P-предложение: '+e.message)}}
 return rec}
async function sendTrack(rec,kind,track){const trans=rec.senders[kind];try{await trans.sender.replaceTrack(track||null)}catch(e){console.warn('replaceTrack',e)}}
async function updateTracks(){for(const rec of state.pcs.values()){await sendTrack(rec,'audio',state.mic?.getAudioTracks()[0]||null);await sendTrack(rec,'video',state.screen?.getVideoTracks()[0]||null)}}
async function handleSignal(from,data){let p=state.peers.get(from);if(!p)return;const rec=await makePeer(from,p.name,false);const pc=rec.pc;
 try{if(data.description){await pc.setRemoteDescription(data.description);if(data.description.type==='offer'){const answer=await pc.createAnswer();await pc.setLocalDescription(answer);send({type:'signal',to:from,data:{description:pc.localDescription}})}}else if(data.candidate){await pc.addIceCandidate(data.candidate)}}catch(e){console.error(e);toast('Ошибка WebRTC-сигнала: '+e.message)}}
function dropPeer(id){const rec=state.pcs.get(id);if(rec){rec.pc.close();state.pcs.delete(id)}state.peers.delete(id);removeTile(id);renderMembers()}
async function updateDiagnostics(){
  const heap=performance.memory?.usedJSHeapSize;
  $('diagMemory').textContent=heap?`${(heap/1048576).toFixed(1)} MB JS`:'недоступно';
  if(!state.pcs.size){$('diagState').textContent='нет P2P';$('diagRtt').textContent='—';$('diagBitrate').textContent='—';return}
  let bestRtt=null,totalBps=0,hasStats=false;
  for(const [id,rec] of state.pcs){
    try{
      const reports=await rec.pc.getStats();
      for(const r of reports.values()){
        if(r.type==='candidate-pair'&&r.state==='succeeded'&&r.nominated&&typeof r.currentRoundTripTime==='number')bestRtt=bestRtt===null?r.currentRoundTripTime:Math.min(bestRtt,r.currentRoundTripTime);
        if((r.type==='outbound-rtp'||r.type==='inbound-rtp')&&r.kind==='video'&&!r.isRemote&&typeof r.bytesSent==='number'){
          const old=statsPrevious.get(id+':'+r.id);if(old){const dt=(r.timestamp-old.t)/1000;if(dt>0)totalBps+=Math.max(0,(r.bytesSent-old.bytes)*8/dt)}
          statsPrevious.set(id+':'+r.id,{t:r.timestamp,bytes:r.bytesSent});hasStats=true;
        }
      }
    }catch{}
  }
  $('diagState').textContent='соединение активно';
  $('diagRtt').textContent=bestRtt===null?'сбор…':`${Math.round(bestRtt*1000)} ms`;
  $('diagBitrate').textContent=hasStats?`${(totalBps/1000000).toFixed(2)} Mbps`:'сбор…';
}
setInterval(updateDiagnostics,2500);
async function join(){if(state.joined)return;const url=$('serverUrl').value.trim(),room=$('roomName').value.trim(),name=$('userName').value.trim()||'Guest';if(!url||!room)return toast('Укажи сервер и комнату');try{setStatus('Подключение…');if(!authToken)throw new Error('Сначала войди или создай аккаунт');await loadIce();const ws=new WebSocket(url.replace(/\/$/,'')+'/ws?token='+encodeURIComponent(authToken));state.ws=ws;ws.onopen=()=>ws.send(JSON.stringify({type:'join',room,name}));ws.onmessage=async e=>{let m;try{m=JSON.parse(e.data)}catch{return}
 if(m.type==='joined'){state.id=m.id;state.room=m.room;state.name=name;state.joined=true;for(const h of (m.history||[]))addChat(h.name,h.text,false);for(const p of m.peers)state.peers.set(p.id,{...p});$('connectBtn').textContent='Подключено';$('connectBtn').disabled=true;$('serverUrl').disabled=$('roomName').disabled=$('userName').disabled=true;$('micBtn').disabled=$('shareBtn').disabled=$('leaveBtn').disabled=false;$('roomTitle').textContent='Комната: '+room;$('roomSubtitle').textContent='P2P · '+name; $('myName').textContent=name;setStatus('Подключено',true);$('networkLabel').textContent='Signaling online';renderMembers();addSystem('Вы подключились к комнате '+room);for(const p of m.peers){await makePeer(p.id,p.name,state.id<p.id)}}
 else if(m.type==='peer-joined'){state.peers.set(m.id,{id:m.id,name:m.name});renderMembers();addSystem(m.name+' подключился');await makePeer(m.id,m.name,state.id<m.id)}
 else if(m.type==='peer-left'){dropPeer(m.id);addSystem('Участник отключился')}
 else if(m.type==='signal'){await handleSignal(m.from,m.data)}
 else if(m.type==='chat'){addChat(m.name,m.text,m.id===state.id)}
 else if(m.type==='system'){addSystem(m.text)}
 else if(m.type==='state'){const p=state.peers.get(m.id);if(p){p.mic=m.mic;p.sharing=m.sharing;renderMembers()}}
 else if(m.type==='error'){toast(m.message);setStatus(m.message)}
 };
 ws.onerror=()=>{setStatus('Ошибка WebSocket');toast('Не удалось подключиться к signaling-серверу')};
 ws.onclose=()=>{if(state.joined)reset(false);setStatus('Соединение закрыто')};
 }catch(e){setStatus('Ошибка');toast(e.message)}}
async function toggleMic(){if(!state.joined)return;try{if(!state.mic){state.mic=await navigator.mediaDevices.getUserMedia({audio:{echoCancellation:true,noiseSuppression:true,autoGainControl:true},video:false});state.micOn=true}else{state.mic.getTracks().forEach(t=>t.stop());state.mic=null;state.micOn=false}await updateTracks();$('micBtn').classList.toggle('active',state.micOn);$('micBtn').textContent=state.micOn?'🎙':'🎙';send({type:'state',mic:state.micOn,sharing:state.sharing});renderMembers();toast(state.micOn?'Микрофон включён':'Микрофон выключен')}catch(e){toast('Нет доступа к микрофону: '+e.message)}}
async function toggleShare(){if(!state.joined)return;try{if(state.screen){state.screen.getTracks().forEach(t=>t.stop());state.screen=null;state.sharing=false;$('shareBtn').classList.remove('active');$('streamState').textContent='Трансляция выключена';await updateTracks();send({type:'state',mic:state.micOn,sharing:false});return}
 const h=Number($('quality').value),fps=60;state.screen=await navigator.mediaDevices.getDisplayMedia({video:{frameRate:{ideal:fps,max:fps},width:{ideal:h===2160?3840:h===1440?2560:1920},height:{ideal:h===2160?2160:h===1440?1440:1080}},audio:false});
 state.sharing=true;const track=state.screen.getVideoTracks()[0];track.addEventListener('ended',async()=>{if(state.screen){state.screen=null;state.sharing=false;$('shareBtn').classList.remove('active');$('streamState').textContent='Трансляция выключена';await updateTracks();send({type:'state',mic:state.micOn,sharing:false})}});
 const local=tile('local',state.name,true);local.querySelector('video').srcObject=state.screen;await updateTracks();$('shareBtn').classList.add('active');$('streamState').textContent='Трансляция активна · локальный предпросмотр';send({type:'state',mic:state.micOn,sharing:true});renderMembers();
 }catch(e){toast(e.name==='NotAllowedError'?'Захват экрана отменён':'Не удалось начать трансляцию: '+e.message)}}
function leave(){if(state.ws?.readyState===WebSocket.OPEN)send({type:'leave'});state.ws?.close();reset(false);setStatus('Не подключено')}
function reset(closeSocket=true){if(closeSocket)state.ws?.close();for(const rec of state.pcs.values())rec.pc.close();state.pcs.clear();state.peers.clear();state.mic?.getTracks().forEach(t=>t.stop());state.screen?.getTracks().forEach(t=>t.stop());Object.assign(state,{ws:null,id:null,room:null,name:null,mic:null,screen:null,micOn:false,sharing:false,joined:false});$('connectBtn').disabled=false;$('connectBtn').textContent='Подключиться';$('serverUrl').disabled=$('roomName').disabled=$('userName').disabled=false;$('micBtn').disabled=$('shareBtn').disabled=$('leaveBtn').disabled=true;$('micBtn').classList.remove('active');$('shareBtn').classList.remove('active');$('streamState').textContent='Трансляция выключена';$('streamGrid').innerHTML='<div class="empty-stage"><div class="n-mark">N</div><b>Твоя комната готова</b><span>Подключись к комнате, чтобы увидеть участников и начать демонстрацию</span></div>';renderMembers()}
$('connectBtn').addEventListener('click',join);$('micBtn').addEventListener('click',toggleMic);$('shareBtn').addEventListener('click',toggleShare);$('leaveBtn').addEventListener('click',leave);
$('chatForm').addEventListener('submit',e=>{e.preventDefault();const text=$('chatInput').value.trim();if(!text)return;if(!state.joined)return toast('Сначала подключись к комнате');send({type:'chat',text});$('chatInput').value=''});
$('clearChat').addEventListener('click',()=>{$('messages').innerHTML='';addSystem('Локальная история сообщений очищена')});
$('quality').addEventListener('change',()=>{$('qualityLabel').textContent=$('quality').selectedOptions[0].text;$('qualityBtn').textContent=$('quality').value+'p'});
$('qualityBtn').addEventListener('click',()=>{$('quality').focus()});
$('copyInvite').addEventListener('click',async()=>{const text=`Сервер: ${$('serverUrl').value}\nКомната: ${$('roomName').value}`;try{await navigator.clipboard.writeText(text);toast('Параметры комнаты скопированы')}catch{toast(text)}});
$('newRoomBtn').addEventListener('click',()=>{$('roomName').value='room-'+Math.random().toString(36).slice(2,7);toast('Создано новое имя комнаты — подключись')});
$('settingsBtn').addEventListener('click',()=>toast('Настройки аудио и сети будут расширены в следующих версиях'));
window.addEventListener('beforeunload',()=>{try{send({type:'leave'})}catch{}});
renderMembers();
