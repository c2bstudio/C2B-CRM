/** A help article: steps in order, then questions people ask about it. */
export interface Topic { id: string; group: string; title: string; intro: string; steps: string[]; questions?: [question: string, answer: string][] }
export const TOPICS: Topic[] = [
  {
    id: 'start', group: 'Begin', title: 'Set up your workspace', intro: 'Ten minutes, once.',
    steps: [
      'Fill in Settings, Business: your name, address and GSTIN appear on proposals and invoices.',
      'Add a starter set for your kind of work in Settings, Starter sets. It brings a pipeline, fields and workflows you can change.',
      'Turn on two-factor sign-in in Settings, Security. Owners and admins should always have it.',
      'Invite your team in Settings, Team. Viewers only look, members work on records, and owners and admins also change settings.',
    ],
  },
  {
    id: 'bring', group: 'Begin', title: 'Bring your contacts and leads', intro: 'From a file, or from the tools that already collect them.',
    steps: [
      'Open Contacts and choose Import, then pick a CSV file and say which column is which. Leads have the same button.',
      'Use tags to group people, and Settings, Custom fields for details the CRM does not ask for.',
      'Contacts, Segments keeps a group up to date by itself, such as clients nobody has spoken to for 60 days.',
    ],
  },
  {
    id: 'leads', group: 'Get and win work', title: 'Get leads from your website', intro: 'Each of these tells your team. All but the chat make the lead by themselves; someone you already know who books a time gets the meeting on their own page.',
    steps: [
      'Settings, Forms: build a form and paste one line of code where it should appear, or share its own page.',
      'Settings, Booking pages: visitors pick a time you are free, and can move or cancel it themselves.',
      'Settings, Website chat: talk to visitors from the Inbox. Choose Make a lead in a conversation to follow it up.',
      'Settings, Landing pages: a page for one offer, with your form or booking page on it.',
    ],
  },
  {
    id: 'deals', group: 'Get and win work', title: 'Turn a lead into paid work', intro: 'From first call to invoice.',
    steps: [
      'Convert a lead when it is worth pursuing. It becomes a contact, and its company is kept with it. Then add a deal for the work you hope to win.',
      'Move the deal across the board as it goes. Pipelines and stages are yours to change in Settings, Pipelines.',
      'Write a proposal, send its link and see when it is accepted.',
      'Make the invoice from the accepted proposal, or bill the same amount each month with a retainer.',
      'When the money arrives, mark the invoice as paid.',
    ],
  },
  {
    id: 'clients', group: 'Clients', title: 'Share progress with clients', intro: 'The portal shows a client only what is theirs.',
    steps: [
      'Open a contact and turn on portal access, then send them the link you are given.',
      'On a project, tick the milestones the client can see.',
      'Clients accept proposals, approve a milestone or ask for changes, and find their invoices there. Each answer becomes a task for you.',
    ],
  },
  {
    id: 'automate', group: 'Automate', title: 'Let the CRM do the routine work', intro: 'Workflows act when something happens.',
    steps: [
      'Open Workflows and start from a template, such as calling new leads fast.',
      'Change the steps, then test it on a real record. A test changes nothing.',
      'Publish it. The page shows each run, and says why if one stopped.',
      'To write to many people at once, save a segment under Contacts and send it a campaign, one message or a few days apart.',
    ],
  },
  {
    id: 'data', group: 'Account and data', title: 'Keep and take your data', intro: 'It is yours.',
    steps: [
      'Contacts, companies and leads have an Export button that gives you a CSV file of what the list shows.',
      'Settings, API and webhooks connects your own tools. Give each key only the access it needs.',
    ],
  },
  {
    id: 'import-problems', group: 'Begin', title: 'When an import skips rows', intro: 'The import checks each row before anything is saved.',
    steps: [
      'Save the file as CSV with UTF-8 encoding. In Excel, that is one of the choices under Save as.',
      'Give the first row the names of the columns. Each contact needs a name, an email address or a phone number.',
      'Read the list of skipped rows. It says what is wrong with each one, such as an email address that is not complete.',
      'Correct those rows in the file and import it again. People who are there already are not added twice.',
    ],
  },
  {
    id: 'contracts', group: 'Get and win work', title: 'Have a contract signed', intro: 'From an accepted proposal, signed in the client portal.',
    steps: [
      'Settings, Documents: change the starting text once, so every contract begins with your own terms. Have a lawyer read it.',
      'Open an accepted proposal and choose Make a contract. The names, work and price are filled in; what is still missing is listed.',
      'Send it. The client reads it in the portal, types their name and signs. You get a task, and the text can no longer change.',
    ],
    questions: [
      ['What does the signature prove?', 'It records the name, time, address and device, with a fingerprint of the exact text. It is not an Aadhaar eSign or a digital signature certificate; ask your lawyer when a contract needs one.'],
      ['Can I change a contract I already sent?', 'Until it is signed, take it back to a draft, change it and send it again. A signed one stays as it is: write a new one.'],
    ],
  },
  {
    id: 'claude', group: 'Automate', title: 'Connect Claude', intro: 'Ask about your work in plain words, or have records added and changed.',
    steps: [
      'Settings, API and webhooks: make a key named Claude and choose what it may read and change.',
      'Under Connect Claude, copy the address into a custom connector in Claude and give it the key, or run the command shown in Claude Code.',
      'Ask something, such as which invoices are late. Claude shows you each step before it changes a record, unless you told it not to ask.',
    ],
    questions: [
      ['What can it not do?', 'Delete records, change settings, or see more than the person who made the key. Revoke the key and it stops at once.'],
      ['Where does my data go?', 'What Claude reads is sent to Anthropic, which runs it. Give the key only what it needs, and tell your clients if your agreement with them asks for that.'],
    ],
  },
  {
    id: 'gst', group: 'Get and win work', title: 'Send a GST invoice', intro: 'Numbers, tax and place of supply are filled in for you.',
    steps: [
      'Enter your GSTIN and address in Settings, Business. Without a GSTIN the invoice shows no GST.',
      'Open the client’s company and add their GSTIN, if they have one. The first two digits say which state they are in.',
      'Make the invoice and pick the GST rate and HSN or SAC code of each line.',
      'Issue it. The invoice gets the next number of the financial year, and from then on its content is fixed.',
    ],
    questions: [
      ['When is it CGST and SGST, and when IGST?', 'CGST and SGST when the client is in your state, IGST when they are in another. The invoice works it out from the two GSTINs and shows the place of supply.'],
      ['I made a mistake on an issued invoice.', 'Void it and make a new one. The number stays used, so your series has no gap that needs explaining.'],
    ],
  },
  {
    id: 'pay-online', group: 'Get and win work', title: 'Let clients pay online', intro: 'With your own Razorpay account. The money goes straight to you.',
    steps: [
      'Open Settings, Online payments and enter the keys from your Razorpay dashboard.',
      'Copy the webhook address shown there into Razorpay, so the CRM hears about each payment.',
      'Open an issued invoice and send it. The client sees a Pay button on its page.',
      'When they have paid, the invoice is marked as paid by itself and you get a notification.',
    ],
  },
  {
    id: 'channels', group: 'Get and win work', title: 'Connect WhatsApp, SMS and email', intro: 'Answer everyone from one inbox.',
    steps: [
      'WhatsApp: open Settings, WhatsApp and sign in with the Facebook account of your business. Meta checks the business and charges you directly for messages.',
      'SMS: India asks every sender to register on a DLT portal first. Then add your sender id and templates in Settings, SMS.',
      'Email: turn on an address in Settings, Inbox email, and forward your support mail to it. Or connect Gmail in Settings, Google account.',
      'All messages arrive in the Inbox, next to website chat. Assign each conversation to one person.',
    ],
    questions: [['Why can I not write to someone on WhatsApp?', 'WhatsApp allows free text for 24 hours after a customer’s last message. After that, send one of your approved templates.']],
  },
  {
    id: 'two-factor', group: 'Account and data', title: 'Two-factor sign-in and lost phones', intro: 'A second step, so a stolen password is not enough.',
    steps: [
      'Open Settings, Security and scan the code with an authenticator app. Members and viewers can get their codes on WhatsApp instead, where that is set up.',
      'Keep the recovery codes somewhere other than your phone. Each works once.',
      'If your phone is lost, sign in with a recovery code and set up the new phone.',
      'No codes left? An owner of your workspace can reset your second step in Settings, Team.',
    ],
  },
  {
    id: 'plans', group: 'Account and data', title: 'Plans, trial and cancelling', intro: 'What happens to your account and your records.',
    steps: [
      'A new account tries the Growth plan for 14 days. No card is needed.',
      'Choose a plan in Settings, Plan and billing, and pay by card, UPI or bank account.',
      'A larger plan starts at once. A smaller one starts when the period you paid for is over (for UPI and bank mandates, cancel the current mandate first and pick the smaller plan once it ends).',
      'You can cancel in the same place at any time. You keep the plan until the end of the period.',
    ],
    questions: [
      ['What happens on the Free plan if I have more contacts than it allows?', 'Nothing is deleted. You cannot add new ones until you are under the limit or choose a plan, and live workflows past the limit are switched off.'],
      ['What is the wallet for?', 'SMS and the assistant cost money for each use, and are paid from a balance you top up yourself. You can set a limit for the month.'],
    ],
  },
];
