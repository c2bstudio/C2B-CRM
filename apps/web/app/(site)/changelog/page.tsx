import type { Metadata } from 'next';

export const metadata: Metadata = { title: "What's new", description: 'What changed in the CRM, newest first.', alternates: { canonical: '/changelog' } };

/** Newest first. Add an entry with the change it is about. */
const ENTRIES: { month: string; items: [title: string, text: string][] }[] = [
  {
    month: 'December 2026',
    items: [
      ['Sign-in codes on WhatsApp', 'Members and viewers can get their second sign-in step on WhatsApp. Owners and admins keep an authenticator app.'],
      ['Claude', 'Connect Claude with a key, then ask about your leads, deals and invoices or have it add and change them.'],
      ['Proposals from a description', 'Describe the work and get the items drafted. Prices nobody named stay open for you to fill in.'],
      ['Contracts', 'Make a contract from an accepted proposal and have the client sign it in the portal.'],
      ['Progress of each client', 'A contact shows how far the work is, from enquiry to payment, and starts the next step.'],
      ['Leads board and follow-ups', 'Drag leads from stage to stage and follow up on WhatsApp, Instagram, LinkedIn, email or phone.'],
      ['Website and help centre', 'See the plans and prices, read help articles and check whether everything works.'],
      ['Partner programme', 'Recommend the CRM with your own link, earn a share of what each account pays and take the partner course.'],
      ['Zapier and n8n', 'Start automations when something happens here, and add leads, contacts, deals and tasks from other apps.'],
      ['Client billing for agencies', 'Charge clients for their workspace and its usage with your markup, and see your margin on each.'],
      ['Your own brand and domain', 'Agencies show their own name, logo, colour and address to clients. Every paid plan can use its own domain for landing pages.'],
      ['Assistant', 'Draft an answer, sum up a conversation or score a lead with reasons. You read everything before it goes out.'],
      ['Campaigns', 'Send timed messages to a segment by email, WhatsApp or SMS, with opt-outs and a report.'],
      ['WhatsApp and SMS', 'Write to customers from the inbox and in workflows.'],
      ['Google account', 'Keep booking pages in step with your calendar and answer Gmail in the inbox.'],
      ['Online payments', 'Clients pay invoices online, and the CRM marks them paid.'],
      ['Files', 'Keep files on contacts, deals and projects, and share them in the portal.'],
      ['Landing pages', 'Build a page that ends in your form or booking page, link pages into a funnel and see visits and leads.'],
      ['Segments', 'Save a group of contacts by tag, owner, field or activity, and find or export it any time.'],
      ['Booking pages', 'Let people pick a free time with you. They can move or cancel it themselves.'],
      ['Client workspaces', 'Agencies run a workspace for each client and copy their setup into it.'],
      ['Help inside the app', 'Ask a question or send an idea from the account menu, and get the answer in the same place.'],
      ['Notifications on your phone', 'Install the app and turn on notifications for new leads, chat messages and due tasks.'],
      ['Public API and webhooks', 'Connect your own tools with keys that do only what you allow.'],
      ['Client portal', 'Clients sign in to see their projects, accept proposals and find their invoices.'],
      ['Inbox and website chat', 'Chat with visitors of your website, assign conversations and leave notes for your team.'],
      ['Workflows', 'Let the CRM create tasks, move deals and remind people when something happens.'],
      ['Retainers and expenses', 'Bill the same amount each month without making the invoice again, and record what you spend.'],
      ['Forms and reports', 'Put a lead form on any website, and see revenue, unpaid invoices and lead sources.'],
    ],
  },
];

export default function ChangelogPage() {
  return (
    <main className="mx-auto grid max-w-2xl gap-8 px-4 py-10">
      <h1 className="text-2xl font-semibold">What&apos;s new</h1>
      {ENTRIES.map((e) => (
        <section key={e.month} className="grid gap-4">
          <h2 className="font-semibold">{e.month}</h2>
          <dl className="grid gap-4">
            {e.items.map(([title, text]) => <div key={title}><dt className="font-medium">{title}</dt><dd className="text-sm text-muted-foreground">{text}</dd></div>)}
          </dl>
        </section>
      ))}
    </main>
  );
}
