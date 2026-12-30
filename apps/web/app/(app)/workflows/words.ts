import type { WorkflowOp, WorkflowRunStatus, WorkflowStepInput, WorkflowSubject, WorkflowTriggerKind } from '@c2b/schemas';

export const TRIGGER: Record<WorkflowTriggerKind, string> = {
  lead_created: 'A lead comes in', form_submitted: 'A form is sent in', lead_status: 'A lead’s status changes', lead_tagged: 'A lead gets a tag', lead_booked: 'Someone new books a meeting', lead_missed: 'A lead misses a meeting',
  contact_tagged: 'A contact gets a tag', contact_missed: 'A contact misses a meeting', deal_stage: 'A deal moves to a stage', deal_won: 'A deal is won', quote_sent: 'A proposal is sent', project_done: 'A project is done',
  invoice_overdue: 'An invoice goes past its due date',
};
export const STEP: Record<WorkflowStepInput['kind'], string> = {
  wait: 'Wait', wait_until: 'Wait until a date', if: 'If / else', create_task: 'Add a task', set_status: 'Set the lead’s status', add_tag: 'Add a tag', assign_owner: 'Set the owner', send_email: 'Send an email', send_whatsapp: 'Send a WhatsApp message', tell_webhooks: 'Tell your webhooks',
};
export const SUBJECT: Record<WorkflowSubject, { one: string; path: (id: string) => string; list: string }> = {
  lead: { one: 'lead', path: (id) => `/leads/${id}`, list: '/v1/leads' },
  contact: { one: 'contact', path: (id) => `/contacts/${id}`, list: '/v1/contacts' },
  deal: { one: 'deal', path: (id) => `/deals?deal=${id}`, list: '/v1/deals' },
  quote: { one: 'proposal', path: (id) => `/proposals/${id}`, list: '/v1/quotes' },
  project: { one: 'project', path: (id) => `/projects/${id}`, list: '/v1/projects' },
  invoice: { one: 'invoice', path: (id) => `/invoices/${id}`, list: '/v1/invoices' },
};
export const FIELD: Record<string, string> = { status: 'Status', source: 'Source', score: 'Score', email: 'Email', phone: 'Phone', value: 'Value', total: 'Total' };
export const OP: Record<WorkflowOp, string> = { is: 'is', is_not: 'is not', more: 'is more than', less: 'is less than', set: 'is filled in', not_set: 'is empty' };
export const RUN: Record<WorkflowRunStatus, string> = { waiting: 'Going', done: 'Done', failed: 'Failed', stopped: 'Stopped' };
