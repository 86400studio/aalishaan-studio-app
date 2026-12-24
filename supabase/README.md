# supabase/ — migrations, rollback artifacts and CLI usage

Supabase CLI **2.121.0** since S1.3b (2026-10-22 — Dependabot's PR #25 carried by merge, on `main` from S1.3b's merge; its `link`, `--project-ref` and password behaviour re-verified then from its own `--help` pages and its source at tag v2.121.0 — the claims below; 2.118.0 from 2026-10-02 — PR #16, which carried the Dependabot commit of the closed PR #11 of 2026-10-01; 2.117.0 at S0.2; `pnpm exec supabase`, a devDependency; the platform binary is an optional package,
nothing is downloaded at install). Two owner-held projects: **TEST** `aalishaan-studio-test` (Local and
Preview) and **PROD** `aalishaan-studio-prod` (Production); refs by name in `docs/PROJECT-STATUS.md` §9.
Rules: `docs/WORKFLOW.md` → Database change protocol, `docs/SUPABASE-VERCEL-SETUP.md` Part B,
`docs/SUPABASE-MCP-SAFETY.md` (Profile B since D-40, 2026-09-25: `supabase-dev` on TEST; `supabase-prod-readonly`
may only verify — no agent writes to PROD through any channel). One record per change in
`docs/database-changes/`.

## Layout

| Path | Purpose |
|---|---|
| `migrations/NNNN_name.sql` | Forward migrations, applied in version order. `0000_init.sql` is the S0.2 baseline; `0001_catalogue.sql` and `0002_orders.sql` are S1.1 (drafted 2026-10-05, corrected, applied to TEST and the rollback rehearsed there on 2026-10-06; applied to PROD by the owner on 2026-10-11 and verified read-only — their records in `docs/database-changes/`); `0003_staff_auth.sql` is S1.2 (drafted 2026-10-12 in the cloud build leg; applied to TEST on 2026-10-13 under the owner's authorisation, verified read-only and the rollback rehearsed there the same day — the rehearsal leaves the three new columns at attribute numbers 10–12 on TEST for good; applied to PROD by the owner on 2026-10-15, before the merge, and verified read-only; its record `docs/database-changes/S1.2-0003-staff-auth.md`). The CLI's file pattern is `^([0-9]+)_(.*)\.sql$` (verified in its source at 2.117.0; unchanged at 2.121.0, where the TypeScript CLI applies it — `apps/cli/src/command-internal/migration-list.ts`; the legacy skip applies to the first file only), so the roadmap's four-digit versions are discovered as written; only a 14-digit `<timestamp>_init.sql` older than `20211209000000` would be skipped as a legacy dashboard file. `0004_checkout.sql` is S1.6 (drafted 2026-11-11, D-60: the checkout's atomic pending-order write and its provider-order state — six nullable columns, two guard triggers, five functions for `service_role` only; record `docs/database-changes/S1.6-0004-checkout.md`; applied to TEST on 2026-11-11 and the rollback rehearsed there; **applied to PROD by the owner on 2026-11-12** and verified read-only). `0005_payment_finalization.sql` is S1.7 (drafted 2026-11-22, D-67: the verified-payment ledger step, the atomic confirmation of a captured payment and the order page's read path — one nullable column on `orders`, five functions for `service_role` only; record `docs/database-changes/S1.7-0005-payment-finalization.md`; applied to TEST on 2026-11-23 and verified — its rollback rehearsal not authorised, so not run; PROD by the owner after the independent review, before the merge — *2026-11-27 (D-73):* together with 0006 and 0007, after the corrected head receives independent approval (D-74 accepted the D-72 evidence); *later that day (D-75):* with 0008 too, after round 4 approves; *2026-11-28 (D-76):* with 0009 too, after round 5 approves; *2026-11-29 (D-77):* with 0010 too, after round 6 approves). `0006_payment_evidence.sql` is S1.7 too (drafted 2026-11-26 after the independent review's round 1, findings 3, 4, 6 and 7 — 0005 is applied on TEST and never edited: the verified delivery's exact bytes kept in the ledger, the provider check over every live payment and the money the provider observed, a repeated event's money judged — one nullable column on `provider_events`, the ledger's guard re-created, two function signatures replaced and one function re-created, for `service_role` only; record `docs/database-changes/S1.7-0006-payment-evidence.md`; applied to TEST on 2026-11-26 and verified — its rollback rehearsal not authorised, so not run; PROD by the owner after 0005, after the re-review and before the merge — *2026-11-27 (D-73):* together with 0005 and 0007, after the corrected head receives independent approval (D-74 accepted the D-72 evidence); *later that day (D-75):* with 0008 too, after round 4 approves; *2026-11-28 (D-76):* with 0009 too, after round 5 approves; *2026-11-29 (D-77):* with 0010 too, after round 6 approves). `0007_payment_review.sql` is S1.7 too (written 2026-11-26 by the owner in `86bb63c` after the independent review's round 2, findings 1 and 2 — 0005 and 0006 are applied on TEST and never edited — and amended by the builder before any apply, D-73: a signed failure beside a live observation of the same payment is a review, and the provider check keeps what it observed for every linked attempt — two functions re-created with 0006's signatures, their bodies and comments only, for `service_role` only; record `docs/database-changes/S1.7-0007-payment-review.md`; applied to TEST on 2026-11-27, 09:25:03–09:25:38 UTC and verified — its rollback rehearsal not authorised, so not run; PROD by the owner together with 0005 and 0006, after the corrected head receives independent approval (D-74 accepted the D-72 evidence), before the merge; *later that day (D-75):* with 0008 too, after round 4 approves; *2026-11-28 (D-76):* with 0009 too, after round 5 approves; *2026-11-29 (D-77):* with 0010 too, after round 6 approves). `0008_payment_discrepancies.sql` is S1.7 too (written 2026-11-27 after the independent review's round 3, findings 2 and 3 — 0005, 0006 and 0007 are applied on TEST and never edited; the owner's instruction of 2026-11-27 and D-75: a repeated or older signed failure of the payment a standing provider-check hold names is a review, and a payment a verified checkout return newly records for a confirmed order — any but the confirming payment — or for an order no longer awaiting its payment flags the order once — two functions re-created with their signatures (`payment_process_event` 0007's, `payment_return_state` 0005's), their bodies and comments only, for `service_role` only; record `docs/database-changes/S1.7-0008-payment-discrepancies.md`; applied to TEST on 2026-11-27, 19:13:33–19:13:46 UTC and verified — its rollback rehearsal not authorised, so not run; PROD by the owner together with 0005, 0006 and 0007, after round 4 approves, before the merge — *2026-11-28 (D-76):* with 0009 too, after round 5 approves; *2026-11-29 (D-77):* with 0010 too, after round 6 approves). `0009_payment_observations.sql` is S1.7 too (written 2026-11-28 after the independent review's round 4, findings 1 and 2 — 0005 through 0008 are applied on TEST and never edited; the review's hand-off and D-76: the provider check keeps its observation of an order already held, a processed signed failure of a listed payment is a review for an order that could be held, a payment's verified return and its signed failure, in either order, are a review, and a verified return is recorded once per payment by its own `payment.return.verified` row — three functions re-created with their signatures (`payment_record_provider_check` 0007's, `payment_process_event` and `payment_return_state` 0008's), their bodies and comments only, for `service_role` only; record `docs/database-changes/S1.7-0009-payment-observations.md`; applied to TEST on 2026-11-28, 18:11:06–18:11:14 UTC and verified — its rollback rehearsal not authorised, so not run; PROD by the owner together with 0005–0008, after round 5 approves, before the merge — *2026-11-29 (D-77):* with 0010 too, after round 6 approves). `0010_payment_return_evidence.sql` is S1.7 too (written 2026-11-29 after the independent review's round 5, finding 1 — 0005 through 0009 are applied on TEST and never edited; the review's hand-off and D-77: the order link's durable evidence of a verified Checkout return, whatever that payment's status is now — one new function, `payment_return_verified(text)`, a STABLE plpgsql read, no existing function changed, for `service_role` only; record `docs/database-changes/S1.7-0010-payment-return-evidence.md`; applied to TEST on 2026-11-29, 13:22:37–13:22:49 UTC and verified — its rollback rehearsal not authorised, so not run; PROD by the owner together with 0005–0009, after round 6 approves, before the merge). `0011_messages.sql` is S1.8 (written 2026-12-22, D-79: the worker's claims, retries and pauses, the log of the confirmation email, the receipt's private file and the expiry of unpaid orders — three tables, four nullable columns, the private bucket `receipts` and 19 functions for `service_role` only; record `docs/database-changes/S1.8-0011-messages.md`; applied to TEST on 2026-12-23, 07:42:07–07:42:17 UTC and verified — a rollback rehearsal was not requested, so none ran; PROD by the owner after the independent review, before the merge, together with 0012). `0012_alerted_death.sql` is S1.8 too (written 2026-12-23 after the independent review's early round, finding 5 — 0011 is applied on TEST and never edited; approved by the owner on 2026-12-24, D-86: the note that the owner was told of a dead task counts for that death, not for the task — one function, `work_mark_alerted`, replaced by one that takes the time of death as well, for `service_role` only; record `docs/database-changes/S1.8-0012-alerted-death.md`, which says where it is applied; PROD by the owner in one command with 0011). |
| `rollbacks/NNNN_name.down.sql` | The paired schema-recovery artifact of each forward file — **outside `migrations/`**, so `db push` can never run it. A down file reverses schema; it does not restore data and it is never run because it exists. |
| `config.toml` | The CLI's project configuration (generated by `supabase init` 2.117.0; `project_id` set, seeding disabled). Local Docker development is not used in this project. |
| `.gitignore` | The CLI's own: `.branches/`, `.temp/` (where `link` keeps the linked ref and service metadata — `project-ref`, `pooler-url` (no password), `postgres-version`, `linked-project.json`; at 2.121.0 a CLI run from the checkout that exits 0, `--version` included, also writes `.temp/cli-latest`, the update-check cache, when that file is missing or more than 10 hours old (after asking GitHub's releases API for the latest tag; empty if that fails) — not with `SUPABASE_NO_UPDATE_NOTIFIER=1` in the shell —, so a `.temp/` folder does not mean linked; and `db push`, `migration list` and `db query` may write `linked-project.json` for the ref they name in an unlinked checkout), plus `.env.keys`, `.env.local` and `.env.*.local`. Nothing under `supabase/` holds a value. |

~~S1.7 round 2 adds `0007_payment_review.sql` and its paired down file. The [0007 change record](../docs/database-changes/S1.7-0007-payment-review.md) governs the TEST check and the owner’s combined PROD apply of 0005 through 0007.~~ (2026-11-27: folded into the Layout table above; the 0007 record still governs the TEST check and the owner's combined PROD apply.)

## What the CLI does when it applies a file

Each forward file is sent as **one pipelined batch that ends with the ledger insert** into
`supabase_migrations.schema_migrations (version, name, statements)` — for `0000_init.sql` the version is
`0000` and the name `init`. The extended protocol runs a pipeline as one implicit transaction, so a failing
statement rolls back the file and its ledger row together (statements that cannot run inside a
transaction, such as `CREATE INDEX CONCURRENTLY`, are executed on their own — the baseline has none). The
dashboard SQL editor runs a pasted script as one implicit transaction too, but it writes no ledger row.

## Commands (names only — the CLI prompts for or reads secrets itself; never paste one)

Authentication: `pnpm exec supabase login` once (browser flow; the access token goes to the OS credential
store) or `SUPABASE_ACCESS_TOKEN` in the trusted process. At 2.121.0 (as at 2.118.0 — re-verified from
its source on 2026-10-22) `link` neither asks for nor stores a database password (its `--password` is ignored);
`migration list`, `db push` and `migration repair` take one from `--password`, else `SUPABASE_DB_PASSWORD` in the
shell, else a `SUPABASE_DB_PASSWORD` line in `.env.development.local`, `.env.local`, `.env.development` or `.env`
(with `SUPABASE_ENV` unset), searched in `supabase/` and then the repository root. The CLI reads those files
itself, so none of them may hold that name — it would be sent to whichever project the command names — nor
`SUPABASE_YES`, which the CLI also reads there and which confirms `db push` unasked. Without a password they
sign in with the access token and create a temporary read-write login role on the project named on the
command ("Initialising login role…"), `migration list` and `db push --dry-run` included; after three failed
pooler connections the CLI also lifts that project's IPv4 network bans. `db query` has no `--password` flag;
with `--linked` it resolves the connection only as a pre-check, then sends the SQL to the Management API's
query endpoint for the resolved ref; on
2026-10-06 `db query --linked --project-ref <TEST_REF>` printed the same "Initialising login role…" and
reached TEST. **The token is account-wide, so the project
ref on each command is the only thing that separates TEST from PROD** (S1.1, 2026-10-06 — the 0001 record).

```bash
pnpm exec supabase --version                                  # 2.121.0
pnpm exec supabase link --project-ref <TEST_REF>              # once per checkout, by the owner in their own terminal; writes supabase/.temp/project-ref
cat supabase/.temp/project-ref                                # read the link back: it must print the TEST ref
pnpm exec supabase migration list --project-ref <TEST_REF>    # local files vs the remote ledger
pnpm exec supabase db push --project-ref <TEST_REF> --dry-run # prints what would be applied; applies nothing (it still connects and, without a password, creates a temporary login role)
pnpm exec supabase db push --project-ref <TEST_REF> --yes     # TEST apply — only under the owner's explicit authorisation; the CLI's Y/n defaults to yes, and in a process without a terminal or one it detects as a coding agent the push applies with or without --yes: the only guard is not running this line
pnpm exec supabase db dump --project-ref <TEST_REF> --schema public -f <scratch>/test-schema.sql   # schema capture for P8 (needs Docker; S1.1 uses the catalog query of the 0001 record instead)
pnpm exec supabase db query --linked --project-ref <TEST_REF> --file supabase/rollbacks/<file>     # a down file on TEST — only under the owner's written authorisation naming the file and the project ("Recovery" below)
```

Name the project on every command that reaches a database (S1.1, 2026-10-06): `--project-ref <REF>` is a
per-command flag of `db push`, `migration list`, `migration repair` and `db dump` (each targets the linked project
by default) and at 2.121.0 outranks `SUPABASE_PROJECT_ID` and the link file (the flag, then `SUPABASE_PROJECT_ID`
from the shell, then `supabase/.temp/project-ref` — read in its source, unchanged since 2.118.0); `db query` accepts
it only with `--linked` (otherwise: "--project-ref only applies when targeting the linked project; use it with
--linked") and resolves it the same way in its source — not shown in a run, so read the link file back before
each `db query`. An empty `--project-ref ""` (an unset shell variable) counts as absent and falls back to
`SUPABASE_PROJECT_ID` or the link file, so type the ref. Neither the dry run nor the push prints which project it
reaches. A fresh clone is not linked — `--linked` then fails ("Cannot find project ref. Have you run supabase
link?"), or follows a stray `SUPABASE_PROJECT_ID` set in the shell; `SUPABASE_WORKDIR` or `--workdir` would move
both the link file and the migrations folder. The human PROD procedure uses the PROD ref the same
way (`docs/database-changes/S0.2-0000-init.md`). Shown on 2026-10-11: from a checkout whose link file named
TEST, `migration list`, `db push --dry-run` and `db push` carrying `--project-ref <PROD_REF>` reached
Production (the owner's apply of 0001 and 0002, verified read-only afterwards — PR #18). Never run `db reset`
against a remote project, never `--include-seed` (seeding is disabled in `config.toml` as well), never a down
file through `db push`, and never `config push`: `config.toml` carries the CLI's local Auth defaults (sign-up
on, TOTP off) — the opposite of the dashboard settings the staff sign-in rests on (`ENVIRONMENT-PARITY.md`
§7.5) — and pushing it would send them to the named project.

## S1.1 data tools (TEST only — every one a dry run without `--apply`)

```bash
pnpm db:test:seed                                              # the catalogue plan vs TEST: 22 artworks, 66 variants, 330 image rows, 7 policy versions, business_rules v1
pnpm db:test:seed --apply                                      # writes missing rows; a differing row is reported, not overwritten (--overwrite applies the plan, referenced variants kept)
pnpm db:test:upload-catalogue --source-root <checkout of b24dce1b…>          # verifies the pinned checkout and every enumerated WebP by SHA-256
pnpm db:test:upload-catalogue --source-root <checkout of b24dce1b…> --apply  # uploads the missing objects to the public bucket catalogue-public (330 on an empty bucket); an existing object is kept — reported if its size differs — and replaced only with --overwrite
pnpm db:test:upload-site-images --source-root <checkout of b24dce1b…>        # S1.3 (D-48) / S1.3b (D-51): verifies the 39 site images of scripts/testing/site-images.json by SHA-256 and encodes the PNG sources to WebP (Chromium) — S1.3's seven native copies and S1.3b's 19 narrower delivery copies —, then reads TEST — five identity probes and one listing per image (44 read requests: 42 with the secret key, 2 with the publishable key, both from .env.local); nothing uploaded
pnpm db:test:upload-site-images --source-root <checkout of b24dce1b…> --apply # uploads the missing objects to catalogue-public under site/ (the 19 S1.3b copies after S1.3's 20 — 63 requests; 39 on an empty prefix — 83 requests); same keep / --overwrite rule as the catalogue upload
pnpm db:test:reset --namespace=catalogue:                      # deletes only the seeded catalogue rows, refused while an order references a variant; --scope is refused with this form
pnpm db:test:reset                                             # the S0.2 form: synthetic system_checks rows of one namespace (fixture: / integration:)
```

## S1.2 staff fixtures (TEST only — a dry run without `--apply`)

```bash
pnpm db:test:staff-users                              # the three fixtures (owner, Operations, Customer support) vs TEST: which users and profiles exist
pnpm db:test:staff-users --apply                      # creates the missing Auth users (admin API, confirmed, no mail) from E2E_STAFF_<ROLE>_EMAIL / _PASSWORD and inserts their staff_profiles rows; a differing row is reported, never overwritten
pnpm db:test:staff-users --apply --reset-mfa          # removes every MFA factor of the three fixtures so the Playwright auth-setup project enrols again (keep .auth/ — the setup replaces the kept keys itself)
pnpm db:test:staff-users --apply --revoke operations  # the S1.2 revocation exercise: active = false, revoked_at, an Auth ban, an audit row — the next request is denied
pnpm db:test:staff-users --apply --restore operations # the reverse, with its audit row (the owner fixture is never revoked by the tool)
```

Addresses must end in `@example.test`; nothing is written without `--apply`; PROD is refused before any request; no password or secret is ever printed. The guard reads `staff_profiles.active` on every request, so `--revoke` is visible on the next `/admin` request of that fixture. **On TEST since 2026-10-13:** the three fixtures exist — created by `pnpm db:test:staff-users --apply` ("Users: 3 created. Profiles: 3 inserted; the rest kept."), each enrolled through the real pages on the Preview by the Playwright auth-setup project — and they stay: no tool or grant in the repository removes an Auth user or a staff row. The six `E2E_STAFF_*` values are fixed from that first apply — a changed address would create a fourth user and staff row, a changed password is ignored — and the harness's `.auth/` folder must be kept: a fixture with a verified factor and no kept key can only be reset. Seen or read on TEST in the exercises of that day (`docs/sprint-prompts/S1.2-staff-auth.md` → "TEST run — steps 2 to 8 and 10" and "The recovery exercise — step 9"): the revoked fixture's next request met "Access revoked" — whether the Auth server's refusal of the banned member's token or the inactive row answered cannot be told from the page; `--restore` made the fixture's unexpired session usable again; neither `--reset-mfa` nor the removal of a factor in the dashboard ended a session — the Auth server kept the sessions and set them to aal1 (read, both times), the app sent such a session to the enrolment page (seen after `--reset-mfa`), and the sessions were gone once a new factor was verified (read) — so a recovery after a suspected compromise ends the sessions first (S2.1's procedure; `docs/THREAT-MODEL.md` §5).

## Recovery

Prefer forward fixes: every planned migration is additive (`0010_payment_return_evidence` among them — one read
function; its down file drops it and deletes nothing — and `0011_messages`, whose down file keeps the message log and
the receipts' metadata as two locked copies; the pauses, the leases and the note of who was told are lost), except `0006_payment_evidence` (reversible: two
function signatures replaced; its down file deletes `raw_body`), `0007_payment_review` (reversible: two function
bodies re-created with 0006's signatures; its down file restores 0006's and deletes nothing),
`0008_payment_discrepancies` (reversible: two function bodies re-created with their predecessors' signatures;
its down file restores 0007's `payment_process_event` and 0005's `payment_return_state` and deletes nothing),
`0009_payment_observations` (reversible: three function bodies re-created with their predecessors' signatures;
its down file restores 0007's `payment_record_provider_check` and 0008's `payment_process_event` and
`payment_return_state` and deletes nothing) and `0012_alerted_death` (reversible: one function replaced by one with a
second argument; its down file restores 0011's `work_mark_alerted(uuid[])` and deletes nothing).
When a schema rollback is unavoidable, the paired `rollbacks/*.down.sql` is run by hand after the checks in the
change record, on TEST first, newest file first: from S1.8 on `0012_alerted_death.down.sql` (it restores 0011's
`work_mark_alerted(uuid[])`) with `supabase migration repair --status reverted 0012 --project-ref <REF>` — `0011`'s
refuses to run while `0012` is applied —, then `0011_messages.down.sql` — only after all work is
paused, the worker is stopped and, on PROD, the application is back at a version without it. The file refuses to run
while not all work is paused, a claim is live or one of its tables is in use; it cannot see whether a schedule is
still on or the application is still there. `0011` applied again is complete only once its two copies are put back
(the 0011 record → "Rollback plan"); the bucket `receipts` and its files stay — with
`supabase migration repair --status reverted 0011 --project-ref <REF>`; `0010`'s never runs while `0011` is applied.
Then `0010_payment_return_evidence.down.sql` (it drops `payment_return_verified(text)` and deletes nothing) with
`supabase migration repair --status reverted 0010 --project-ref <REF>` — `0009`'s never runs while `0010` is applied —,
then `0009_payment_observations.down.sql`
(it restores 0007's `payment_record_provider_check` and 0008's two functions) with
`supabase migration repair --status reverted 0009 --project-ref <REF>`, then `0008_payment_discrepancies.down.sql`
(it restores 0007's `payment_process_event` and 0005's `payment_return_state`) with
`supabase migration repair --status reverted 0008 --project-ref <REF>`, then `0007_payment_review.down.sql`
(it restores 0006's two functions) with `supabase migration repair --status reverted 0007 --project-ref <REF>`,
then
`0006_payment_evidence.down.sql` (it restores 0005's functions, which 0005's down file then drops), then
`0005_payment_finalization.down.sql`, `0004_checkout.down.sql`, `0003_staff_auth.down.sql`,
`0002_orders.down.sql`, then `0001_catalogue.down.sql` (0005's functions read columns that 0004's down file
drops; 0003's function depends on the `staff_role` type that 0002's down file drops; `order_items` references the
catalogue), and the
reversal is then recorded in the ledger with `supabase migration repair --status reverted <version>
--project-ref <REF>` (until 2026-11-27 the S1.7 order began at `0006_payment_evidence.down.sql`, "from S1.7's
review"; then, from S1.7's round 2 until `0008`, at `0007_payment_review.down.sql`; then, from S1.7's round 3 until
`0009`, at `0008_payment_discrepancies.down.sql`; then, from S1.7's round 4 until `0010`, at
`0009_payment_observations.down.sql`; then, from S1.7's round 5 until `0011`, at
`0010_payment_return_evidence.down.sql`; then, until `0012`, at `0011_messages.down.sql`). Who may run a down file
and through which channel is stated once, in
`docs/database-changes/S1.1-0001-catalogue.md` → "Rollback rehearsal": on TEST the owner in the SQL editor,
or the builder with `db query --linked --project-ref <TEST_REF> --file …` under the owner's written
authorisation naming the files and the project (on 2026-10-06 both `supabase-dev` calls carrying a down file
came back declined in this client, so the rehearsal was run with the CLI); on PROD the human owner only.
The 0001 down file leaves the `catalogue-public` bucket and its objects in place — Storage refuses a SQL
delete on its tables and one would orphan the files; remove them through the Storage API (the dashboard) if
they must go. Host rollback (Vercel Instant Rollback) never touches the database.
