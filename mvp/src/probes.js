// The three probes. Each returns { status, body }: the HTTP status says at once how the probe
// ended, the body says what was tried. No token, header or error message ever goes into a body.
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const dns = require('node:dns');
const { BlobServiceClient } = require('@azure/storage-blob');
const { classifyError } = require('./classify');

const BLOB_TIMEOUT_MS = 8000;
const TOKEN_TIMEOUT_MS = 10000;
// The transfer API answers once the batch is copied, which takes longer than a listing.
const TRANSFER_TIMEOUT_MS = 25000;
const DNS_TIMEOUT_MS = 2000;
const EXCERPT_BYTES = 2048;
// Read past the excerpt so a token echoed near its end is redacted before the cut.
const READ_LIMIT_BYTES = 8192;
const TRANSFER_PAYLOAD = Object.freeze({ prefix: 'flight-', limit: 5 });

function notConfigured(target, missing) {
  return { status: 503, body: { target, ok: false, reason: 'not_configured', missing } };
}

// One List Blobs call for at most one blob: enough to prove the read right.
async function listOneBlob(account, container, credential) {
  // No keep-alive: an NSG only filters new flows, so a pooled connection would keep answering
  // after the player closed the path. One try only: retries would turn a DNS failure into a timeout.
  const service = new BlobServiceClient(`https://${account}.blob.core.windows.net`, credential, {
    keepAliveOptions: { enable: false },
    retryOptions: { maxTries: 1 },
  });
  const pages = service.getContainerClient(container)
    .listBlobsFlat({ abortSignal: AbortSignal.timeout(BLOB_TIMEOUT_MS) })
    .byPage({ maxPageSize: 1 });
  await pages.next();
}

async function probeBlob(target, { account, container, accountVariable }, deps) {
  if (!account) return notConfigured(target, [accountVariable]);
  try {
    await deps.listOneBlob(account, container, deps.getCredential());
    return { status: 200, body: { target, ok: true, account, container } };
  } catch (err) {
    const { reason, status, error } = classifyError(err);
    return { status, body: { target, ok: false, reason, error, account, container } };
  }
}

function hostOf(url) {
  return url.hostname.replace(/^\[(.*)\]$/, '$1');
}

// POST without a connection pool. Resolves with the upstream status and at most READ_LIMIT_BYTES
// of its body; rejects only when no response came, with the resolved address attached if known.
function postJson(url, payload, headers, timeoutMs) {
  return new Promise((resolve, reject) => {
    const data = Buffer.from(JSON.stringify(payload));
    const client = url.protocol === 'http:' ? http : https;
    const host = hostOf(url);
    let address = net.isIP(host) ? host : undefined;
    let status;
    let truncated = false;
    let size = 0;
    const chunks = [];
    let settled = false;

    const finish = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err && status === undefined) {
        if (err.address === undefined && address) err.address = address;
        reject(err);
        return;
      }
      if (err) truncated = true;
      resolve({ status, address, truncated, body: Buffer.concat(chunks) });
    };

    const req = client.request(url, {
      method: 'POST',
      agent: false,
      headers: {
        'content-type': 'application/json',
        'content-length': data.length,
        accept: 'application/json',
        ...headers,
      },
    }, (res) => {
      status = res.statusCode;
      res.on('data', (chunk) => {
        chunks.push(chunk);
        size += chunk.length;
        if (size > READ_LIMIT_BYTES) {
          truncated = true;
          res.destroy();
        }
      });
      res.on('end', () => finish());
      res.on('close', () => finish());
      res.on('error', (err) => finish(err));
    });
    req.on('socket', (socket) => {
      socket.on('lookup', (err, resolved) => { if (!err && resolved) address = resolved; });
      socket.on('connect', () => { address = socket.remoteAddress || address; });
    });
    req.on('error', (err) => finish(err));
    const timer = setTimeout(() => {
      const err = Object.assign(new Error(`No answer within ${timeoutMs} ms`), { code: 'ETIMEDOUT' });
      req.destroy(err);
      finish(err);
    }, timeoutMs);
    req.end(data);
  });
}

// Best effort: the address the host resolves to, or null. Skipped when resolution itself failed.
async function resolveQuietly(host, code) {
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return null;
  if (net.isIP(host)) return host;
  const lookup = dns.promises.lookup(host).then((r) => r.address, () => null);
  const timeout = new Promise((done) => setTimeout(done, DNS_TIMEOUT_MS, null).unref());
  return Promise.race([lookup, timeout]);
}

const JWT_LIKE = /eyJ[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]*){0,2}/g;

// The upstream body is shown, never a token: the exact token and anything JWT-shaped are
// redacted before the cut, so the cut cannot leave half a token behind.
function excerpt(buffer, token) {
  let text = buffer.toString('utf8');
  if (token) text = text.split(token).join('[redacted]');
  text = text.replace(JWT_LIKE, '[redacted]');
  const bytes = Buffer.from(text, 'utf8');
  const truncated = bytes.length > EXCERPT_BYTES;
  if (truncated) text = bytes.subarray(0, EXCERPT_BYTES).toString('utf8');
  return { text, truncated };
}

function asJsonOrText(text, complete) {
  if (!complete) return text;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

// A probe mirrors the upstream status, except where HTTP forbids a body.
function mirroredStatus(status) {
  return status < 200 || status === 204 || status === 205 || status === 304 ? 200 : status;
}

function scopeFor(audience) {
  const base = audience.replace(/\/+$/, '');
  return base.endsWith('/.default') ? base : `${base}/.default`;
}

function transferUrl(base) {
  const url = new URL(base);
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new TypeError('Unsupported protocol');
  url.pathname = `${url.pathname.replace(/\/+$/, '')}/api/transfers`;
  return url;
}

async function probeTransfer({ url: baseUrl, audience }, { withToken, ...deps }) {
  const target = 'transfer';
  const missing = [];
  if (!baseUrl) missing.push('TRANSFER_API_URL');
  if (withToken && !audience) missing.push('TRANSFER_API_AUDIENCE');
  if (missing.length) return notConfigured(target, missing);

  let url;
  try {
    url = transferUrl(baseUrl);
  } catch {
    return { status: 503, body: { target, ok: false, reason: 'not_configured', error: 'INVALID_URL', missing: ['TRANSFER_API_URL'] } };
  }
  const auth = withToken ? 'bearer' : 'none';
  const host = hostOf(url);

  const headers = {};
  let token;
  if (withToken) {
    try {
      token = (await deps.getCredential().getToken(scopeFor(audience),
        { abortSignal: AbortSignal.timeout(TOKEN_TIMEOUT_MS) })).token;
      headers.authorization = `Bearer ${token}`;
    } catch (err) {
      const { reason, status, error } = classifyError(err);
      return { status, body: { target, ok: false, reason, stage: 'token', error, auth, host } };
    }
  }

  try {
    const res = await deps.postJson(url, TRANSFER_PAYLOAD, headers, TRANSFER_TIMEOUT_MS);
    const { text, truncated } = excerpt(res.body, token);
    const complete = !truncated && !res.truncated;
    return {
      status: mirroredStatus(res.status),
      body: {
        target,
        ok: res.status >= 200 && res.status < 300,
        status: res.status,
        auth,
        host,
        address: res.address ?? null,
        body: asJsonOrText(text, complete),
        truncated: !complete,
      },
    };
  } catch (err) {
    const { reason, status, error } = classifyError(err);
    const address = err.address ?? await resolveQuietly(host, error);
    return { status, body: { target, ok: false, reason, stage: 'request', error, auth, host, address } };
  }
}

module.exports = {
  probeBlob, probeTransfer, listOneBlob, postJson, excerpt, scopeFor, transferUrl,
  EXCERPT_BYTES, TRANSFER_PAYLOAD,
};
