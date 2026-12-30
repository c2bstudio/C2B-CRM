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
  // The key goes along with every request. Only a CRM on the same computer does without https.
  if (!/^(https:\/\/|http:\/\/localhost(:\d+)?(\/|$))/.test(apiUrl.trim())) throw new Error('The API address starts with https://');
  try {
    return await context.helpers.httpRequestWithAuthentication.call(context, 'c2bCrmApi', { method, url: `${apiUrl.trim().replace(/\/+$/, '')}${path}`, body, qs, json: true, disableFollowRedirect: true });
  } catch (err) {
    // n8n wraps what came back in an error of its own.
    const answer = (err.context && err.context.data) || (err.response && (err.response.data || err.response.body)) || {};
    const wrapped = new Error((answer.error && answer.error.message) || err.message);
    wrapped.httpCode = err.httpCode || (err.response && (err.response.status || err.response.statusCode));
    wrapped.code = answer.error && answer.error.code;
    throw wrapped;
  }
}

/** Rupees as whole paise. */
function paise(value) {
  const amount = Math.round(Number(value) * 100);
  if (!Number.isSafeInteger(amount)) throw new Error('The value is not a number: give rupees, like 50000');
  return amount;
}

/** Gone already, or by now a person's or another key's: not ours to remove. */
const notOurs = (err) => Number(err.httpCode) === 404 || err.code === 'not_yours';

module.exports = { newId, notOurs, paise, request };
