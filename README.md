# C2B CRM

A multi-tenant CRM SaaS for small businesses and agencies, built by C2B Studio.
This folder is separate from the C2B Studio website (`P:\C2B`); all CRM work lives here.

## Running the code

Needs Node.js 24 and pnpm (`corepack enable pnpm`, or `npm i -g pnpm`). Docker Desktop is needed only to run the API against a local Postgres.

```
pnpm install
pnpm build
pnpm test                    # isolation and auth tests on PGlite; no database needed
docker compose up -d         # local Postgres 17
cp .env.example .env
pnpm db:migrate
pnpm dev                     # web on :3000, API on :4000, worker
```

| Path | What it is |
|---|---|
| `apps/web` | Next.js web app and installable PWA |
| `apps/api` | NestJS on Fastify: auth, 2FA, members, invitations, sessions, health |
| `apps/worker` | pg-boss jobs (expired-session sweep, task reminders, retainer invoices, workflows) |
| `packages/db` | SQL migrations, row-level security, Drizzle schema, `withTenant()` |
| `packages/schemas` | Zod schemas shared by web, API and the future mobile app |
| `packages/log` | JSON logging, request tracing, error-event scrubbing |
| `packages/ui` | Design system: shadcn/ui components in the C2B brand (`@c2b/ui/button`, …) |

### Roles

| Role | Can |
|---|---|
| Owner | Everything, including making or removing other owners. A workspace always keeps one. |
| Admin | Invite, change roles of and remove admins, members and viewers; workspace settings |
| Member | Work in the workspace (contacts, deals, inbox from Sprint 1) |
| Viewer | Read only |

Rules live in `apps/api/src/permissions.ts` (deny by default) and again in row-level security (migrations 0004 and 0005), so a bug in one is caught by the other. Owners and admins are asked to turn on two-factor sign-in (TOTP with 10 one-time recovery codes; secrets encrypted with `MFA_ENCRYPTION_KEY`).

Invitations are links that work once, for 7 days, for one email. The token sits after `#` in the link, so it never reaches a server log; the invite page moves it to the tab's sessionStorage and removes it from the address bar and history straight away, and sign-in picks it up from there (never from a query string). The link is emailed when email is set up, and the inviter can always copy it.

Nobody can leave their only workspace. Someone an admin removes from their only workspace can no longer sign in on its own (`no_workspace`); a new invitation brings them back, because signing in from an invitation link accepts it in the same step (after the second factor, if they use one).

### Production database logins

Migrations create `crm_app` for the API and `crm_worker` for the worker, the only roles they may log in as in production. Only `crm_worker` may do work across workspaces, such as sending reminders. Neither is a superuser, has BYPASSRLS, owns tables or inherits anything, so code that skips `withTenant()` gets "permission denied" instead of another customer's data. The API and worker refuse to start in production with any other kind of login, or with each other's. The queue's own tables (the `jobs` schema) belong to `crm_worker` and nobody else can reach them. A worker from before migration 0035 kept its queue in `pgboss` as `crm_app`; the new one never reads that, so it can be dropped (`drop schema pgboss cascade`) once the new worker runs. Give each its own password once per environment (run as the database owner, never commit the password):

```
ALTER ROLE crm_app LOGIN PASSWORD '<generated, from your password manager>';
ALTER ROLE crm_worker LOGIN PASSWORD '<another one>';
```

Then use `crm_app` in `DATABASE_URL` and `crm_worker` in `WORKER_DATABASE_URL`. Migrations still run as the owner role, from CI only. It need not be a superuser: the owner of the database with `CREATEROLE`, as managed databases give, is enough.

### Email

Email goes through Amazon SES (API, no SMTP). It is off until `EMAIL_FROM` is set, and everything else works without it: links are then copied by hand.

1. In SES (Mumbai, `ap-south-1`), verify the sending domain (SPF, DKIM, DMARC) and ask for production access. Do the same in a second region, Singapore (`ap-southeast-1`) unless `ACCOUNT_EMAIL_REGION` names another: password resets go through it, because SES counts each region's sending limit apart, so nothing workspaces send can use up theirs.
2. Give an IAM user only `ses:SendEmail` and `ses:SendRawEmail` on that identity, in both regions; put its keys in `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` for the worker.
3. Set `EMAIL_FROM`, `WEB_ORIGIN` and `API_ORIGIN` (the API's public https address, for one-click unsubscribe) for the worker, and `EMAIL_FROM` for the API.
4. Make an SNS topic with **signature version 2**, a SES configuration set that sends bounces and complaints to it (`SES_CONFIGURATION_SET` for the worker), and set `SES_TOPIC_ARN` for the API. Then subscribe `https://<api>/v1/email/ses` to the topic with raw message delivery off; the API confirms it. Do the same in the second region: its configuration set goes into `ACCOUNT_SES_CONFIGURATION_SET`, and its topic into `SES_TOPIC_ARN` after the first one and a comma.

An address that bounces or complains gets nothing more from that workspace, except a password reset its owner asks for or the link that confirms a new account. What people write in the inbox from the workspace's own address has limits of its own: 20 a day to one address (60 from everyone together), and 200 a day for a workspace and for a person; mail from their own Gmail does not count. One address gets at most ten emails a day sent by hand from one workspace or person, and thirty from all of them together; workflows and meetings count the same way, each on their own, and reminders of a meeting apart from its other emails, so that a day of changes does not cost someone the reminder.

Both regions belong to one AWS account. Should Amazon pause the whole account, password resets stop as well: set a CloudWatch alarm on the bounce and complaint rates in both.

 The text of an email is wiped from the database once it is sent. Its subject and address stay for a year.

**Mail coming in.** Each workspace can make one address to forward mail to, and answer from it. Off until `INBOUND_EMAIL_DOMAIN` is set.

1. Pick a subdomain used for nothing else, such as `in.example.com`, verify it in SES and point its MX record at `inbound-smtp.<region>.amazonaws.com`. The region must be one where SES receives mail, and the same as `AWS_REGION`.
2. Make a private bucket (`INBOUND_EMAIL_BUCKET`, worker) that SES may write to, with a rule that deletes objects after 31 days: until then an email that could not be read is tried again, at least every six hours. The IAM user above may only read it (`s3:GetObject`).
3. Make another SNS topic with signature version 2 (`SES_INBOUND_TOPIC_ARN`, API) and an active SES receipt rule for the whole domain: spam and virus scanning on, action "Deliver to S3" with that bucket and topic. Subscribe `https://<api>/v1/email/inbound` to the topic with raw message delivery off.
4. Sending (above) has to work too. Once a day the worker mails a made-up address of that domain and reads it back from the bucket. Until that worked, and when it has not for two days, no workspace can make an address, and Settings, Inbox email says so. If it stays that way, look at the `mail.prove` and `mail.read` jobs in the worker's log.

### Google

People connect their own Google account for their calendar (booking pages) and their Gmail (inbox). Off until `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` and `CREDENTIALS_KEY` are set.

1. In Google Cloud, turn on the Calendar and Gmail APIs and make an OAuth client of type "Web application" with the redirect address `<WEB_ORIGIN>/settings/google`.
2. On the consent screen, add the scopes `calendar.freebusy`, `calendar.events.owned`, `gmail.readonly` and `gmail.send`.
3. `gmail.readonly` is a restricted scope: before people outside your test list can connect, Google must verify the app, with a yearly security assessment.

The worker looks for new mail about every 25 seconds. Only mail with people who are contacts or leads comes in, and answers from people someone wrote to from the inbox, unless the owner of the mailbox chooses all of it. The rest of a thread stays in Gmail, also when such a person is in copy.

When someone disconnects Google, becomes a viewer or leaves, new mail and busy times stop at once. What was being asked of Google at that moment is waited for, up to twelve seconds; a large email or file that takes longer is cut off (what was stored of it goes with the bucket's rule for `incoming/`). An email Gmail had already taken by then cannot be called back. For two days (and at most an hour more) the token is kept to take meetings out of that calendar that are cancelled, passed to someone else, or moved because the person connected another account. After that the old events stay. The coming meetings go into the new calendar; connected within those two days they get a new Meet link, later they keep the one they had. We do not revoke our access at Google, as that would end it in the person's other workspaces too: they can at `myaccount.google.com/connections`.

### WhatsApp

Each workspace connects its own WhatsApp number through Meta's Cloud API, and pays Meta for messages directly. Off until `META_APP_ID`, `WHATSAPP_CONFIG_ID`, `WHATSAPP_VERIFY_TOKEN` (API), `META_APP_SECRET` and `CREDENTIALS_KEY` (API and worker) are set. The API and the worker need the same `META_APP_SECRET` and `MSG91_WEBHOOK_KEY`: the worker tells the database every minute which ones count, and the database takes news from Meta and MSG91 only from who knows them. To change one without losing a STOP: put in the new one and the one before with a comma between (`new,before`) and deploy, change it at Meta or MSG91 (there in each webhook, and in what the number for STOPs posts), see that reports and STOPs come in with it, and only then take the one before out with the next deploy. A deploy tells the database first. To switch WhatsApp off, take out `META_APP_ID` together with `META_APP_SECRET` (the API does not start with only the first): nothing goes out then, as no STOP could come in. For SMS take out `MSG91_AUTH_KEY` together with `MSG91_WEBHOOK_KEY`. A secret still counts for up to a day after it is taken out; when none is left, the last one stops counting after an hour. Both need the worker's `providers.note` job to run well.

1. At Meta, make an app of type "Business" with the products WhatsApp and Facebook Login for Business. To connect numbers of other businesses, Meta must verify yours, approve you as a tech provider and give the app advanced access to `whatsapp_business_management` and `whatsapp_business_messaging`.
2. In Facebook Login for Business, make a configuration of the kind "WhatsApp embedded signup" and put its id in `WHATSAPP_CONFIG_ID`. Add the web app's address to the allowed domains.
3. Make up a long random text for `WHATSAPP_VERIFY_TOKEN`. Under WhatsApp, Configuration, set the webhook to `https://<api>/v1/webhooks/whatsapp` with that text, and subscribe to `messages`, `message_template_status_update` and `phone_number_quality_update`.

Someone who writes STOP, or whom your team notes as not wanting messages, gets nothing more: no templates, no campaigns and no answers. When they write to you again after that, someone on the team can answer them by hand for 24 hours, and the inbox says that they opted out. Templates and campaigns stay off until they write START, or your team notes that they agreed again. Campaigns and workflows send approved templates only, and only to people who wrote to that number before or agreed to it.

### Sign-in codes on WhatsApp

Members and viewers may get their second sign-in step on WhatsApp instead of from an authenticator app (Settings, Security). Owners and admins may not, because they protect every client's data. Someone who becomes one later keeps WhatsApp until they switch, and the app asks them to on every page. The codes come from the product's own number, not from a customer's. Off until `SIGNIN_WHATSAPP_NUMBER_ID` and `SIGNIN_WHATSAPP_TOKEN` are set for the API.

1. In your Meta app, under WhatsApp, take the id of the phone number ("Phone number ID"). Meta's free test number works for up to five phones you list there.
2. In WhatsApp Manager, make a template named `sign_in_code`, language English (`en`), category Authentication, with a "Copy code" button and an expiry of 10 minutes. Another name goes in `SIGNIN_WHATSAPP_TEMPLATE`.
3. In Meta Business settings, make a system user with access to the WhatsApp account and the permission `whatsapp_business_messaging`, and a token for it that does not expire. That is `SIGNIN_WHATSAPP_TOKEN`.

A code lasts 10 minutes and works once. A person gets at most five an hour, with a minute between two. If WhatsApp is down, their recovery codes still work, and an owner can reset their second step in Settings, Team. Meta charges you for each code.

### SMS

SMS go to Indian mobile numbers through one MSG91 account that all workspaces share. Each one is paid from the wallet of the workspace's agency (`SMS_PRICE_PAISE` for each part), so billing must be set up too. Off until `MSG91_AUTH_KEY` and `MSG91_WEBHOOK_KEY` are set (API and worker).

Indian rules (TRAI) want every business registered with a telecom operator's DLT portal, with its sender id and each text approved there. So a workspace first names its sender id and entity id in Settings, SMS. It then shows under Product metrics for whoever runs the server: add it at MSG91, then press "It is added". After that the workspace adds its approved texts, and only those can be sent.

1. At MSG91, make an auth key for `MSG91_AUTH_KEY`, and make up a random text of at least 24 characters for `MSG91_WEBHOOK_KEY`. If you limit the key to IP addresses, add the server's.
2. Under SMS, Webhook (New), make one webhook for each of the events "On Report Received", "Failed", "Delivered" and "Rejected", to `https://<api>/v1/webhooks/msg91`, as JSON, with this body (your own key in the first line):

   ```json
   { "key": "<MSG91_WEBHOOK_KEY>", "CRQID": "{{CRQID}}", "telNum": "{{telNum}}", "status": "{{status}}", "failureReason": "{{failureReason}}" }
   ```
3. To let people answer STOP, rent a number that receives SMS and have it post `{ "key": "<MSG91_WEBHOOK_KEY>", "telNum": "<their number>", "text": "<what they wrote>" }` to the same address. STOP counts for every workspace that sent them an SMS in the last 90 days, or was about to. A START does nothing, as MSG91 does not say when it was written: when they agree again, your team notes it on the contact (while sending is on). Without that number, your team notes it on the contact.

To stop sending for a while, take out `MSG91_AUTH_KEY` only. With `MSG91_WEBHOOK_KEY` left in place, reports and STOPs are still taken, and what is owed is paid back.

Advertising goes out from 10 in the morning to 9 in the evening only, and only to people who agreed.

### Assistant

Drafts answers in the inbox, sums up conversations, leads and contacts, and suggests lead scores, with Claude Opus 5.6. Off until `ANTHROPIC_API_KEY` is set for the API (make one in the Claude Console), and then off in each workspace until an owner or admin switches it on in Settings, Assistant.

- It has no tools: it cannot send, change or look up anything. What it reads is marked as data, and a person reads each answer before anything happens with it.
- An answer has one price, `AI_PRICE_PAISE` (500 paise by default), paid from the wallet of the workspace's agency. It is given back only when none was written: one that got lost on its way to the screen stays paid, and asking again without reloading the page is free for a day, up to three tries. It reads at most about 12,000 letters and writes at most 4,000 tokens. At $4 and $20 a million tokens that is roughly ₹1.50 for a short question, ₹3.50 for a long one and ₹9 at the very most (an estimate, at ₹88 a dollar): compare it with the real use in the Console after the first weeks.
- Claude Opus 5.6 needs the provider's 30-day data retention. An account with a zero retention agreement can use it only if the provider made it eligible for this model, or in a workspace of the Console where 30-day retention is switched on. When it refuses a question, the provider may answer it with another Claude model.
- When it stops answering, it is left alone for two minutes. A screen notices at its next question and switches its buttons off until the two minutes are over. The next question then shows whether it answers again; one that fails is not charged.

### Campaigns

The worker's `campaigns.run` job sends them, a hundred people at a time, over whichever of the channels above are set up. It works as whoever started the campaign (it pauses once they may no longer run one; what is queued by then belongs to the workspace and stops with Pause or Stop), waits while 500 messages of that workspace are still to go out, and lets every other email go first. An agency's workspaces together get at most 500 campaign emails a day on the free plan (also while trying a bigger one) and 10,000 on a paid one; whoever is left gets theirs the next day. Pause also holds what is queued already, and Stop cancels it (an SMS is paid back); only what was being sent at that moment still arrives: the last look comes right before each request, and an SMS that was let through but never left the server is paid back after three days. An email whose answer from Amazon got lost is tried again, so in rare cases someone gets one twice. A campaign that cannot go on (an empty wallet, a template that is gone) is paused, and the owners and admins see it in the bell. New SES accounts have a low sending limit: ask Amazon to raise it before the first big campaign.

### Files

Files on records go to a private bucket: Amazon S3, or anything that speaks it, such as Cloudflare R2. They are off until `S3_BUCKET` is set, and the Files panel then stays hidden.

1. Make a private bucket (block all public access) **without versioning**, with encryption at rest. `S3_ENDPOINT` is the address without the bucket, like `https://s3.ap-south-1.amazonaws.com` or `https://<account>.r2.cloudflarestorage.com`; `S3_REGION` is `ap-south-1` or, for R2, `auto`. A bucket with versioning keeps a copy of everything that is deleted; if it ever had it on, add a lifecycle rule that expires noncurrent versions after one day.
2. Make two keys, so that whoever got hold of the API could not swap or delete files that were checked. The deploy stops when they are the same.
   - The worker's (`S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`): `s3:GetObject`, `s3:PutObject` and `s3:DeleteObject` on `arn:aws:s3:::<bucket>/*`, and `s3:ListBucket` on `arn:aws:s3:::<bucket>` (without it, S3 does not say that an upload is missing).
   - The API's (`S3_API_ACCESS_KEY_ID`, `S3_API_SECRET_ACCESS_KEY`): only `s3:PutObject` on `arn:aws:s3:::<bucket>/incoming/*` and `s3:GetObject` on `arn:aws:s3:::<bucket>/files/*`.
   - Use Amazon S3 for real client files: a lasting key of Cloudflare R2 is limited to a bucket, not to a folder or to writing only.
3. Allow the web app in the bucket's CORS rules: origin `WEB_ORIGIN`, method `PUT`, header `content-type`.
4. Add a lifecycle rule that deletes everything under `incoming/` after one day.
5. Start ClamAV (`kamal accessory boot clamav`) and wait until it is ready before setting `S3_BUCKET`: `kamal accessory logs clamav` ends with `clamd started`, and `kamal app exec --roles job --reuse "getent hosts c2b-crm-api-clamav"` prints an address. In production the worker opens no file without it.
6. Deploy the web app again: its security policy names the bucket's address.

The browser uploads to `incoming/` with a link that works for 15 minutes and for that size and type only. The worker checks size, type and for viruses, then copies the file to `files/`, one copy for each try (up to eight), and opens the one that passed. Download links work for one minute. Deleting a file takes it out of the bucket within minutes. The files of a deleted record go 30 days later, and count as space in use until then.

To stop keeping files for good: stop the API, wait half an hour (upload links that were given out stop working, and checks under way end), stop the worker, empty the bucket, and only then deploy without `S3_BUCKET`. Without it the worker removes nothing, so what is still in the bucket stays there. Set it again and the waiting removals go on.

### PDFs of proposals and invoices

`GET /v1/invoices/:id/pdf` (also for proposals, shared links, the portal and our own invoices) opens the web page `/render` in a headless Chromium, gives it the document and prints it, so the PDF and the page look the same. Two at a time, and the last 30 are kept in memory. It is on when `CHROMIUM_PATH` is set, as in the Docker image; it reaches the web app at `WEB_ORIGIN` and gets no keys.

### Plans and payments

There are two Razorpay accounts to keep apart. Ours, for what customers pay us, is set on the server with the `BILLING_*` variables; while they are empty, plans cannot be bought and no plan limit counts. In that account add a webhook to `<API address>/v1/webhooks/billing/razorpay`; `.env.example` says with which events. Each workspace's own account, for what its clients pay, is connected in the app under Settings and sealed with `CREDENTIALS_KEY`.

### Bot check on public forms

Sign-up and public forms ask Cloudflare Turnstile whether a person is there once `TURNSTILE_SECRET_KEY` (server) and `NEXT_PUBLIC_TURNSTILE_SITE_KEY` (web, at build time) are both set. Without them only the rate limits hold bots back.

### Client billing by agencies

An agency bills a client's workspace through a retainer in its own workspace (Client workspaces, Client billing). Each invoice gets one more line: what that workspace took from the agency's wallet since the last one, plus the markup. It is paid like any other invoice, through the agency's own Razorpay account if it connected one. A suspended agency (`agencies.status`) bills nobody and spends nothing until it is active again; then the bills it missed are made, so pause a retainer first if they should not be. Deleting the retainer stops the billing, and what was used since the last invoice is not charged any more.

### Partner programme

Owners join under the account menu and get a link, `/r/<code>`, which sets the `c2b_ref` cookie for 60 days; sign-up sends the code along. Migration 0074 holds the rules: a trigger on `billing_charges` adds a commission for each plan payment (without GST, for twelve months from the first), and a minus line for a refund. Tiers and rates are rows in `partner_tiers`. The workspace in `product_operator` sees everyone under `/product/partners`, credits lost links by hand and notes bank transfers; no money moves by itself.

### Own brand and domains

An agency on the Agency plan can put its name, colour and logo in place of ours, and connect an address for the app and one for email. Every paid workspace can connect a domain for its landing pages; it stops opening when the plan ends, while an agency's app address keeps opening, in our name, for the links its clients already have. Each domain needs its CNAME and TXT records for as long as it is used: when the TXT record goes, the domain stops being used at the next hourly check and links lead to our address. While DNS does not answer, a domain that works stays in use as long as its provider does not say otherwise. People sign in at that address, and the agency controls its DNS, so it is trusted with that: links for a new password or to confirm an email address lead there only for people who work with no other agency. A domain that stops working is no longer used in links, which go back to our own address. It is only used once a TXT record at `_c2b-crm.<domain>` shows whose it is: a record that still points at us after someone left is no use to the next one who adds the name.

Email domains only need email to be set up: the worker makes them in SES, so its IAM user also needs `ses:CreateEmailIdentity`, `ses:GetEmailIdentity`, `ses:DeleteEmailIdentity`, `ses:TagResource`, and `ses:SendEmail` on every identity. Web domains go through Cloudflare for SaaS:

1. In the Cloudflare zone of our own domain, turn on **SSL/TLS › Custom Hostnames**. Make a proxied record such as `sites.example.com` that leads to the tunnel, and set it as the fallback origin.
2. Set `CUSTOM_DOMAIN_TARGET` to that name (API), and `CLOUDFLARE_ZONE_ID` and `CLOUDFLARE_API_TOKEN` for the worker. The token needs only **SSL and Certificates: Edit** on this one zone.
3. In the tunnel, add a last rule without a hostname that sends everything to kamal-proxy. `config/deploy.web.yml` then takes every host; the web app answers "nothing is connected" for one it does not know.
4. If files are set up, let the bucket's CORS rules accept uploads from any `https` origin. The upload links are signed, so this opens nothing.

The web server passes API calls on from a customer's domain, so the sign-in cookie belongs to that domain. It must reach the API inside the server (`API_INTERNAL_URL`), or all its visitors share one rate limit. Connecting WhatsApp or Google still happens at our own address: Meta only opens its window for websites on its list, and Google's answer must never pass through a customer's domain.

To try one locally: set `NEXT_PUBLIC_WEB_ORIGIN=http://localhost:3000`, add an `active` row for `app.test.localhost` to `domains`, and open `http://app.test.localhost:3000`.

### Logs and tracing

The API and worker write one JSON object per line to stdout (`@c2b/log`, pino).

- Every API response carries `X-Request-Id`. It is taken from the proxy only when the request came through a trusted private hop; otherwise it is generated. A 500 error's "Reference" is this id.
- Each request writes one `request` line: method, route pattern (never the URL or query string), status, duration, and the workspace and user ids once signed in.
- Every log line written during a request or job carries `requestId`, `workspaceId`, `userId` and `job`.
- Passwords, tokens, secrets, cookies, authorization headers and emails are redacted by key. Log ids, not personal data.
- Database transactions set `application_name` to `c2b:<requestId>` (or `c2b:<job>:<id>`), visible in `pg_stat_activity` and Postgres logs.
- To link a job to the request that queued it, send `traced(data)` from `@c2b/log`.

### Error tracking

Set `SENTRY_DSN` (API, worker) and `NEXT_PUBLIC_SENTRY_DSN` (web) to turn on Sentry; unset, nothing is loaded. Events lose cookies, auth headers, bodies, query strings, invitation tokens, query parameters and every user field except the id before they are sent. Server traces (HTTP, Postgres) are sampled at 10% (`SENTRY_TRACES_SAMPLE_RATE`).

Uptime: point a free checker (Better Stack or UptimeRobot) at `https://<api host>/health`, which also checks the database.

## Public API and webhooks

A route takes API keys only when it is marked `@InApi('<scope>', '<summary>')`; that mark also puts it in `/v1/openapi.json` and on the `/developers` page. A key acts as the person who made it, with their role of the moment. Webhook events are queued by database triggers (migration 0044) and sent by the worker to public https addresses only.

`integrations/zapier` is the Zapier app and `integrations/n8n` the n8n community node (an action node and a trigger). Both are plain JavaScript over the public API; `apps/api/test/connectors.e2e.test.ts` runs them against it, and fails when an event is added to one side only. A trigger adds a webhook when it is turned on and removes it when it is turned off. To publish, from an account that belongs to us:

- Zapier: in `integrations/zapier` run `npm install`, `npx zapier-platform-cli login`, `register`, then `push`.
- n8n: remove `"private": true` in `integrations/n8n/package.json`, choose a licence, then `npm publish`. To try it first, `npm link` it into a local n8n (`~/.n8n/custom`).

## Help chat and product metrics

One workspace runs the product. People in every other workspace ask it for help under **Help and feedback**, and their
questions arrive in its inbox with their workspace named. Its owners and admins also get **Product metrics** in the
account menu. Set it once per database, as the database owner, with the workspace's id:

```sql
insert into product_operator (workspace_id, reply_within_hours) values ('<workspace id>', 24);
```

Turn on **Website chat** in that workspace too; the help chat uses it. Metrics come from the audit trail, so nothing is
tracked in the browser. Add what changed to `apps/web/app/(site)/changelog/page.tsx`.

## Website and status page

The website is part of `apps/web`, in `app/(site)`. Whoever has not signed in on a device sees it at `/` (`proxy.ts` looks for the `c2b_in` cookie, which lets nobody in); everyone else gets the app. Prices come from `GET /v1/plans`, so they cannot differ from what billing charges, and a plan picked there is marked in the settings after sign-up. Help articles are in `apps/web/lib/guide.ts`.

`status/` is a Cloudflare Worker with no dependencies, on purpose not on our server: it asks the app and the API whether they work whenever someone looks. Set the two addresses in `status/wrangler.toml`, run `npx wrangler deploy` there, and put its address in `NEXT_PUBLIC_STATUS_URL`. To tell people more during an incident, set `NOTICE` and deploy again.

## Deploying

Kamal 2, zero downtime: `config/deploy.yml` (API and worker, one image from `Dockerfile`) and `config/deploy.web.yml` (web, `apps/web/Dockerfile`). Traffic goes Cloudflare → Cloudflare Tunnel → kamal-proxy → containers, so TLS ends at Cloudflare. Deploys run from the **Deploy** workflow in GitHub Actions (manual): migrations first, as the owner login, then both apps.

The workflow needs, in a `production` environment:

| Kind | Name |
|---|---|
| Variables | `KAMAL_HOST`, `API_HOST`, `WEB_HOST`, `WEB_ORIGIN`, `CUSTOM_DOMAIN_TARGET`, `CLOUDFLARE_ZONE_ID`, `SIGNIN_WHATSAPP_NUMBER_ID`, `SIGNIN_WHATSAPP_TEMPLATE`, `META_APP_ID`, `WHATSAPP_CONFIG_ID`, `NEXT_PUBLIC_API_URL`, `NEXT_PUBLIC_SENTRY_DSN`, `NEXT_PUBLIC_STATUS_URL`, `NEXT_PUBLIC_TURNSTILE_SITE_KEY` |
| Variables with a default, or of one feature | `SMS_PRICE_PAISE`, `AI_PRICE_PAISE`, `EMAIL_FROM`, `AWS_REGION`, `SES_CONFIGURATION_SET`, `SES_TOPIC_ARN`, `ACCOUNT_EMAIL_REGION`, `ACCOUNT_SES_CONFIGURATION_SET`, `INBOUND_EMAIL_DOMAIN`, `INBOUND_EMAIL_BUCKET`, `SES_INBOUND_TOPIC_ARN`, `S3_BUCKET`, `S3_ENDPOINT`, `S3_REGION` |
| Secrets | `DEPLOY_SSH_KEY`, `DATABASE_URL` (crm_app via the pooler), `WORKER_DATABASE_URL` (crm_worker, the same way), `MIGRATION_DATABASE_URL` (owner, direct), `SESSION_SECRET`, `MFA_ENCRYPTION_KEY`, `WEBHOOK_SIGNING_KEY`, `CREDENTIALS_KEY`, `TURNSTILE_SECRET_KEY`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `META_APP_SECRET`, `WHATSAPP_VERIFY_TOKEN`, `SIGNIN_WHATSAPP_TOKEN`, `ANTHROPIC_API_KEY`, `CLOUDFLARE_API_TOKEN`, `MSG91_AUTH_KEY`, `MSG91_WEBHOOK_KEY`, `BILLING_RAZORPAY_KEY_ID`, `BILLING_RAZORPAY_KEY_SECRET`, `BILLING_RAZORPAY_WEBHOOK_SECRET`, `BILLING_SELLER_NAME`, `BILLING_SELLER_GSTIN`, `BILLING_SELLER_ADDRESS`, `PUSH_PRIVATE_KEY`, `SENTRY_DSN`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, `S3_API_ACCESS_KEY_ID`, `S3_API_SECRET_ACCESS_KEY` |

For an ARM server, also set the variable `KAMAL_ARCH` to `arm64`, for the whole repository and not in the environment: it picks the machine the workflow runs on, before the environment is read.

First time on a new server, in this order, with the same variables in your shell:

1. Migrate with the owner login, as the workflow does: `DATABASE_URL="$MIGRATION_DATABASE_URL" pnpm db:migrate` (with `MIGRATION_DATABASE_URL` set in your shell). Then tell the database which secrets of Meta and MSG91 count: `pnpm --filter @c2b/db note-secrets` (with `WORKER_DATABASE_URL` and those secrets set).
2. `kamal setup`, then `kamal setup -c config/deploy.web.yml`.

Kamal also needs the three values the workflow fills in itself:

| Name | Value outside the workflow |
|---|---|
| `KAMAL_REGISTRY_USERNAME` | your GitHub username (images go to ghcr.io) |
| `KAMAL_REGISTRY_PASSWORD` | a GitHub token with `write:packages` |
| `GIT_SHA` | `git rev-parse HEAD`, reported by the app as its release |

### On free plans

Enough to try everything and for the first few customers. Check the providers' current limits before you rely on them.

| Part | Where | Mind |
|---|---|---|
| Web, API, worker | One Oracle Cloud Always Free ARM server (Ubuntu), `KAMAL_ARCH=arm64` | Oracle may take back a server that stands idle. Open no ports but SSH: visitors come through the tunnel. |
| Address, TLS, protection | Cloudflare Free with a Tunnel to `http://localhost:80` | The domain's name servers must be Cloudflare's. |
| Files | Cloudflare R2 | Production needs the virus scanner with it, which takes 3 to 4 GB of memory. |
| Database | Supabase Free, region Mumbai | It pauses after a week without use and has no backups: move to a paid plan before real customer data goes in. |

Supabase's direct address answers only over IPv6 on the free plan, and GitHub Actions has only IPv4. Use the address of its shared pooler in **session mode** (port 5432) for all three logins, copied from "Connect" in its dashboard, with the project's reference after the role: `postgres.<project-ref>` in `MIGRATION_DATABASE_URL`, `crm_app.<project-ref>` in `DATABASE_URL` and `crm_worker.<project-ref>` in `WORKER_DATABASE_URL`. Set the passwords of the two roles first (see Production database logins).

Release rules:

- **Confirming an address.** With `EMAIL_FROM` set, who signs up confirms their address before the workspace writes to others. The API is deployed first, so it looks for `/verify-email` on `WEB_ORIGIN` and does not ask it of who signs up while that page answers 404. Those people are never asked later.
- **Plan limits.** They hold only while Razorpay sells plans with the `BILLING_RAZORPAY_*` keys. The worker tries it once a day: it opens a subscription for the largest plan and cancels it at once, so your Razorpay dashboard shows one cancelled subscription a day that nobody was charged for. When Razorpay refuses, limits are off, the worker's log says so, and it is tried again a day later, or at once with other keys.
- **Turnstile.** To turn the check for bots on, deploy the web with `NEXT_PUBLIC_TURNSTILE_SITE_KEY` first, then the API with `TURNSTILE_SECRET_KEY`: an API that asks for proof while the pages give none refuses every sign-up. A page someone opened before the web was deployed has no check either: they are told to reload it, so leave an hour between the two. To turn it off, take them away the other way round.
- **Rolling back.** Migrations run before the new image and are not undone. Roll back only to an image built after the last migration, never past one. In particular, an image older than migration 0004 would sign 2FA users in with only a password.
- **Migration windows.** While a migration has run and the old image is still serving, the old code must still work. Write migrations to be backward compatible with the image before them, and change the order of inserts or checks in a separate release when they are not.
- **`MFA_ENCRYPTION_KEY` never changes** from the first API start on (see `.env.example`). That start records the key, and every later start refuses any other key: restore the recorded key to bring the API back. If people already use 2FA when no key is recorded yet (a database from before migration 0007), the API cannot check the key against their secrets and refuses to start; start it once with the original key and `MFA_RECORD_KEY=true` to record it, then remove that setting. While running, if one user's stored secret cannot be opened, that user's authenticator codes are refused but their recovery codes still work (they are stored as hashes).

## Documents

| File | Contents |
|---|---|
| `docs/pdf/C2B-CRM-1-Market-Analysis.pdf` | Subscription CRMs reviewed, gaps, positioning, scope by release |
| `docs/pdf/C2B-CRM-2-System-Architecture.pdf` | Architecture, tenancy and client portal, data model, low-cost infrastructure |
| `docs/pdf/C2B-CRM-3-Valuation-Business-Plan.pdf` | Solo build budget, pricing, unit economics, projections, valuation |
| `docs/pdf/C2B-CRM-4-Implementation-Plan.pdf` | Phases, sprints, cut-over from the website's lead pipeline, decisions |
| `docs/pdf/C2B-CRM-5-Technical-Design.pdf` | One-server topology, caching and rate limits without Redis, API, security, hosting comparison |
| `docs/pdf/C2B-CRM-6-Data-Model-Tech-Stack.pdf` | All tables and columns, isolation rules, foreign keys, indexes, tech stack, mobile app plan |

## Diagrams

Open these in a browser. They are generated by `python docs/diagrams/src/build_diagrams.py`.

| File | Shows |
|---|---|
| `docs/diagrams/01-data-model-overview.html` | Core entities and relationships, with the workspace as the tenant boundary |
| `docs/diagrams/02-schema-tenancy-identity.html` | agencies, workspaces, users, memberships, sessions |
| `docs/diagrams/03-schema-crm-projects-portal.html` | contacts, deals, projects, portal_users, portal_access |
| `docs/diagrams/04-schema-inbox-automation-billing.html` | conversations, messages, workflows, workflow_runs, invoices |
| `docs/diagrams/05-tech-stack.html` | Tech stack from the web, PWA and mobile clients down to the server |

## Rebuilding the PDFs

Sources are the HTML files in `docs/src/`. They need Chrome or Edge installed.

```
node docs/src/build.mjs
```

Pass part of a file name to build one document, for example `node docs/src/build.mjs valuation`.

## Layout

```
apps/       web, api, worker
packages/   db, schemas
docs/
  src/      HTML sources, template.css, build.mjs
  assets/   fonts and logo used by the documents
  pdf/      generated PDFs
  diagrams/ schema and tech-stack diagrams (HTML/SVG) and their generator
```
