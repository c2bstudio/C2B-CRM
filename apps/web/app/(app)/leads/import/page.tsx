'use client';

import { ImportPage, type ImportField } from '../../import-page';

/** Lead fields, in the order shown, with the column names each usually has (lower case, no spaces). */
const FIELDS: ImportField[] = [
  ['name', 'Name', ['name', 'fullname', 'contactname']],
  ['email', 'Email', ['email', 'emailaddress']],
  ['phone', 'Phone', ['phone', 'mobile', 'phonenumber', 'whatsapp']],
  ['company', 'Company', ['company', 'companyname', 'business']],
  ['source', 'Source', ['source', 'leadsource']],
  ['status', 'Status', ['status', 'stage']],
  ['leadScore', 'Score or rating', ['leadscore', 'score', 'rating']],
  ['createdAt', 'Date received', ['createdat', 'date', 'timestamp', 'received', 'created']],
  ['service', 'Service', ['service', 'interest']],
  ['budget', 'Budget', ['budget']],
  ['timeline', 'Timeline', ['timeline']],
  ['message', 'Message', ['message', 'notes', 'comments', 'enquiry']],
  ['websiteUrl', 'Their website', ['websiteurl', 'website']],
  ['scheduledSlot', 'Booked call', ['scheduledslot', 'slot']],
  ['scheduledStartIso', 'Booked call time', ['scheduledstartiso', 'scheduledstart']],
  ['meetLink', 'Meet link', ['meetlink']],
  ['utm_source', 'UTM source', ['utmsource', 'utm_source']],
  ['utm_medium', 'UTM medium', ['utmmedium', 'utm_medium']],
  ['utm_campaign', 'UTM campaign', ['utmcampaign', 'utm_campaign']],
  ['utm_term', 'UTM term', ['utmterm', 'utm_term']],
];

export default function ImportLeadsPage() {
  return (
    <ImportPage entity="lead" noun="leads" list="/leads" endpoint="/v1/leads/import" customEndpoint="/v1/leads/import/custom" fields={FIELDS} needs={['name', 'email', 'phone']}
      intro="Bring in a CSV file, such as the website's Leads sheet (File › Download › CSV). Dates, statuses and form answers are kept." />
  );
}
