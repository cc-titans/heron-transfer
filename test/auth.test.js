// The caller check against tokens signed here with a throwaway RSA key and served through a local
// key set, so nothing reaches Entra.
const test = require('node:test');
const assert = require('node:assert/strict');
const { authorize, authSettings } = require('../src/auth');

const TENANT = '11111111-2222-3333-4444-555555555555';
const APP_ID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const AUDIENCE = `api://${APP_ID}`;
const ROLE = 'Transfers.Request';
const V1_ISSUER = `https://sts.windows.net/${TENANT}/`;
const V2_ISSUER = `https://login.microsoftonline.com/${TENANT}/v2.0`;
const CALLER = { oid: '99999999-8888-7777-6666-555555555555', appid: '12345678-1234-1234-1234-123456789012' };

const SETTINGS = { tenantId: TENANT, audience: AUDIENCE, requiredRole: ROLE };

let jose;
let jwks;
let privateKey;
let strangerKey;

test.before(async () => {
  jose = await import('jose');
  const pair = await jose.generateKeyPair('RS256');
  privateKey = pair.privateKey;
  strangerKey = (await jose.generateKeyPair('RS256')).privateKey;
  const jwk = { ...(await jose.exportJWK(pair.publicKey)), kid: 'test-key', alg: 'RS256', use: 'sig' };
  jwks = jose.createLocalJWKSet({ keys: [jwk] });
});

async function sign({ aud = AUDIENCE, iss = V1_ISSUER, roles = [ROLE], exp = '1h', key = privateKey, claims = {} } = {}) {
  const jwt = new jose.SignJWT({ ...CALLER, roles, ...claims })
    .setProtectedHeader({ alg: 'RS256', kid: 'test-key', typ: 'JWT' })
    .setIssuer(iss)
    .setAudience(aud)
    .setIssuedAt();
  jwt.setExpirationTime(exp);
  return jwt.sign(key);
}

function recorder() {
  const lines = [];
  return { lines, log: { info: (m) => lines.push(['info', m]), warn: (m) => lines.push(['warn', m]) } };
}

async function check(headers, settings = SETTINGS) {
  const { lines, log } = recorder();
  const result = await authorize(headers, settings, { jwks, log });
  return { result, lines };
}

function bearer(token) {
  return { authorization: `Bearer ${token}` };
}

function assertUnauthorized({ result, lines }, reason) {
  assert.equal(result.status, 401);
  assert.deepEqual(result.body, { ok: false, error: reason });
  assert.equal(result.headers['WWW-Authenticate'], 'Bearer error="invalid_token"');
  assert.ok(lines.some(([level, m]) => level === 'warn' && m.includes(reason)), `no warning for ${reason}: ${JSON.stringify(lines)}`);
}

test('no audience configured: allowed without a header, and logged as unauthenticated', async () => {
  const { result, lines } = await check({}, { tenantId: '', audience: '', requiredRole: '' });
  assert.equal(result, null);
  assert.equal(lines.length, 1);
  assert.equal(lines[0][0], 'info');
  assert.match(lines[0][1], /not authenticated/);
});

test('audience set but tenant missing: 503 rather than an open gate', async () => {
  const token = await sign();
  const { result } = await check(bearer(token), { tenantId: '', audience: AUDIENCE, requiredRole: ROLE });
  assert.deepEqual(result, { status: 503, body: { ok: false, missing: ['AUTH_TENANT_ID'] } });
});

test('missing Authorization header: 401', async () => {
  assertUnauthorized(await check({}), 'missing_token');
});

test('non-Bearer Authorization header: 401', async () => {
  assertUnauthorized(await check({ authorization: 'Basic dXNlcjpwYXNz' }), 'malformed_token');
});

test('garbage token: 401', async () => {
  assertUnauthorized(await check(bearer('not-a-jwt')), 'malformed_token');
});

test('token signed by another key: 401', async () => {
  assertUnauthorized(await check(bearer(await sign({ key: strangerKey }))), 'bad_signature');
});

test('wrong audience: 401, and the log names the audience the token carried', async () => {
  const outcome = await check(bearer(await sign({ aud: 'api://some-other-api' })));
  assertUnauthorized(outcome, 'wrong_audience');
  assert.ok(outcome.lines.some(([, m]) => m.includes('aud=api://some-other-api')));
});

test('wrong issuer: 401', async () => {
  const otherTenant = 'https://sts.windows.net/00000000-0000-0000-0000-000000000000/';
  assertUnauthorized(await check(bearer(await sign({ iss: otherTenant }))), 'wrong_issuer');
});

test('expired token: 401, beyond the clock tolerance', async () => {
  const fiveMinutesAgo = Math.floor(Date.now() / 1000) - 300;
  assertUnauthorized(await check(bearer(await sign({ exp: fiveMinutesAgo }))), 'token_expired');
});

test('token expired within the clock tolerance: still allowed', async () => {
  const tenSecondsAgo = Math.floor(Date.now() / 1000) - 10;
  const { result } = await check(bearer(await sign({ exp: tenSecondsAgo })));
  assert.equal(result, null);
});

test('v1 token (aud api://<appId>, sts.windows.net issuer) with the role: allowed', async () => {
  const { result, lines } = await check(bearer(await sign({ aud: AUDIENCE, iss: V1_ISSUER })));
  assert.equal(result, null);
  assert.ok(lines.some(([level, m]) => level === 'info' && m.includes(`oid=${CALLER.oid}`)));
});

test('v2 token (aud <appId>, v2 issuer) with the role: allowed', async () => {
  const { result } = await check(bearer(await sign({ aud: APP_ID, iss: V2_ISSUER, claims: { appid: undefined, azp: CALLER.appid } })));
  assert.equal(result, null);
});

test('valid token without the role: 403 missing_role', async () => {
  const { result, lines } = await check(bearer(await sign({ roles: ['Something.Else'] })));
  assert.deepEqual(result, { status: 403, body: { ok: false, error: 'missing_role' } });
  assert.ok(lines.some(([level, m]) => level === 'warn' && m.includes('missing_role') && m.includes(`appid=${CALLER.appid}`)));
});

test('valid token without any roles claim: 403 missing_role', async () => {
  const { result } = await check(bearer(await sign({ claims: { roles: undefined } })));
  assert.equal(result.status, 403);
});

test('no required role configured: any valid token for the audience is allowed', async () => {
  const { result } = await check(bearer(await sign({ roles: [] })), { ...SETTINGS, requiredRole: '' });
  assert.equal(result, null);
});

test('headers given as a Fetch Headers object, as the Functions runtime does', async () => {
  const { result } = await check(new Headers(bearer(await sign())));
  assert.equal(result, null);
});

test('the token never reaches the log, whatever the outcome', async () => {
  const tokens = [
    await sign(),
    await sign({ roles: [] }),
    await sign({ aud: 'api://other' }),
    await sign({ key: strangerKey }),
  ];
  for (const token of tokens) {
    const { lines } = await check(bearer(token));
    assert.ok(lines.length > 0);
    for (const [, line] of lines) {
      assert.ok(!line.includes(token), 'token logged');
      assert.ok(!line.includes(token.split('.')[2]), 'signature logged');
    }
  }
});

test('claims cannot inject text into the log line', async () => {
  const token = await sign({ roles: [], claims: { oid: 'x\nFAKE LOG LINE "quoted"' } });
  const { lines } = await check(bearer(token));
  for (const [, line] of lines) assert.ok(!line.includes('\n') && !line.includes('"'));
});

test('authSettings trims values and lower-cases the tenant', () => {
  const s = authSettings({ AUTH_TENANT_ID: ` ${TENANT.toUpperCase()} `, AUTH_AUDIENCE: ` ${AUDIENCE} `, AUTH_REQUIRED_ROLE: ROLE });
  assert.deepEqual(s, { tenantId: TENANT, audience: AUDIENCE, requiredRole: ROLE });
  assert.deepEqual(authSettings({}), { tenantId: '', audience: '', requiredRole: '' });
});
