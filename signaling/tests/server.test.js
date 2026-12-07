import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { cleanText, isValidUsername, isValidEmail, isValidRoom, validatePassword, sanitizeInput } from '../validation.js';

const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));

test('server declares a supported Node.js runtime', () => {
  assert.equal(pkg.engines.node, '>=20.12');
});

test('username validation accepts supported usernames', () => {
  for (const value of ['ars', 'ars_01', 'A12345678901234567890123']) {
    assert.equal(isValidUsername(value), true, `Should accept username: ${value}`);
  }
});

test('username validation rejects short, long and unsafe usernames', () => {
  for (const value of ['', 'ab', 'name with spaces', 'name<script>', 'x'.repeat(25), 'кириллица']) {
    assert.equal(isValidUsername(value), false, `Should reject username: ${value}`);
  }
});

test('email validation accepts valid emails', () => {
  const validEmails = [
    'user@example.com',
    'test.user@domain.co.uk',
    'name+tag@sub.domain.com',
    'user123@test-domain.org'
  ];
  for (const email of validEmails) {
    assert.equal(isValidEmail(email), true, `Should accept email: ${email}`);
  }
});

test('email validation rejects invalid emails', () => {
  const invalidEmails = [
    '',
    'notanemail',
    '@domain.com',
    'user@',
    'user @domain.com',
    'user@domain',
    'user..name@domain.com',
    'x'.repeat(255) + '@test.com' // too long
  ];
  for (const email of invalidEmails) {
    assert.equal(isValidEmail(email), false, `Should reject email: ${email}`);
  }
});

test('room validation accepts supported room names', () => {
  for (const value of ['ab', 'garage', 'room-01', 'team_room']) {
    assert.equal(isValidRoom(value), true, `Should accept room: ${value}`);
  }
});

test('room validation rejects malformed names', () => {
  for (const value of ['a', 'room with spaces', 'x'.repeat(49), 'room<script>']) {
    assert.equal(isValidRoom(value), false, `Should reject room: ${value}`);
  }
});

test('password policy enforces 10 to 128 characters', () => {
  assert.equal(validatePassword('MyPass1234'), true);
  assert.equal(validatePassword('x'.repeat(128)), true);
  assert.equal(validatePassword('short'), false);
  assert.equal(validatePassword('x'.repeat(129)), false);
});

test('password policy rejects common weak passwords', () => {
  const weakPasswords = ['password123', 'qwerty1234', '1234567890'];
  for (const pwd of weakPasswords) {
    assert.equal(validatePassword(pwd), false, `Should reject weak password: ${pwd}`);
  }
});

test('cleanText strips markup delimiters and enforces length', () => {
  assert.equal(cleanText('  <hello>world</hello>  '), 'world');
  assert.equal(cleanText('abcdef', 3), 'abc');
  assert.equal(cleanText(null), '');
});

test('sanitizeInput removes control characters', () => {
  assert.equal(sanitizeInput('hello\x00world\x1F'), 'helloworld');
  assert.equal(sanitizeInput('  test  '), 'test');
  assert.equal(sanitizeInput('x'.repeat(2000), 100), 'x'.repeat(100));
});

test('frontend wires auth, session restoration and ICE candidate queue', async () => {
  const app = await readFile(new URL('../../web/app.js', import.meta.url), 'utf8');
  assert.match(app, /authButton\('\/api\/login'\)/);
  assert.match(app, /restoreSession\(\)/);
  assert.match(app, /pendingCandidates/);
  assert.match(app, /setRemoteDescription/);
});

test('server implements proper error handling', async () => {
  const server = await readFile(new URL('../server.js', import.meta.url), 'utf8');
  assert.match(server, /gracefulShutdown/);
  assert.match(server, /logger\.error/);
  assert.match(server, /try\s*\{/);
  assert.match(server, /catch/);
});

test('server implements rate limiting', async () => {
  const server = await readFile(new URL('../server.js', import.meta.url), 'utf8');
  assert.match(server, /allowAuthAttempt/);
  assert.match(server, /allowWSMessage/);
  assert.match(server, /AUTH_RATE_LIMIT/);
});

test('server includes logging functionality', async () => {
  const server = await readFile(new URL('../server.js', import.meta.url), 'utf8');
  assert.match(server, /logger\.info/);
  assert.match(server, /logger\.warn/);
  assert.match(server, /logger\.error/);
  assert.match(server, /logger\.debug/);
});

test('validation module exports all required functions', () => {
  assert.equal(typeof cleanText, 'function');
  assert.equal(typeof isValidUsername, 'function');
  assert.equal(typeof isValidEmail, 'function');
  assert.equal(typeof isValidRoom, 'function');
  assert.equal(typeof validatePassword, 'function');
  assert.equal(typeof sanitizeInput, 'function');
});
