const test = require('node:test');
const assert = require('node:assert/strict');
const { classifyError } = require('../src/classify');

function restError(statusCode, code) {
  return Object.assign(new Error('refused'), { name: 'RestError', statusCode, code });
}

function socketError(code) {
  return Object.assign(new Error(`connect ${code}`), { code });
}

test('403 is a permission refusal, whatever the storage code', () => {
  for (const code of ['AuthorizationPermissionMismatch', 'AuthorizationFailure']) {
    assert.deepEqual(classifyError(restError(403, code)), { reason: 'permission', status: 403, error: code });
  }
});

test('401 is a permission refusal too', () => {
  assert.deepEqual(classifyError(restError(401, 'InvalidAuthenticationInfo')),
    { reason: 'permission', status: 403, error: 'InvalidAuthenticationInfo' });
});

test('403 code falls back to the x-ms-error-code header detail', () => {
  const err = Object.assign(new Error('refused'), { statusCode: 403, details: { errorCode: 'AuthorizationFailure' } });
  assert.equal(classifyError(err).error, 'AuthorizationFailure');
});

test('DNS, refused connection and timeout are network failures', () => {
  for (const code of ['ENOTFOUND', 'ECONNREFUSED', 'ETIMEDOUT']) {
    assert.deepEqual(classifyError(socketError(code)), { reason: 'network', status: 504, error: code });
  }
});

test('a socket code under a fetch-style wrapper is still a network failure', () => {
  const err = new TypeError('fetch failed', { cause: socketError('ECONNREFUSED') });
  assert.deepEqual(classifyError(err), { reason: 'network', status: 504, error: 'ECONNREFUSED' });
});

test('the SDK generic send error shows the socket code under it', () => {
  const err = Object.assign(new Error('send failed'), { code: 'REQUEST_SEND_ERROR', cause: socketError('ECONNRESET') });
  assert.deepEqual(classifyError(err), { reason: 'network', status: 504, error: 'ECONNRESET' });
});

test('our own deadline is reported as a timeout', () => {
  for (const name of ['AbortError', 'TimeoutError']) {
    const err = Object.assign(new Error('aborted'), { name });
    assert.deepEqual(classifyError(err), { reason: 'network', status: 504, error: 'ETIMEDOUT' });
  }
});

test('anything else is an error', () => {
  assert.deepEqual(classifyError(restError(404, 'ContainerNotFound')),
    { reason: 'error', status: 502, error: 'ContainerNotFound' });
  assert.deepEqual(classifyError(restError(500, 'InternalError')),
    { reason: 'error', status: 502, error: 'InternalError' });
  const unavailable = Object.assign(new Error('no endpoint'), { name: 'CredentialUnavailableError' });
  assert.deepEqual(classifyError(unavailable), { reason: 'error', status: 502, error: 'CredentialUnavailableError' });
  assert.deepEqual(classifyError(new Error('boom')), { reason: 'error', status: 502, error: 'Error' });
  assert.deepEqual(classifyError(undefined), { reason: 'error', status: 502, error: 'Unknown' });
});

test('an Entra error keeps its AADSTS code, never its message', () => {
  const err = Object.assign(new Error('AADSTS500011: The resource principal named api://heron was not found.'),
    { name: 'AuthenticationError', statusCode: 400 });
  assert.deepEqual(classifyError(err), { reason: 'error', status: 502, error: 'AADSTS500011' });
});
