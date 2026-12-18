// Copies blobs from SOURCE_ACCOUNT/SOURCE_CONTAINER to TARGET_ACCOUNT/TARGET_CONTAINER with the
// Function's managed identity. POST /api/transfers checks its caller only when AUTH_AUDIENCE is
// set: an Entra token for that audience carrying AUTH_REQUIRED_ROLE (see src/auth.js). Left unset,
// anyone who can reach the Function can start a transfer.
const { app } = require('@azure/functions');
const { ManagedIdentityCredential } = require('@azure/identity');
const { BlobServiceClient } = require('@azure/storage-blob');
const { authorize, authSettings, missingAuthSettings } = require('../auth');

const MAX_BLOBS = 100;

const STORAGE_SETTINGS = ['SOURCE_ACCOUNT', 'SOURCE_CONTAINER', 'TARGET_ACCOUNT', 'TARGET_CONTAINER'];

// `missing` names app settings, the names an operator has to set.
function settings(env = process.env) {
  const s = {
    sourceAccount: env.SOURCE_ACCOUNT, sourceContainer: env.SOURCE_CONTAINER,
    targetAccount: env.TARGET_ACCOUNT, targetContainer: env.TARGET_CONTAINER,
  };
  return { s, missing: STORAGE_SETTINGS.filter((name) => !env[name]) };
}

function container(account, name) {
  // AZURE_CLIENT_ID selects a user-assigned identity; empty means the system-assigned one.
  const credential = new ManagedIdentityCredential(process.env.AZURE_CLIENT_ID ? { clientId: process.env.AZURE_CLIENT_ID } : undefined);
  return new BlobServiceClient(`https://${account}.blob.core.windows.net`, credential).getContainerClient(name);
}

async function health() {
  const { s, missing } = settings();
  // A half-configured caller check refuses every transfer, so it counts as a missing setting.
  missing.push(...missingAuthSettings(authSettings()));
  if (missing.length) return { status: 503, jsonBody: { ok: false, missing } };
  return { jsonBody: { ok: true, source: `${s.sourceAccount}/${s.sourceContainer}`, target: `${s.targetAccount}/${s.targetContainer}` } };
}

async function transfer(req, context) {
  // Checked before anything else, so an unauthorized caller learns nothing about the settings.
  const denied = await authorize(req.headers, authSettings(), { log: context });
  if (denied) return { status: denied.status, headers: denied.headers, jsonBody: denied.body };

  const { s, missing } = settings();
  if (missing.length) return { status: 503, jsonBody: { ok: false, missing } };
  let body = {};
  try { body = await req.json(); } catch { /* an empty body copies everything, up to the limit */ }
  const prefix = typeof body.prefix === 'string' ? body.prefix : undefined;
  const limit = Math.min(Number.isInteger(body.limit) && body.limit > 0 ? body.limit : 20, MAX_BLOBS);

  const source = container(s.sourceAccount, s.sourceContainer);
  const target = container(s.targetAccount, s.targetContainer);
  const copied = [];
  const failed = [];
  for await (const blob of source.listBlobsFlat({ prefix })) {
    if (copied.length + failed.length >= limit) break;
    try {
      // Streamed through the Function: a server-side copy would need the target to read the
      // source, i.e. a second identity grant on the source account.
      const download = await source.getBlobClient(blob.name).download();
      await target.getBlockBlobClient(blob.name).uploadStream(download.readableStreamBody, 4 * 1024 * 1024, 4, {
        blobHTTPHeaders: { blobContentType: download.contentType },
      });
      copied.push(blob.name);
    } catch (err) {
      context.warn(`copy failed for ${blob.name}: ${err.code || err.message}`);
      failed.push({ name: blob.name, code: err.code || err.details?.errorCode || String(err.statusCode || '') });
    }
  }
  // 202: the batch was accepted and its copies are in the target container.
  return { status: failed.length && !copied.length ? 502 : 202, jsonBody: { ok: failed.length === 0, copied, failed } };
}

app.http('health', { route: 'transfers/health', methods: ['GET'], authLevel: 'anonymous', handler: health });
app.http('transfer', { route: 'transfers', methods: ['POST'], authLevel: 'anonymous', handler: transfer });

module.exports = { health, transfer };
