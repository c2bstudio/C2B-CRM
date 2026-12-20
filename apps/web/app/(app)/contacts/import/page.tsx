'use client';

import { ImportPage, type ImportField } from '../../import-page';

const FIELDS: ImportField[] = [
  ['name', 'Name', ['name', 'fullname', 'contactname']],
  ['email', 'Email', ['email', 'emailaddress']],
  ['phone', 'Phone', ['phone', 'mobile', 'phonenumber', 'whatsapp']],
  ['company', 'Company', ['company', 'companyname', 'organisation', 'organization', 'business']],
  ['source', 'Source', ['source']],
];

export default function ImportContactsPage() {
  return (
    <ImportPage entity="contact" noun="contacts" list="/contacts" endpoint="/v1/contacts/import" fields={FIELDS} needs={['name', 'email', 'phone']}
      matching="A contact with the same email or phone is already here:" intro="Bring in a CSV file of contacts. A company named in a row is linked, or added when it is new." />
  );
}
