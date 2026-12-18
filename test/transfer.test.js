// The Function handlers, called directly with the settings they read from the environment.
// None of these paths reaches Azure: each one answers before any storage or Entra call.
const test = require('node:test');
const assert = require('node:assert/strict');
const { health, transfer } = require('../src/functions/transfer');

const SETTING_NAMES = [
  'SOURCE_ACCOUNT', 'SOURCE_CONTAINER', 'TARGET_ACCOUNT', 'TARGET_CONTAINER',
  'AUTH_TENANT_ID', 'AUTH_AUDIENCE', 'AUTH_REQUIRED_ROLE',
];
const STORAGE = { SOURCE_ACCOUNT: 'stsrc', SOURCE_CONTAINER: 'trials', TARGET_ACCOUNT: 'stdst', TARGET_CONTAINER: 'videos-dev' };

function withEnv(values, fn) {
  return async () => {
    const saved = Object.fromEntries(SETTING_NAMES.map((k) => [k, process.env[k]]));
    for (const k of SETTING_NAMES) delete process.env[k];
    Object.assign(process.env, values);
    try {
      await fn();
    } finally {
      for (const k of SETTING_NAMES) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
    }
  };
}

function fakeContext() {
  const lines = [];
  return { lines, info: (m) => lines.push(['info', m]), warn: (m) => lines.push(['warn', m]) };
}

function fakeRequest(headers = {}) {
  return { headers: new Headers(headers), json: async () => ({}) };
}

test('health: 503 naming the storage settings that are missing', withEnv({ SOURCE_ACCOUNT: 'stsrc', TARGET_CONTAINER: 'videos-dev' }, async () => {
  const res = await health();
  assert.equal(res.status, 503);
  assert.deepEqual(res.jsonBody, { ok: false, missing: ['SOURCE_CONTAINER', 'TARGET_ACCOUNT'] });
}));

test('health: 503 when the caller check has an audience but no tenant', withEnv({ ...STORAGE, AUTH_AUDIENCE: 'api://x' }, async () => {
  const res = await health();
  assert.equal(res.status, 503);
  assert.deepEqual(res.jsonBody, { ok: false, missing: ['AUTH_TENANT_ID'] });
}));

test('health: ok with what is copied where', withEnv(STORAGE, async () => {
  const res = await health();
  assert.equal(res.status, undefined);
  assert.deepEqual(res.jsonBody, { ok: true, source: 'stsrc/trials', target: 'stdst/videos-dev' });
}));

test('transfer: 401 with WWW-Authenticate before any setting is checked', withEnv({ AUTH_TENANT_ID: '11111111-2222-3333-4444-555555555555', AUTH_AUDIENCE: 'api://x', AUTH_REQUIRED_ROLE: 'Transfers.Request' }, async () => {
  const context = fakeContext();
  const res = await transfer(fakeRequest(), context);
  assert.equal(res.status, 401);
  assert.equal(res.headers['WWW-Authenticate'], 'Bearer error="invalid_token"');
  assert.deepEqual(res.jsonBody, { ok: false, error: 'missing_token' });
  assert.ok(context.lines.some(([level, m]) => level === 'warn' && m.includes('missing_token')));
}));

test('transfer: 503 when the caller check has an audience but no tenant', withEnv({ ...STORAGE, AUTH_AUDIENCE: 'api://x' }, async () => {
  const res = await transfer(fakeRequest(), fakeContext());
  assert.equal(res.status, 503);
  assert.deepEqual(res.jsonBody, { ok: false, missing: ['AUTH_TENANT_ID'] });
}));

test('transfer: open gate goes on to the storage settings, logged as unauthenticated', withEnv({}, async () => {
  const context = fakeContext();
  const res = await transfer(fakeRequest(), context);
  assert.equal(res.status, 503);
  assert.deepEqual(res.jsonBody.missing, ['SOURCE_ACCOUNT', 'SOURCE_CONTAINER', 'TARGET_ACCOUNT', 'TARGET_CONTAINER']);
  assert.ok(context.lines.some(([level, m]) => level === 'info' && m.includes('not authenticated')));
}));
