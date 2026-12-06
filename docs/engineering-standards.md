# Engineering standards

How changes to C2B CRM are made, checked and merged. The rules come from the
Phase 0 review: one 85-file pull request took seven CodeRabbit rounds and
about 70 findings. Section 1 explains why; the rest is what we do instead.

The repository rules CodeRabbit checks live in `.coderabbit.yaml`
(`path_instructions`). The checklist in section 9 covers the main points of
each, not every word: before pushing, also read the `path_instructions` for
the paths the PR changes.

## 1. Why Phase 0 needed seven review rounds

| Cause | Examples from Phase 0 | Rule that prevents it |
|---|---|---|
| One very large pull request | All of Phase 0 (85 files, +7568/−1345) in one PR, so each round found new issues in code nobody had looked at closely yet | §2 small PRs |
| Check-then-act across separate statements or transactions | Two owners demoting each other at once; MFA setup and enable racing; accept, switch and audit split over three transactions; two "leave" requests both passing the last-workspace check; sign-in racing a removal | §4 one transaction, lock or conditional write |
| Lost-response and retry paths not designed | A retried sign-in after the invite was spent said "invalid"; recovery codes generated but never shown; a create-and-join retry | §5 idempotent one-time actions |
| Fixes written in a hurry introduced new problems | `auth_mfa_key_sample()` exposed another user's ciphertext; `FOR UPDATE` deadlocked with foreign-key inserts; first start recorded a wrong key | §8 a fix gets the same checklist as new code |
| Our own `.coderabbit.yaml` rules broken | Route params not validated by a pipe; hard-coded colours; `schema.ts` not mirroring SQL; a `using (true)` policy; a definer function acting on someone other than `app_actor_id()` | §9 checklist before every push |
| UI edge cases | Provider unmounting on a refresh error; double submits; stale responses after a hash change; a tab left in another workspace; missing busy state and `aria-*` | §6 UI states |
| Configuration drift | `MFA_RECORD_KEY` added to `config.ts` but not to the deploy workflow; a README command that did not run | §7 the env-var path |
| Comments and docs that no longer matched the code | Migration headers and README text describing earlier behaviour | §8 docs move with code |
| Tests covered the happy path only | PGlite runs one connection, so no test exercised two transactions at once | §3 tests that match the risk |

CodeRabbit runs the `assertive` profile, which is meant to surface deep edge
cases. That is the review we want; the goal is to have already handled them.

## 2. Branches and pull requests

- Every change starts from an up-to-date `main`:
  `git checkout main && git pull --ff-only && git checkout -b <type>/<short-name>`.
  Types: `feat`, `fix`, `chore`, `docs`, `refactor`, `test`.
- Nothing is committed to `main` directly. A change reaches `main` only by a
  merged pull request.
- One pull request is one feature or one fix. Aim for under ~400 changed lines
  of non-generated code and under ~25 files. A phase is split into several
  PRs that each build, test and deploy on their own (for example: migration
  and schema, then API, then web).
- Unrelated work never rides on an open PR's branch; it gets its own branch.
- Merge only when CI is green and CodeRabbit has no unresolved finding of
  severity major or above. Minor findings are fixed or answered in the
  thread with a reason. If CodeRabbit pauses after many commits, resume it
  with `@coderabbitai review` and wait for that review before merging.
- Commits are authored as `prathap1dev24`. Commit messages say what changed
  and why in the first line.

## 3. Tests

- Every behaviour change adds or updates a test in the same PR.
- Write the failure paths first: wrong role, wrong workspace, expired or spent
  token, retry after success, malformed id, missing env value.
- Tenant isolation and role rules are tested in `packages/db/test` (PGlite);
  HTTP behaviour in `apps/api/test`.
- Anything that relies on a lock or a conditional write is also checked
  against the Docker Postgres with two connections at once (PGlite cannot run
  two transactions in parallel). Record the result in the PR description; add
  an automated concurrency test once the suite has a real-Postgres job.
- `pnpm build`, `pnpm typecheck` and `pnpm test` pass locally before every
  push.

## 4. Database and concurrency

- One user action is one transaction. Read, check and write that belong
  together happen inside one `withTenant()` / `withoutTenant()` call; never
  check in one transaction and write in another.
- A check followed by a write is made safe according to what the check reads:
  - **Only the row being written** (a one-time token not yet used, "only
    while 2FA is off"): a conditional write whose `where` contains the check,
    and a test of the returned row count; or a row lock first (`for no key
    update` unless the key itself changes, so foreign-key inserts are not
    blocked).
  - **Other rows too** (last owner, last workspace, "at most N"): a
    conditional write is not enough. Two transactions can each see the other
    row still there, each change one row, and together break the rule. Take
    a transaction-scoped advisory lock (`pg_advisory_xact_lock`) with a named
    key for that group before the check, as `keep_an_owner` does, or use a
    constraint the database enforces.
- Locks are always taken in this order, and a new lock is added to this list
  before it is used:
  1. the user row (`users`, `for no key update`);
  2. the invitation row (`for update`, inside `auth_accept_invitation`);
  3. `member_lock(user)`;
  4. `keep_an_owner:<workspace>` and `keep_an_agency_owner:<agency>` (taken
     by triggers).
- Migrations are new numbered files; an applied migration is never edited.
  Each migration is backward compatible with the API version still running
  (add first, remove in a later release).
- Every table with `workspace_id` has `enable` and `force row level security`
  and a policy on `app_workspace_id()`. No `using (true)` for `app_user` or
  `portal_user`.
- `security definer` functions: `set search_path = public, pg_temp`, owner
  `auth_definer`, `execute` revoked from `public`, and they act only on
  `app_actor_id()`. A function that must answer about other users returns a
  yes/no or a count, never their data, and its header comment says why it is
  an exception.
- `packages/db/src/schema.ts` mirrors every SQL change in the same PR
  (constraints, foreign keys, unique indexes).
- New foreign keys and lookup columns get an index.

## 5. Tokens, retries and lost responses

For every one-time action (invite, recovery code, sign-in challenge, password
reset), answer these in the PR before writing the code:

- What does a retry of the same request return after the first one
  succeeded but its response was lost?
  - Actions that only change records (accepting an invite, joining a
    workspace): report the earlier success ("already joined"), not an error.
  - Proofs of identity (an authenticator code, a recovery code, a sign-in
    challenge): never accept the same proof twice, even on a retry; replay
    protection matters more than a smooth retry. The retry fails with a clear
    message and the way back is to start again (sign in again, with a new
    code), never to reuse the spent one.
- What happens if the second step fails after the token was spent? Spend the
  token in the same transaction as the work it unlocks.
- Is anything shown only once (recovery codes, secrets)? Show it from the
  response of the transaction that created it, and make sure the user can get
  a new one.

Tokens never travel in URLs or query strings sent to the server, and are
never logged. In the browser they live after `#` and move to
`sessionStorage`.

## 6. API and web

API:

- Every route that touches tenant data runs in `withTenant()`; no query on
  the raw `db` handle.
- Role-gated actions call `assertCan()`; row-level security is the backstop.
- All input, including route params, goes through `ZodPipe` or `IdPipe` with
  a schema from `@c2b/schemas`. No `sql.raw`.
- Never log passwords, hashes, tokens, TOTP secrets, emails or request
  bodies. Log ids.
- Errors use stable codes (`workspace_changed`, `last_owner`, …) that the web
  app can handle.

Web:

- Each screen handles: loading, empty, error, busy (buttons disabled while a
  request runs), and a stale response (ignore a response for a selection the
  user has already left).
- Components come from `@c2b/ui`; colours come from theme tokens in
  `packages/ui/src/styles.css`.
- Every input has a label, errors are linked with `aria-describedby`, focus
  is visible, and the screen works at 320px and by keyboard.
- Redirect targets are same-site paths. No `dangerouslySetInnerHTML`.

## 7. Configuration and deploys

A new environment variable is not done until all of these are updated in the
same PR:

1. `apps/*/src/config.ts` (validated, with a safe default if optional);
2. `.env.example`, with a comment on what it does;
3. `config/deploy.yml` for the API and worker (secrets only under
   `env.secret`);
4. `.kamal/secrets`, for a secret: Kamal reads only the names mapped there;
5. `.github/workflows/deploy.yml`, so the deploy job has the value;
6. for a browser value (`NEXT_PUBLIC_*`): the `builder.args` in
   `config/deploy.web.yml` and the `ARG`/`ENV` lines in `apps/web/Dockerfile`,
   because it is baked into the bundle at build time, not read at run time;
7. the test helper config (`apps/api/test/helpers.ts`);
8. `README.md`, if an operator has to act on it.

Every command written in the README is run once before it is committed.

## 8. Fixing review findings

- Read every finding, including "outside diff" and nitpick sections, before
  changing code; group findings that share a cause and fix the cause.
- A fix gets the same checklist as new code (section 9). Rushed fixes caused
  three of the Phase 0 findings.
- Answer in the thread when a finding is declined, with the reason.
- Comments, migration headers and the README describe the code as it is
  after the fix.

## 9. Checklist before every push

The pull request template (`.github/pull_request_template.md`) repeats this
list. Tick only what was checked.

- [ ] Branch is from current `main`; PR is one feature or fix.
- [ ] `pnpm build`, `pnpm typecheck`, `pnpm test` pass; `pnpm audit` has no new
      high or critical advisory.
- [ ] Failure paths, retries and malformed input are tested.
- [ ] Every check-then-write is atomic (§4); checks over several rows hold an
      advisory lock; locks follow the documented order.
- [ ] Concurrency-sensitive changes were tried on Docker Postgres with two
      connections.
- [ ] One-time actions are retry-safe; spent codes and challenges are never
      accepted twice (§5).
- [ ] Migrations: new file, RLS enabled and forced, no `using (true)`, definer
      rules followed, policies call helpers as `(select fn())`, role rules
      match `permissions.ts`, `schema.ts` mirrors the SQL, new keys indexed.
- [ ] API: `withTenant()`, `assertCan()`, pipes on all input, no `sql.raw`,
      no secrets or emails in logs, no tokens in URLs, auth errors do not
      reveal whether an account exists, no N+1 queries on hot paths.
- [ ] Web: loading, empty, error, busy and stale states; `@c2b/ui` and theme
      tokens; labels and keyboard; 320px; no raw HTML; same-site redirects;
      no secrets in the browser; no heavy new dependency on every page.
- [ ] Deploy files: no secret values, images run as non-root, migrations run
      before the deploy with the owner login.
- [ ] New env vars follow the path in §7.
- [ ] Comments and docs match the code.
- [ ] Security, speed and performance checked: queries per request on hot
      paths, bundle size of changed pages, dependency audit.
