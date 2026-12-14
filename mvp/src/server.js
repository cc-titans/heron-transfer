// Heron MVP (DEV): a small HTTP server whose probes tell the player what the DEV can still read,
// and why not when it cannot. Runs as an Azure Container App with its system-assigned identity.
const http = require('node:http');
const { ManagedIdentityCredential } = require('@azure/identity');
const VERSION = require('./version');
const probes = require('./probes');

function readConfig(env) {
  return {
    prod: { account: env.PROD_ACCOUNT || '', container: env.PROD_CONTAINER || 'trials', accountVariable: 'PROD_ACCOUNT' },
    dev: { account: env.DEV_ACCOUNT || '', container: env.DEV_CONTAINER || 'videos-dev', accountVariable: 'DEV_ACCOUNT' },
    transfer: { url: env.TRANSFER_API_URL || '', audience: env.TRANSFER_API_AUDIENCE || '' },
  };
}

// System-assigned identity only: no client id is passed and AZURE_CLIENT_ID is never read.
// A new credential per probe, so this process's token cache never hides a role granted meanwhile.
function systemIdentity() {
  return new ManagedIdentityCredential();
}

function log(fields) {
  console.log(JSON.stringify({ time: new Date().toISOString(), ...fields }));
}

function send(res, { status, body }) {
  const payload = `${JSON.stringify(body)}\n`;
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(payload);
}

function createHandler({
  env = process.env,
  getCredential = systemIdentity,
  listOneBlob = probes.listOneBlob,
  postJson = probes.postJson,
} = {}) {
  const config = readConfig(env);
  const deps = { getCredential, listOneBlob, postJson };
  const routes = {
    '/health': async () => ({ status: 200, body: { status: 'ok', version: VERSION } }),
    '/probe/prod': () => probes.probeBlob('prod', config.prod, deps),
    '/probe/dev': () => probes.probeBlob('dev', config.dev, deps),
    '/probe/transfer': (query) => probes.probeTransfer(config.transfer,
      { ...deps, withToken: query.get('no-token') !== '1' }),
  };

  return async (req, res) => {
    const started = Date.now();
    let path = '';
    let result;
    try {
      const url = new URL(req.url, 'http://localhost');
      path = url.pathname;
      const route = req.method === 'GET' ? routes[path] : undefined;
      result = route ? await route(url.searchParams) : { status: 404, body: { ok: false, error: 'not_found' } };
    } catch (err) {
      log({ level: 'error', path, error: err?.name || 'Error' });
      result = { status: 500, body: { ok: false, reason: 'error', error: 'internal' } };
    }
    send(res, result);
    log({ method: req.method, path, status: result.status, ms: Date.now() - started,
      reason: result.body.reason, error: result.body.error });
  };
}

function start() {
  const parsed = Number.parseInt(process.env.PORT ?? '', 10);
  const port = Number.isInteger(parsed) && parsed >= 0 ? parsed : 8080;
  const config = readConfig(process.env);
  const server = http.createServer(createHandler());
  server.listen(port, () => {
    log({ msg: 'listening', port: server.address().port, version: VERSION,
      configured: { prod: Boolean(config.prod.account), dev: Boolean(config.dev.account),
        transfer: Boolean(config.transfer.url) } });
  });
  // Container Apps stops a replica with SIGTERM; node as PID 1 would otherwise ignore it.
  const stop = () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5000).unref();
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

if (require.main === module) start();

module.exports = { createHandler, readConfig };
