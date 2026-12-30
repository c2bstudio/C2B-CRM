'use strict';

class C2bCrmApi {
  constructor() {
    this.name = 'c2bCrmApi';
    this.displayName = 'C2B CRM API';
    this.properties = [
      { displayName: 'API Address', name: 'apiUrl', type: 'string', default: '', required: true, placeholder: 'https://api.example.com', description: 'Shown in the CRM under Settings, API and webhooks' },
      { displayName: 'API Key', name: 'apiKey', type: 'string', typeOptions: { password: true }, default: '', required: true, description: 'Make one in the CRM under Settings, API and webhooks, with the button for Zapier and n8n' },
    ];
    const safeUrl = '/^(https:\\/\\/|http:\\/\\/localhost(:\\d+)?(\\/|$))/.test($credentials.apiUrl.trim())';
    this.authenticate = { type: 'generic', properties: { headers: { Authorization: `={{${safeUrl} ? "Bearer " + $credentials.apiKey : ""}}` } } };
    this.test = { request: { baseURL: `={{${safeUrl} ? $credentials.apiUrl.trim().replace(/\\/+$/, "") : ""}}`, url: '/v1/key' } };
  }
}
module.exports = { C2bCrmApi };
