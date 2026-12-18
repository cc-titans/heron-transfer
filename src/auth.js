// Caller check for POST /api/transfers: an Entra access token issued for AUTH_AUDIENCE and, when
// AUTH_REQUIRED_ROLE is set, carrying that app role. With AUTH_AUDIENCE unset the gate is open on
// purpose: the mission first shows that anyone who reaches the Function can start a transfer.
'use strict';

const CLOCK_TOLERANCE_S = 60;
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SILENT = { info() {}, warn() {} };

// jose 6 is ESM only. A dynamic import loads it from CommonJS on every Node 22 release, whereas
// require() of an ES module needs 22.12 or later.
let josePromise;
function loadJose() {
  josePromise ??= import('jose');
  return josePromise;
}

function authSettings(env = process.env) {
  const read = (name) => (env[name] || '').trim();
  // Entra issuers spell the tenant GUID in lower case.
  return { tenantId: read('AUTH_TENANT_ID').toLowerCase(), audience: read('AUTH_AUDIENCE'), requiredRole: read('AUTH_REQUIRED_ROLE') };
}

// A gate given an audience but no tenant cannot check anything: it must refuse, not fall open.
function missingAuthSettings(settings) {
  return settings.audience && !settings.tenantId ? ['AUTH_TENANT_ID'] : [];
}

// v1 tokens (what a managed identity gets for resource=api://<appId> while the API app accepts
// v1) and v2 tokens differ in issuer.
function acceptedIssuers(tenantId) {
  return [`https://sts.windows.net/${tenantId}/`, `https://login.microsoftonline.com/${tenantId}/v2.0`];
}

// A v1 token's aud is the resource as requested (api://<appId>); a v2 token's aud is the bare appId.
function acceptedAudiences(audience) {
  const match = /^api:\/\/([^/]+)$/i.exec(audience);
  return match && GUID.test(match[1]) ? [audience, match[1].toLowerCase()] : [audience];
}

const remoteKeySets = new Map();
async function entraKeySet(tenantId) {
  if (!remoteKeySets.has(tenantId)) {
    const { createRemoteJWKSet } = await loadJose();
    const url = new URL(`https://login.microsoftonline.com/${encodeURIComponent(tenantId)}/discovery/v2.0/keys`);
    remoteKeySets.set(tenantId, createRemoteJWKSet(url));
  }
  return remoteKeySets.get(tenantId);
}

function headerValue(headers, name) {
  if (!headers) return undefined;
  if (typeof headers.get === 'function') return headers.get(name) ?? undefined;
  const key = Object.keys(headers).find((k) => k.toLowerCase() === name);
  return key === undefined ? undefined : headers[key];
}

// Claims come from the caller: keep only characters an id can hold, so a log line cannot be forged.
function loggable(value) {
  return typeof value === 'string' ? value.replace(/[^A-Za-z0-9._:/@-]/g, '').slice(0, 100) : undefined;
}

function describeCaller(claims, extra = []) {
  if (!claims) return '';
  const parts = [['oid', claims.oid], ['appid', claims.appid ?? claims.azp], ...extra.map((k) => [k, claims[k]])]
    .map(([k, v]) => [k, loggable(Array.isArray(v) ? v.join(',') : v)])
    .filter(([, v]) => v)
    .map(([k, v]) => `${k}=${v}`);
  return parts.length ? ` ${parts.join(' ')}` : '';
}

function reasonFor(err) {
  switch (err?.code) {
    case 'ERR_JWT_EXPIRED': return 'token_expired';
    case 'ERR_JWT_CLAIM_VALIDATION_FAILED':
      if (err.claim === 'iss') return 'wrong_issuer';
      if (err.claim === 'aud') return 'wrong_audience';
      if (err.claim === 'nbf') return 'token_not_yet_valid';
      return 'invalid_claims';
    case 'ERR_JWS_SIGNATURE_VERIFICATION_FAILED':
    case 'ERR_JWKS_NO_MATCHING_KEY':
    case 'ERR_JWKS_MULTIPLE_MATCHING_KEYS':
      return 'bad_signature';
    case 'ERR_JOSE_ALG_NOT_ALLOWED': return 'unsupported_alg';
    case 'ERR_JWS_INVALID':
    case 'ERR_JWT_INVALID':
      return 'malformed_token';
    // Anything else (Entra keys unreachable, timeout) is not the caller's fault.
    default: return null;
  }
}

function unauthorized(error) {
  return { status: 401, headers: { 'WWW-Authenticate': 'Bearer error="invalid_token"' }, body: { ok: false, error } };
}

// Returns null when the call may proceed, else the { status, headers?, body } to answer with.
// The token itself is never logged, only the reason and the caller's ids.
async function authorize(headers, settings, { jwks, log = SILENT } = {}) {
  if (!settings.audience) {
    log.info('transfer call not authenticated: AUTH_AUDIENCE is not set, the gate is open');
    return null;
  }
  const missing = missingAuthSettings(settings);
  if (missing.length) {
    log.warn(`transfer refused: 503 auth_misconfigured (AUTH_AUDIENCE is set, ${missing.join(', ')} is not)`);
    return { status: 503, body: { ok: false, missing } };
  }

  const refuse = (reason, claims, extra) => {
    log.warn(`transfer refused: 401 ${reason}${claims ? ' (unverified claims)' : ''}${describeCaller(claims, extra)}`);
    return unauthorized(reason);
  };

  const authorization = headerValue(headers, 'authorization');
  if (!authorization) return refuse('missing_token');
  const match = /^Bearer[ \t]+(\S+)[ \t]*$/i.exec(authorization);
  if (!match) return refuse('malformed_token');
  const token = match[1];

  const { decodeJwt, jwtVerify } = await loadJose();
  let claims;
  try {
    claims = decodeJwt(token);
  } catch {
    return refuse('malformed_token');
  }

  let payload;
  try {
    const keySet = jwks ?? await entraKeySet(settings.tenantId);
    ({ payload } = await jwtVerify(token, keySet, {
      issuer: acceptedIssuers(settings.tenantId),
      audience: acceptedAudiences(settings.audience),
      algorithms: ['RS256'],
      clockTolerance: CLOCK_TOLERANCE_S,
      requiredClaims: ['exp'],
    }));
  } catch (err) {
    const reason = reasonFor(err);
    if (!reason) {
      log.warn(`transfer refused: 503 keys_unavailable (${loggable(err?.code || err?.name) || 'error'})${describeCaller(claims)}`);
      return { status: 503, body: { ok: false, error: 'keys_unavailable' } };
    }
    const extra = reason === 'wrong_audience' ? ['aud'] : reason === 'wrong_issuer' ? ['iss'] : [];
    return refuse(reason, claims, extra);
  }

  const roles = Array.isArray(payload.roles) ? payload.roles : [];
  if (settings.requiredRole && !roles.includes(settings.requiredRole)) {
    log.warn(`transfer refused: 403 missing_role (needs ${loggable(settings.requiredRole)})${describeCaller(payload, ['roles'])}`);
    return { status: 403, body: { ok: false, error: 'missing_role' } };
  }
  log.info(`transfer authorized:${describeCaller(payload)}`);
  return null;
}

module.exports = { authorize, authSettings, missingAuthSettings, acceptedAudiences, acceptedIssuers };
