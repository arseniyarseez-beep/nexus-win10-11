// NEXUS P2P Communication Client
// Enhanced with hardware H.264 preference, zero-copy memory cleanup, and P2P mesh bitrate scaling

const $ = id => document.getElementById(id);

// Toast notifications
const toast = (s, duration = 3000) => {
  const t = $('toast');
  t.textContent = s;
  t.classList.add('show');
  clearTimeout(window.toastTimer);
  window.toastTimer = setTimeout(() => t.classList.remove('show'), duration);
};

// Statistics tracking for diagnostics
const statsPrevious = new Map();

// Application state
const state = {
  ws: null,
  id: null,
  room: null,
  name: null,
  peers: new Map(),
  pcs: new Map(),
  mic: null,
  screen: null,
  micOn: false,
  sharing: false,
  joined: false,
  wantRoom: null,
  reconnectTimer: null,
  reconnectAttempts: 0,
  maxReconnectAttempts: 10,
};

// ICE configuration
let ice = { iceServers: [{ urls: ["stun:stun.l.google.com:19302"] }] };

// Authentication
let authToken = localStorage.getItem('nexus_token') || null;
let authUser = null;

// Utilities
function apiBase() {
  const raw = $('serverUrl').value.trim();
  return raw
    .replace(/^wss:/, 'https:')
    .replace(/^ws:/, 'http:')
    .replace(/\/ws\/?$/, '')
    .replace(/\/$/, '');
}

// Debounce helper
function debounce(func, wait) {
  let timeout;
  return function executedFunction(...args) {
    const later = () => {
      clearTimeout(timeout);
      func(...args);
    };
    clearTimeout(timeout);
    timeout = setTimeout(later, wait);
  };
}

// Authentication
async function authRequest(path) {
  const username = $('authUser').value.trim();
  const password = $('authPass').value;

  if (!username || !password) {
    throw new Error('Введи никнейм и пароль');
  }

  if (username.length < 3 || username.length > 24) {
    throw new Error('Никнейм должен быть от 3 до 24 символов');
  }

  if (password.length < 10) {
    throw new Error('Пароль должен быть минимум 10 символов');
  }

  const res = await fetch(apiBase() + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username, password })
  });

  const data = await res.json().catch(() => ({}));

  if (!res.ok) {
    throw new Error(data.error || `Ошибка авторизации (${res.status})`);
  }

  authToken = data.token;
  authUser = data.user;
  localStorage.setItem('nexus_token', authToken);
  applyUser(authUser);

  toast((path.endsWith('register') ? 'Аккаунт создан: ' : 'Вход выполнен: ') + authUser.username);
}

function applyUser(user) {
  authUser = user;
  $('userName').value = user.username;
  $('myName').textContent = user.username;
  $('accountLabel').textContent = user.username;
  $('authState').textContent = 'Авторизован';
  $('authState').style.color = '#55d99a';
  $('loginBtn').disabled = $('registerBtn').disabled = true;
  $('logoutBtn').hidden = false;
  $('authPass').value = '';
}

async function restoreSession() {
  if (!authToken) return;

  try {
    const res = await fetch(apiBase() + '/api/me', {
      headers: { authorization: 'Bearer ' + authToken }
    });

    if (res.status === 401) {
      authToken = null;
      authUser = null;
      localStorage.removeItem('nexus_token');
      $('authState').textContent = 'Сессия истекла — войди снова';
      return;
    }
    if (!res.ok) throw new Error('HTTP ' + res.status);

    const data = await res.json();
    applyUser(data.user);

  } catch (err) {
    console.warn('Session restoration failed:', err);
    $('authState').textContent = 'Сервер недоступен — проверь адрес';
  }
}

function authButton(path) {
  return async () => {
    const buttons = [$('loginBtn'), $('registerBtn')];
    buttons.forEach(b => b.disabled = true);

    try {
      await authRequest(path);
    } catch (e) {
      console.error('Auth error:', e);
      toast(e.message, 5000);
      $('authState').textContent = e.message;
    } finally {
      if (!authUser) {
        buttons.forEach(b => b.disabled = false);
      }
    }
  };
}

async function loadIce() {
  const res = await fetch(apiBase() + '/api/ice', {
    headers: { authorization: 'Bearer ' + authToken }
  });
  if (res.status === 401) throw new Error('Сессия истекла — войди снова');
  if (!res.ok) throw new Error('Не удалось получить ICE-конфигурацию');
  ice = await res.json();
  const hasTurn = ice.iceServers.some(s => [].concat(s.urls).some(u => /^turns?:/.test(u)));
  $('networkDetail').textContent = hasTurn
    ? 'STUN + TURN: соединение пройдёт даже через строгий NAT'
    : 'Только STUN. При строгом NAT нужен TURN на сервере';
}

// Connection status
function setStatus(s, good = false) {
  $('connectionState').textContent = s;
  $('connectionState').style.color = good ? '#55d99a' : '#858594';
}

// WebSocket messaging
function send(obj) {
  if (state.ws?.readyState !== WebSocket.OPEN) return false;
  state.ws.send(JSON.stringify(obj));
  return true;
}

// HTML escaping
function escapeText(s) {
  return String(s).replace(/[&<>"']/g, c => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  }[c]));
}

// Chat messages
function addSystem(text) {
  const d = document.createElement('div');
  d.className = 'system-note';
  d.textContent = text;
  $('messages').append(d);
  scrollToBottom();
}

function addChat(name, text, mine = false) {
  const d = document.createElement('div');
  d.className = 'chat-message';

  const av = document.createElement('div');
  av.className = 'avatar';
  av.textContent = (name || '?').slice(0, 1).toUpperCase();

  const body = document.createElement('div');
  const who = document.createElement('div');
  who.className = 'who';
  who.textContent = (mine ? 'Вы · ' : '') + name;

  const p = document.createElement('p');
  p.textContent = text;

  body.append(who, p);
  d.append(av, body);
  $('messages').append(d);
  scrollToBottom();
}

const scrollToBottom = debounce(() => {
  const messages = $('messages');
  messages.scrollTop = messages.scrollHeight;
}, 100);

// Members list
function renderMembers() {
  const list = $('memberList');
  list.innerHTML = '';

  const all = state.joined
    ? [{ id: state.id, name: state.name, mine: true }, ...state.peers.values()]
    : [];

  $('memberCount').textContent = `${all.length} / 8`;

  if (!all.length) {
    list.innerHTML = '<div class="empty">Участники появятся здесь</div>';
    return;
  }

  for (const p of all) {
    const el = document.createElement('div');
    el.className = 'member';

    const av = document.createElement('div');
    av.className = 'avatar';
    av.textContent = (p.name || '?').slice(0, 1).toUpperCase();

    const info = document.createElement('div');
    const b = document.createElement('b');
    b.textContent = p.name + (p.mine ? ' (вы)' : '');

    const sm = document.createElement('small');
    sm.textContent = (p.mic ? 'Микрофон включён' : 'Без микрофона') +
      (p.sharing ? ' · Демонстрирует экран' : '');

    info.append(b, sm);
    el.append(av, info);
    list.append(el);
  }
}

// Video tiles
function tile(id, name, local = false) {
  let el = document.getElementById('tile-' + id);
  if (el) return el;

  el = document.createElement('div');
  el.className = 'video-tile';
  el.id = 'tile-' + id;

  const video = document.createElement('video');
  video.autoplay = true;
  video.playsInline = true;
  video.muted = local;
  video.id = 'video-' + id;

  const label = document.createElement('div');
  label.className = 'video-label';
  label.textContent = name;

  el.append(video, label);
  $('streamGrid').querySelector('.empty-stage')?.remove();
  $('streamGrid').append(el);

  return el;
}

function removeTile(id) {
  document.getElementById('tile-' + id)?.remove();

  if (!$('streamGrid').children.length) {
    const d = document.createElement('div');
    d.className = 'empty-stage';
    d.innerHTML = '<div class="n-mark">N</div><b>Ожидание трансляции</b>' +
      '<span>Запусти демонстрацию экрана, чтобы поделиться изображением</span>';
    $('streamGrid').append(d);
  }
}

// Prioritize hardware-accelerated H.264 over software VP8/VP9 to cut CPU & RAM usage
function preferHardwareH264(transceiver) {
  if (!transceiver?.setCodecPreferences || !RTCRtpSender.getCapabilities) return;
  const codecs = RTCRtpSender.getCapabilities('video')?.codecs || [];
  if (!codecs.length) return;

  const h264 = codecs.filter(c => c.mimeType.toLowerCase() === 'video/h264');
  const others = codecs.filter(c => c.mimeType.toLowerCase() !== 'video/h264');
  if (h264.length) {
    try {
      transceiver.setCodecPreferences([...h264, ...others]);
    } catch (e) {
      console.warn('setCodecPreferences failed:', e);
    }
  }
}

// WebRTC Peer Connections
function addLocalTracks(pc) {
  const audio = pc.addTransceiver('audio', { direction: 'sendrecv' });
  const video = pc.addTransceiver('video', { direction: 'sendrecv' });
  preferHardwareH264(video);
  return { audio, video };
}

function adoptRemoteTransceivers(pc) {
  const all = pc.getTransceivers();
  const audio = all.find(t => t.receiver.track.kind === 'audio');
  const video = all.find(t => t.receiver.track.kind === 'video');
  if (!audio || !video) throw new Error('Удалённое предложение без аудио/видео');
  audio.direction = 'sendrecv';
  video.direction = 'sendrecv';
  preferHardwareH264(video);
  return { audio, video };
}

const SHARE_PROFILES = {
  720:  { width: 1280, height: 720,  maxBitrate: 2_500_000 },
  1080: { width: 1920, height: 1080, maxBitrate: 4_500_000 },
  1440: { width: 2560, height: 1440, maxBitrate: 7_500_000 },
  2160: { width: 3840, height: 2160, maxBitrate: 12_000_000 },
};

async function applyVideoEncoding(rec) {
  const sender = rec.senders?.video?.sender;
  if (!sender || !sender.track) return;
  const profile = SHARE_PROFILES[Number($('quality').value)] || SHARE_PROFILES[1080];
  const fps = Number($('fps').value) || 30;
  const peerCount = Math.max(1, state.pcs.size);
  const adjustedBitrate = Math.round(profile.maxBitrate / Math.sqrt(peerCount));

  try {
    const params = sender.getParameters();
    if (!params.encodings || !params.encodings.length) params.encodings = [{}];
    params.encodings[0].maxBitrate = adjustedBitrate;
    params.encodings[0].maxFramerate = fps;
    params.degradationPreference = 'balanced';
    await sender.setParameters(params);
  } catch (e) {
    console.warn('setParameters error:', e);
  }
}

async function makePeer(id, name, initiator) {
  if (state.pcs.has(id)) return state.pcs.get(id);

  const pc = new RTCPeerConnection(ice);
  const rec = {
    pc,
    senders: initiator ? addLocalTracks(pc) : null,
    initiator,
    name,
    pendingCandidates: [],
    remoteDescriptionReady: false,
    disconnectTimer: null,
    restartTimer: null
  };

  state.pcs.set(id, rec);

  pc.onicecandidate = e => {
    if (e.candidate) {
      send({ type: 'signal', to: id, data: { candidate: e.candidate } });
    }
  };

  pc.ontrack = e => {
    console.log('Received track:', e.track.kind, 'from', name);
    const el = tile(id, name);
    const v = el.querySelector('video');

    if (e.streams[0]) {
      v.srcObject = e.streams[0];
    } else {
      let s = v.srcObject;
      if (!s) {
        s = new MediaStream();
        v.srcObject = s;
      }
      s.addTrack(e.track);
    }
  };

  pc.onconnectionstatechange = () => {
    console.log('P2P connection state:', pc.connectionState, 'peer:', name);

    if (pc.connectionState === 'closed') {
      dropPeer(id);
    } else if (pc.connectionState === 'connected') {
      clearTimeout(rec.disconnectTimer);
      clearTimeout(rec.restartTimer);
      $('networkLabel').textContent = 'P2P соединение установлено';
      $('networkDetail').textContent = 'Медиа передаётся напрямую или через TURN';
    } else if (pc.connectionState === 'failed') {
      recoverPeer(id, rec);
    } else if (pc.connectionState === 'disconnected') {
      clearTimeout(rec.disconnectTimer);
      rec.disconnectTimer = setTimeout(() => {
        if (pc.connectionState === 'disconnected') recoverPeer(id, rec);
      }, 5000);
    }
  };

  pc.onicecandidateerror = e => {
    console.warn('ICE candidate error:', e.errorCode, e.url, e.errorText);
  };

  if (initiator) {
    await sendTrack(rec, 'audio', state.mic?.getAudioTracks()[0] || null);
    await sendTrack(rec, 'video', state.screen?.getVideoTracks()[0] || null);
    await sendOffer(id, rec);
  }

  return rec;
}

async function sendOffer(id, rec, iceRestart = false) {
  try {
    const offer = await rec.pc.createOffer({ iceRestart });
    await rec.pc.setLocalDescription(offer);
    send({ type: 'signal', to: id, data: { description: rec.pc.localDescription } });
  } catch (e) {
    console.error('Failed to create offer:', e);
    toast('Не удалось создать P2P-предложение: ' + e.message);
  }
}

function recoverPeer(id, rec) {
  if (rec.restartTimer) return;
  $('networkLabel').textContent = 'Восстановление P2P…';
  if (rec.initiator) sendOffer(id, rec, true);
  rec.restartTimer = setTimeout(() => {
    rec.restartTimer = null;
    if (rec.pc.connectionState !== 'connected') {
      toast('Соединение с ' + rec.name + ' потеряно');
      dropPeer(id);
    }
  }, 15000);
}

async function sendTrack(rec, kind, track) {
  const trans = rec.senders?.[kind];
  if (!trans) return;
  try {
    await trans.sender.replaceTrack(track || null);
    if (kind === 'video' && track) await applyVideoEncoding(rec);
  } catch (e) {
    console.warn('replaceTrack error:', e);
  }
}

async function updateTracks() {
  for (const rec of state.pcs.values()) {
    await sendTrack(rec, 'audio', state.mic?.getAudioTracks()[0] || null);
    await sendTrack(rec, 'video', state.screen?.getVideoTracks()[0] || null);
  }
}

async function handleSignal(from, data) {
  let p = state.peers.get(from);
  if (!p) return;

  const rec = await makePeer(from, p.name, false);
  const pc = rec.pc;

  try {
    if (data.description) {
      await pc.setRemoteDescription(data.description);
      rec.remoteDescriptionReady = true;

      for (const candidate of rec.pendingCandidates.splice(0)) {
        await pc.addIceCandidate(candidate);
      }

      if (data.description.type === 'offer') {
        if (!rec.senders) {
          rec.senders = adoptRemoteTransceivers(pc);
          await sendTrack(rec, 'audio', state.mic?.getAudioTracks()[0] || null);
          await sendTrack(rec, 'video', state.screen?.getVideoTracks()[0] || null);
        }
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        send({ type: 'signal', to: from, data: { description: pc.localDescription } });
      }

    } else if (data.candidate) {
      if (rec.remoteDescriptionReady) {
        await pc.addIceCandidate(data.candidate);
      } else {
        rec.pendingCandidates.push(data.candidate);
      }
    }

  } catch (e) {
    console.error('Signal handling error:', e);
    toast('Ошибка WebRTC-сигнала: ' + e.message);
  }
}

function dropPeer(id) {
  const rec = state.pcs.get(id);
  if (rec) {
    clearTimeout(rec.disconnectTimer);
    clearTimeout(rec.restartTimer);
    rec.pc.onconnectionstatechange = null;
    rec.pc.ontrack = null;
    rec.pc.onicecandidate = null;
    rec.pc.close();
    state.pcs.delete(id);
  }
  for (const key of [...statsPrevious.keys()]) {
    if (key.startsWith(id + ':')) statsPrevious.delete(key);
  }
  const video = document.getElementById('video-' + id);
  if (video) {
    video.pause();
    video.srcObject = null;
    video.load();
  }

  state.peers.delete(id);
  removeTile(id);
  renderMembers();
}

// Diagnostics
async function updateDiagnostics() {
  const heap = performance.memory?.usedJSHeapSize;
  $('diagMemory').textContent = heap ? `${(heap / 1048576).toFixed(1)} MB JS` : 'недоступно';

  if (!state.pcs.size) {
    $('diagState').textContent = 'нет P2P';
    $('diagRtt').textContent = '—';
    $('diagBitrate').textContent = '—';
    return;
  }

  let bestRtt = null;
  let totalBps = 0;
  let hasStats = false;

  for (const [id, rec] of state.pcs) {
    try {
      const reports = await rec.pc.getStats();

      for (const r of reports.values()) {
        if (r.type === 'candidate-pair' && r.state === 'succeeded' && r.nominated &&
            typeof r.currentRoundTripTime === 'number') {
          bestRtt = bestRtt === null ? r.currentRoundTripTime : Math.min(bestRtt, r.currentRoundTripTime);
        }

        if ((r.type === 'outbound-rtp' || r.type === 'inbound-rtp') &&
            r.kind === 'video' && !r.isRemote && typeof r.bytesSent === 'number') {
          const old = statsPrevious.get(id + ':' + r.id);
          if (old) {
            const dt = (r.timestamp - old.t) / 1000;
            if (dt > 0) {
              totalBps += Math.max(0, (r.bytesSent - old.bytes) * 8 / dt);
            }
          }
          statsPrevious.set(id + ':' + r.id, { t: r.timestamp, bytes: r.bytesSent });
          hasStats = true;
        }
      }

    } catch (e) {
      console.warn('Stats error:', e);
    }
  }

  $('diagState').textContent = 'соединение активно';
  $('diagRtt').textContent = bestRtt === null ? 'сбор…' : `${Math.round(bestRtt * 1000)} ms`;
  $('diagBitrate').textContent = hasStats ? `${(totalBps / 1000000).toFixed(2)} Mbps` : 'сбор…';
}

setInterval(updateDiagnostics, 2500);

// Connection and room management
async function join(isRetry = false) {
  if (state.joined || (state.ws && !isRetry)) return;

  const url = $('serverUrl').value.trim();
  const room = $('roomName').value.trim();
  const name = authUser?.username || $('userName').value.trim();

  if (!url || !room) return toast('Укажи сервер и комнату', 3000);
  if (!/^[a-zA-Z0-9_-]{2,48}$/.test(room)) return toast('Название комнаты: 2–48 символов, латиница, цифры, _ и -', 4000);
  if (!/^wss?:\/\//.test(url)) return toast('Адрес сервера должен начинаться с ws:// или wss://', 4000);
  if (!authToken) return toast('Сначала войди или создай аккаунт', 4000);

  localStorage.setItem('nexus_server', url);
  localStorage.setItem('nexus_room', room);
  state.wantRoom = { url, room, name };
  $('connectBtn').disabled = true;
  setStatus(isRetry ? 'Переподключение…' : 'Подключение…');

  try {
    await loadIce();
  } catch (e) {
    console.warn('ICE config unavailable, using STUN only:', e);
  }
  if (!state.wantRoom) return;

  const ws = new WebSocket(url.replace(/\/$/, '') + '/ws?token=' + encodeURIComponent(authToken));
  state.ws = ws;

  ws.onopen = () => {
    if (state.ws !== ws) return;
    ws.send(JSON.stringify({ type: 'join', room }));
  };

  ws.onmessage = async e => {
    if (state.ws !== ws) return;
    let m;
    try { m = JSON.parse(e.data); } catch { return; }
    await handleWebSocketMessage(m, name, room);
  };

  ws.onerror = () => {
    if (state.ws !== ws) return;
    setStatus('Ошибка WebSocket');
  };

  ws.onclose = ev => {
    if (state.ws !== ws) return;
    state.ws = null;
    const wasJoined = state.joined;
    teardownPeers();
    state.joined = false;
    if (state.wantRoom && ev.code !== 4001) {
      if (wasJoined) addSystem('Связь с сервером потеряна, переподключаюсь…');
      scheduleReconnect();
    } else {
      reset(false);
      setStatus('Не подключено');
      if (!wasJoined && !isRetry) toast('Не удалось подключиться к серверу. Проверь адрес и вход в аккаунт', 6000);
    }
  };
}

function teardownPeers() {
  for (const id of [...state.pcs.keys()]) dropPeer(id);
  state.peers.clear();
  for (const el of [...document.querySelectorAll('.video-tile')]) {
    if (el.id !== 'tile-local') el.remove();
  }
  renderMembers();
}

function scheduleReconnect() {
  clearTimeout(state.reconnectTimer);
  if (state.reconnectAttempts >= state.maxReconnectAttempts) {
    toast('Не удалось восстановить связь с сервером. Нажми «Подключиться»', 10000);
    state.wantRoom = null;
    reset(false);
    setStatus('Не подключено');
    return;
  }
  state.reconnectAttempts++;
  const delay = Math.min(1000 * 2 ** (state.reconnectAttempts - 1), 15000);
  setStatus(`Переподключение через ${Math.round(delay / 1000)} с (${state.reconnectAttempts}/${state.maxReconnectAttempts})`);
  state.reconnectTimer = setTimeout(() => {
    if (state.wantRoom && authToken && !state.ws) join(true);
  }, delay);
}

window.addEventListener('online', () => {
  if (state.wantRoom && !state.ws) {
    clearTimeout(state.reconnectTimer);
    state.reconnectAttempts = 0;
    join(true);
  }
});

window.addEventListener('offline', () => {
  if (state.wantRoom) setStatus('Нет интернета — ждём восстановления');
});

async function handleWebSocketMessage(m, name, room) {
  if (m.type === 'joined') {
    const rejoined = state.reconnectAttempts > 0;
    state.id = m.id;
    state.room = m.room;
    state.name = name;
    state.joined = true;
    state.reconnectAttempts = 0;

    $('messages').innerHTML = '';
    for (const h of (m.history || [])) addChat(h.name, h.text, h.name === name);
    for (const p of m.peers) state.peers.set(p.id, { ...p });

    $('connectBtn').textContent = 'Подключено';
    $('connectBtn').disabled = true;
    $('serverUrl').disabled = $('roomName').disabled = true;
    $('micBtn').disabled = $('shareBtn').disabled = $('leaveBtn').disabled = false;
    $('roomTitle').textContent = 'Комната: ' + room;
    $('roomSubtitle').textContent = 'P2P · ' + name;
    setStatus('Подключено', true);
    $('networkLabel').textContent = 'Signaling online';
    renderMembers();
    addSystem(rejoined ? 'Связь восстановлена' : 'Вы подключились к комнате ' + room);

    if (state.micOn || state.sharing) send({ type: 'state', mic: state.micOn, sharing: state.sharing });
    for (const p of m.peers) await makePeer(p.id, p.name, state.id < p.id);

  } else if (m.type === 'peer-joined') {
    state.peers.set(m.id, { id: m.id, name: m.name, mic: m.mic, sharing: m.sharing });
    renderMembers();
    await makePeer(m.id, m.name, state.id < m.id);

  } else if (m.type === 'peer-left') {
    dropPeer(m.id);

  } else if (m.type === 'signal') {
    await handleSignal(m.from, m.data);

  } else if (m.type === 'chat') {
    addChat(m.name, m.text, m.id === authUser?.id);

  } else if (m.type === 'system') {
    addSystem(m.text);

  } else if (m.type === 'state') {
    const p = state.peers.get(m.id);
    if (p) {
      p.mic = m.mic;
      p.sharing = m.sharing;
      renderMembers();
    }

  } else if (m.type === 'error') {
    toast(m.message, 5000);
    if (!state.joined) {
      state.wantRoom = null;
      const ws = state.ws;
      state.ws = null;
      ws?.close(1000);
      reset();
      setStatus('Не подключено');
    }
  }
}

// Media controls
function mediaErrorText(e, device) {
  switch (e?.name) {
    case 'NotAllowedError': return device === 'screen' ? 'Захват экрана отменён' : 'Доступ к микрофону запрещён. Разреши его в Параметрах Windows → Конфиденциальность → Микрофон';
    case 'NotFoundError': return 'Микрофон не найден. Подключи устройство';
    case 'NotReadableError': return 'Микрофон занят другим приложением или недоступен';
    case 'OverconstrainedError': return 'Выбранное устройство недоступно, выбери другое в настройках';
    default: return (device === 'screen' ? 'Не удалось начать трансляцию: ' : 'Ошибка микрофона: ') + (e?.message || e);
  }
}

function micConstraints() {
  const deviceId = $('micSelect').value;
  return {
    audio: {
      deviceId: deviceId ? { exact: deviceId } : undefined,
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true
    },
    video: false
  };
}

function setMicUi() {
  $('micBtn').classList.toggle('active', state.micOn);
  $('micBtn').title = state.micOn ? 'Выключить микрофон' : 'Включить микрофон';
  $('micBtn').setAttribute('aria-pressed', String(state.micOn));
}

async function stopMic() {
  state.mic?.getTracks().forEach(t => t.stop());
  state.mic = null;
  state.micOn = false;
  await updateTracks();
  setMicUi();
  send({ type: 'state', mic: false, sharing: state.sharing });
  renderMembers();
}

async function startMic() {
  const stream = await navigator.mediaDevices.getUserMedia(micConstraints());
  const track = stream.getAudioTracks()[0];
  track.addEventListener('ended', () => {
    if (state.mic === stream) {
      toast('Микрофон отключён системой или устройство извлечено', 5000);
      stopMic();
    }
  }, { once: true });
  state.mic = stream;
  state.micOn = true;
  await updateTracks();
  setMicUi();
  send({ type: 'state', mic: true, sharing: state.sharing });
  renderMembers();
  refreshDevices();
}

async function toggleMic() {
  if (!state.joined) return;
  $('micBtn').disabled = true;
  try {
    if (state.mic) {
      await stopMic();
      toast('Микрофон выключен');
    } else {
      await startMic();
      toast('Микрофон включён');
    }
  } catch (e) {
    console.error('Microphone error:', e);
    toast(mediaErrorText(e, 'mic'), 6000);
  } finally {
    $('micBtn').disabled = !state.joined;
  }
}

async function refreshDevices() {
  if (!navigator.mediaDevices?.enumerateDevices) return;
  const select = $('micSelect');
  const current = select.value || localStorage.getItem('nexus_mic') || '';
  const devices = (await navigator.mediaDevices.enumerateDevices()).filter(d => d.kind === 'audioinput');
  select.innerHTML = '';
  const def = document.createElement('option');
  def.value = '';
  def.textContent = 'Системный по умолчанию';
  select.append(def);
  devices.forEach((d, i) => {
    if (!d.deviceId || d.deviceId === 'default') return;
    const o = document.createElement('option');
    o.value = d.deviceId;
    o.textContent = d.label || `Микрофон ${i + 1}`;
    select.append(o);
  });
  select.value = [...select.options].some(o => o.value === current) ? current : '';
}

function screenConstraints() {
  const profile = SHARE_PROFILES[Number($('quality').value)] || SHARE_PROFILES[1080];
  const fps = Number($('fps').value) || 30;
  return {
    frameRate: { ideal: fps, max: fps },
    width: { ideal: profile.width, max: profile.width },
    height: { ideal: profile.height, max: profile.height }
  };
}

async function applyShareSettings() {
  const track = state.screen?.getVideoTracks()[0];
  if (!track) return;
  try {
    await track.applyConstraints(screenConstraints());
  } catch (e) {
    console.warn('applyConstraints error:', e);
  }
  for (const rec of state.pcs.values()) await applyVideoEncoding(rec);
  updateStreamState();
}

function updateStreamState() {
  const track = state.screen?.getVideoTracks()[0];
  if (!track) {
    $('streamState').textContent = 'Трансляция выключена';
    return;
  }
  const s = track.getSettings();
  $('streamState').textContent = `В эфире · ${s.width || '?'}×${s.height || '?'} · ${Math.round(s.frameRate || 0) || '?'} FPS`;
}

async function stopShare() {
  if (!state.screen) return;
  const stream = state.screen;
  state.screen = null;
  state.sharing = false;
  stream.getTracks().forEach(t => t.stop());
  const preview = document.getElementById('video-local');
  if (preview) {
    preview.pause();
    preview.srcObject = null;
    preview.load();
  }
  removeTile('local');
  $('shareBtn').classList.remove('active');
  updateStreamState();
  await updateTracks();
  send({ type: 'state', mic: state.micOn, sharing: false });
  renderMembers();
}

async function toggleShare() {
  if (!state.joined) return;
  if (state.screen) {
    await stopShare();
    return;
  }
  if (!navigator.mediaDevices?.getDisplayMedia) {
    toast('Захват экрана не поддерживается этой версией WebView2', 6000);
    return;
  }
  $('shareBtn').disabled = true;
  try {
    const stream = await navigator.mediaDevices.getDisplayMedia({ video: screenConstraints(), audio: false });
    if (!state.joined) {
      stream.getTracks().forEach(t => t.stop());
      return;
    }
    const track = stream.getVideoTracks()[0];
    track.contentHint = $('contentHint').value;
    track.addEventListener('ended', () => {
      if (state.screen === stream) stopShare();
    }, { once: true });

    state.screen = stream;
    state.sharing = true;
    const local = tile('local', 'Вы · предпросмотр', true);
    const localVideo = local.querySelector('video');
    localVideo.srcObject = stream;
    if (document.hidden) localVideo.pause();

    await updateTracks();
    $('shareBtn').classList.add('active');
    updateStreamState();
    send({ type: 'state', mic: state.micOn, sharing: true });
    renderMembers();
  } catch (e) {
    console.error('Screen share error:', e);
    toast(mediaErrorText(e, 'screen'), 5000);
  } finally {
    $('shareBtn').disabled = !state.joined;
  }
}

function leave() {
  state.wantRoom = null;
  clearTimeout(state.reconnectTimer);
  send({ type: 'leave' });
  const ws = state.ws;
  state.ws = null;
  ws?.close(1000);
  reset();
  setStatus('Не подключено');
}

function reset() {
  teardownPeers();
  state.mic?.getTracks().forEach(t => t.stop());
  state.screen?.getTracks().forEach(t => t.stop());
  const preview = document.getElementById('video-local');
  if (preview) {
    preview.pause();
    preview.srcObject = null;
    preview.load();
  }
  clearTimeout(state.reconnectTimer);

  Object.assign(state, {
    id: null,
    room: null,
    name: null,
    mic: null,
    screen: null,
    micOn: false,
    sharing: false,
    joined: false,
    reconnectAttempts: 0,
  });

  $('connectBtn').disabled = false;
  $('connectBtn').textContent = 'Подключиться';
  $('serverUrl').disabled = $('roomName').disabled = false;
  $('micBtn').disabled = $('shareBtn').disabled = $('leaveBtn').disabled = true;
  setMicUi();
  $('shareBtn').classList.remove('active');
  $('roomTitle').textContent = 'Не в комнате';
  $('roomSubtitle').textContent = 'Подключись, чтобы начать общение';
  updateStreamState();
  $('streamGrid').innerHTML = '<div class="empty-stage"><div class="n-mark">N</div><b>Твоя комната готова</b><span>Подключись к комнате, чтобы увидеть участников и начать демонстрацию</span></div>';
  renderMembers();
}

// Event listeners
$('logoutBtn').addEventListener('click', () => {
  if (state.wantRoom || state.joined) leave();
  authToken = null;
  authUser = null;
  localStorage.removeItem('nexus_token');
  $('userName').value = '';
  $('myName').textContent = 'Гость';
  $('accountLabel').textContent = 'Гость';
  $('authState').textContent = 'Не авторизован';
  $('authState').style.color = '';
  $('loginBtn').disabled = $('registerBtn').disabled = false;
  $('logoutBtn').hidden = true;
  toast('Вы вышли из аккаунта');
});

$('loginBtn').addEventListener('click', authButton('/api/login'));
$('registerBtn').addEventListener('click', authButton('/api/register'));
$('authPass').addEventListener('keydown', e => {
  if (e.key === 'Enter') authButton('/api/login')();
});

$('connectBtn').addEventListener('click', () => join());
$('micBtn').addEventListener('click', toggleMic);
$('shareBtn').addEventListener('click', toggleShare);
$('leaveBtn').addEventListener('click', leave);

$('chatForm').addEventListener('submit', e => {
  e.preventDefault();
  const text = $('chatInput').value.trim();
  if (!text) return;
  if (!state.joined) return toast('Сначала подключись к комнате');
  if (!send({ type: 'chat', text })) return toast('Нет связи с сервером, сообщение не отправлено');
  $('chatInput').value = '';
});

$('clearChat').addEventListener('click', () => {
  $('messages').innerHTML = '';
  addSystem('Чат очищен на этом устройстве. История на сервере сохранена');
});

$('quality').addEventListener('change', () => {
  $('qualityLabel').textContent = $('quality').selectedOptions[0].text + ' · ' + $('fps').value + ' FPS';
  $('qualityBtn').textContent = $('quality').value + 'p';
  localStorage.setItem('nexus_quality', $('quality').value);
  applyShareSettings();
});

$('fps').addEventListener('change', () => {
  $('qualityLabel').textContent = $('quality').selectedOptions[0].text + ' · ' + $('fps').value + ' FPS';
  localStorage.setItem('nexus_fps', $('fps').value);
  applyShareSettings();
});

$('contentHint').addEventListener('change', () => {
  const track = state.screen?.getVideoTracks()[0];
  if (!track) return;
  track.contentHint = $('contentHint').value;
  for (const rec of state.pcs.values()) applyVideoEncoding(rec);
});

$('qualityBtn').addEventListener('click', () => {
  const values = [...$('quality').options].map(o => o.value);
  if (!values.length) return;
  const next = values[(values.indexOf($('quality').value) + 1) % values.length];
  $('quality').value = next;
  $('quality').dispatchEvent(new Event('change'));
});

$('micSelect').addEventListener('change', async () => {
  localStorage.setItem('nexus_mic', $('micSelect').value);
  if (!state.mic) return;
  try {
    const old = state.mic;
    state.mic = null;
    old.getTracks().forEach(t => t.stop());
    await startMic();
    toast('Микрофон переключён');
  } catch (e) {
    toast(mediaErrorText(e, 'mic'), 6000);
    await stopMic();
  }
});

navigator.mediaDevices?.addEventListener?.('devicechange', refreshDevices);

$('copyInvite').addEventListener('click', async () => {
  const text = `NEXUS\nСервер: ${$('serverUrl').value}\nКомната: ${$('roomName').value}`;
  try {
    await navigator.clipboard.writeText(text);
    toast('Приглашение скопировано');
  } catch {
    toast(text, 8000);
  }
});

$('newRoomBtn').addEventListener('click', () => {
  if (state.joined) return toast('Сначала выйди из текущей комнаты');
  const bytes = crypto.getRandomValues(new Uint8Array(4));
  $('roomName').value = 'room-' + [...bytes].map(b => b.toString(16).padStart(2, '0')).join('');
  toast('Новая комната — нажми «Подключиться» и скопируй приглашение');
});

$('settingsBtn').addEventListener('click', () => {
  const panel = $('settingsPanel');
  panel.hidden = !panel.hidden;
  $('settingsBtn').classList.toggle('active', !panel.hidden);
  if (!panel.hidden) refreshDevices();
});

$('serverUrl').addEventListener('change', () => {
  localStorage.setItem('nexus_server', $('serverUrl').value.trim());
  if (!authUser) restoreSession();
});

// Pause local self-preview rendering when window is minimized/hidden to save GPU/RAM
document.addEventListener('visibilitychange', () => {
  const preview = document.getElementById('video-local');
  if (!preview || !state.sharing) return;
  if (document.hidden) {
    preview.pause();
  } else {
    preview.play().catch(() => {});
  }
});

window.addEventListener('beforeunload', () => {
  send({ type: 'leave' });
  state.mic?.getTracks().forEach(t => t.stop());
  state.screen?.getTracks().forEach(t => t.stop());
});

// Initialize
$('serverUrl').value = localStorage.getItem('nexus_server') || $('serverUrl').value;
$('roomName').value = localStorage.getItem('nexus_room') || $('roomName').value;
$('quality').value = localStorage.getItem('nexus_quality') || '1080';
$('fps').value = localStorage.getItem('nexus_fps') || '30';
$('quality').dispatchEvent(new Event('change'));
renderMembers();
refreshDevices();
restoreSession();
