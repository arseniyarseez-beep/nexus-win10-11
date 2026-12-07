// End-to-end tests against a real PostgreSQL and a spawned server process.
// Requires TEST_DATABASE_URL; skipped otherwise.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';

const DB = process.env.TEST_DATABASE_URL;
const skip = !DB && 'TEST_DATABASE_URL is not set';
const serverPath = fileURLToPath(new URL('../server.js', import.meta.url));
const TURN_SECRET = 'test-turn-secret';
const suffix = randomBytes(3).toString('hex');
const servers = [];

function startServer(port, extraEnv = {}) {
  return new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, [serverPath], {
      env: {
        ...process.env,
        PORT: String(port),
        DATABASE_URL: DB,
        PGSSL: 'disable',
        JWT_SECRET: 'x'.repeat(64),
        TURN_URLS: 'turn:turn.example.com:3478?transport=udp',
        TURN_SECRET,
        AUTH_RATE_LIMIT: '1000',
        LOG_LEVEL: 'info',
        ...extraEnv,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    servers.push(proc);
    let out = '';
    const timer = setTimeout(() => reject(new Error('server did not start: ' + out)), 15000);
    const onData = d => {
      out += d;
      if (out.includes('listening')) { clearTimeout(timer); resolve(proc); }
    };
    proc.stdout.on('data', onData);
    proc.stderr.on('data', onData);
    proc.on('exit', code => { clearTimeout(timer); if (!out.includes('listening')) reject(new Error(`exit ${code}: ${out}`)); });
  });
}

const PORT = 18000 + Math.floor(Math.random() * 1000);
const base = `http://127.0.0.1:${PORT}`;

async function post(path, body, url = base) {
  const res = await fetch(url + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: res.status, body: await res.json() };
}

function connect(token, port = PORT) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${encodeURIComponent(token)}`);
  const inbox = [];
  const waiters = [];
  ws.on('message', raw => {
    const msg = JSON.parse(raw.toString());
    const i = waiters.findIndex(w => w.pred(msg));
    if (i >= 0) waiters.splice(i, 1)[0].resolve(msg); else inbox.push(msg);
  });
  ws.next = (pred, ms = 5000) => {
    const i = inbox.findIndex(pred);
    if (i >= 0) return Promise.resolve(inbox.splice(i, 1)[0]);
    return new Promise((resolve, reject) => {
      const w = { pred, resolve };
      waiters.push(w);
      setTimeout(() => { const j = waiters.indexOf(w); if (j >= 0) { waiters.splice(j, 1); reject(new Error('timeout waiting for message')); } }, ms);
    });
  };
  ws.opened = new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); ws.once('unexpected-response', (_, res) => reject(new Error('HTTP ' + res.statusCode))); });
  return ws;
}

const alice = { username: `alice_${suffix}`, password: 'CorrectHorse42' };
const bob = { username: `bob_${suffix}`, password: 'BatteryStaple42' };
const room = `room-${suffix}`;

before(async () => { if (!skip) await startServer(PORT); });
after(() => { for (const p of servers) p.kill('SIGKILL'); });

test('health endpoint responds', { skip }, async () => {
  const res = await fetch(base + '/health');
  assert.equal(res.status, 200);
  assert.equal((await res.json()).ok, true);
});

test('registration creates accounts and rejects duplicates and weak input', { skip }, async () => {
  const a = await post('/api/register', alice);
  assert.equal(a.status, 201);
  assert.ok(a.body.token);
  alice.token = a.body.token;
  alice.id = a.body.user.id;

  const b = await post('/api/register', bob);
  assert.equal(b.status, 201);
  bob.token = b.body.token;

  assert.equal((await post('/api/register', alice)).status, 409);
  assert.equal((await post('/api/register', { username: alice.username.toUpperCase(), password: 'Another1234' })).status, 409, 'usernames are case-insensitive');
  assert.equal((await post('/api/register', { username: 'x', password: 'CorrectHorse42' })).status, 400);
  assert.equal((await post('/api/register', { username: `c_${suffix}`, password: 'short' })).status, 400);
});

test('login accepts correct and rejects wrong passwords', { skip }, async () => {
  const ok = await post('/api/login', alice);
  assert.equal(ok.status, 200);
  assert.equal(ok.body.user.username, alice.username);
  assert.equal((await post('/api/login', { ...alice, password: 'WrongPassword1' })).status, 401);
  assert.equal((await post('/api/login', { username: 'nobody_' + suffix, password: 'whatever123' })).status, 401);
});

test('protected endpoints require a valid token', { skip }, async () => {
  assert.equal((await fetch(base + '/api/me')).status, 401);
  assert.equal((await fetch(base + '/api/me', { headers: { authorization: 'Bearer garbage' } })).status, 401);
  const me = await fetch(base + '/api/me', { headers: { authorization: 'Bearer ' + alice.token } });
  assert.equal(me.status, 200);
  assert.equal((await me.json()).user.username, alice.username);
});

test('ICE endpoint issues time-limited coturn REST credentials', { skip }, async () => {
  const res = await fetch(base + '/api/ice', { headers: { authorization: 'Bearer ' + alice.token } });
  assert.equal(res.status, 200);
  const { iceServers } = await res.json();
  const turn = iceServers.find(s => s.urls.some(u => u.startsWith('turn:')));
  assert.ok(turn, 'TURN server present');
  const [expiry] = turn.username.split(':');
  assert.ok(Number(expiry) > Date.now() / 1000, 'credential expires in the future');
  assert.equal(turn.credential, createHmac('sha1', TURN_SECRET).update(turn.username).digest('base64'));
});

test('websocket rejects missing or invalid tokens', { skip }, async () => {
  await assert.rejects(connect('invalid').opened, /401/);
});

test('room join, peer discovery, signaling relay, chat broadcast and persistence', { skip }, async () => {
  const a = connect(alice.token);
  await a.opened;
  a.send(JSON.stringify({ type: 'join', room }));
  const joinedA = await a.next(m => m.type === 'joined');
  assert.deepEqual(joinedA.peers, []);

  const b = connect(bob.token);
  await b.opened;
  b.send(JSON.stringify({ type: 'join', room }));
  const joinedB = await b.next(m => m.type === 'joined');
  assert.equal(joinedB.peers.length, 1);
  assert.equal(joinedB.peers[0].name, alice.username);
  const peerJoined = await a.next(m => m.type === 'peer-joined');
  assert.equal(peerJoined.id, joinedB.id);

  a.send(JSON.stringify({ type: 'signal', to: joinedB.id, data: { description: { type: 'offer', sdp: 'v=0' } } }));
  const sig = await b.next(m => m.type === 'signal');
  assert.equal(sig.from, joinedA.id);
  assert.equal(sig.data.description.type, 'offer');

  b.send(JSON.stringify({ type: 'signal', to: joinedA.id, data: { candidate: { candidate: 'candidate:1 1 udp 1 1.2.3.4 5 typ host' } } }));
  assert.ok((await a.next(m => m.type === 'signal')).data.candidate);

  a.send(JSON.stringify({ type: 'state', mic: true, sharing: true }));
  const st = await b.next(m => m.type === 'state');
  assert.equal(st.mic, true);
  assert.equal(st.sharing, true);

  const text = 'привет ' + suffix;
  a.send(JSON.stringify({ type: 'chat', text }));
  assert.equal((await a.next(m => m.type === 'chat')).text, text);
  const chatB = await b.next(m => m.type === 'chat');
  assert.equal(chatB.text, text);
  assert.equal(chatB.name, alice.username);
  assert.equal(chatB.id, alice.id);

  a.close();
  const left = await b.next(m => m.type === 'peer-left');
  assert.equal(left.id, joinedA.id);
  b.close();

  const c = connect(alice.token);
  await c.opened;
  c.send(JSON.stringify({ type: 'join', room }));
  const rejoined = await c.next(m => m.type === 'joined');
  assert.ok(rejoined.history.some(h => h.text === text && h.name === alice.username), 'message persisted and returned as history');
  c.close();
});

test('invalid room names are rejected', { skip }, async () => {
  const ws = connect(bob.token);
  await ws.opened;
  ws.send(JSON.stringify({ type: 'join', room: 'bad room!' }));
  assert.equal((await ws.next(m => m.type === 'error')).type, 'error');
  ws.close();
});

test('signals cannot be sent to peers outside the room', { skip }, async () => {
  const a = connect(alice.token);
  const b = connect(bob.token);
  await Promise.all([a.opened, b.opened]);
  a.send(JSON.stringify({ type: 'join', room: room + '-a' }));
  b.send(JSON.stringify({ type: 'join', room: room + '-b' }));
  await a.next(m => m.type === 'joined');
  const jb = await b.next(m => m.type === 'joined');
  a.send(JSON.stringify({ type: 'signal', to: jb.id, data: { candidate: {} } }));
  await assert.rejects(b.next(m => m.type === 'signal', 800), /timeout/);
  a.close();
  b.close();
});

test('auth endpoints are rate limited per IP', { skip }, async () => {
  const port = PORT + 1;
  await startServer(port, { AUTH_RATE_LIMIT: '3' });
  const url = `http://127.0.0.1:${port}`;
  const statuses = [];
  for (let i = 0; i < 5; i++) statuses.push((await post('/api/login', { username: 'x' + i, password: 'y'.repeat(10) }, url)).status);
  assert.deepEqual(statuses.slice(0, 3), [401, 401, 401]);
  assert.equal(statuses[3], 429);
});
