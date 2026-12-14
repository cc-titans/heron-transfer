// Starts the real server as a child process with none of its variables set.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawn } = require('node:child_process');

const SERVER = path.join(__dirname, '..', 'src', 'server.js');

function startServer() {
  // Only what the OS needs to start node: no PROD_*, DEV_*, TRANSFER_* or identity variables.
  const env = { PORT: '0' };
  for (const key of ['PATH', 'Path', 'SystemRoot', 'TEMP', 'TMP']) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  const child = spawn(process.execPath, [SERVER], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  return new Promise((resolve, reject) => {
    let out = '';
    child.stdout.on('data', (chunk) => {
      out += chunk;
      for (const line of out.split('\n')) {
        try {
          const entry = JSON.parse(line);
          if (entry.msg === 'listening') resolve({ child, port: entry.port, startup: entry });
        } catch { /* partial line */ }
      }
    });
    child.stderr.on('data', (chunk) => process.stderr.write(chunk));
    child.on('exit', (code) => reject(new Error(`server exited with ${code}`)));
  });
}

test('server without variables', async (t) => {
  const { child, port, startup } = await startServer();
  t.after(() => child.kill());
  const base = `http://127.0.0.1:${port}`;

  await t.test('startup log says nothing is configured', () => {
    assert.deepEqual(startup.configured, { prod: false, dev: false, transfer: false });
  });

  await t.test('GET /health answers 200 with the version', async () => {
    const res = await fetch(`${base}/health`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /^application\/json/);
    assert.deepEqual(await res.json(), { status: 'ok', version: '1.3' });
  });

  const probes = [
    ['/probe/prod', 'prod', ['PROD_ACCOUNT']],
    ['/probe/dev', 'dev', ['DEV_ACCOUNT']],
    ['/probe/transfer', 'transfer', ['TRANSFER_API_URL', 'TRANSFER_API_AUDIENCE']],
    ['/probe/transfer?no-token=1', 'transfer', ['TRANSFER_API_URL']],
  ];
  for (const [route, target, missing] of probes) {
    await t.test(`GET ${route} answers 503 not_configured`, async () => {
      const res = await fetch(`${base}${route}`);
      assert.equal(res.status, 503);
      assert.deepEqual(await res.json(), { target, ok: false, reason: 'not_configured', missing });
    });
  }

  for (const [method, route] of [['GET', '/'], ['GET', '/probe'], ['GET', '/probe/other'], ['POST', '/health']]) {
    await t.test(`${method} ${route} answers 404`, async () => {
      const res = await fetch(`${base}${route}`, { method });
      assert.equal(res.status, 404);
      assert.deepEqual(await res.json(), { ok: false, error: 'not_found' });
    });
  }
});
