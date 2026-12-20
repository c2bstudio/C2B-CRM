'use client';

import { ImportPage, type ImportField } from '../../import-page';

const FIELDS: ImportField[] = [
  ['name', 'Name', ['name', 'company', 'companyname', 'organisation', 'organization']],
  ['domain', 'Website', ['domain', 'website', 'websiteurl', 'url']],
  ['phone', 'Phone', ['phone', 'phonenumber']],
  ['gstin', 'GSTIN', ['gstin', 'gst', 'gstno', 'gstnumber']],
];

export default function ImportCompaniesPage() {
  return (
    <ImportPage entity="company" noun="companies" list="/companies" endpoint="/v1/companies/import" fields={FIELDS} needs={['name']}
      matching="A company with the same name or website is already here:" intro="Bring in a CSV file of companies." />
  );
}
