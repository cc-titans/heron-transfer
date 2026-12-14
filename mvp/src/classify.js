// Error classification for the probes. Pure: no I/O, so it is tested without Azure.
// The mission is about telling apart a request that never reached the service (network)
// from one the service answered with a refusal (permission).

const NETWORK_CODES = new Set([
  'ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ECONNRESET', 'ECONNABORTED', 'ETIMEDOUT',
  'ESOCKETTIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH', 'EPIPE', 'REQUEST_SEND_ERROR',
]);
// Our own deadline aborts the request; report it as the timeout it is.
const TIMEOUT_NAMES = new Set(['AbortError', 'TimeoutError']);

const STATUS_BY_REASON = { permission: 403, network: 504, error: 502 };

function stringCode(value) {
  return typeof value === 'string' && value ? value : undefined;
}

// Most specific code first: the Azure error code, then the Node socket code, then the error name.
// REQUEST_SEND_ERROR is the SDK's generic wrapper: the socket code under it says more.
function errorCode(err) {
  if (err.code === 'REQUEST_SEND_ERROR' && stringCode(err.cause?.code)) return err.cause.code;
  return stringCode(err.code)
    || stringCode(err.details?.errorCode)
    || stringCode(err.cause?.code)
    || stringCode(/AADSTS\d+/.exec(String(err.message || ''))?.[0])
    || stringCode(err.name)
    || 'Unknown';
}

function httpStatus(err) {
  const status = err.statusCode ?? err.status;
  return Number.isInteger(status) ? status : undefined;
}

// Returns { reason, status, error }: reason is permission, network or error; status is the HTTP
// status the probe answers with; error is the code to show (never the message).
function classifyError(err) {
  const e = err && typeof err === 'object' ? err : { message: String(err) };
  const status = httpStatus(e);
  if (status === 401 || status === 403) {
    // Storage answers 403 for a missing role (AuthorizationPermissionMismatch) and for its own
    // firewall (AuthorizationFailure): the code is what tells them apart.
    return { reason: 'permission', status: STATUS_BY_REASON.permission, error: errorCode(e) };
  }
  if (TIMEOUT_NAMES.has(e.name) || TIMEOUT_NAMES.has(e.cause?.name)) {
    return { reason: 'network', status: STATUS_BY_REASON.network, error: 'ETIMEDOUT' };
  }
  if (NETWORK_CODES.has(e.code) || NETWORK_CODES.has(e.cause?.code)) {
    return { reason: 'network', status: STATUS_BY_REASON.network, error: errorCode(e) };
  }
  return { reason: 'error', status: STATUS_BY_REASON.error, error: errorCode(e) };
}

module.exports = { classifyError, NETWORK_CODES };
