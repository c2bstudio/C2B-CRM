# Brief: #43 part 1 — deal pipelines (database and API)

Read `AGENTS.md` first; every rule there applies. Part 2 (the web board) is a separate brief: do not touch `apps/web`.

## Goal

Deals move through the stages of a pipeline. This part adds the tables, the API and the tests. The web board comes later and will use exactly these routes.

## Database: `packages/db/migrations/0033_deals.sql`

Model the migration on `0030_tags.sql` (RLS, grants) and `0017_projects.sql` (checks, indexes).

**`pipelines`**: `id`, `workspace_id`, `name` (citext, trimmed, 1–60 chars, unique per workspace among non-archived: partial unique index), `position int not null`, `archived_at`, `created_at`, `updated_at`. `unique (workspace_id, id)`.

**`stages`**: `id`, `workspace_id`, `pipeline_id`, `name` (trimmed, 1–60), `position int not null`, `probability smallint not null` (0–100), `kind text not null default 'open'` (`open`, `won`, `lost`), `archived_at`, timestamps.
- `unique (workspace_id, id)` and `unique (workspace_id, pipeline_id, id)` (deals reference this one).
- Composite FK `(workspace_id, pipeline_id) → pipelines`.
- Exactly one won and one lost stage per pipeline: partial unique index on `(workspace_id, pipeline_id, kind) where kind <> 'open'`. Won and lost stages cannot be archived (check: `kind = 'open' or archived_at is null`).

**`deals`**: `id`, `workspace_id`, `pipeline_id`, `stage_id`, `title` (trimmed, 1–200), `contact_id`, `company_id` (both nullable), `value_paise bigint not null default 0 check (>= 0)`, `currency char(3) not null default 'INR'`, `owner_id` (nullable), `expected_close date`, `status text not null default 'open'` (`open`, `won`, `lost`), `lost_reason text` (≤ 500), `won_at`, `lost_at`, `project_id`, `quote_id` (both nullable), `revision int not null default 0`, `deleted_at`, timestamps.
- Composite FKs: `(workspace_id, pipeline_id, stage_id) → stages (workspace_id, pipeline_id, id)` so a deal's stage is always in its pipeline; contacts, companies (`on delete set null (contact_id)` / `(company_id)`, the column-list form as in 0032's author key); owner → `memberships (workspace_id, user_id)` with `on delete set null (owner_id)`; projects and quotes `on delete set null (...)`.
- Checks: `(status = 'won') = (won_at is not null)`, `(status = 'lost') = (lost_at is not null)`, `status = 'lost' or lost_reason is null`, lost needs a non-blank reason.
- Status follows the stage kind. Enforce it in the API (below), not with a trigger.
- Indexes: `(workspace_id, pipeline_id, stage_id, updated_at desc, id desc) where deleted_at is null` (board columns), `(workspace_id, owner_id)`, `(workspace_id, contact_id)`, `(workspace_id, company_id)`, `(workspace_id, status, expected_close)` where not deleted.

**RLS and grants**: everyone in the workspace reads all three tables. Deals: insert and update by owner, admin and member; update grants only on the columns the API changes; no delete grant (soft delete). Pipelines and stages: insert and update by owner and admin only; no delete.

**Default pipeline**: every workspace gets "Sales" with stages, in order: Lead in (10), Qualified (25), Proposal (50), Negotiation (75), Won (100, `won`), Lost (0, `lost`).
- In the migration, insert it for every existing workspace (ids from `gen_random_uuid()` are fine for this backfill).
- In `AuthService.signUp` (`apps/api/src/auth/auth.service.ts`), insert it in the same transaction, after the membership row (RLS allows it as owner by then). Put the default stage list in one shared constant in `packages/schemas` so the API and tests use the same list.

**`schema.ts`**: mirror all three tables and add them to `tables`.

## Permissions (`apps/api/src/permissions.ts`)

- `deals.read`: all roles.
- `deals.write`: owner, admin, member.
- `pipelines.manage`: owner, admin.

## Schemas (`packages/schemas/src/index.ts`, append at the end)

Inputs (strict) and output types: `Pipeline` (with its `stages`, ordered by position), `Stage`, `Deal`, `BoardColumn`, `Board`. Money in paise as integers; dates as `YYYY-MM-DD`; timestamps as ISO strings.

## API: `apps/api/src/deals/` (service + controller), register in `app.module.ts`

**Pipelines and stages** (`pipelines.manage` for writes, `deals.read` for reads):
- `GET /v1/pipelines?archived=true|false` (default false): pipelines with their stages, in position order.
- `POST /v1/pipelines {id?, name}` → 201, or 200 for the same id and name. It also creates the default Won and Lost stages plus one open "New" stage.
- `PATCH /v1/pipelines/:id {name?, archived?}`. Archiving a pipeline that still has open deals → 409 `pipeline_not_empty`. The last live pipeline cannot be archived → 409 `last_pipeline`.
- `POST /v1/pipelines/:id/stages {id?, name, probability}`: new open stage, placed before the Won stage.
- `PATCH /v1/stages/:id {name?, probability?, position?, archived?}`.
  - `position` reorders the open stages (shift the others, like milestones in `projects.service.ts`). Won and lost stay last.
  - `kind` cannot change.
  - Archiving a stage with live deals → 409 `stage_not_empty`, with the count in the message.
  - Archiving a won or lost stage → 409 `stage_required`.
  - Archived stages leave the board.

**Deals** (`deals.read` / `deals.write`):
- `POST /v1/deals {id, pipelineId, stageId?, title, contactId?, companyId?, valuePaise?, ownerId?, expectedClose?}`.
  - `stageId` defaults to the pipeline's first open stage. The stage must be live, open and in that pipeline (400 `bad_stage`).
  - The contact, company and owner must exist in this workspace and not be deleted. Look them up in the transaction: 400 `bad_contact` / `bad_company` / `bad_owner`.
  - Retried create: same id and same content → 200; different content → 409 `id_taken` (copy notes).
- `GET /v1/deals?pipelineId&stageId&status&ownerId&contactId&q&cursor&limit`: list view, paged by `(updated_at desc, id desc)`. `q` matches the title (`ilike`, escape `%` and `_`).
- `GET /v1/deals/board?pipelineId`:
  - One object per live stage, in order: `{ stage, count, totalPaise, deals: first 50 by updated_at desc, nextCursor }`.
  - Counts and totals come from one `group by` over all live deals, not from the 50 returned. That is the acceptance check: totals equal the sum of the column's deal values.
  - The next page of a column comes from `GET /v1/deals?stageId=...&cursor=...`.
  - At most 3 queries in total, whatever the number of stages.
- `GET /v1/deals/:id`.
- `PATCH /v1/deals/:id {expectedRevision, stageId?, title?, contactId?, companyId?, valuePaise?, ownerId?, expectedClose?, lostReason?}`.
  - `expectedRevision` is required. Select the deal `for update`. If the revision differs → 409 `stale`, and the body carries the current deal under `error.deal`, so the losing drag can show the latest. Every successful update bumps `revision` by 1.
  - Moving to a `won` stage sets `status = 'won'` and `won_at = now()`.
  - Moving to a `lost` stage needs a non-blank `lostReason` (400 `reason_required`); it sets `status = 'lost'`, `lost_at` and `lost_reason`.
  - Moving to an `open` stage sets `status = 'open'` and clears `won_at`, `lost_at` and `lost_reason`.
  - Moving to another pipeline is not allowed: the stage must belong to the deal's pipeline (400 `bad_stage`).
- `DELETE /v1/deals/:id`: soft delete; 204.
- Audit actions: `deal.created`, `deal.updated` (field names), `deal.moved` (`diff: { fields: ['stage_id'] }`), `deal.won`, `deal.lost`, `deal.deleted`; `pipeline.created/updated`, `stage.created/updated`.

**Won deal actions** (`deals.write`; the deal must be `won`, otherwise 409 `not_won`):
- `POST /v1/deals/:id/project`: creates a project named after the deal, for the deal's contact, through `ProjectsService.create` (inject it; do not copy its logic), and stores `project_id` on the deal.
  - Calling it again returns the same project (200 instead of 201).
  - Lock the deal row `for update` so two calls cannot make two projects.
  - The ticket asks for a "milestones template". If `createProjectInput` has no milestones option, create the project without milestones and say so in your report. Do not invent a template system.
- `POST /v1/deals/:id/proposal`: same pattern with the quotes service. A draft quote with the deal title, the contact, and one line item "<deal title>" at the deal value, no tax. It stores `quote_id`. Check `createQuoteInput` for the item shape.

## Tests

**`packages/db/test/deals.test.ts`**:
- Isolation between two workspaces.
- A viewer cannot insert or update deals.
- A member cannot create pipelines or stages.
- A stage from another pipeline is refused by the composite key.
- The status and timestamp checks hold.
- Only one won stage per pipeline.
- A won stage cannot be archived.
- The default pipeline exists for a seeded workspace after the migration.

**`apps/api/test/deals.e2e.test.ts`**:
- Sign-up gives the default pipeline with 6 stages.
- Create a deal, then drag it through stages:
  - Mark it won, then create the project (twice: same project).
  - Mark another lost without a reason (400), then with a reason (saved).
- Two moves with the same `expectedRevision`: one 200, one 409 `stale` with the current deal.
- Board totals: create 60 deals in one stage. The count is 60, `totalPaise` is the exact sum, 50 deals are returned, and the cursor returns the remaining 10.
- Archive a stage with deals (409), move them, then archive (200).
- A viewer gets 403 on writes.
- A deal id from another workspace gets 404.
- Validation 400s: unknown field, negative value, title too long.

## Out of scope (say so, do not build)

- The web board, list view and settings screens (part 2).
- Deals on the record timeline: the activities trigger only knows contacts, companies, leads, quotes, invoices and projects.
- Ordering cards by hand within a column. Columns are ordered by last update.
- Currencies other than INR. Shortcut: the column totals assume one currency.

## Done means

All of the above, `schema.ts` in sync, tests written. In your final message: the files changed, any decision you had to make that this brief did not settle, and anything left undone.
