'use strict';

const { createHmac, timingSafeEqual } = require('node:crypto');
const { newId, notOurs, request } = require('./shared.js');

const EVENTS = {
  'lead.created': 'New Lead', 'lead.status_changed': 'Lead Status Changed', 'contact.created': 'New Contact',
  'deal.created': 'New Deal', 'deal.stage_changed': 'Deal Moved', 'deal.won': 'Deal Won', 'deal.lost': 'Deal Lost',
  'proposal.sent': 'Proposal Sent', 'proposal.accepted': 'Proposal Accepted', 'proposal.declined': 'Proposal Declined', 'project.completed': 'Project Done',
  'invoice.sent': 'Invoice Issued', 'invoice.paid': 'Invoice Paid', 'invoice.void': 'Invoice Voided', 'task.created': 'New Task', 'task.completed': 'Task Done',
};

/** Signed as standardwebhooks.com describes, and no older than five minutes. */
function fromTheCrm(headers, body, secret) {
  const [id, at, given] = ['webhook-id', 'webhook-timestamp', 'webhook-signature'].map((h) => String(headers[h] || ''));
  if (!secret || !(Math.abs(Date.now() / 1000 - Number(at)) <= 300)) return false;
  const want = Buffer.from(`v1,${createHmac('sha256', Buffer.from(secret.replace('whsec_', ''), 'base64')).update(`${id}.${at}.`).update(body).digest('base64')}`);
  // For a day after a new secret there is a signature for each.
  return given.split(' ').some((one) => {
    const got = Buffer.from(one);
    return got.length === want.length && timingSafeEqual(got, want);
  });
}

class C2bCrmTrigger {
  constructor() {
    this.description = {
      displayName: 'C2B CRM Trigger', name: 'c2bCrmTrigger', icon: 'file:c2bCrm.svg', group: ['trigger'], version: 1,
      subtitle: '={{$parameter["events"].join(", ")}}',
      description: 'Starts the workflow when something happens in C2B CRM', defaults: { name: 'C2B CRM Trigger' },
      inputs: [], outputs: ['main'],
      credentials: [{ name: 'c2bCrmApi', required: true }],
      webhooks: [{ name: 'default', httpMethod: 'POST', responseMode: 'onReceived', path: 'webhook' }],
      properties: [{ displayName: 'Events', name: 'events', type: 'multiOptions', required: true, default: [], options: Object.entries(EVENTS).map(([value, name]) => ({ name, value })) }],
    };
    this.webhookMethods = {
      default: {
        async checkExists() {
          const saved = this.getWorkflowStaticData('node');
          if (!saved.webhookId || !saved.secret) return false;
          const events = [...this.getNodeParameter('events')].sort().join();
          const url = this.getNodeWebhookUrl('default');
          return (await request(this, 'GET', '/v1/webhooks')).some((w) => w.id === saved.webhookId && w.active && w.url === url && [...w.events].sort().join() === events);
        },
        async create() {
          const had = this.getWorkflowStaticData('node').webhookId;
          const url = this.getNodeWebhookUrl('default');
          // One that was switched off, heard something else, or whose secret was lost with the answer: it makes room for the new one.
          for (const w of (await request(this, 'GET', '/v1/webhooks')).filter((x) => x.id === had || x.url === url)) {
            await request(this, 'DELETE', `/v1/webhooks/${w.id}`).catch((err) => { if (!notOurs(err)) throw err; });
          }
          const { id, secret } = await request(this, 'POST', '/v1/webhooks', { body: { id: newId(), url, events: this.getNodeParameter('events') } });
          Object.assign(this.getWorkflowStaticData('node'), { webhookId: id, secret });
          return true;
        },
        async delete() {
          const saved = this.getWorkflowStaticData('node');
          if (saved.webhookId) {
            try {
              await request(this, 'DELETE', `/v1/webhooks/${saved.webhookId}`);
            } catch (err) {
              if (!notOurs(err)) return false;
            }
          }
          delete saved.webhookId;
          delete saved.secret;
          return true;
        },
      },
    };
  }

  async webhook() {
    const req = this.getRequestObject();
    const body = req.rawBody || JSON.stringify(this.getBodyData());
    if (!fromTheCrm(this.getHeaderData(), body, this.getWorkflowStaticData('node').secret)) {
      this.getResponseObject().status(401).send('Not signed by the CRM').end();
      return { noWebhookResponse: true };
    }
    const { id, type, createdAt, data } = this.getBodyData();
    return { workflowData: [[{ json: { event: type, eventId: id, at: createdAt, ...data } }]] };
  }
}

module.exports = { C2bCrmTrigger, EVENTS };
