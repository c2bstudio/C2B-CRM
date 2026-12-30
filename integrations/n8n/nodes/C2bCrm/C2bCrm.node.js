'use strict';

const { newId, paise, request } = require('./shared.js');

const RESOURCES = { lead: 'leads', contact: 'contacts', company: 'companies', deal: 'deals', task: 'tasks' };
const field = (displayName, name, more = {}) => ({ displayName, name, type: 'string', default: '', ...more });
const show = (resource, operation) => ({ displayOptions: { show: { resource, operation } } });

/** Optional fields when adding or changing; the name or title is asked for by itself when adding. */
const FIELDS = {
  lead: [field('Email', 'email'), field('Phone', 'phone'), field('Company', 'companyName'), field('Source', 'source'), field('Notes', 'notes'),
    field('Score', 'score', { type: 'number', default: 0 }),
    field('Status', 'status', { type: 'options', default: 'new', options: ['new', 'contacted', 'qualified', 'unqualified'].map((v) => ({ name: v[0].toUpperCase() + v.slice(1), value: v })) })],
  contact: [field('Email', 'email'), field('Phone', 'phone'), field('Source', 'source'), field('Company ID', 'companyId')],
  company: [field('Website Domain', 'domain'), field('Phone', 'phone'), field('GSTIN', 'gstin')],
  deal: [field('Value in Rupees', 'value', { type: 'number', default: 0 }), field('Contact ID', 'contactId'), field('Company ID', 'companyId'), field('Expected Close', 'expectedClose', { placeholder: '2026-03-31' })],
  task: [field('Due On', 'dueOn', { placeholder: '2026-03-31' }), field('Due At', 'dueTime', { placeholder: '14:30' }),
    field('Priority', 'priority', { type: 'options', default: 'normal', options: [{ name: 'Low', value: 'low' }, { name: 'Normal', value: 'normal' }, { name: 'High', value: 'high' }] })],
};
/** What may be changed without knowing the record's revision. */
const CHANGEABLE = ['lead', 'contact', 'company'];
const option = (name, value, action) => ({ name, value, action });

class C2bCrm {
  constructor() {
    this.description = {
      displayName: 'C2B CRM', name: 'c2bCrm', icon: 'file:c2bCrm.svg', group: ['transform'], version: 1,
      subtitle: '={{$parameter["operation"] + ": " + $parameter["resource"]}}',
      description: 'Add, change and find records in C2B CRM', defaults: { name: 'C2B CRM' },
      inputs: ['main'], outputs: ['main'], usableAsTool: true,
      credentials: [{ name: 'c2bCrmApi', required: true }],
      properties: [
        { displayName: 'Resource', name: 'resource', type: 'options', noDataExpression: true, default: 'lead', options: Object.keys(RESOURCES).map((r) => ({ name: r[0].toUpperCase() + r.slice(1), value: r })) },
        ...Object.keys(RESOURCES).map((r) => ({
          displayName: 'Operation', name: 'operation', type: 'options', noDataExpression: true, default: 'create', displayOptions: { show: { resource: [r] } },
          options: [
            option('Create', 'create', `Create a ${r}`), option('Delete', 'delete', `Delete a ${r}`),
            ...(r === 'task' ? [] : [option('Get', 'get', `Get a ${r}`)]), option('Get Many', 'getAll', `Get many ${RESOURCES[r]}`),
            ...(CHANGEABLE.includes(r) ? [option('Update', 'update', `Update a ${r}`)] : []),
          ],
        })),
        field('ID', 'recordId', { required: true, displayOptions: { show: { operation: ['get', 'delete', 'update'] } } }),
        field('Name', 'name', { required: true, ...show(CHANGEABLE, ['create']) }),
        field('Title', 'title', { required: true, ...show(['deal', 'task'], ['create']) }),
        field('Stage Name or ID', 'stage', { type: 'options', required: true, typeOptions: { loadOptionsMethod: 'getStages' }, description: 'Choose from the list, or give "pipeline id/stage id" with an expression', ...show(['deal'], ['create']) }),
        ...Object.entries(FIELDS).map(([r, options]) => ({ displayName: 'Additional Fields', name: 'fields', type: 'collection', placeholder: 'Add Field', default: {}, options, ...show([r], ['create']) })),
        ...CHANGEABLE.map((r) => ({ displayName: 'Update Fields', name: 'fields', type: 'collection', placeholder: 'Add Field', default: {}, options: [field('Name', 'name'), ...FIELDS[r]], ...show([r], ['update']) })),
        field('Search', 'q', { description: 'A name, email or phone. Leave empty for the newest.', ...show(['lead', 'contact', 'company', 'deal'], ['getAll']) }),
        { displayName: 'Return All', name: 'returnAll', type: 'boolean', default: false, description: 'Whether to return all results or only up to a given limit', displayOptions: { show: { operation: ['getAll'] } } },
        { displayName: 'Limit', name: 'limit', type: 'number', default: 50, typeOptions: { minValue: 1 }, description: 'Max number of results to return', displayOptions: { show: { operation: ['getAll'], returnAll: [false] } } },
      ],
    };
    this.methods = {
      loadOptions: {
        async getStages() {
          return (await request(this, 'GET', '/v1/pipelines')).flatMap((p) => p.stages.filter((s) => s.kind === 'open' && !s.archivedAt).map((s) => ({ name: `${p.name}: ${s.name}`, value: `${p.id}/${s.id}` })));
        },
      },
    };
  }

  async execute() {
    const input = this.getInputData();
    const kept = this.getContext('node');
    const run = this.getExecutionId ? `${this.getExecutionId()}:${this.currentRunIndex ?? 0}` : `run:${this.currentRunIndex ?? 0}`;
    // Scope IDs to this logical run so retries (including error items) keep them, while a new loop round starts fresh.
    if (kept.run !== run) { kept.run = run; kept.ids = {}; }
    const out = [];
    for (let i = 0; i < input.length; i++) {
      try {
        const found = await one(this, i);
        for (const json of Array.isArray(found) ? found : [found]) out.push({ json, pairedItem: { item: i } });
      } catch (err) {
        if (!this.continueOnFail()) throw err;
        out.push({ json: { error: err.message }, pairedItem: { item: i } });
      }
    }
    if (!out.some((item) => item.json && item.json.error)) delete kept.ids;
    return [out];
  }
}

async function one(context, i) {
  const get = (name, fallback) => context.getNodeParameter(name, i, fallback);
  const resource = get('resource');
  const operation = get('operation');
  const path = `/v1/${RESOURCES[resource]}`;
  if (operation === 'getAll') {
    const all = get('returnAll', false);
    const limit = all ? Infinity : get('limit', 50);
    const q = resource === 'task' ? '' : get('q', '');
    const items = [];
    let cursor;
    do {
      const page = await request(context, 'GET', path, { qs: { limit: Math.min(100, limit - items.length), ...(q && { q }), ...(cursor && { cursor }) } });
      items.push(...page.items);
      cursor = page.nextCursor;
    } while (cursor && items.length < limit);
    return items;
  }
  const record = () => `${path}/${encodeURIComponent(get('recordId'))}`;
  if (operation === 'get') return request(context, 'GET', record());
  if (operation === 'delete') {
    await request(context, 'DELETE', record());
    return { deleted: true };
  }
  const { value, ...fields } = get('fields', {});
  // Left empty means none: taken out when changing, not sent when adding.
  for (const key of Object.keys(fields)) if (fields[key] === '') { if (operation === 'update') fields[key] = null; else delete fields[key]; }
  if (operation === 'update') return request(context, 'PATCH', record(), { body: fields });
  if (resource === 'deal') {
    const [pipelineId, stageId] = String(get('stage')).split('/');
    Object.assign(fields, { pipelineId, stageId, ...(value !== undefined && { valuePaise: paise(value) }) });
  }
  const called = CHANGEABLE.includes(resource) ? { name: get('name') } : { title: get('title') };
  // "Retry on fail" runs the whole node again: the same item keeps its id, so it is not added twice.
  const kept = context.getContext('node');
  kept.ids = kept.ids || {};
  kept.ids[i] = kept.ids[i] || newId();
  return request(context, 'POST', path, { body: { id: kept.ids[i], ...called, ...fields } });
}

module.exports = { C2bCrm };
