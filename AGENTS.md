# Rules for coding agents in this repo

C2B CRM: a multi-tenant CRM for Indian agencies. pnpm + Turborepo monorepo.

- `packages/db`: Postgres schema, SQL migrations, Drizzle mirror (`src/schema.ts`), PGlite tests.
- `packages/schemas`: zod v4 (mini) input schemas and API types, shared by API and web.
- `apps/api`: NestJS on Fastify. One folder per feature (`*.service.ts`, `*.controller.ts`), registered in `app.module.ts`.
- `apps/web`: Next.js 16 app router. Read `apps/web/AGENTS.md` before touching it.

Work from a task brief (`docs/briefs/<ticket>.md`). Do only what it asks. If the brief and this file disagree, stop and say so in your final message rather than guessing.

## How you work here

- Run the typecheck, lint and the tests of what you changed before calling it done. If you were told to only edit files, say in your report what was not run.
- Never edit a migration that is already on `main`. Add a new numbered file (`packages/db/migrations/00NN_name.sql`, next free number).
- No new dependencies. Use what is installed (Drizzle, zod, Nest, Lucide icons, the helpers in `apps/web/lib`).
- Copy the nearest existing feature. Good models: `tags` (migration 0030, `apps/api/src/tags`), `notes` (0032, `apps/api/src/notes`), `projects` (0017, milestones with `revision`).
- Finish with a short report: files changed, what you did not do, anything you were unsure of.

## Database (most review findings come from here)

- Every table has `workspace_id uuid not null`, a `unique (workspace_id, id)` constraint, and foreign keys to other tenant tables as composite keys `(workspace_id, x_id) references x (workspace_id, id)`. Never a bare `x_id references x (id)`.
- Row-level security on every table: `enable` and `force row level security`, grants to `app_user` only for the columns that may change, policies by `(select app_workspace_id())` and `(select app_role())`. Viewers read only; owners, admins and members write records; owners and admins manage settings. Follow 0030 exactly.
- Checks for every rule the data must keep: non-blank trimmed text with a length cap, value ranges, enums as `check (x = any (array[...]))`, status and timestamp kept in step (`(status = 'won') = (won_at is not null)`). Use `is not distinct from` / `is not null` so NULL cannot slip past a check.
- Money is integer paise (`bigint`, `>= 0`), never floats.
- Soft delete with `deleted_at`; lists and totals skip deleted rows.
- Add an index for every new query shape: `(workspace_id, ..., created_at desc)`, partial `where deleted_at is null` where lists filter on it.
- `updated_at` via `create trigger ... execute function set_updated_at()`.
- Mirror every table, column, check, key and index in `packages/db/src/schema.ts` and add it to `tables`. `packages/db/test/schema-sync.test.ts` fails if they differ.
- Ids are UUID v7: `newId()` on the server; client-sent ids are validated as v7.

## API

- Every service method: `assertCan(ctx.role, '<action>')` first (`apps/api/src/permissions.ts`; add new actions there, deny by default), then all reads and writes inside `this.inTenant(ctx, async (tx) => ...)`. Services extend `TenantService` (`apps/api/src/tenant.service.ts`); do not write another copy. Never query outside it.
- Inputs: a zod schema in `packages/schemas/src/index.ts`, `strict` objects, length caps on strings, caps on arrays, `ZodPipe` in the controller, `IdPipe` for path ids. Never trust ids, totals, roles or owners sent by the client: look them up inside the transaction (a 404 for a record in another workspace, never 403).
- Errors: `notFound('Lead')` and `conflict('stale', '...')` from `apps/api/src/errors.ts`; otherwise Nest exceptions with `{ error: { code, message } }`, short `snake_case` codes (`not_found`, `stale`, `id_taken`, `stage_not_empty`). No internal details in messages.
- Concurrent writes: lock what you read and then change (`.for('update')`), or use an `expectedRevision` check and bump `revision`. Workspace-wide rules (counts, uniqueness by name) take `pg_advisory_xact_lock(hashtextextended('<name>:' || app_workspace_id()::text, 0))`.
- Retried creates are safe: the client sends its own v7 id; the same id with the same content returns the existing row (200), different content returns 409 `id_taken`, or `id_reused` where the screen can open the one already saved (`assertSameCreate`).
- Audit every write: `this.auth.audit(tx, ctx.workspaceId, ctx.userId, '<thing>.<verb>', meta, { type, id, diff: { fields } })`. Field names only, never values.
- Drizzle quirk: inside a subquery Drizzle writes columns without the table name. In `sql` templates write table names and aliases out (`sql.identifier(...)` is fine). Never `sql.raw`.
- Paging: `encodeCursor` / `decodeCursor` from `apps/api/src/paging.ts`. Select the cursor's time with `cursorAt(table.createdAt)` from the same file. Order by `(timestamp desc, id desc)`. Default limit 30, max 100.
- No N+1: one query per list, totals with `group by` in SQL.

## Web

- Next.js 16 differs from what you know: read the guide in `apps/web/node_modules/next/dist/docs/` before using a Next API.
- Call the API with `api()` from `apps/web/lib/api.ts`; ids for creates from `useCreateId()` / `uuidv7()` in `apps/web/lib/uuid.ts`; money with `formatMoney` / `parseMoney`.
- Every screen has loading, empty and error states. One write at a time (disable while saving). Warn before leaving with unsaved changes. An older response must never overwrite a newer one (keep a request counter in a ref).
- Accessible: labelled fields, buttons with text or `aria-label`, keyboard-only path for everything (drag needs a "Move to..." menu).
- Icons from `lucide-react`. Never emoji as icons. Never pill-shaped buttons (`rounded-full`): small radius only.
- Works at phone width: 16px gutter, no sideways scroll.

- Lists: `usePages` from `apps/web/lib/list.ts` (paging, reload, retry, older answers dropped), with `useSearch` for the search box and `useClientNames` for names. Forms: `useSave`, `useDraft`, `useDirtyGuard` and `useUnloadWarning` from `apps/web/lib/save.tsx`. Use these before writing your own.

## Mistakes reviews keep finding

- A person can be replaced: a new holder of a login, address or number sees nothing of the old one. Count holders, do not compare times.
- A new kind of record is added to every "what can this person see" place: portal, `hasWork` in `portal.service.ts`, export, erasure.
- The replay check of a create comes before availability, limits and reference checks, and compares all of the content.
- Detect changes with `revision`, never `updated_at`. Read again after waiting for a lock.
- A late answer (webhook, sync, old credentials) never replaces a newer state. An unknown outcome is not sent or refunded again.
- Queued work is checked again when it goes out: consent, pause, deleted workspace, age.
- Presets and keys get the least access that works.
- A new environment variable goes into `.env.example`, `config/deploy*.yml`, the deploy workflow and each process that reads it.
- Screens: every control that writes to the record waits while one write runs; a refresh or conflict never wipes typed text; related counts and lists refresh after a write; pickers reach beyond the first page.

## Tests

- DB: `packages/db/test/<feature>.test.ts` with `testDb()` and `seedWorkspaceWithOwner()`. Cover: RLS isolation between two workspaces, role limits (viewer cannot write), each check constraint, cross-workspace foreign keys refused.
- API: `apps/api/test/<feature>.e2e.test.ts` with `testApp()`. Cover every route: happy path, validation 400, permission 403, other workspace 404, retry idempotency, concurrent conflict 409.
- Copy setup from `tags.test.ts` and `tags.e2e.test.ts`.

## Writing

- Plain English in comments, messages and UI copy. Comment only the why, in one line.
- No mention of AI, assistants or tools in code, comments, commits or docs.
