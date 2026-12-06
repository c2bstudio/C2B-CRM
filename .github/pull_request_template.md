## What and why

<!-- One feature or one fix. What changes for the user or operator, and why. -->

## Risk notes

<!-- Answer the ones that apply; delete the rest. See docs/engineering-standards.md. -->

- Check-then-write and locks (§4):
- Retry after a lost response, one-time tokens (§5):
- Migration rollout and backward compatibility:
- New env vars (§7):
- Concurrency tried on Docker Postgres (what was run, result):

## Checklist

Tick only what was checked. Full rules: `docs/engineering-standards.md` §9, and the `.coderabbit.yaml` path instructions for the paths this PR changes.

- [ ] Branch is from current `main`; PR is one feature or fix.
- [ ] `pnpm build`, `pnpm typecheck`, `pnpm test` pass; `pnpm audit` has no new high or critical advisory.
- [ ] Failure paths, retries and malformed input are tested.
- [ ] Every check-then-write is atomic; checks over several rows hold an advisory lock; locks follow the documented order.
- [ ] Concurrency-sensitive changes were tried on Docker Postgres with two connections.
- [ ] One-time actions are retry-safe; spent codes and challenges are never accepted twice.
- [ ] Migrations: new file, RLS enabled and forced, no `using (true)`, definer rules followed, policies call helpers as `(select fn())`, role rules match `permissions.ts`, `schema.ts` mirrors the SQL, new keys indexed.
- [ ] API: `withTenant()`, `assertCan()`, pipes on all input, no `sql.raw`, no secrets or emails in logs, no tokens in URLs, auth errors do not reveal whether an account exists, no N+1 queries on hot paths.
- [ ] Web: loading, empty, error, busy and stale states; `@c2b/ui` and theme tokens; labels and keyboard; 320px; no raw HTML; same-site redirects; no secrets in the browser; no heavy new dependency on every page.
- [ ] Deploy files: no secret values, images run as non-root, migrations run before the deploy with the owner login.
- [ ] New env vars reach every place listed in §7 (config, `.env.example`, deploy files, `.kamal/secrets`, web build, tests, README).
- [ ] Comments and docs match the code.
- [ ] Security, speed and performance checked.
