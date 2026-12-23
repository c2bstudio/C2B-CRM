/** What a partner should know before they recommend us. `answer` never leaves the server. */
export const LESSONS: { title: string; text: string[] }[] = [
  { title: 'Who it is for', text: [
    'The CRM is for agencies and service businesses in India: they get leads from websites, ads and WhatsApp, send proposals, run projects and bill with GST.',
    'It fits a business that answers customers in many places and loses some of them on the way. It does not fit a shop that needs stock control or a factory that needs production planning.',
  ] },
  { title: 'The first hour', text: [
    'A new account is alive once leads arrive by themselves. Connect a website form, the website chat or a lead intake on the first day.',
    'Then set up the pipeline with the stages the business really uses, invite the team, and add one workflow, such as a task to call each new lead.',
    'Clean up a contact list before importing it. An import skips people who are there already by email or phone.',
  ] },
  { title: 'Plans and money', text: [
    'A new account tries the Growth plan for 14 days without a card. After that it is on the Free plan until it chooses one. Nothing is deleted.',
    'WhatsApp, SMS and the assistant cost money for each use. SMS and the assistant are paid from the wallet in the CRM; WhatsApp is paid to Meta directly.',
    'Say prices from the pricing page only, and never promise a discount we have not agreed to.',
  ] },
  { title: 'How you are paid', text: [
    'You earn a share of what an account you brought pays for its plan, without GST, for twelve months from its first payment. Wallet top-ups do not count.',
    'A commission can be paid out 30 days after the payment. If the customer gets their money back, your share of it is taken back too.',
    'Your own accounts do not count. If a customer signed up without your link, write to us and we add them by hand.',
    'Tell people that you earn when they buy. In India the advertising rules ask for it, and customers trust you more.',
  ] },
];

export const QUESTIONS: { text: string; choices: string[]; answer: number }[] = [
  { text: 'Which business fits the CRM best?', choices: ['A factory that plans production', 'An agency that sends proposals and bills with GST', 'A shop that counts its stock'], answer: 1 },
  { text: 'What should a new account do on its first day?', choices: ['Connect a form, chat or lead intake', 'Buy a yearly plan', 'Make ten workflows'], answer: 0 },
  { text: 'What happens when the 14 days of trial are over and no plan was chosen?', choices: ['The account is deleted', 'The card is charged', 'The account is on the Free plan and keeps its records'], answer: 2 },
  { text: 'A customer asks for 30% off. What do you do?', choices: ['Promise it and tell us later', 'Give the prices on the pricing page and ask us first', 'Say the price will go up tomorrow'], answer: 1 },
  { text: 'For how long do you earn on an account you brought?', choices: ['For its first payment only', 'For ever', 'For twelve months from its first payment'], answer: 2 },
  { text: 'The customer gets a refund. What happens to your commission?', choices: ['Your share of the refund is taken back', 'You keep it', 'The account is taken from you'], answer: 0 },
];
/** Right answers needed. */
export const PASS = 5;
