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

Tick only what was checked. Full rules: `docs/engineering-standards.md` §9.

- [ ] Branch is from current `main`; PR is one feature or fix.
- [ ] `pnpm build`, `pnpm typecheck`, `pnpm test` pass; `pnpm audit` has no new high or critical advisory.
- [ ] Failure paths, retries and malformed input are tested.
- [ ] Every check-then-write is atomic; locks follow the documented order.
- [ ] Concurrency-sensitive changes were tried on Docker Postgres with two connections.
- [ ] One-time actions are retry-safe.
- [ ] Migrations: new file, RLS enabled and forced, no `using (true)`, definer rules followed, `schema.ts` mirrors the SQL, new keys indexed.
- [ ] API: `withTenant()`, `assertCan()`, pipes on all input, no secrets or emails in logs, no tokens in URLs.
- [ ] Web: loading, empty, error, busy and stale states; `@c2b/ui` and theme tokens; labels and keyboard; 320px.
- [ ] New env vars follow the path in §7.
- [ ] Comments and docs match the code.
- [ ] Security, speed and performance checked.
