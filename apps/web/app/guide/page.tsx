import type { Metadata } from 'next';

export const metadata: Metadata = { title: 'Guide', description: 'How to set up the CRM and do the everyday work in it.' };

const TOPICS: { id: string; title: string; intro: string; steps: string[] }[] = [
  {
    id: 'start', title: 'Set up your workspace', intro: 'Ten minutes, once.',
    steps: [
      'Fill in Settings, Business: your name, address and GSTIN appear on proposals and invoices.',
      'Add a starter set for your kind of work in Settings, Starter sets. It brings a pipeline, fields and workflows you can change.',
      'Turn on two-factor sign-in in Settings, Security. Owners and admins should always have it.',
      'Invite your team in Settings, Team. Viewers only look, members work on records, and owners and admins also change settings.',
    ],
  },
  {
    id: 'bring', title: 'Bring your contacts and leads', intro: 'From a file, or from the tools that already collect them.',
    steps: [
      'Open Contacts and choose Import, then pick a CSV file and say which column is which. Leads have the same button.',
      'Use tags to group people, and Settings, Custom fields for details the CRM does not ask for.',
      'Contacts, Segments keeps a group up to date by itself, such as clients nobody has spoken to for 60 days.',
    ],
  },
  {
    id: 'leads', title: 'Get leads from your website', intro: 'Each of these tells your team. All but the chat make the lead by themselves; someone you already know who books a time gets the meeting on their own page.',
    steps: [
      'Settings, Forms: build a form and paste one line of code where it should appear, or share its own page.',
      'Settings, Booking pages: visitors pick a time you are free, and can move or cancel it themselves.',
      'Settings, Website chat: talk to visitors from the Inbox. Choose Make a lead in a conversation to follow it up.',
      'Settings, Landing pages: a page for one offer, with your form or booking page on it.',
    ],
  },
  {
    id: 'deals', title: 'Turn a lead into paid work', intro: 'From first call to invoice.',
    steps: [
      'Convert a lead when it is worth pursuing. It becomes a contact, and its company is kept with it. Then add a deal for the work you hope to win.',
      'Move the deal across the board as it goes. Pipelines and stages are yours to change in Settings, Pipelines.',
      'Write a proposal, send its link and see when it is accepted.',
      'Make the invoice from the accepted proposal, or bill the same amount each month with a retainer.',
      'When the money arrives, mark the invoice as paid.',
    ],
  },
  {
    id: 'clients', title: 'Share progress with clients', intro: 'The portal shows a client only what is theirs.',
    steps: [
      'Open a contact and turn on portal access, then send them the link you are given.',
      'On a project, tick the milestones the client can see.',
      'Clients accept proposals, approve a milestone or ask for changes, and find their invoices there. Each answer becomes a task for you.',
    ],
  },
  {
    id: 'automate', title: 'Let the CRM do the routine work', intro: 'Workflows act when something happens.',
    steps: [
      'Open Workflows and start from a template, such as calling new leads fast.',
      'Change the steps, then test it on a real record. A test changes nothing.',
      'Publish it. The page shows each run, and says why if one stopped.',
      'To write to many people at once, save a segment under Contacts and send it a campaign, one message or a few days apart.',
    ],
  },
  {
    id: 'data', title: 'Keep and take your data', intro: 'It is yours.',
    steps: [
      'Contacts, companies and leads have an Export button that gives you a CSV file of what the list shows.',
      'Settings, API and webhooks connects your own tools. Give each key only the access it needs.',
    ],
  },
];

/** /guide, public, so people can read it before they sign up. */
export default function GuidePage() {
  return (
    <main className="mx-auto grid max-w-2xl gap-10 px-4 py-10">
      <header className="grid gap-4">
        <div><h1 className="text-2xl font-semibold">Guide</h1><p className="text-muted-foreground">How to set up the CRM and do the everyday work in it.</p></div>
        <nav aria-label="Topics"><ul className="grid gap-1">{TOPICS.map((t) => <li key={t.id}><a href={`#${t.id}`} className="underline underline-offset-4">{t.title}</a></li>)}</ul></nav>
      </header>
      {TOPICS.map((t) => (
        <section key={t.id} id={t.id} aria-labelledby={`${t.id}-title`} className="grid scroll-mt-6 gap-3">
          <div><h2 id={`${t.id}-title`} className="text-lg font-semibold">{t.title}</h2><p className="text-sm text-muted-foreground">{t.intro}</p></div>
          <ol className="grid list-decimal gap-2 pl-5">{t.steps.map((s) => <li key={s}>{s}</li>)}</ol>
        </section>
      ))}
      <p className="text-sm text-muted-foreground">Something missing? Signed in, choose Help and feedback from the account menu.</p>
    </main>
  );
}
