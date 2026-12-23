'use strict';

const { randomBytes } = require('node:crypto');

/** Made here and kept until the node is done, so a request sent twice adds one record. */
function newId() {
  const b = randomBytes(16);
  b.writeUIntBE(Date.now(), 0, 6);
  b[6] = (b[6] & 0x0f) | 0x70;
  b[8] = (b[8] & 0x3f) | 0x80;
  return b.toString('hex').replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
}

/** Calls the CRM with the credential's key. An error carries what the CRM said. */
async function request(context, method, path, { body, qs } = {}) {
  const { apiUrl } = await context.getCredentials('c2bCrmApi');
  try {
    return await context.helpers.httpRequestWithAuthentication.call(context, 'c2bCrmApi', { method, url: `${apiUrl.trim().replace(/\/+$/, '')}${path}`, body, qs, json: true });
  } catch (err) {
    // n8n wraps what came back in an error of its own.
    const answer = (err.context && err.context.data) || (err.response && (err.response.data || err.response.body)) || {};
    const wrapped = new Error((answer.error && answer.error.message) || err.message);
    wrapped.httpCode = err.httpCode || (err.response && (err.response.status || err.response.statusCode));
    throw wrapped;
  }
}

module.exports = { newId, request };
