'use strict';

const { createHmac, randomBytes } = require('node:crypto');

const address = (bundle) => String(bundle.authData.apiUrl || '').trim().replace(/\/+$/, '');
const asId = (b) => {
  b[6] = (b[6] & 0x0f) | 0x70;
  b[8] = (b[8] & 0x3f) | 0x80;
  return b.toString('hex').replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
};
function newId() {
  const b = randomBytes(16);
  b.writeUIntBE(Date.now(), 0, 6);
  return asId(b);
}
/**
 * Zapier does not tell a step which run it is in, so a replay looks like a new run. Only a value the
 * person picked from the trigger can tell them apart: the same value makes the same id, and so one record.
 * The API key keeps others from working out the id.
 */
function createIdFor(bundle, step) {
  const unique = String(bundle.inputData.unique ?? '').trim();
  if (!unique) return newId();
  const zap = (bundle.meta && bundle.meta.zap && bundle.meta.zap.id) || '';
  return asId(createHmac('sha256', bundle.authData.apiKey).update(JSON.stringify([String(zap), step, unique])).digest().subarray(0, 16));
}
const call = async (z, bundle, method, path, more = {}) => (await z.request({ method, url: `${address(bundle)}${path}`, ...more })).data;
const filled = (input) => Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined && v !== null && v !== ''));

const LEAD = { id: '01890a5d-ac96-774b-bcce-b302099a8057', name: 'Asha Rao', email: 'asha@example.com', phone: '+919800000000', companyName: 'Lotus Dental', source: 'website', status: 'new', score: 60, ownerId: null, createdAt: '2026-01-05T09:30:00.000Z' };
const CONTACT = { id: LEAD.id, name: 'Asha Rao', email: 'asha@example.com', phone: '+919800000000', companyId: null, source: 'website', ownerId: null, createdAt: LEAD.createdAt };
const DEAL = { id: LEAD.id, title: 'New website', status: 'open', pipelineId: LEAD.id, stageId: LEAD.id, valuePaise: 5000000, currency: 'INR', contactId: null, companyId: null, ownerId: null, createdAt: LEAD.createdAt };
const PROPOSAL = { id: LEAD.id, number: 12, title: 'New website', status: 'sent', contactId: null, totalPaise: 5900000, currency: 'INR', validUntil: '2026-02-01', createdAt: LEAD.createdAt };
const INVOICE = { id: LEAD.id, fy: 2025, seq: 7, title: 'New website', status: 'sent', contactId: null, projectId: null, totalPaise: 5900000, currency: 'INR', dueOn: '2026-02-01', createdAt: LEAD.createdAt };
const PROJECT = { id: LEAD.id, name: 'New website', status: 'done', contactId: null, createdAt: LEAD.createdAt };
const TASK = { id: LEAD.id, title: 'Call Asha', priority: 'normal', assigneeId: null, doneAt: null, createdAt: LEAD.createdAt };

/** event: [noun, label, what it says, where real examples come from, an example] */
const EVENTS = {
  'lead.created': ['Lead', 'New Lead', 'Triggers when a lead comes in.', '/v1/leads', LEAD],
  'lead.status_changed': ['Lead', 'Lead Status Changed', 'Triggers when the status of a lead changes.', '/v1/leads', { ...LEAD, status: 'qualified' }],
  'contact.created': ['Contact', 'New Contact', 'Triggers when a contact is added.', '/v1/contacts', CONTACT],
  'deal.created': ['Deal', 'New Deal', 'Triggers when a deal is added.', '/v1/deals', DEAL],
  'deal.stage_changed': ['Deal', 'Deal Moved', 'Triggers when a deal moves to another stage.', '/v1/deals', DEAL],
  'deal.won': ['Deal', 'Deal Won', 'Triggers when a deal is won.', '/v1/deals?status=won', { ...DEAL, status: 'won' }],
  'deal.lost': ['Deal', 'Deal Lost', 'Triggers when a deal is lost.', '/v1/deals?status=lost', { ...DEAL, status: 'lost' }],
  'proposal.sent': ['Proposal', 'Proposal Sent', 'Triggers when a proposal is sent.', '/v1/quotes', PROPOSAL],
  'proposal.accepted': ['Proposal', 'Proposal Accepted', 'Triggers when a client accepts a proposal.', '/v1/quotes', { ...PROPOSAL, status: 'accepted' }],
  'proposal.declined': ['Proposal', 'Proposal Declined', 'Triggers when a client declines a proposal.', '/v1/quotes', { ...PROPOSAL, status: 'declined' }],
  'project.completed': ['Project', 'Project Done', 'Triggers when a project is done.', '/v1/projects', PROJECT],
  'invoice.sent': ['Invoice', 'Invoice Issued', 'Triggers when an invoice is issued.', '/v1/invoices', INVOICE],
  'invoice.paid': ['Invoice', 'Invoice Paid', 'Triggers when an invoice is paid in full.', '/v1/invoices', { ...INVOICE, status: 'paid' }],
  'invoice.void': ['Invoice', 'Invoice Voided', 'Triggers when an invoice is voided.', '/v1/invoices', { ...INVOICE, status: 'void' }],
  'task.created': ['Task', 'New Task', 'Triggers when a task is added.', '/v1/tasks', TASK],
  'task.completed': ['Task', 'Task Done', 'Triggers when a task is done.', '/v1/tasks?status=done', { ...TASK, doneAt: '2026-01-06T11:00:00.000Z' }],
};
const keyOf = (event) => event.replace('.', '_');

const triggers = Object.fromEntries(Object.entries(EVENTS).map(([event, [noun, label, description, path, sample]]) => [keyOf(event), {
  key: keyOf(event), noun, display: { label, description },
  operation: {
    type: 'hook',
    // An answer that got lost leaves a webhook with this address, which is Zapier's own for this Zap: use it.
    performSubscribe: async (z, bundle) => (await call(z, bundle, 'GET', '/v1/webhooks')).find((w) => w.active && w.url === bundle.targetUrl && w.events.join() === event)
      || call(z, bundle, 'POST', '/v1/webhooks', { body: { id: newId(), url: bundle.targetUrl, events: [event] } }),
    performUnsubscribe: async (z, bundle) => {
      // Removed by hand in the CRM already, or made theirs by a person: not ours to remove.
      const res = await z.request({ method: 'DELETE', url: `${address(bundle)}/v1/webhooks/${bundle.subscribeData.id}`, headers: { 'x-ok-if-gone': '1' } });
      return { id: bundle.subscribeData.id, status: res.status };
    },
    perform: (z, bundle) => [bundle.cleanedRequest.data],
    // The newest records, cut down to what a real event carries; the example is used when there are none.
    performList: async (z, bundle) => {
      const { items } = await call(z, bundle, 'GET', `${path}${path.includes('?') ? '&' : '?'}limit=10`);
      const wanted = /^(proposal|invoice)\./.test(event) || event === 'project.completed' ? sample.status : null;
      return items.filter((i) => !wanted || i.status === wanted).slice(0, 3).map((i) => Object.fromEntries(Object.keys(sample).map((k) => [k, i[k] ?? null])));
    },
    sample,
  },
}]));

// Lists for the form fields only.
triggers.stage_choices = {
  key: 'stage_choices', noun: 'Stage', display: { label: 'Stages', description: 'Stages to pick from.', hidden: true },
  operation: {
    perform: async (z, bundle) => (await call(z, bundle, 'GET', '/v1/pipelines')).flatMap((p) => p.stages.filter((s) => s.kind === 'open' && !s.archivedAt).map((s) => ({ id: `${p.id}/${s.id}`, name: `${p.name}: ${s.name}` }))),
    sample: { id: `${LEAD.id}/${LEAD.id}`, name: 'Sales: New' },
  },
};

const person = [
  { key: 'name', label: 'Name', type: 'string', required: true },
  { key: 'email', label: 'Email', type: 'string' },
  { key: 'phone', label: 'Phone', type: 'string', helpText: 'With the country code, like +91 98000 00000.' },
];
const UNIQUE = { key: 'unique', label: 'Unique value', type: 'string', helpText: 'Optional. Pick something from the trigger that is different every time, like its ID. When Zapier replays a run, nothing is added twice. Two steps that add the same kind of record each need their own, like ID-1 and ID-2. Left empty, a replay adds it again.' };
const create = (key, noun, path, inputFields, sample, body = filled) => ({
  key, noun, display: { label: `Create ${noun}`, description: `Adds a ${noun.toLowerCase()}.` },
  operation: {
    inputFields: [...inputFields, UNIQUE], sample,
    perform: async (z, bundle) => {
      const { unique: _unique, ...input } = bundle.inputData;
      return call(z, bundle, 'POST', path, { body: { id: createIdFor(bundle, key), ...body(input) } });
    },
  },
});
const find = (key, noun, path, sample) => ({
  key, noun, display: { label: `Find ${noun}`, description: `Finds a ${noun.toLowerCase()} by name, email or phone.` },
  operation: {
    inputFields: [{ key: 'q', label: 'Name, email or phone', type: 'string', required: true }], sample,
    perform: async (z, bundle) => (await call(z, bundle, 'GET', path, { params: { q: bundle.inputData.q, limit: 5 } })).items,
  },
});

const creates = {
  create_lead: create('create_lead', 'Lead', '/v1/leads', [
    ...person,
    { key: 'companyName', label: 'Company', type: 'string' },
    { key: 'source', label: 'Source', type: 'string', helpText: 'Where the lead came from, like Facebook Ads.' },
    { key: 'notes', label: 'Notes', type: 'text' },
  ], LEAD),
  create_contact: create('create_contact', 'Contact', '/v1/contacts', [...person, { key: 'source', label: 'Source', type: 'string' }], CONTACT),
  create_company: create('create_company', 'Company', '/v1/companies', [
    { key: 'name', label: 'Name', type: 'string', required: true },
    { key: 'domain', label: 'Website domain', type: 'string', helpText: 'Like example.com.' },
    { key: 'phone', label: 'Phone', type: 'string' },
    { key: 'gstin', label: 'GSTIN', type: 'string' },
  ], { id: LEAD.id, name: 'Lotus Dental', domain: 'example.com', phone: null, gstin: null }),
  create_deal: create('create_deal', 'Deal', '/v1/deals', [
    { key: 'title', label: 'Title', type: 'string', required: true },
    { key: 'stage', label: 'Stage', type: 'string', required: true, dynamic: 'stage_choices.id.name' },
    { key: 'value', label: 'Value', type: 'number', helpText: 'In rupees, like 50000.' },
    { key: 'contactId', label: 'Contact', type: 'string', helpText: 'The id from a Find Contact or Create Contact step.' },
    { key: 'expectedClose', label: 'Expected close', type: 'string', helpText: 'Like 2026-03-31.' },
  ], DEAL, ({ stage, value, ...rest }) => {
    const [pipelineId, stageId] = String(stage).split('/');
    const paise = value === undefined || value === null || value === '' ? undefined : Math.round(Number(value) * 100);
    if (paise !== undefined && !Number.isSafeInteger(paise)) throw new Error('The value is not a number: give rupees, like 50000');
    return filled({ ...rest, pipelineId, stageId, valuePaise: paise });
  }),
  create_task: create('create_task', 'Task', '/v1/tasks', [
    { key: 'title', label: 'Title', type: 'string', required: true },
    { key: 'priority', label: 'Priority', type: 'string', choices: { low: 'Low', normal: 'Normal', high: 'High' } },
    { key: 'dueOn', label: 'Due on', type: 'string', helpText: 'Like 2026-03-31.' },
    { key: 'dueTime', label: 'Due at', type: 'string', helpText: 'Like 14:30. Needs a day too.' },
  ], TASK),
};
const searches = { find_lead: find('find_lead', 'Lead', '/v1/leads', LEAD), find_contact: find('find_contact', 'Contact', '/v1/contacts', CONTACT) };

/** The key goes to the CRM's own address only. */
const addKey = (request, z, bundle) => {
  if (!/^https:\/\//.test(address(bundle))) throw new Error('The API address starts with https://');
  if (request.url.startsWith(`${address(bundle)}/`)) request.headers = { ...request.headers, Authorization: `Bearer ${bundle.authData.apiKey}` };
  return request;
};
/** Says what the CRM says, in place of a bare status code. */
const explain = (response, z) => {
  if (response.status < 400) return response;
  let said;
  try { said = JSON.parse(response.content).error; } catch { /* not from the CRM itself */ }
  const gone = response.status === 404 || (said && said.code === 'not_yours');
  if (gone && response.request.headers['x-ok-if-gone']) { response.skipThrowForStatus = true; return response; }
  const message = (said && said.message) || `The CRM answered with ${response.status}`;
  if (response.status === 429) throw new z.errors.ThrottledError(message, Number(response.getHeader('retry-after')) || 60);
  if (response.status === 401) throw new z.errors.ExpiredAuthError(message);
  throw new z.errors.Error(message, (said && said.code) || 'http_error', response.status);
};

module.exports = {
  version: require('./package.json').version,
  platformVersion: require('./package.json').dependencies['zapier-platform-core'],
  authentication: {
    type: 'custom',
    fields: [
      { key: 'apiUrl', label: 'API address', type: 'string', required: true, helpText: 'Shown in the CRM under Settings, API and webhooks.' },
      { key: 'apiKey', label: 'API key', type: 'password', required: true, helpText: 'Make one in the CRM under Settings, API and webhooks. Use the button for Zapier and n8n there.' },
    ],
    test: (z, bundle) => call(z, bundle, 'GET', '/v1/key'),
    connectionLabel: '{{workspaceName}}',
  },
  beforeRequest: [addKey],
  afterResponse: [explain],
  triggers, creates, searches,
};
