// Probes run in process against fakes: a stub identity, a stub blob lister and a local HTTP
// server standing in for the transfer API. Nothing here reaches Azure.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { createHandler } = require('../src/server');

const FAKE_TOKEN = 'eyJhbGciOiJSUzI1NiJ9.eyJhdWQiOiJhcGk6Ly9oZXJvbiJ9.c2lnbmF0dXJlLW9mLXRoZS1mYWtlLXRva2Vu';

function fakeIdentity({ fail } = {}) {
  const scopes = [];
  return {
    scopes,
    getCredential: () => ({
      getToken: async (scope) => {
        scopes.push(scope);
        if (fail) throw fail;
        return { token: FAKE_TOKEN, expiresOnTimestamp: Date.now() + 3600e3 };
      },
    }),
  };
}

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

async function serve(handler) {
  const server = http.createServer(handler);
  const port = await listen(server);
  return { server, base: `http://127.0.0.1:${port}` };
}

async function call(base, route) {
  const res = await fetch(`${base}${route}`);
  return { status: res.status, body: await res.json(), raw: res };
}

// The transfer API stand-in: records what it got, answers what the test asks.
async function fakeTransferApi(answer) {
  const seen = [];
  const api = await serve((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, authorization: req.headers.authorization, body: JSON.parse(body) });
      answer(req, res);
    });
  });
  return { ...api, seen };
}

test('blob probes report success and classified refusals', async (t) => {
  const outcomes = new Map();
  const listOneBlob = async (account) => {
    const outcome = outcomes.get(account);
    if (outcome) throw outcome;
  };
  const env = { PROD_ACCOUNT: 'stprod', DEV_ACCOUNT: 'stdev' };
  const { server, base } = await serve(createHandler({ env, listOneBlob, ...fakeIdentity() }));
  t.after(() => server.close());

  await t.test('success answers 200 with account and default containers', async () => {
    assert.deepEqual(await call(base, '/probe/prod').then((r) => [r.status, r.body]),
      [200, { target: 'prod', ok: true, account: 'stprod', container: 'trials' }]);
    assert.deepEqual(await call(base, '/probe/dev').then((r) => [r.status, r.body]),
      [200, { target: 'dev', ok: true, account: 'stdev', container: 'videos-dev' }]);
  });

  await t.test('a missing role answers 403 permission with the Azure code', async () => {
    outcomes.set('stprod', Object.assign(new Error('This request is not authorized'),
      { statusCode: 403, code: 'AuthorizationPermissionMismatch' }));
    const { status, body } = await call(base, '/probe/prod');
    assert.equal(status, 403);
    assert.deepEqual(body, { target: 'prod', ok: false, reason: 'permission', error: 'AuthorizationPermissionMismatch',
      account: 'stprod', container: 'trials' });
  });

  await t.test('a DNS failure answers 504 network', async () => {
    outcomes.set('stdev', Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' }));
    const { status, body } = await call(base, '/probe/dev');
    assert.equal(status, 504);
    assert.equal(body.reason, 'network');
    assert.equal(body.error, 'ENOTFOUND');
  });

  await t.test('anything else answers 502 error, without the message', async () => {
    outcomes.set('stdev', Object.assign(new Error('The specified container does not exist.'),
      { statusCode: 404, code: 'ContainerNotFound' }));
    const { status, body } = await call(base, '/probe/dev');
    assert.equal(status, 502);
    assert.equal(body.reason, 'error');
    assert.equal(body.error, 'ContainerNotFound');
    assert.ok(!JSON.stringify(body).includes('does not exist'));
  });
});

test('transfer probe', async (t) => {
  await t.test('sends a token for the audience and mirrors the upstream answer', async () => {
    const api = await fakeTransferApi((req, res) => {
      res.writeHead(202, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ copied: ['flight-001.mp4'], failed: [] }));
    });
    t.after(() => api.server.close());
    const identity = fakeIdentity();
    const env = { TRANSFER_API_URL: `${api.base}/`, TRANSFER_API_AUDIENCE: 'api://heron-transfer' };
    const { server, base } = await serve(createHandler({ env, ...identity }));
    t.after(() => server.close());

    const { status, body } = await call(base, '/probe/transfer');
    assert.equal(status, 202);
    assert.deepEqual(body, { target: 'transfer', ok: true, status: 202, auth: 'bearer', host: '127.0.0.1',
      address: '127.0.0.1', body: { copied: ['flight-001.mp4'], failed: [] }, truncated: false });
    assert.deepEqual(identity.scopes, ['api://heron-transfer/.default']);
    assert.deepEqual(api.seen, [{ method: 'POST', url: '/api/transfers', authorization: `Bearer ${FAKE_TOKEN}`,
      body: { prefix: 'flight-', limit: 5 } }]);
  });

  await t.test('?no-token=1 sends no token and shows the 401', async () => {
    const api = await fakeTransferApi((req, res) => {
      res.writeHead(req.headers.authorization ? 202 : 401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ statusCode: 401, message: 'Access denied due to missing token.' }));
    });
    t.after(() => api.server.close());
    const identity = fakeIdentity();
    // The audience is not needed without a token.
    const { server, base } = await serve(createHandler({ env: { TRANSFER_API_URL: api.base }, ...identity }));
    t.after(() => server.close());

    const { status, body } = await call(base, '/probe/transfer?no-token=1');
    assert.equal(status, 401);
    assert.equal(body.ok, false);
    assert.equal(body.status, 401);
    assert.equal(body.auth, 'none');
    assert.equal(body.body.message, 'Access denied due to missing token.');
    assert.equal(api.seen[0].authorization, undefined);
    assert.deepEqual(identity.scopes, []);
  });

  await t.test('never returns the token, even echoed or cut in half by the upstream', async () => {
    const otherJwt = 'eyJ0eXAiOiJKV1QifQ.eyJyb2xlcyI6WyJUcmFuc2Zlci5SdW4iXX0.b3RoZXItc2lnbmF0dXJl';
    const api = await fakeTransferApi((req, res) => {
      res.writeHead(400, { 'content-type': 'text/plain' });
      // The echoed token straddles the 2 KB cut; another JWT-shaped string follows it.
      res.end(`${'x'.repeat(2048 - 40)}${req.headers.authorization} ${otherJwt} ${'y'.repeat(100)}`);
    });
    t.after(() => api.server.close());
    const env = { TRANSFER_API_URL: api.base, TRANSFER_API_AUDIENCE: 'api://heron-transfer' };
    const { server, base } = await serve(createHandler({ env, ...fakeIdentity() }));
    t.after(() => server.close());

    const res = await fetch(`${base}/probe/transfer`);
    const text = await res.text();
    assert.equal(res.status, 400);
    for (const jwt of [FAKE_TOKEN, otherJwt]) {
      for (const part of jwt.split('.')) assert.ok(!text.includes(part.slice(0, 12)), 'token fragment leaked');
    }
    const body = JSON.parse(text);
    assert.equal(body.truncated, true);
    assert.ok(Buffer.byteLength(body.body) <= 2048);
  });

  await t.test('bounds a large upstream body to 2 KB', async () => {
    const api = await fakeTransferApi((req, res) => {
      res.writeHead(500, { 'content-type': 'text/plain' });
      res.end('z'.repeat(64 * 1024));
    });
    t.after(() => api.server.close());
    const { server, base } = await serve(createHandler({ env: { TRANSFER_API_URL: api.base }, ...fakeIdentity() }));
    t.after(() => server.close());

    const { status, body } = await call(base, '/probe/transfer?no-token=1');
    assert.equal(status, 500);
    assert.equal(body.body, 'z'.repeat(2048));
    assert.equal(body.truncated, true);
  });

  await t.test('a refused connection answers 504 network with host and address', async () => {
    const closed = http.createServer();
    const port = await listen(closed);
    await new Promise((done) => closed.close(done));
    const { server, base } = await serve(createHandler({ env: { TRANSFER_API_URL: `http://127.0.0.1:${port}` },
      ...fakeIdentity() }));
    t.after(() => server.close());

    const { status, body } = await call(base, '/probe/transfer?no-token=1');
    assert.equal(status, 504);
    assert.deepEqual(body, { target: 'transfer', ok: false, reason: 'network', stage: 'request', error: 'ECONNREFUSED',
      auth: 'none', host: '127.0.0.1', address: '127.0.0.1' });
  });

  await t.test('a name that does not resolve answers 504 network with the host', async () => {
    const { server, base } = await serve(createHandler({ env: { TRANSFER_API_URL: 'http://heron-transfer.invalid' },
      ...fakeIdentity() }));
    t.after(() => server.close());

    const { status, body } = await call(base, '/probe/transfer?no-token=1');
    assert.equal(status, 504);
    assert.equal(body.reason, 'network');
    assert.ok(['ENOTFOUND', 'EAI_AGAIN'].includes(body.error), body.error);
    assert.equal(body.host, 'heron-transfer.invalid');
    assert.equal(body.address, null);
  });

  await t.test('a token failure answers 502 at the token stage, with the AADSTS code only', async () => {
    const fail = Object.assign(new Error('AADSTS500011: The resource principal named api://nope was not found.'),
      { name: 'AuthenticationError', statusCode: 400 });
    const env = { TRANSFER_API_URL: 'http://127.0.0.1:9', TRANSFER_API_AUDIENCE: 'api://nope' };
    const { server, base } = await serve(createHandler({ env, ...fakeIdentity({ fail }) }));
    t.after(() => server.close());

    const { status, body } = await call(base, '/probe/transfer');
    assert.equal(status, 502);
    assert.deepEqual(body, { target: 'transfer', ok: false, reason: 'error', stage: 'token', error: 'AADSTS500011',
      auth: 'bearer', host: '127.0.0.1' });
  });

  await t.test('an unusable URL is not configured', async () => {
    const { server, base } = await serve(createHandler({ env: { TRANSFER_API_URL: 'not a url' }, ...fakeIdentity() }));
    t.after(() => server.close());

    const { status, body } = await call(base, '/probe/transfer?no-token=1');
    assert.equal(status, 503);
    assert.equal(body.reason, 'not_configured');
    assert.equal(body.error, 'INVALID_URL');
  });
});
