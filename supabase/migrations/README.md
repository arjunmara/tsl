# App database migrations

The new app keeps its data in the `app` schema. The legacy TSL pages keep using `public`, and the
older files in `supabase/` stay as they are. There are two Supabase projects: **test** (previews)
and **live** (the existing TSL project).

## Rules

- One file per change, numbered in order: `0001_app_schema.sql`, `0002_<name>.sql`, ... Never
  reuse a number.
- Never edit a migration once it has been applied to live. Fix forward with a new file.
- Migrations stay backward compatible and land on live *before* the app deploy that needs them.
- The founder applies every migration: paste it into the Supabase SQL Editor of **test** first,
  check the preview, then **live**.
- Agents never apply migrations, never hold live credentials or connection strings, and never
  ask for or handle the organiser password.
- `app` starts with no table, sequence or function access for `anon` and `authenticated`. Every
  migration grants exactly what it needs and ships each table's RLS policy in the same file.
- Always apply migrations as `postgres` in the SQL Editor. Default privileges bind only the role
  that ran them, so objects created by another role would not start locked.
- Every write is a **command**: a function in `app`, `security definer set search_path = ''`,
  that calls `app.authorize(actor, action, target)` and then `app.claim_command(actor, command_id)`
  before anything else, and returns `{ok, code, message}`. Clients get EXECUTE on commands only,
  SELECT through RLS, and never insert, update or delete grants.
- **Helpers** are the shared functions commands call (`authorize`, `claim_command`,
  `finish_command`, `season_allows`), RLS helpers (`is_member`), trigger functions
  (`log_change`, `season_status_guard`, `activity_log_immutable`) and the write-free client helpers
  `server_now` and `report_client_error`. They are listed in the `helpers` allowlist in
  `check.sh`. Anything in `app` not on that list is a command, and the `pg_proc` skeleton check
  fails naming it if it misses `authorize` then `claim_command`. Every function in `app`, helper
  or command, must be `security definer` with `search_path = ''`. Add a new helper to the
  allowlist in the same pull request, and only if clients cannot call it to write.
- A released command's signature and meaning never change. A change ships as a new function
  (`create_tournament_v2`); the old one stays while any supported app version still calls it.
- Commands never insert Activity log rows; the `log_change` trigger on every tenant table does,
  from `app.actor`, `app.command_id` and optional `app.reason` (set with `set_config(..., true)`).
  Season status changes only through lifecycle commands and `app.season_transition`;
  `app.season_allows` is the only reader of `app.season_action`.
- `bash supabase/migrations/check.sh` applies all files twice to a local Postgres in Docker and
  checks the result, then runs the command, Activity log, cross-tenant leak and skeleton tests; it
  prints `ok`. The release gate runs it on every pull request.

## One-time setup (founder)

1. Apply `0001_app_schema.sql` to test, then to live. Check with
   `select nspname from pg_namespace where nspname = 'app';` (one row).
2. On test, confirm new objects start locked (all four should be `false`), then clean up:
   ```sql
   create table app.probe (id int); create function app.probe_f() returns int language sql as 'select 1';
   select has_table_privilege('anon','app.probe','select'), has_table_privilege('authenticated','app.probe','insert'),
          has_function_privilege('anon','app.probe_f()','execute'), has_function_privilege('authenticated','app.probe_f()','execute');
   drop table app.probe; drop function app.probe_f();
   ```
3. In both projects: Project Settings → Data API → Exposed schemas, add `app`.
4. On live, check the legacy TSL pages still load, and that the maker and match console still
   save a goal on test season 99.
5. Backblaze B2: create a **private** bucket (for example `tsl-app-backups`). Lifecycle Settings →
   custom rule, empty prefix: hide files 30 days after upload, delete them 1 day after hiding.
   Application Keys → Add a New Application Key: access to that bucket only, Read and Write.
6. GitHub → repo Settings → Secrets and variables → Actions, add:
   - `APP_DB_URL`: the project the app runs on (tsl-test during the 7th 14 Star Cup) → Connect →
     **Session pooler** connection string, with the database password filled in (GitHub runners
     have no IPv6, so not the direct one).
   - `B2_ENDPOINT` (the bucket's S3 endpoint, like `s3.us-west-004.backblazeb2.com`), `B2_KEY_ID`
     (keyID), `B2_APP_KEY` (applicationKey, shown once), `B2_BUCKET`.
   - Same project → Project Settings → Storage → **S3 Connection**: `SB_S3_ENDPOINT` (the
     endpoint URL), `SB_S3_REGION`; then New access key → `SB_S3_ACCESS_KEY_ID`,
     `SB_S3_SECRET_ACCESS_KEY`.
7. Actions → **App backup** → Run workflow. Check that `app-<stamp>.sql.gz` and
   `storage-<stamp>.tar.gz` appear in the bucket.

## Apply 0002_command_skeleton.sql (Story 1.6)

Apply before the app deploy that has the "Create tournament" form (test first, then live).
Check with `select count(*) from app.season_transition;` (3 rows). Then on the test preview,
create a tournament, see it on My tournaments, and check that a second test account does not
see it.

## Apply 0003_handback.sql (Story 1.7 part B)

Apply before the app deploy with the hand-back sheet (test first, then live). It adds
`app.discarded_command`, the `discard_command` command, `server_now` and `report_client_error`, and
lets an actor read their own Activity log rows that have no Tournament. A discard whose scope is not
one of the caller's Tournaments or Seasons is logged with no Tournament (visible only to the caller). Check with
`select app.server_now();` (one row). Then on the test preview, create a tournament offline and
online again, and open `/__crash?crashtest`: Logs → Postgres shows a `client_error` line with
`[removed]` where the test email and number were.

## Apply 0004_wizard_step1.sql (Story 1.8)

Apply before the app deploy with the setup wizard (test first, then live). It adds the brand colours and
`logo_path` to `app.tournament`, `setup_step` to `app.season`, the `set_tournament_branding` and
`set_setup_step` commands, and the **`tournament-assets`** Storage bucket (public read) with policies that let
a signed-in Organiser write only under `<their tournament id>/`. The bucket is public: **never put personal data
in it** (no player photos, ID documents or anything about a person), only Tournament and Sponsor logos and ads
(WebP, PNG or JPEG, at most 1 MiB each). The Tournament's name, colours and logo stay editable after a Season
starts (no Season check); `set_setup_step` only works while setup can be edited and never changes the Season's
`version`. `create_tournament` is redefined with the same signature so its ok answer also carries `version: 1`;
`set_tournament_branding` answers with the new `version` too.
Check with `select public from storage.buckets where id = 'tournament-assets';` (one row, `true`). Then on the
test preview, create a tournament through the wizard, pick colours and a logo, and open My tournaments on
another device: the Resume card opens step 2 once step 1 is finished with Next.

## Apply 0005_wizard_rules_dates.sql (Story 1.9)

Apply before the app deploy with wizard steps 2 and 3 (test first, then live); the wizard reads the new columns, so
it shows "Couldn't load this tournament" until this is applied. It adds `description`, `rules`, `photo_consent`,
`starts_on`, `ends_on` and `registration_deadline` to `app.season` (dates are AD days in Asia/Kathmandu; the deadline is
the last day registration is open), a check that the deadline is on or before the start and the end on or after it,
and the `set_season_rules` and `set_season_dates` commands (versioned edits with the conflict envelope; allowed while
setup can be edited). Check with `select count(*) from information_schema.columns where table_schema = 'app' and
table_name = 'season' and column_name in ('rules', 'registration_deadline');` (2). Then on the test preview, fill
steps 2 and 3 and reopen them on another device.

## Apply 0006_match_settings.sql (Story 1.10)

Apply before the app deploy with wizard step 4 (test first, then live); the wizard reads the new columns, so it shows
"Couldn't load this tournament" until this is applied. It adds `app.format_preset`, the one table of Format preset
defaults (futsal from the FIFA Futsal Laws 2025-26; custom starts from futsal; 5-, 7- and 11-a-side have
`confirmed = false` until the founder confirms their values), readable by every signed-in client; the Match settings
columns on `app.season` with range checks; and the `set_match_settings` command (picking a preset copies its row; other
arguments change single settings; versioned with the conflict envelope; allowed while setup can be edited). Re-running
the file resets the preset rows to its values. Check with `select key, confirmed from app.format_preset order by sort;`
(5 rows). Then on the test preview, pick a preset on step 4, change a value, switch preset, and reopen it on another device.

## Apply 0007_lineup_structure.sql (Story 1.11)

Apply before the app deploy with wizard steps 5 and 6 (test first, then live); the wizard reads the new columns, so it
shows "Couldn't load this tournament" until this is applied. It adds `starters` and `max_bench` defaults to
`app.format_preset` (futsal and custom 5 and 9; 5-, 7- and 11-a-side for founder confirmation), the Line-up rules
(`starters`, `max_bench`, `staff_roles`) and Structure (`structure`, `group_count`, `teams_per_group`,
`qualifiers_per_group`, points 3/1/0, `tiebreaks` in the default order) columns on `app.season` with range checks, the
`set_lineup_rules` and `set_structure` commands (versioned with the conflict envelope; allowed while setup can be edited,
so a tie-break change after the start fails with `season_started`), and the helper `app.lineup_violations(season_id,
squad)` that registration and line-up commands will call (no client grant). Check with
`select key, starters, max_bench from app.format_preset order by sort;` (5 rows, futsal 5 and 9). Then on the test
preview, fill steps 5 and 6, reorder and remove tie-breaks, and reopen them on another device.

## Apply 0008_sponsors.sql (Story 1.13)

Apply before the app deploy with wizard step 7 (test first, then live); step 7 and Settings → Sponsors read `app.sponsor`, so
they show "Couldn't load the Sponsors" until this is applied. It adds `app.sponsor` (Tournament id, Season id, logo path, up to
5 ad image paths, a one-line caption of 1–120 characters, `sort`, `version`) with its read policy and Activity log trigger,
the Season action `edit_sponsors` (allowed in setup, registration and started; not once finished), the helper
`app.sponsor_invalid` (no client grant) and the commands `add_sponsor` (insert-only), `edit_sponsor` and `delete_sponsor`
(versioned with the conflict envelope; deleting a Sponsor already gone is ok) and `reorder_sponsors` (listed Sponsors first,
the rest after; bumps no version). Finishing the wizard is the existing `set_setup_step(7)`. Images go in the
`tournament-assets` bucket from 0004 under `<tournament id>/`; nothing in this file changes Storage. Check with
`select count(*) from app.season_action where action = 'edit_sponsors';` (3). Then on the test preview, add a Sponsor
with a logo and two ads on step 7, reorder and delete one, finish the wizard, and edit Sponsors from Settings on another device.

## Apply 0009_co_organisers.sql (Story 1.14)

Apply before the app deploy with Settings → Co-organisers (test first, then live); that page and `/invite/<token>` fail until this
is applied. It adds `app.organiser_invite` (email in lower case, a 244-bit token, 14-day expiry, inviter, accepted / cancelled
times, `version`) readable only by that Tournament's Organisers; the read helper `app.organisers(tournament_id)` (Organisers and
their sign-in emails, no rows for anyone else) and the internal helper `app.lock_membership` (no client grant); and the commands
`invite_organiser` (insert-only; `email_invalid`, `already_organiser`, `already_invited`), `cancel_invite` (`invite_used` once used),
`accept_invite` (only for the invited email, verified; `invite_wrong_email`, `invite_used`, `invite_cancelled`, `invite_expired`,
`invite_missing`) and `remove_organiser` (yourself included; `last_organiser`; also cancels invites the removed person sent or
that were sent to their email). Membership changes for one Tournament run one at a time (the Tournament row is locked and the
caller's membership checked again). It also redefines `app.authorize` (accept_invite needs only a verified account) and
`app.log_change` (an invite `token` is logged by name only). No email is sent: the Organiser shares the link. Check with
`select count(*) from pg_proc where proname in ('invite_organiser', 'accept_invite', 'remove_organiser', 'cancel_invite');` (4).
Then on the test preview, with two accounts: invite the second, open the link signed out, sign up with the invited email, accept,
and check both see the Tournament; open a second invite while signed in with another email (refused); remove the second account
while it has an offline change waiting, and check that change comes back for review.

## Apply 0010_invite_code.sql (Story 1.14b)

Apply before the app deploy where the invite page offers "Email me a code" (test first, then live); a signed-out visit to
`/invite/<token>` fails to load until this is applied. It adds the read helper `app.invite_preview(token)`, callable signed out:
one row for a known token with `status` (`pending`, `used`, `cancelled`, `expired`) and, only while pending, the invited email and
the Tournament's name; no row for an unknown token. It writes nothing. **Set the Magic Link email template (see `app/README.md`,
Auth) in the same project first**: without it, existing accounts get an email with no code to type. Check with `select count(*) from app.invite_preview('nope');` (0). Then on the test preview, open an invite link signed out
with an email that has no account, tap "Email me a code", enter the code and land on the Tournament home.

Edit commands added later answer a stale `expected_version` with
`{ok: false, code: 'version_conflict', conflict: {current_version, current, changed_by, changed_at}}`
(see `app/README.md`, Conflict envelope).

## Apply 0011_teams.sql (Story 2.1)

Already applied to test (2026-11-10); apply to live before the app deploy with the Teams tab. It adds `app.team` and
`app.registration_link` (RLS: that Tournament's Organisers read; no client writes), the Season actions `manage_teams`,
`revoke_links` and `open_registration`, and the commands `add_team`, `open_registration`, `revoke_registration_link` and
`reissue_registration_link`. Only a link token's SHA-256 is stored; the token itself stays on the Organiser's phone.
Check with `select count(*) from app.season_action where action in ('manage_teams', 'revoke_links', 'open_registration');`
(8 rows). Then on the test preview, add a Team on the Teams tab (the Season moves to Registration), share its link,
reissue and revoke it, and check that a second test account sees no Team.

## Apply 0012_registration_grant.sql (Story 2.2)

**First turn on anonymous sign-ins** in the same project (`app/README.md`, Registration link). Apply before the app deploy with
the `/register` page (test first, then live). It adds `app.registration_grant` (one per anonymous user: the link it redeemed and
that link's Team, Season and Tournament; that Tournament's Organisers read it), the Season action `edit_team` (setup and
registration), the read helpers `app.granted_team()` and `app.registration_form()`, a second read policy on `app.team` (a grant
holder reads its own Team while the link is active), the commands `redeem_registration_link` (the token is hashed on the server;
`link_dead` for unknown, revoked or replaced links; redeeming again replaces the grant) and `edit_team` (name, Team code, kit
colour; versioned with the conflict envelope, `changed_by` is "Organiser" or "Team manager"; Organisers may call it too), and
redefines `app.authorize`: a `team_id` target resolves to its Season, and an anonymous user passes only for redeeming, discarding
its own refused change, and grant actions on the Team of its live grant. Check with
`select count(*) from app.season_action where action = 'edit_team';` (2). Then on the test preview, add a Team, open its link in
a private window on a phone, change the name, code and kit colour, check the Organiser sees them; revoke the link and reload the
private window ("This link no longer works").

## Nightly backup

`.github/workflows/app-backup.yml` runs at 19:00 UTC (00:45 in Nepal). It dumps schema `app`
from `APP_DB_URL` with `pg_dump --schema=app --strict-names --no-owner`, checks the dump contains the schema, uploads it and confirms the object is in the bucket, gzips it and uploads
`app-YYYY-MM-DDTHHMMZ.sql.gz` to B2 (reruns never overwrite), with `storage-<same stamp>.tar.gz`:
every file in the four Storage buckets (logos, player photos, eligibility scans, signatures). Sign-in
accounts (`auth.users`) are not in the dump: restore onto the same project, where they still exist. A failed run fails the workflow, and GitHub emails the owner.
Dumps never go to git or to Actions artifacts, because the repo is public and the app holds
minors' details.

GitHub disables scheduled workflows in public repos after 60 days without repo activity, which
is likely between seasons. At each season start, open Actions → App backup and click
"Enable workflow" if it shows.

## Restoring a dump

Try it on test first.

1. Before restoring onto live, run Actions → App backup once so a fresh copy of the current
   state exists.
2. Download the file from the B2 bucket and unzip it: `gunzip app-<stamp>.sql.gz`.
3. Empty the target with `drop schema app restrict;` in the SQL Editor. If it refuses because
   objects exist, drop them inside `app` first. Use `drop schema app cascade;` only after checking
   what it lists: cascade also drops objects in `public` that depend on `app`.
4. Load it with the project's Session pooler string:
   `psql "<connection string>" -v ON_ERROR_STOP=1 -f app-<stamp>.sql`. The dump includes the
   grants, so nothing else needs replaying.

## Apply 0013_players_staff.sql (Story 2.3)

Apply after 0012 and before the app deploy with Players and Staff on the `/register` page (test first, then live); that page
fails to load until this is applied. It adds `app.player` (per Tournament: name, date of birth, version), `app.squad_entry`
(Team, Player, shirt number 1–99, unique per Team), `app.staff` (Team, name, role, version) and `app.photo_consent` (Player,
Season, consent given, given_by, recorded_at), readable by the Tournament's Organisers and, for its own Team, the Registration
link grant; the Season actions `edit_squad` and `submit_team` (setup and registration); the helpers `app.conflict` (the
conflict envelope, no client grant) and `app.registration_rules()` (the grant's photo-consent statement and Line-up rules); and
the commands `add_player` (insert-only; a consenting minor, under 18 on today's Kathmandu date, needs `given_by`:
`guardian_required`), `edit_player`, `remove_player` (a Player in no other Squad is deleted with their details), `add_staff`,
`edit_staff`, `remove_staff` (edits and removes versioned with the conflict envelope) and `submit_team` (status Submitted). Line-up
rule refusals are `lineup_violation` with the reasons in words as `message`; `app.lineup_violations` gains a minimum (at least
the starters) for a complete Squad. `app.authorize` lets a grant holder run these on its own Team.

**Personal fields.** `app.log_change` no longer has a built-in list: every log trigger names its table's personal fields as the
second argument (`log_change('tournament_id', '{date_of_birth}')`, `'{}'` for none), whose values are logged as the field's
name; a trigger without it raises. This file re-creates every existing log trigger with its declaration. A new tenant table
must declare its fields in the same file; `check.sh` fails naming any tenant table (any table with `tournament_id`, and
`tournament`) without a valid declaration. Check with `select count(*) from app.season_action where action in ('edit_squad',
'submit_team');` (4). Then on the test preview, open a Registration link, add a minor with a guardian's name and an adult, add
a Staff member, send the Team for review, and check the Organiser's Team row shows Submitted and that Activity log rows for
the Player show `date_of_birth` and `given_by` instead of the values.

## Apply 0014_eligibility.sql (Story 2.4)

Apply after 0013 and before the app deploy with the Eligibility section on the `/register` Player cards (test first, then live);
that page fails to load until this is applied. It adds `app.eligibility_record` (one per Player per Season: document type
`emis`, `birth_certificate`, `citizenship` or `passport`, document number, scan path and file name, when the scan was
uploaded, `verified_by`/`verified_at` for Story 2.7, `version`). Only the Tournament's Organisers read the table (stricter than
the default membership: no Scorer device or Registration link grant); a grant reads its own Team's records through
`app.registration_eligibility()`, which never returns the scan path. Commands `add_eligibility` (insert-only;
`eligibility_exists` for a second record) and `edit_eligibility` (versioned with the conflict envelope; `eligibility_verified`
once verified) take the Team, use the Season action `edit_squad`, and check the scan path is
`<tournament id>/<team id>/<player id>/<uuid>.webp`. `remove_player` is redefined so a removed Player's record goes too.
Document number, scan path and file name are logged by field name only.

It also creates the **private `eligibility-scans` Storage bucket** (WebP or PNG, at most 1 MiB) with two policies: Organisers of
the folder's Tournament read; Organisers, and a live grant for exactly that Team (for a Player in its Squad, while the Squad can change), add (never
upsert). There is no update or delete policy and no public URL: a Team manager can't open a scan, even their own. Scans are
deleted only through the Storage API by Story 2.7's scheduled job; until 2.7 ships, scans stay in the bucket, so don't
collect real documents on live before then. Check with `select public from storage.buckets where id = 'eligibility-scans';`
(one row, `false`) and `select count(*) from pg_policies where tablename = 'objects' and policyname like 'eligibility_scans%';`
(2). Then on the test preview, open a Registration link on a phone, pick a document type, enter a number and upload a scan
from the camera: the card shows the file name only. In Storage → eligibility-scans the file is under
`<tournament>/<team>/<player>/`. Uploading as a Team manager relies on Supabase allowing an upload without upsert with only an
insert policy; if it fails with a row-level security error, tell the developer before going further.

## Apply 0015_player_photos.sql (Story 2.5)

Apply after 0014 and before the app deploy with photos on the `/register` Player and Staff cards (test first, then live);
that page fails to load until this is applied. It adds `photo_path` and `is_cutout` (both or neither) to `app.player` and
`app.staff`, logged by field name only, and the command `set_photo` (the Team, a Player in its Squad or one of its Staff;
versioned on that person with the conflict envelope; Season action `edit_squad`; path `<tournament id>/<team id>/<person
id>/<uuid>.webp`). The view **`app.player_photo_public`** (security invoker, so the caller's own RLS applies) is the only
place Graphics, the Post-match pack and the Overlay may read a Player photo: its `photo_path` is null unless that Season's
Photo consent is recorded with who gave it and the photo is a cut-out. It returns the object path; the caller signs a URL.

It also creates the **private `player-photos` Storage bucket** (WebP or PNG, at most 2 MiB): Organisers of the folder's
Tournament and a live grant for exactly that Team read and add (the grant only for its own Squad or Staff while the Squad can
change); never upsert, no update or delete policy (Story 2.10 deletes through the Storage API). Check with
`select public, file_size_limit from storage.buckets where id = 'player-photos';` (`false`, 2097152) and
`select count(*) from pg_policies where tablename = 'objects' and policyname like 'player_photos%';` (2). Then on the test
preview, open a Registration link on a phone, open a Player and tap "Add photo": the card shows the photo with "Removing
background…", then the cut-out; in Storage → player-photos the file is under `<tournament>/<team>/<player>/`.

## Apply 0016_verify_eligibility.sql (Story 2.7)

Apply after 0015 and before the app deploy with "View document" / "Mark verified" on the Organiser's Player cards (test
first, then live). It adds the command `verify_eligibility` (Organisers only, Season action `verify_eligibility` in setup and
registration; needs a document type and number; versioned; keeps type, number, `verified_by`, `verified_at`), and narrows the
`eligibility-scans` read policy: an Organiser of the folder's Tournament reads a scan only while an **unverified** record of a
Season that has **not finished** points to it, so a verified, finished or orphan scan can't be opened even before it is
deleted. It also adds `app.scans_to_delete()` and `app.scans_deleted()` (service role only) and an hourly pg_cron job,
`delete-eligibility-scans` (at :17), that calls the `delete-scans` Edge Function through pg_net. The function deletes through
the Storage API every scan of a verified record or a finished Season, and every scan file no record points to (a replaced
scan, a removed Player's, a refused upload) once it is a day old; then it clears the scan path and file name on the records.
A file that fails to delete stays selected and is retried on the next run; failures show in the function's logs.

Steps, on **test** first, then the same on **live** (each project has its own secret):

1. Database → Extensions: enable **pg_cron** and **pg_net** (Vault is on by default). 0016 stops with "Enable the pg_cron and
   pg_net extensions first" if either is missing.
2. Paste `0016_verify_eligibility.sql` into the SQL Editor and run it.
3. Make a shared secret on your own computer, for example `openssl rand -hex 32`. Don't send it to anyone or put it in the
   repo.
4. Deploy the Edge Function, with JWT checking off (it checks the shared secret instead), using the Supabase CLI from the repo
   root:
   ```sh
   supabase login
   supabase functions deploy delete-scans --project-ref <project ref> --no-verify-jwt
   supabase secrets set SCAN_CLEANUP_SECRET=<the secret> --project-ref <project ref>
   ```
   Or in the dashboard: Edge Functions → Deploy a new function → Via Editor, name it `delete-scans`, paste
   `supabase/functions/delete-scans/index.ts`, deploy; in its Details turn **Enforce JWT verification** off; Edge Functions →
   Secrets → add `SCAN_CLEANUP_SECRET`. `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` are already there by default.
5. Store the function's URL and the same secret in Vault (SQL Editor), so the cron job can read them:
   ```sql
   select vault.create_secret('https://<project ref>.supabase.co/functions/v1/delete-scans', 'scan_cleanup_url');
   select vault.create_secret('<the secret>', 'scan_cleanup_secret');
   ```
   To change one later: `select vault.update_secret((select id from vault.secrets where name = 'scan_cleanup_secret'), '<new>');`
6. Check: `select jobname, schedule from cron.job;` (one row, `delete-eligibility-scans`, `17 * * * *`). Run the job once by
   hand with `select command from cron.job where jobname = 'delete-eligibility-scans';` (paste and run what it returns), then
   `select status_code, content from net._http_response order by id desc limit 1;`: 200 and `{"ok":true,...}`. A 401 means
   the two secrets differ. After the next hour, `select status, return_message from cron.job_run_details order by start_time
   desc limit 3;` shows `succeeded`.
7. On the test preview, as an Organiser, open a Submitted Team with a scan, open a Player card, tap "View document", tap the
   scan (full size inside the card, two fingers zoom), then "Mark verified": the card says "Verified. Scan deleted; EMIS number
   kept." Within the hour the file is gone from Storage → eligibility-scans and the function's log says how many it deleted.
   Uploading a scan as an Organiser now relies, as the Team manager's does since 0014, on Storage allowing an upload without
   a select policy on the new file; if it fails with a row-level security error, tell the developer.

Until step 5 is done the job runs but its call fails (no URL), so no scan is deleted: don't collect real documents on live
before the check in step 6 passes.

## Apply 0017_review_teams.sql (Story 2.8)

Apply after 0016 and before the app deploy with "Approve team", "Return with note" and "Withdraw team" on the Team page (test
first, then live). It adds the Team status `withdrawn` and the column `team.return_note`, the Organiser-only commands
`approve_team` (a submitted Team whose Squad and Staff meet the Line-up rules), `return_team` (a submitted or approved Team,
with a note of 1–500 characters the Team manager sees) and `withdraw_team` (any status), all under the Season action
`review_team` in setup and registration, and the view `app.draw_team`: the approved Teams the Draw (Epic 3) may place, read
through the reader's RLS. `app.authorize` now also reads the Team's status: an approved Team refuses its manager's changes
(`team_approved`), a withdrawn Team refuses every change but review (`team_withdrawn`). A submitted Team stays editable;
approval re-checks the Line-up rules. Steps: paste `0017_review_teams.sql` into the SQL Editor and run it. Check: as an
Organiser, `select count(*) from app.draw_team` runs (0 until a Team is approved).

## Apply 0018_registration_deadline.sql (Story 2.9)

Apply after 0017 and before the app deploy with "Reopen link" on the Team page (test first, then live). Registration links
now close on the server at the end of the deadline day in Asia/Kathmandu: `app.season_allows(season, action, team)` refuses a
Team manager's change with `registration_closed` unless it was entered on the phone before the close (the outbox sends its
`entered_at` as the request header `x-entered-at`) and arrives within `app.grace_window()` (1 hour; to change it, redefine
that one function). Organisers still edit until the Season starts. The Organiser-only command `reopen_registration_link`
(Season action `reopen_link`, setup and registration) reopens one Team's link through a new closing date (today up to the
start date) for a reason of 1–200 characters, stored on the Team (`reopened_until`, `reopen_reason`); the Team manager's
changes after the deadline carry that reason in the Activity log. Steps: paste `0018_registration_deadline.sql` into the SQL
Editor and run it. Check: `select app.grace_window();` returns `01:00:00`. Then, on the test preview, open a Registration
link and save a change while watching the browser's network tab: the request carries `x-entered-at` and is not blocked by
CORS (if it is, tell the developer).

## Apply 0019_erase_personal_data.sql (Story 2.10)

Apply after 0018 and before the app deploy with "Delete personal details" on the Organiser's Player cards (test first, then
live). It adds the Organiser-only command `erase_player_personal_data`: it clears a Player's date of birth and photo, the
guardian's (or giver's) name in every Season, so Photo consent becomes "not given", and the Eligibility document number and
scan (document type and verification kept), and keeps the name, Team, shirt number and match record. It works in any Season
status and for a withdrawn Team; Team managers can't call it. The Activity log names the cleared fields only, never their
values, and copies of the values in stored command answers are dropped. Every file in the Player's folders in
`player-photos` and `eligibility-scans` goes into the new queue `app.file_to_delete`; a queued photo can't be opened from
then on. The hourly `delete-eligibility-scans` job now also deletes, through the Storage API, queued files at once and every
Player or Staff photo nothing points to any more (a replaced photo, a removed Player's) once it is a day old.

Nightly backups keep a copy for 30 days (the R2 lifecycle rule), so erased data leaves the backups within 30 days. Backups
are paused at the moment; when you turn them on, keep that 30-day rule.

Steps, on **test** first, then **live**:

1. Paste `0019_erase_personal_data.sql` into the SQL Editor and run it.
2. Redeploy the Edge Function (it now also deletes photos), the same way as for 0016:
   `supabase functions deploy delete-scans --project-ref <project ref> --no-verify-jwt`, or in the dashboard paste the new
   `supabase/functions/delete-scans/index.ts` into the `delete-scans` function and deploy (keep **Enforce JWT
   verification** off). The secrets and the cron job stay as they are.
3. Check: run the job once by hand (step 6 of 0016), then
   `select status_code, content from net._http_response order by id desc limit 1;`: 200 with an `eligibility-scans` and a
   `player-photos` count.
4. On the test preview, as an Organiser, open a Team, open a Player card with a photo, tap "Delete personal details" and
   confirm. The card shows no photo, date of birth, guardian or document number; within the hour the photo is gone from
   Storage → player-photos.

## Apply 0020_chit_draw.sql (Story 3.1)

Apply after 0019 and before the app deploy with the Draw board on the Matches tab (test first, then live). It adds the table
`app.draw_slot` (a row per Team placed: Season, group number or 0 for a knockout bracket, slot number, Team, version) with
its Organiser-read policy and Activity-log trigger, the Season action `edit_draw` (registration only), the helper
`app.draw_slots` (the slots a Structure offers) and the Organiser-only commands `place_team_in_draw`,
`unplace_team_from_draw` and `place_rest_at_random`. Only approved Teams of the Season can be placed (`team_not_approved`);
a taken slot hands back the conflict envelope (Keep theirs / Use mine); a League has no Draw (`no_draw`). Steps: paste
`0020_chit_draw.sql` into the SQL Editor and run it. Check: as an Organiser, `select count(*) from app.draw_slot` runs
(0 until a Team is placed).

## Apply 0021_suggested_fixtures.sql (Story 3.2)

Apply after 0020 and before the app deploy with "Suggest fixtures" on the Matches tab (test first, then live). It adds the table
`app.match` (a Fixture is a Match not yet played: stage, round, label, order, home and away Team or source label such as "A1" or
"Winner SF1", kick-off, empty score columns) with its member-read policy and Activity-log trigger, the Season action
`edit_fixtures` (registration only) and the Organiser-only command `suggest_fixtures`. The phone works out the pairings and
order; the command checks that every Team is an approved Team of the Season and, with a Draw, that the Draw is complete
(`draw_incomplete`), then inserts the whole list in one go. A second suggestion needs `replace` (`fixtures_exist`). Steps: paste
`0021_suggested_fixtures.sql` into the SQL Editor and run it. Check: as an Organiser, `select count(*) from app.match` runs
(0 until Fixtures are suggested).

## Apply 0022_arrange_publish_fixtures.sql (Story 3.3)

Apply after 0021 and before the app deploy with "Arrange fixtures" and "Publish fixtures" (test first, then live). It adds
`app.season.fixtures_published_at`, turns the unique order of Matches into a deferrable constraint (so two Matches can swap), and
adds three Organiser-only commands under `edit_fixtures` (registration only): `swap_fixtures` (two Matches exchange their order, both
versions bump, a stale version returns `version_conflict`), `set_kick_off` (a kick-off inside the Season's dates, Asia/Kathmandu days:
`kickoff_outside_season`) and `publish_fixtures` (every Match needs a kick-off: `kickoff_missing`). `suggest_fixtures` is redefined to
refuse once published (`fixtures_published`). Steps: paste `0022_arrange_publish_fixtures.sql` into the SQL Editor and run it.
Check: `select fixtures_published_at from app.season` runs (null until published).

## Apply 0023_standings_progression.sql (Story 3.4)

Apply after 0022 and before the app deploy with the group tables and bracket on the Matches tab (test first, then live). It widens
`app.match.status` to scheduled, live and finished, adds `home_pens` / `away_pens` (a knockout Match level after play is decided by
them), the table `app.tiebreak_shootout` (member read, Activity-log trigger), the Season action `record_shootout` (started only),
the read functions `app.standings(season)` and `app.match_sides(season)` (members of the Tournament only; the rules of
`matchday/league.js` in the Season's `tiebreaks` order), the Organiser-only command `record_tiebreak_shootout` (`shootout_not_needed`
for Teams that are not level, `downstream_started` when it would change a Team already frozen into a live Match) and the freezing
of knockout slots: when a Match turns live its resolved Teams are written into it, and a change that would resolve a frozen side
differently fails with `downstream_started`. No command writes a score yet (Epic 4). Steps: paste `0023_standings_progression.sql`
into the SQL Editor and run it. Check: `select count(*) from app.standings('<season id>')` runs as an Organiser (one row per placed
Team). `check.sh` also runs `standings.parity.mjs`, which feeds Season 1 and the `league.test.js` cases through the database and
fails on any order different from `league.js`.

## Apply 0024_start_season.sql (Story 3.5)

Apply after 0023 and before the app deploy with "Start tournament" on the Matches tab (test first, then live). It adds the Season
action `start_season` (registration only), the read function `app.start_check(season)` (Organisers of the Tournament only: `ready`,
the reason in words and the Teams it names) and the Organiser-only command `start_season`, which re-checks readiness under a lock and
moves the Season from registration to started (`start_blocked` with the same reason when not ready). Ready means at least two
non-withdrawn Teams, every one approved, every approved Team in the Draw (a League has none) and the Fixtures published. Nothing
moves a started Season back. Steps: paste `0024_start_season.sql` into the SQL Editor and run it. Check:
`select app.start_check('<season id>')` runs as an Organiser (`ready` false with a reason until the Season is ready).

## Apply 0025_confirm_after_start.sql (Story 3.6)

Apply after 0024 and before the app deploy that lets Organisers change Squads and Fixtures after start (test first, then live).
`app.season_action` gains a `confirm` flag: in a started Season the 11 FR-16 commands (`add_player`, `edit_player`, `remove_player`,
`add_staff`, `edit_staff`, `remove_staff`, `add_eligibility`, `edit_eligibility`, `set_photo`, `swap_fixtures`, `set_kick_off`) are
allowed for Organisers only when called with `confirmed => true`; without it they answer `confirmation_required` and change nothing.
Each gained a `confirmed boolean default false` parameter (old signatures dropped, calls without it work as before; before start it
changes nothing). `app.season_allows` has a 4-argument form for it, and `app.authorize` passes the target's `confirmed` to it. A
Registration link still can't change a started Season (`season_started`). `suggest_fixtures` and `publish_fixtures` stay unusable
after start (they answer `confirmation_required` and have no way to confirm). `set_season_rules` now accepts a description-only change
after start (Season action `edit_description`); rules and the photo-consent statement stay locked. The Activity log triggers already
record before, after and actor. Steps: paste `0025_confirm_after_start.sql` into the SQL Editor and run it. Check:
`select action, status, confirm from app.season_action where confirm;` (2 rows: `edit_squad` and `edit_fixtures`, started).

## Apply 0026_activity_view.sql (Story 3.7)

Apply before the app deploy with Settings → Activity log (test first, then live). It adds the read-only view `app.activity_view`
(every `app.activity_log` row plus `who`, `team_id`, `match_id` and `season_id`) and the helper `app.actor_name(tournament, actor)`
(an Organiser's sign-in email, "Team manager (CODE)" for a Registration link, "System" for no actor; null unless the caller is a
member of the Tournament). The view is `security_invoker`, so the log's own RLS applies: members only. No log row can be written
through it. Steps: paste `0026_activity_view.sql` into the SQL Editor and run it. Check:
`select who, table_name from app.activity_view order by id desc limit 5;` runs as an Organiser.

## Apply 0027_finish_season.sql (Story 3.8)

Apply after 0026 and before the app deploy with "Finish season" on the Matches tab (test first, then live). It adds the Season
action `finish_season` (started only), the read function `app.finish_check(season)` (Organisers of the Tournament only: `ready` and
the reason in words) and the Organiser-only command `finish_season`, which re-checks under a lock and moves the Season from started to
finished (`finish_blocked` with the same reason when not ready). Ready means the Season is started, has at least one Match and every
Match is finished. A finished Season has no allowed actions, so every Squad, Fixture, shootout and setup command answers
`season_finished`; reads are unchanged. The deletion job already deletes a finished Season's eligibility scans. Nothing unfinishes a
Season. Steps: paste `0027_finish_season.sql` into the SQL Editor and run it. Check:
`select app.finish_check('<season id>')` runs as an Organiser.

## Apply 0028_scorer_devices.sql (Story 4.1)

Apply after 0027 and before the app deploy with Settings → Scorers and the `/score` page (test first, then live). It adds
`app.season.scorer_token_hash` (the one live Scorer link of a Season; only the token's SHA-256 is stored), the table
`app.scorer_device` (one row per request from a phone: label, status pending, approved, rejected or revoked, a hash of the
two-digit approval number, a 10-minute expiry; Organisers of the Tournament read it, nobody else), the Season action
`manage_scorers` (setup, registration and started), the Organiser-only commands `create_scorer_link`, `revoke_scorer_link`,
`approve_scorer_device` and `revoke_scorer_device`, the command `request_scorer_approval` (an anonymous phone through the live
link), the read function `app.scorer_status()` (a phone's own requests, newest first) and the helper `app.scorer_allows(actor, season,
entered_at)`, which later scoring commands ask: true for an approved device, or a revoked one for changes entered before the
revoke plus `app.grace_window()`. `app.authorize` lets an anonymous user ask for approval; `app.actor_name` names a phone by its
label in the Activity log. Needs anonymous sign-ins on, as for 0012. Steps: paste `0028_scorer_devices.sql` into the SQL Editor and
run it. Check: `select app.scorer_status();` runs as any signed-in user (no row until a phone has asked).

## Apply 0029_prematch.sql (Story 4.2)

Apply after 0028 and before the app deploy with the scoring console (test first, then live). It adds `app.match.scoring_device` (the
user, an Organiser or a Scorer phone, that holds scoring of a Match), the tables `app.match_lineup` (per Match and Team: starters,
bench, kit colour of the day, home or away, version) and `app.live_state` (one row per Tournament: the On-air Match, scene override and
Sponsor pop-up), both readable by the Tournament's Organisers only, the Season actions `take_scoring`, `confirm_lineups` and
`show_on_stream` (started only), the commands of the same names, and the reads `app.console_match(match)` and
`app.scorer_matches(season)` (and their helper `app.console_reads`), which answer only an Organiser of the Tournament or an approved
Scorer phone of the Season (a pending phone, another Season's phone or a Registration link reads nothing). `app.authorize` lets an
approved Scorer phone run the three commands for its own Season. `take_scoring` answers `scoring_elsewhere` for a Match another
phone holds (hand-over is Story 4.8); `confirm_lineups` is for the holder before kick-off and answers `lineup_invalid` in words.
Nothing here writes a score or a Match status. Steps: paste `0029_prematch.sql` into the SQL Editor and run it. Check:
`select app.console_match('<match id>')` runs as an Organiser (a JSON document with both Teams).

## Apply 0030_match_clock.sql (Story 4.3)

Apply after 0029 and before the app deploy with the Match clock (test first, then live). It adds `app.match.clock` (`running`,
`anchor_at`, `elapsed_ms`, `period`, `interval`: every phone shows `elapsed_ms` plus, while running, the time since `anchor_at`), the
append-only table `app.match_event` (client id, kind, period, minute, entered_at, the score then, version; this story writes only the kinds
`period_start`, `period_end`, `match_end` and `clock_set`; Organisers read it, a Scorer phone reads through `app.console_match`), the Season
actions `start_clock`, `pause_clock`, `next_period`, `set_clock` and `end_match` (started only), the commands of the same names, and the
helper `app.match_score(match)` (0-0 until Story 4.4 adds goals). Every command is for the holder of scoring only
(`not_scoring_device`), carries the Match's expected `version` and the time of the change (`at`, clamped to between the last change and
now()). The first `start_clock` needs both line-ups (`lineups_missing`), puts the Match live and starts period 1. `end_match` sets the
Match finished with `hg` and `ag` from `app.match_score`; no command takes a typed score. `app.console_match` gains the Match version,
the period rules, the clock, the score and the events. `app.authorize` lets an approved Scorer phone run the five commands for its own
Season. Steps: paste `0030_match_clock.sql` into the SQL Editor and run it. Check: `select app.console_match('<match id>')` runs as an
Organiser and shows `clock` and `events`.

## Apply 0031_goals.sql (Story 4.4)

Apply after 0030 and before the app deploy with goals in the console (test first, then live). It adds the kind `goal` to `app.match_event`
and its columns `team_id` (the Team the goal counts for; an own goal is recorded for the Team that gets it), `player_id` (none: own goal or
unknown scorer), `assist_id`, `own_goal` and `deleted_at` (a delete is soft: the row stays, every read skips it). `app.match.hg` and `ag`
are now derived by a trigger on `app.match_event` from the undeleted goals, in the Match's own sides, and the trigger does not change
`app.match.version` (so a goal never makes the holder's next clock command a `version_conflict`); `app.match_score` reads the same, and
`end_match` finishes the Match with that score. New Season actions and commands (started only, holder of scoring only, live Match only):
`record_goal` (a new row; the command id is the event id; `period`, `minute` and `at` come from the phone), `add_assist`, `edit_event`
(Player or minute) and `delete_event`, the last three with the goal's expected `version` (+1 per change; a stale one is a
`version_conflict` the hand-back shows). Answers: `match_not_live`, `not_scoring_device`, `team_invalid`, `player_invalid`, `goal_invalid`,
`event_missing`. `app.authorize` lets an approved Scorer phone run the four commands for its own Season. `app.console_match` gains the goal
fields on events, the score and divider scores in the line-up's home and away order, and `period_minutes` and `extra_time_minutes` in the
rules. Steps: paste `0031_goals.sql` into the SQL Editor and run it. Check: `select app.console_match('<match id>')` runs as an Organiser
and shows `events` with `team_id`.

## Apply 0032_match_events.sql (Story 4.5)

Apply after 0031 and before the app deploy with events in the console (test first, then live). It adds the kinds `card`, `foul`, `sub`,
`timeout` and `missed_penalty` to `app.match_event` and the columns `card` (`yellow` or `red`), `player_on_id` (a substitution: `player_id` goes
off, `player_on_id` comes on) and `clock_ms` (the Match clock's elapsed milliseconds in the period). These events never change the score: the
trigger and `app.match_score` count only goals. New command `record_event` (started Seasons only, holder of scoring only, live Match only; the
command id is the event id; `period`, `minute`, `clock_ms` and `at` come from the phone) with the answers `not_scoring_device`,
`match_not_live`, `team_invalid`, `player_invalid`, `event_invalid`, `event_not_allowed` (a foul without the Season's `foul_warning`, a timeout
without `timeouts_per_period`), `timeout_used` (one per Team per regular period, none in extra time; the message names the Team),
`subs_used` (a limited Season stops at `max_substitutions` per Team), `not_on_pitch` (the Player going off) and `not_on_bench` (the Player coming
on: on the bench or, when rolling, subbed off earlier). `app.on_pitch(match, team)` derives the Players on the pitch from the starters and the
undeleted subs. `edit_event` (Player and minute; a foul or timeout takes the minute only) and `delete_event` now also take these kinds;
`add_assist` still takes goals only (`event_not_allowed`). `app.authorize` lets an approved Scorer phone run `record_event` for its own Season.
`app.console_match` gains `foul_warning`, `timeouts_per_period`, `substitutions`, `max_substitutions` and `power_play_minutes` in `rules`, and
`card`, `player_on_id` and `clock_ms` on events. Steps: paste `0032_match_events.sql` into the SQL Editor and run it. Check:
`select app.console_match('<match id>')` runs as an Organiser and shows the new `rules` keys.

## Apply 0033_match_result.sql (Story 4.6)

Apply after 0032 and before the app deploy with the Awards sheet and "Type the result" (test first, then live). It adds `mom_player_id` and
`fair_player_id` (the Man of the Match and Fair Player Awards) to `app.match`; `home_pens` and `away_pens` exist from 0023. `app.end_match` is
dropped and recreated with `home_pens`, `away_pens`, `mom_player_id` and `fair_player_id` (all default null, so an old call still works): one
Finish takes the shootout and the Awards. Pens only for a level knockout Match (else `event_invalid`), none for a level one is `shootout_needed`,
equal is `shootout_tied`; Awards only from the two line-ups (`player_invalid`); the pens are in the line-up's home and away order and add no
goals. New Organiser-only commands (started Seasons only): `set_awards` (a finished Match; `match_not_finished`, a stale version is a
`version_conflict`) and `type_result` (a scheduled Match with both sides known, or a finished one; `match_live`, `team_invalid`): it adds
unknown-scorer goals (minute 0) or soft-deletes unknown-scorer goals newest first until each Team's goals equal the typed number, refuses
with `goals_named` when named goals exceed it, then finishes the Match (hg and ag still come from the goals; the pens are in the Match's own
sides). `record_goal`, `add_assist`, `edit_event` and `delete_event` now also work for an Organiser on a finished Match (a Scorer phone still gets
`match_not_live`); a change to a finished Match that would change a frozen knockout slot answers `downstream_started` ("This can't change: the
next round has already started.") and changes nothing, as do `end_match` and `type_result`. `app.console_match` gains `home_pens`, `away_pens`,
`mom_player_id` and `fair_player_id` on `match`. Steps: paste `0033_match_result.sql` into the SQL Editor and run it. Check:
`select app.console_match('<match id>')` runs as an Organiser and shows the new keys on `match`.

## Apply 0034_holder_grace.sql (Story 4.7)

Apply after 0033 and before the app deploy with offline-safe scoring (test first, then live). It adds `scoring_prev_device` and
`scoring_moved_at` to `app.match` (nothing sets them yet; Story 4.8, hand over and take over, will) and the helper `app.holds_scoring`. A scoring
command (the clock commands, `end_match`, the goal commands and `record_event`) from a phone that is not the holder is accepted when that phone
was the previous holder and the change was entered (`at`, never later than now) before `scoring_moved_at` plus `app.grace_window()`; later
ones still answer `not_scoring_device`, which holds that Match's queue on the phone and hands the command back (Try again / Discard). A revoked
Scorer phone keeps the `scorer_allows` grace from 0028. `goal_step`, `event_step`, `clock_step` and `end_match` are recreated with the same
signatures. Steps: paste `0034_holder_grace.sql` into the SQL Editor and run it. Check:
`select scoring_prev_device, scoring_moved_at from app.match limit 1` runs and shows two empty columns.

## Apply 0035_handover.sql (Story 4.8)

Apply after 0034 and before the app deploy with hand over and take over scoring (test first, then live). It adds `app.takeover_request` (a Scorer
phone's ask to take over a Match: pending, approved, declined or expired; 2 minutes; one pending per Match, a newer ask replaces older ones; Organisers
read their Tournament's rows, a phone reads its own ask only through `app.scoring_state`) and the commands `hand_over_scoring` (the holder passes
scoring to another approved Scorer phone of the Season: `device_not_approved`, a stale version is a `version_conflict`), `ask_take_over` (an approved
Scorer phone that is not the holder), `approve_take_over` and `decline_take_over` (Organisers; `request_expired` after 2 minutes) and
`take_over_scoring` (an Organiser takes it directly). Every move sets `scoring_prev_device` and `scoring_moved_at` (0034's grace keeps the old holder's
earlier changes), raises the Match's version by one and closes the Match's other pending asks. New reads: `app.scoring_state(match)` (the console's
2-second poll: holder name, whether the caller holds it, the caller's own ask, version, a stamp that grows with the Match's events, and for the holder
the phones it can hand over to) and `app.takeover_requests(tournament)` (pending asks, Organisers only). Steps: paste `0035_handover.sql` into the SQL
Editor and run it. Check: `select app.takeover_requests('<tournament id>')` runs as an Organiser and answers `[]`.

## Apply 0036_legacy_mirror.sql (Story 4.10) - dropped by 0051

Dropped by 0051 (see "Switch TSL to the new Overlay (0051)" below); the notes here are history.

Apply after 0035 and before TSL Season 2 goes on air (test first, then live). It adds the switch table `app.legacy_mirror` (Tournament, Season; no client
access, you fill it by hand) and triggers on `app.live_state`, `app.match` and `app.match_lineup`. While a switch row names a Season, its On-air Match is
copied one way into `public.live.state`: `home`, `away`, `hc`, `ac`, `hs`, `as`, `period`, `elapsed`, `since`, with `match` set to null so the old
`score_to_live` trigger leaves the score alone. Other keys (`scene`, `lay`, `ad`, `ticker`, `show`) are untouched. Nothing else in `public` is written: the
old maker and graphics get no Season 2 results. With no switch row nothing is written; an error inside the mirror is a warning in the Supabase logs and
the scoring command still succeeds. Steps: paste `0036_legacy_mirror.sql` into the SQL Editor and run it.

Switch on (ids from `select id, number, tournament_id from app.season`):

```sql
insert into app.legacy_mirror (tournament_id, season_id) values ('<tournament id>', '<season id>') on conflict do nothing;
```

Switch off (the next change writes nothing; `public.live` keeps its last state):

```sql
delete from app.legacy_mirror where season_id = '<season id>';
```

Check on tsl-test with season 99: tsl-test has no legacy `public.live`, so create it first if missing:

```sql
create table if not exists public.live (id smallint primary key default 1 check (id = 1), state jsonb not null default '{}');
insert into public.live (id) values (1) on conflict do nothing;
```

Switch season 99 on, put a Match on air, then run `select state from public.live` after a goal, an undo, a clock start and pause, the interval and the
end: each shows at once (`hs`/`as`, `since`/`elapsed`, `period` "1st Half", "Half Time", "2nd Half", "Full Time"). Switch it off and drop test-only rows
when done. The overlay itself reads the live project, so its 2-second check runs when Season 2 goes live. The triggers are dropped when the Stage 2
Overlay ships (`drop trigger legacy_mirror on app.live_state`, the same on `app.match` and `app.match_lineup`, then `drop function app.legacy_mirror_push()`).

## Apply 0037_season_venue.sql (Story 5.1)

Apply after 0036 and before the app deploy with the Result Graphic (test first, then live). It adds the optional `venue` (1 to 80 characters) to
`app.season` and the command `set_season_venue` (action `edit_venue`: allowed in setup, registration and started, so the venue stays editable after
the Season starts while the dates lock). A blank venue clears it; a stale version is a `version_conflict`; anything longer than 80 characters or with a
control character is `venue_invalid`. Steps: paste `0037_season_venue.sql` into the SQL Editor and run it. Check:
`select venue from app.season limit 1` runs and shows an empty column.

## Apply 0038_season_awards.sql (Story 5.6)

Apply after 0037 and before the app deploy with the Season awards Graphics (test first, then live). It adds `app.season_awards` (Best Goalkeeper and Player of
the Tournament, one row per Season and award; Organisers read it through RLS, nobody writes it directly, and every change is in the Activity log), the command
`set_season_award` (action `set_season_award`: started or finished Seasons; a Player outside the Season's Squads is `player_invalid`; a stale or missing
`expected_version` for an award already set is a `version_conflict`) and the read `app.season_top_scorers(season)` (goals per Player, own goals and unknown
scorers left out; the Top Scorer is derived from it, never stored). Steps: paste `0038_season_awards.sql` into the SQL Editor and run it. Check:
`select count(*) from app.season_awards` runs and shows 0.

## Apply 0039_template.sql (Story 5.7)

Apply after 0038 and before the app deploy with the template picker (test first, then live). It adds `app.tournament.template` (`classic` by default; `split` or
`minimal` otherwise) and the command `set_template` (any Organiser; a stale `expected_version` is a `version_conflict`, any other value is `template_invalid`; the
change shows in the Activity log). Steps: paste `0039_template.sql` into the SQL Editor and run it. Check: `select template from app.tournament limit 1` shows `classic`.

## Apply 0040_more_templates.sql (Story 5.8)

Apply after 0039 and before the app deploy with Gradient and Spotlight (test first, then live). It widens the check on `app.tournament.template` and the command
`set_template` to `classic`, `split`, `minimal`, `gradient` and `spotlight`; any other value is still `template_invalid`. Steps: paste `0040_more_templates.sql`
into the SQL Editor and run it. Check: `select pg_get_constraintdef(oid) from pg_constraint where conname = 'tournament_template_check'` lists `gradient` and `spotlight`.

## Apply 0041_new_season.sql (Story 6.1)

Apply after 0040 and before the app deploy with "Start new season" (test first, then live). It adds the command `new_season` (any Organiser of the Tournament). When the
Tournament's latest Season is finished it inserts the next-numbered Season in setup with `setup_step` 2 and every setup answer copied (description, rules, photo
consent, venue, Format, Line-up rules, Structure), dates empty, and copies the Sponsors as new rows (the image files are shared). Teams, Squads, Fixtures, draw
slots, scorer tokens and awards are not copied, and the old Season is untouched. A Season still running is `season_running`; a reused `season_id` is `already_exists`.
Steps: paste `0041_new_season.sql` into the SQL Editor and run it. Check: `select proname from pg_proc where proname = 'new_season'` returns one row.

## Apply 0042_returning_teams.sql (Story 6.2)

Apply after 0041 and before the app deploy with "Add returning Teams" (test first, then live). It adds `app.team.returning_from` (the previous Season's Team) and the command
`add_returning_teams` (Season in setup or registration): for each ticked Team of the previous Season it creates a new Team (same name, code and kit colour) with its own new
Registration link, the same Players in its Squad with the same shirt numbers (no new Player rows), copies of its Staff, and the previous Season's Photo consent and Eligibility
records as recorded, without scans. All or nothing: `returning_team_invalid`, `already_returned`, `team_code_taken` refuse the whole command. The previous Season is unchanged.
Steps: paste `0042_returning_teams.sql` into the SQL Editor and run it. Check: `select proname from pg_proc where proname = 'add_returning_teams'` returns one row.

## Apply 0043_same_person.sql (Story 6.3)

Apply after 0042 and before the app deploy with "Same person as last year?" (test first, then live). It adds `app.player.merged_into` (this Player row is an alias of an earlier
Player) and `app.player.same_as` (a manager's pending suggestion), the read `app.same_person_candidates(p_team_id, p_name)` (name, Team code and Season only, same Tournament, at most 5),
the commands `suggest_same_person` (the Team's manager) and `answer_same_person` (an Organiser at Team review: `no_suggestion`, `candidate_invalid`), and `player_root`. A confirmed
merge sets `merged_into`; nothing is deleted or repointed. `season_top_scorers` counts per person and `add_returning_teams` copies the surviving Player into the new Squad.
Steps: paste `0043_same_person.sql` into the SQL Editor and run it. Check: `select proname from pg_proc where proname = 'answer_same_person'` returns one row.

## Apply 0044_player_history.sql (Story 6.4)

Apply after 0043 and before the app deploy with "Show history" (test first, then live). It adds the read `app.player_history(p_player_id)`: one row per Season for the whole person (the
Player and every alias merged into the same root), newest first, with Team code and name, goals, assists, yellow and red cards, Man of the Match and Fair Player counts and the Season's
awards. Own goals, unknown-scorer goals and deleted events count for nobody. Only an Organiser of the Player's Tournament, or a Registration link whose Team is in the Tournament's latest Season and has the person in its Squad, gets rows;
no personal columns come back. Nothing is stored or changed. Steps: paste `0044_player_history.sql` into the SQL Editor and run it.
Check: `select proname from pg_proc where proname = 'player_history'` returns one row.

## Apply 0045_copy_tsl_season_1.sql (Story 6.5)

Apply after 0044 and before the app deploy that shows no shirt numbers (test first, then live). It copies TSL Season 1 from the legacy `public` tables into the new app as the Tournament
"Tamghas Super League", Season 1 (finished): 13 Teams (approved, with kit colours), the draw slots, Squads (Coach and Manager become Staff, the others Players with no shirt number), 22 finished
Matches and their goal, card and missed-penalty events. The score comes only from the goal events; a side with fewer legacy goals than its legacy score gets unknown-scorer goals (the Final is 4-1 with
Dilson Sunar 2' and three unknown FSW goals). It also makes `app.squad_entry.shirt_number` optional (new Players still need one) and lets the Activity log name the actor "Season 1 copy".
Not copied: Sponsors (add them in Settings), dates, Season awards, Man of the Match, photos, consent and Eligibility. The legacy tables are only read, every id is a UUID v5 of the legacy id and every insert
is `on conflict do nothing`, so running it again adds nothing.

Steps, as `postgres` in the SQL Editor:
1. On tsl-test only: first paste `supabase/schema.sql`, `season1.sql`, `002_console.sql` and `003_group_order.sql` (in that order). On live they already exist. Without `public.matches` the copy is skipped with a notice.
2. Sign in to the new app once with your organiser account.
3. Copy `0045_copy_tsl_season_1.sql` into the SQL Editor and replace `PUT-YOUR-EMAIL-HERE` on its first line with that email. Do not commit it. A placeholder left in, or an email with no account, stops the run with a message and inserts nothing. The two schema changes (optional shirt number, `actor_name`) always apply and are safe to repeat; only the copy is skipped or refused.
4. Run it. Check: My tournaments shows "Tamghas Super League" with Season 1 · Finished, Four Star Warriors win the Final 4-1, and Activity shows "Season 1 copy".

`check.sh` loads the legacy files and the Season 1 import, runs 0045 twice, and checks the counts, every Match score against the legacy score, the Final, the Activity rows, the absence of consent, Eligibility and photos,
and that every legacy table (except `live`, which the mirror checks write) has the same row count and checksum before and after.

## Verify Season 1 (Story 6.6)

`supabase/verify_season1.mjs` proves that the Season 1 made by 0045 matches the legacy tables. Run it on tsl-test after 0045, and again on live, before the legacy tables are retired. It only reads: every query runs in one read-only transaction (rolled back at the end), and nothing is written.

1. In Supabase, open the project, then Connect, then Session pooler, and copy the connection string (fill in the database password in it).
2. Docker must be running. From the repo root, set the string without it landing in your shell history: run `read -rs TSL_DB_URL && export TSL_DB_URL`, paste the string, press Enter, then run `node supabase/verify_season1.mjs`. The script runs `psql` inside a throwaway `postgres:17` container, finds the copy by its 0045 ids (never by name) and never prints the string.
3. Read the result. `ok` (exit 0) means that every Match (id, Teams, round, status, score, shootout), every goal (including unknown-scorer ones, by Team and minute) (Team, scorer, own goal, minute), every card and missed penalty, the Season awards (none), the Team, Match, goal and card counts, no other events in the copied Season, and every group table row (position, P, W, D, L, GF, GA, Pts, from `app.standings_calc` against `matchday/league.js` on the legacy rows) are equal. Any other line is one difference, such as `Match 7 (FSW v RE8): goal minute: legacy 2, app 7`, with exit 1.
4. Two notes always print and are expected: goals with no recorded scorer (the Final's four unrecorded goals) are compared by Team and minute only, and kick-off is not compared (legacy has a time and no date, and 0045 left it empty).

Exit codes: 0 all equal; 1 differences, or "Season 1 copy not found" (run 0045 first); 2 it could not connect (missing or wrong `TSL_DB_URL`, or Docker not running).
`check.sh` runs it against its local container: clean, then with a changed goal minute, an extra goal, a changed Match result, no copy and a bad connection string (on clones of the database), and asserts that every legacy and app table has the same row count and checksum before and after.

## Apply 0046_overlay_state.sql (Story 7.1)

Apply after 0045 and before the app deploy that has Settings → Overlay (test first, then live). It adds `app.entitlement` (what a Season has paid for: `paid_season`), `app.overlay_state` (one row per Tournament: a server-made key and the public state the stream reads), the `overlay` rule in `app.season_allows` (the one place the Paid gate is decided), and `app.overlay_by_key(key)` for the public Overlay page and `app.overlay_link(tournament)` for Organisers. Triggers rewrite the state in the same transaction as any goal, clock, On-air Match, Team, branding, Sponsor or entitlement change and send it on the Realtime Broadcast channel `overlay:<key>`. Nothing in the state names a Player. The Activity log shows a grant as "Complimentary grant".

1. In the Supabase dashboard check Realtime is on and public channels are allowed (Realtime > Settings > "Allow public access"), or the Overlay page gets no live updates (it still reads the state on load).
2. Paste the file into the SQL Editor as `postgres` and run it. Running it again changes nothing.
3. Grant a Season the Paid tier (until payments exist). In the SQL Editor, change the two names and run:

```sql
insert into app.entitlement (season_id, kind, source)
select s.id, 'paid_season', 'complimentary'
from app.season s join app.tournament t on t.id = s.tournament_id
where t.name = 'Tamghas Super League' and s.number = 1;
```

   The Overlay state fills at once. Settings → Overlay then shows "Copy Overlay link". To take it away, `delete from app.entitlement where season_id = ...`.

`check.sh` stubs `realtime.send` into a table and asserts the topic and payload of each broadcast, the unpaid state `{}`, the exact state keys, goal, foul, timeout, scene, Sponsor, branding and On-air changes, the latest-Season gate, a failing broadcast not blocking a change, and that anon and another Tournament's Organiser can read or write neither table.

## Apply 0047_score_bug_state.sql (Story 7.2)

Apply after 0046 and before the app deploy that has the score bug (test first, then live). It re-creates `app.overlay_refresh` so the Overlay state's `match` also carries `status`, `periods` and the Season's futsal `rules` (`foul_warning`, `timeouts_per_period`, `power_play_minutes`; null where the Format does not use them), and the top-level `power_play` is filled: the latest red card of the On-air Match while the Format has a power play and the other Team has not scored since. Paste the file into the SQL Editor as `postgres` and run it; running it again changes nothing. The state refreshes on the next change to the Match (or run `select app.overlay_refresh(id) from app.tournament;`).

`check.sh` asserts the new keys, a Format without rules (all null, no power play), a red card starting the power play, an opponent goal ending it, and deleting the card clearing it.

## Apply 0048_overlay_scenes.sql (Story 7.3)

Apply after 0047 and before the app deploy that has the break and starting-soon screens (test first, then live). It adds `app.live_state.scene_stamp` and a check on `scene_override`, the commands `set_scene` (the Scene control in the console's stream menu) and `undo_period` (the 8-second Undo after "Start half-time"), the read `live_scene`, and re-creates `app.authorize` (as 0035, plus the two commands) and `app.overlay_refresh`. The Overlay state's `scene` is now worked out in the database (`score_bug`, `break`, `starting_soon` or `none`) and the state also carries `ads` (the Season's Sponsor ad images), `next_fixture.home_name` and `away_name`, and `match.clock.interval`. Paste the file into the SQL Editor as `postgres` and run it; running it again changes nothing. It refreshes every Tournament's state itself.

## Apply 0049_sponsor_ticker_and_ads.sql (Story 7.4)

Apply after 0048 and before the app deploy that has the sponsor ticker and ad pop-up (test first, then live). It adds `app.live_state.popup_until`, the command `show_ad` (the console's "Show ad"; an Organiser or the phone scoring the On-air Match, 1 to 60 seconds, a new ad replaces the current one), the read `stream_sponsors` (the console's Sponsor list), and re-creates `app.authorize` (as 0048, plus `show_ad`) and `app.overlay_refresh`. The Overlay state now carries `sponsors` (the Season's Sponsors, in order) and `sponsor` (`caption`, `logo_path`, `ad_path`, `until`) while a pop-up is set; the Overlay hides it once server time passes `until`, with no server timer. Paste the file into the SQL Editor as `postgres` and run it; running it again changes nothing. It refreshes every Tournament's state itself.

`check.sh` asserts the Sponsors in order, `[]` with none, `show_ad` setting the pop-up with `until`, a new ad replacing it, a Sponsor of another Season refused, an out-of-range time refused, another Match's phone, a revoked phone and another Organiser refused, and anonymous unable to run it.

## Apply 0050_overlay_layout.sql (Story 7.5)

Apply after 0049 and before the app deploy that has Settings → Overlay → "Edit layout" (test first, then live). It adds `app.overlay_layout` (one row per Tournament: the Layout, a version and `updated_at`; Organisers of the Tournament read it, no client role writes it, every change shows in the Activity log), the command `save_layout` (an Organiser only, Paid Seasons only, expected version; `layout = null` resets to the default) and `app.layout_valid`, and re-creates `app.overlay_refresh` so the Overlay state's `layout` is the saved Layout (null: the Overlay uses its default places). A Layout is `{"layers": {score_bug, ticker, popup, break, starting_soon}}`, each `{x, y, w, visible}` in % of the stage (x, y the top-left corner, 0 to 100; w 5 to 100). Paste the file into the SQL Editor as `postgres` and run it; running it again changes nothing. It refreshes every Tournament's state itself.

`check.sh` asserts a save (state, public read, Activity log), a stale version returning the conflict envelope, an unknown base version, a repeated command id, fifteen invalid shapes refused with `layout_invalid`, the edge values accepted, a reset, an unpaid Season refused with `not_paid`, another Tournament's Organiser and a Scorer phone refused, anonymous unable to run it, and no client able to write or list the table.

## Switch TSL to the new Overlay (0051)

`0051_drop_legacy_mirror.sql` drops the 0036 mirror (the three `legacy_mirror` triggers, `app.legacy_mirror_push()` and `app.legacy_mirror`). Legacy tables, `public.live` and the TSL pages are untouched; their retirement is AR-48 (later). Apply it only after step 2 passed. In order:

1. Grant TSL's current Season the complimentary entitlement (the 7.1 snippet; ids from `select id, number, tournament_id from app.season`):

```sql
insert into app.entitlement (season_id, kind, source) values ('<season id>', 'paid_season', 'complimentary') on conflict do nothing;
```

2. On tsl-test, stream a full Match on season 99 with the Overlay link (Settings, Overlay, "Copy Overlay link") in OBS or PRISM. The score bug, the break screen and the ticker must all look right.
3. Apply 0051 on test. Record a goal: the Overlay moves and `select state from public.live` is unchanged.
4. Then apply 0051 on live, when no Match is being scored (dropping a trigger briefly locks `app.match`), and switch the stream to the Overlay link.

Before step 4, confirm the grant is on the Season that is playing: `select s.number, s.status from app.entitlement e join app.season s on s.id = e.season_id where e.kind = 'paid_season'` shows TSL's current Season.
To go back to the old overlay: note the switch row first (`select * from app.legacy_mirror`); re-running `0036_legacy_mirror.sql` and inserting that row again restores the mirror.

Check: `select count(*) from pg_trigger where tgname = 'legacy_mirror'` is 0 and `select to_regclass('app.legacy_mirror')` is null. Re-running 0051 does nothing.

## Apply 0052_prices.sql (Story 8.1)

Apply after 0051 (test first, then live). It adds `app.price`: one row per product (`paid_season`, `custom_template`) with `amount_paisa` (integer, never a float) and an ISO `currency`. Anyone, signed in or not, can read it; no client role can write it. It is not in the Activity log (a price belongs to no Tournament). It seeds the recommended defaults, Rs 5,000 for a Paid Season and Rs 15,000 for a custom Template; running the file again keeps any figure you have set.

Set a figure after you have measured the running costs (paisa: Rs 5,000 is 500000), in the SQL Editor as `postgres`:

```sql
update app.price set amount_paisa = 500000, currency = 'NPR', updated_at = now() where product = 'paid_season';
update app.price set amount_paisa = 1500000, currency = 'NPR', updated_at = now() where product = 'custom_template';
```

Then write the measured figures into the architecture spine's Deferred section, replacing the "measure at setup" note (that stays until you do). The app shows prices only through `formatPrice` on what `prices()` reads.

`check.sh` asserts both rows readable by anonymous and signed-in users, insert, update and delete refused for both, the seed values, the bad rows refused, and a re-run keeping an edited price.

## Apply 0053_season_paid.sql (Story 8.2)

Apply after 0052 (test first, then live). It adds `app.season_paid(season)`: true or false for an Organiser of the Season's Tournament, null for anyone else. It only asks `app.season_allows(season, 'overlay')`, so a Season with a `paid_season` entitlement is Paid and every other Season is Free. The app reads it to drop the "Made with" mark from a Paid Season's Graphics (old Post-match packs too, the next time they are opened) and to show the tier in Settings. Safe to run twice.

## Apply 0055_payment_ref.sql and set up Khalti (Story 8.5)

Apply after 0054 (test first, then live). It adds `app.payment_set_ref(payment_id, provider_ref)`, callable by the service role only: it stores Khalti's `pidx` on a pending payment so the confirm step can look it up. It writes no entitlement; `payment_confirmed` stays the only writer.

Khalti is a second adapter on the same path (`supabase/functions/pay-khalti`: `/start` initiates at Khalti, `/confirm` looks the `pidx` up server-to-server; `/configured` answers whether the secret is set). eSewa answers `/configured` too, and the app offers only configured providers: with none set, the Locked panel says "Payments aren't set up yet." and has no button.

Founder setup (tsl-test first, live later):

1. Apply `0055_payment_ref.sql` in the SQL Editor.
2. `supabase secrets set KHALTI_SECRET_KEY=... KHALTI_ENV=test` (`APP_URL` is already set for eSewa). The test key comes from the Khalti sandbox merchant (test-admin.khalti.com); `KHALTI_ENV=live` with the live secret key for the real merchant, after Supabase is on the Pro plan.
3. `supabase functions deploy pay-khalti --no-verify-jwt`, and redeploy `pay-esewa` (it gained `/configured`).
4. Sandbox round on test season 99: Unlock for this Season, choose Khalti, pay with a sandbox account (test MPIN and OTP are on Khalti's docs), check the return page, the Season's tier and the Activity log ("Payment"); cancel one payment to see the "Payment didn't go through." message; delete the test rows afterwards.

`deno test supabase/functions` checks the Khalti requests and the status mapping with `fetch` mocked. `check.sh` runs the Khalti rows (wrong amount, cancelled, confirmed, duplicate, leaks).

## Apply 0056_payment_reversals.sql (Story 8.6)

Apply after 0055 (test first, then live). It adds `app.payment_reversed(payment_id, provider_ref, reason)`, callable by the service role only: a confirmed payment becomes `reversed` and the Activity log shows "Payment reversed"; the entitlement is never touched, so the Paid tier stays. The eSewa and Khalti `/confirm` routes call it when the provider reports a refund (eSewa `FULL_REFUND`/`PARTIAL_REFUND`, Khalti `Refunded`/`Partially Refunded`) on a confirmed payment; redeploy `pay-esewa` and `pay-khalti`.

It also adds the trigger `entitlement_locked`: a `paid_season` entitlement cannot be changed or deleted, by any role including `postgres`, while its Season is not finished (error `entitlement_locked`). Inserts are unaffected. To remove one on purpose (a wrongly granted row, test clean-up on season 99), either finish the Season or run `alter table app.entitlement disable trigger entitlement_locked;` first and enable it again afterwards. Safe to run twice.

`check.sh` proves it: with a pending, a failed and a reversed payment on a Season, a setup step, a registration save, the Draw, publishing Fixtures, a console goal, a typed result and the Post-match pack and Graphics reads all work; a reversal keeps the entitlement, the tier and the Overlay state; update and delete of an unfinished Season's entitlement raise; after `finish_season` the delete works; no function or migration deletes an entitlement.

Refunds are noticed only when `/confirm` is called again for that payment; nothing polls confirmed payments. To re-check one by hand, POST its id to the provider's function, e.g. `curl -X POST https://<project>.supabase.co/functions/v1/pay-esewa/confirm -H 'content-type: application/json' -d '{"payment_id":"<payment id>"}'` (or `pay-khalti/confirm`). A refund answers `{"ok":true,"status":"reversed"}`; the lock also refuses `TRUNCATE app.entitlement` while an unfinished Season is Paid.

## Apply 0057_custom_template.sql (Story 8.7)

Apply after 0056 (test first, then live). A custom Template is a one-off purchase per Tournament: `start_payment` now accepts product `custom_template` with a brief (1 to 1000 characters, from the "Get a custom template" sheet in Settings → Graphics), in any Season status and on the Free tier; a second request answers `already_requested`. When the payment is confirmed, `payment_confirmed` (still the only writer) adds a Tournament-level `custom_template` entitlement (`season_id` null, one per Tournament) and one `app.custom_template` row, status `in_progress`, holding the brief. The Paid tier of every Season, `season_allows` and the 0056 lock are untouched; a finished Season can still not buy `paid_season`. The same eSewa and Khalti functions serve it; no redeploy is needed.

You see requests in the SQL Editor: `select tournament_id, brief, status, requested_at from app.custom_template where status = 'in_progress';`. Delivery (marking one `delivered` with its `template_key`) is Story 8.8. `check.sh` covers the request, replay, a wrong amount, `already_requested`, no client writes, the other-Tournament leak and the lock. Safe to run twice.

## Apply 0058_deliver_custom_template.sql (Story 8.8)

Apply after 0057 (test first, then live). It adds `app.deliver_custom_template(tournament_id, template_key)` (service role and `postgres` only, never a client), lets `app.tournament.template` be `custom`, and makes `set_template` accept `custom` only for a Tournament whose request is delivered (otherwise `template_unavailable`, for another Tournament too). Safe to run twice.

To deliver one: build the component and add it to the registry (see "Custom templates" in `app/README.md`), deploy the app, then in the SQL Editor:

```sql
select app.deliver_custom_template('<tournament id>', '<registry key>');  -- {"ok": true, ...}
```

It needs the Tournament's paid request (`not_entitled` otherwise) and a key of 1 to 40 characters from `a-z 0-9 _ -` (`key_invalid`). The Tournament's Settings → Graphics then shows "Custom" as a sixth template; the Organiser taps "Use this template". A key missing from the registry renders as Classic (with Classic's mark rules). `check.sh` covers: delivery without an entitlement, no client can deliver, `set_template custom` before and after delivery, and another Tournament refused.

## Apply 0059_scene_resets_with_on_air.sql (UX-4)

Apply after 0058, test first, then live. Paste the file into the SQL Editor as `postgres` and run it; running it again changes nothing. It adds one trigger on `app.live_state`: when the On-air Match changes ("Show on stream" on another Match), the manual scene ("Break", "Starting soon", "Score bug") is cleared, so the Overlay and the console's stream chip go back to Auto for the new Match. Putting the same Match on air again keeps its manual scene.

Check: in a console, pick "Break" in the stream menu, open another Match and tap "Show on stream"; the chip reads "On the stream · Auto". `check.sh` covers the same Match kept, a new Match reset, and the Overlay scene no longer the old one.

## Apply 0060_period_lengths_and_time_up.sql (CLOCK-1)

Apply after 0059, test first, then live. Paste the file into the SQL Editor as `postgres` and run it; running it again changes nothing. It adds `app.season.period_lengths` (one length per regular period, each 1 to 60 minutes; empty means every period uses `period_minutes`) and a time limit on the Match clock: when a period starts the clock stores `limit_ms` (that period's length, or `extra_time_minutes` in extra time) and `added: false`, and every stop (pause, next period, end match, correct the clock) keeps at most the limit. No server job runs: the app and the Overlay show `min(elapsed, limit)`, so a clock left running reads 20:00, "Time up", not 629:18.

- `set_match_settings` gains `period_lengths`; the old function with 17 arguments is dropped and re-created. The lengths must be as many as `periods`, else `period_lengths_invalid`. Picking a preset, or saving `period_minutes` alone, clears the list; a new `periods` drops a list of another size. With lengths, `period_minutes` is saved as the first length.
- `add_time(command_id, season_id, match_id, expected_version, at)`: for the phone scoring the Match, in a running-clock Format, a running period that has reached its limit; else `add_time_invalid`. The clock then counts from the limit again (shown `20:00 +0:45`) and is no longer capped.
- Matches started before 0060 have no `limit_ms` and keep counting as before. `console_match` rules gain `period_lengths` and `clock`; the Overlay's `match.clock` gains `limit_ms` and `added`; `undo_period` keeps the limit.

Check: in a test Season set 1st half 1 minute and 2nd half 2 minutes in Format, start a Match and wait: the console and the Overlay stop at 01:00 with "Time up" and "Start half-time" becomes the main button; with a running clock, "Add time" counts `01:00 +0:05`. `check.sh` covers lengths (wrong count, 0 and 61 refused), the limit per period including extra time, pause, set and end after the limit, `add_time` refusals (before the limit, stopped clock, non-holder, anon), pre-0060 clocks and the Overlay pass-through.

## Apply 0061_holder_named.sql (UX-5)

Apply after 0060, test first, then live. Paste the file into the SQL Editor as `postgres` and run it; running it again changes nothing. `app.holder_label` still returns a Scorer phone's label; when an Organiser holds scoring it now returns their name taken from their sign-in email ("arjun@example.com" reads "Arjun's phone"), so the console says "Scoring on Arjun's phone." instead of "an organiser's phone". Only other Organisers of the Tournament see the name; a Scorer phone still reads "an organiser's phone", so no email-derived name reaches Scorers. No app change is needed.

Check: open a Match scored by one Organiser as another Organiser; the banner names the first. `check.sh` covers the Scorer-phone label unchanged and an Organiser holder named for Organisers and not for a Scorer phone.

## Apply 0062_last_lineup.sql (LINEUP-1)

Apply after 0061, test first, then live. Paste the file into the SQL Editor as `postgres` and run it; running it again changes nothing. `app.console_match` keeps everything it returned and each Team object gains `last_lineup` (`starters`, `bench`, `kit_colour`, `match_label`): the Team's most recent confirmed line-up in another Match, else its previous Season's Team's (`returning_from`); `null` when there is none. `match_label` is that Match's round and the opponent's code, e.g. "QF · ISM". No new table, no personal fields, same callers and grants. The app's Pre-match shows "Use last line-up for {CODE}" with "From {match_label}" when it is there; deploy the app after applying (an older database simply shows no button).

Check: open a Pre-match for a Team that has played before; "Use last line-up for ..." fills the same starters, bench and kit. `check.sh` covers no line-up (null), the latest of two, the Match's own line-up never used, a returning Team falling back to the previous Season, and another Season's phone and anon getting nothing.

## Apply 0063_template_designs.sql (TB-1)

Apply after 0062, test first, then live. Paste the file into the SQL Editor as `postgres` and run it; running it again changes nothing. A custom Template can now be a stored design instead of a hand-written file: `app.template_design` (key, name 1 to 60 characters, `layout` jsonb, `background_path`, `version`), changed only by `app.save_template_design(command_id, key, name, layout, background_path, expected_version)` (version 0 creates; a stale version answers the conflict envelope; `layout_invalid`, `key_invalid`, `name_invalid`). Only **platform admins** may save: `app.platform_admin (user_id)` has no client access, and `app.is_platform_admin()` reads it. `app.template_designs()` lists every design for a platform admin and `[]` for anyone else. `app.template_design_for(tournament_id)` gives a member of a Tournament whose request is delivered `{layout, background_path}` of the design with its `template_key`, else null; the app renders it where no file in the registry has that key (a registered file still wins). The layout shape is in the file's header and in `app/src/domain/templateDesign.ts`.

Add yourself as a platform admin once per project (use the email you sign in with):

```sql
insert into app.platform_admin (user_id)
select id from auth.users where email = '<your sign-in email>'
on conflict do nothing;
```

The page that edits designs is TB-2; until then a design is saved by calling the command as a signed-in platform admin. `check.sh` covers the layout shape and ranges, admin create, update, conflict and invalid saves, a non-admin, an unverified account and anon refused, the designs list, and `template_design_for` for a member, a non-member, an undelivered request, an unknown key and another Tournament.

## Apply 0064_template_editor.sql (TB-2)

Apply after 0063, test first, then live. Paste the file into the SQL Editor as `postgres` and run it; running it again changes nothing. It adds `app.am_platform_admin()` (true for a signed-in platform admin; the app asks it so the hidden page `/admin/templates` shows "unavailable" to everyone else) and re-creates the storage helper `app.is_asset_member` so a platform admin may upload under `tournament-assets/platform/` (Template backgrounds, `platform/backgrounds/<uuid>.webp`). Tournament folders work exactly as before; an Organiser can't write under `platform/`. The bucket is public, so a background is public too: never upload anything private.

Check: as the admin, `select app.am_platform_admin();` returns `true`. Then open `/admin/templates` (type the address; nothing links to it), create a design, add a background and save. `check.sh` covers admin true, Organiser false, anon refused, the admin writing `platform/` and nobody else, and the Tournament folder rules unchanged.

## Apply 0065_deliver_template_design.sql (TB-3)

Apply after 0064, test first, then live. Paste the file into the SQL Editor as `postgres` and run it; running it again changes nothing. It adds `app.template_requests()` (a platform admin reads every custom Template request: Tournament name, brief, status, delivered key, dates, newest first; anyone else gets `[]`; no Organiser emails or names) and the command `app.deliver_template_design(command_id, tournament_id, key)` (platform admins only; `design_missing` when no saved design has that key; `not_entitled` when the Tournament has no paid request; delivering another key replaces the first and keeps the first delivered date; logged as "Custom template delivered"). Deploy the app after applying: `/admin/templates` then shows a "Requests" section where the founder picks a saved design and delivers it, with no SQL. The SQL-Editor `deliver_custom_template` of 0058 stays for hand-written files.

Check: as the admin, `select jsonb_array_length(app.template_requests());` runs. Then deliver a design to a test Tournament that bought a custom Template and open its Settings → Graphics: "Custom" is the sixth template. `check.sh` covers the admin list against `[]` for an Organiser and anon, deliver, re-deliver, `design_missing`, `not_entitled`, a non-admin, an unverified account and anon refused, and the Organiser reading the design and choosing Custom after delivery.

## Apply 0066_lineups_scene.sql (LINEUP-2)

Apply after 0065, test first, then live. Paste the file into the SQL Editor as `postgres` and run it; running it again changes nothing. It adds the manual stream scene `lineups` (`set_scene` accepts it) and re-creates `app.overlay_refresh` so that, while that scene is picked and both Teams of the On-air Match have confirmed line-ups, the public Overlay state carries `lineups`: per Team the code, name, kit colour, and starters and bench as shirt number and Player name only (never photos, dates of birth or Eligibility). Without both line-ups the scene falls back to the automatic one. It is never chosen automatically. Squad and Player-name changes now refresh the Overlay too. Deploy the app after applying: the stream menu gains "Line-ups" and the Overlay draws it.

Check: confirm both line-ups of the On-air Match, pick Line-ups in the stream menu, and the Overlay shows both Teams' starters and bench. `check.sh` covers the scene for the Organiser and the scoring phone, refusals for a non-member and anon, the exact Player fields, null under Auto, the fallback when a line-up is missing, a removed Player disappearing, and no `photo`, `dob` or `eligib` text in the state.

## Apply 0067_rotate_overlay_key.sql (OV-1)

Apply after 0066, test first, then live. Paste the file into the SQL Editor as `postgres` and run it; running it again changes nothing. It adds the command `app.rotate_overlay_key(command_id, tournament_id)`: an Organiser of the Tournament (never a Scorer phone or anon) replaces the Overlay key. The old link's topic is sent `{}` so a page on it goes blank, and the current state is sent on the new key. It is logged as "Overlay link replaced" and the key never appears in the Activity log. `overlay_link` and `overlay_by_key` are unchanged. Deploy the app after applying: Settings → Overlay gains "Make a new Overlay link" with a confirmation.

Check: in Settings → Overlay tap "Make a new Overlay link", confirm, and paste the new link into PRISM; the old link shows nothing. `check.sh` covers the new key, the old key unknown, the new key's state, a Scorer phone, a non-member and anon refused, the log without the key, and a replay.

## Apply 0068_scorer_packs.sql (SC-1)

Apply after 0067, test first, then live. Paste the file into the SQL Editor as `postgres` and run it; running it again changes nothing. A Scorer phone can now open the Post-match pack of every finished Match it scored ("scored" = it held scoring at any time: took it, was handed it, or took over). It adds `app.match_scorer (match_id, user_id, first_at)`, filled by a trigger on `app.match.scoring_device` and backfilled once from the current holders and `scoring_prev` (no client access), `app.scorer_pack(match_id)` (for a finished Match and a phone that held it and is still approved: the Tournament's name, logo, brand colours and Template, the Season's venue and tier, its Sponsors and the delivered design; null for anyone else, Organisers included; no emails, names, payments or Player photos) and `app.scored_matches(season_id)` (that phone's finished Matches, newest first; `[]` for anyone else). Deploy the app after applying: the Scorer page gains "Matches you scored", each with "Open the post-match pack for ...".

Check: on a Scorer phone that scored a Match, finish the Match: "Open the post-match pack" shows the Result and Goal Graphics (no photos) and "Share all Graphics" works; another Match's address under `/score/<match>/pack` says it is only on the phone that scored it. `check.sh` covers the holders recorded for take, hand-over and take-over, the backfill, the pack null for a phone that never held the Match, a pending, another Season's, an Organiser's, an unfinished Match and anon, the exact keys, no `email`, `photo` or `date_of_birth` text, the list, a revoked phone cut off, and the grants.

## Apply 0069_scorer_pack_live.sql (FT-1)

Apply after 0068, test first, then live. Paste the file into the SQL Editor as `postgres` and run it; running it again changes nothing. `app.scorer_pack` now also answers for a **live** Match the phone holds or held (before: finished only), with the same keys and no new data, so a Scorer phone's Event log can make a goal Graphic during the Match. Deploy the app after applying: the console's Event log gains "Share goal" on synced goals.

Check: on a Scorer phone scoring a live Match, record a goal, wait for it to sync, tap "Share goal": a goal Graphic with its caption opens, with no Player photo. `check.sh` covers the pack for a live Match's holder (same keys), null for a phone that never held it, for anon, and for a scheduled Match.

## Apply 0070_release_scoring.sql (FT-3)

Apply after 0069, test first, then live. Paste the file into the SQL Editor as `postgres` and run it; running it again changes nothing. It adds the command `app.release_scoring(command_id, season_id, match_id)`: the phone (or Organiser) that holds scoring of a Match that is still `scheduled` lets go of it, so the next phone to open the Match takes scoring without a hand-over. Anyone else gets `ok` and nothing changes; a live or finished Match answers `match_started` and stays with its holder. The Match's version and `scoring_prev` are not touched. Authorized like `take_scoring`. Deploy the app after applying: the console sends it when its holder leaves a Match that has not started.

Check: open a scheduled Match on one phone, go back, then open it on another phone: it takes scoring at once. `check.sh` covers the holder, a non-holder, a stranger and anon refused, the version unchanged, a live Match refused with `match_started`, another phone taking it after the release, and a replay.

## Apply 0071_withdrawals_walkovers.sql (FT-5)

Apply after 0070, test first, then live. Paste the file into the SQL Editor as `postgres` and run it; running it again changes nothing. It follows the usual tournament rules. A **walkover** (a forfeit or no-show) is a 3–0 win for the side that turned up, kept as three unknown-scorer goals so the score is still derived from goals; `app.match.walkover` marks it. **Withdrawing a Team** (`app.withdraw_team`, same signature) now also works after the Season has started (new Season action `withdraw_team`: setup, registration and started; `review_team`, approve and return, is still refused after the start) and, in the same transaction, deletes the Team's unplayed league and group Fixtures and gives every scheduled knockout Match with both sides known to the opponent as a walkover. The Team's results become null and void (`app.team.results_void`) when its group (or any League) is not complete: `standings_calc` and `season_top_scorers` leave it out. A Team withdrawn after its group is complete keeps its place and results. A group is now done when none of its Fixtures between members is unfinished. A tie whose other side is a position its done group no longer has (fewer Teams than qualifiers) is a walkover to the known side when the withdrawal happens; later ones are awarded by the Organiser once both sides are known. A goal added, changed or deleted on a walkover clears its flag (a correction). `award_walkover` refuses a withdrawn winner. A Team in a live Match answers `match_live`; a withdrawal that would change a side already frozen in a started knockout Match answers `downstream_started`. The answer says what happened: "Withdrawn. 2 Fixtures cancelled, 1 walkovers." New Organiser-only command `app.award_walkover(command_id, season_id, match_id, winner_team_id, expected_version)` (authorized as `type_result`: `match_live`, `match_finished`, `team_invalid`, `version_conflict`, `downstream_started`). `app.console_match` gains `walkover` on `match`. New helper `app.walkover_step` (no client grant).

Check: on a Season that has started, withdraw a Team that has played one Match: the table leaves it out and its opponent's win no longer counts. On a Match with both Teams known, "Award a walkover" finishes it 3–0. `check.sh` covers the fences (a non-member, a Scorer phone, anon), the live refusal, the deleted Fixtures, the knockout walkover and the table before and after, withdrawing again, the walkover refusals and happy path, the Winner label resolving, a withdrawal before the start, and a finished Season.

## Apply 0072_public_page.sql (FT-6a)

Apply after 0071, test first, then live. Paste the file into the SQL Editor as `postgres` and run it; running it again changes nothing. It adds the **public tournament page** for fans and a minor's **public-name consent**. `app.set_public_page(command_id, tournament_id, enabled)` (Organisers of the Tournament) turns the page on or off; the first time it is turned on the server makes a 12-character key, and `app.public_page_link(tournament_id)` gives an Organiser `{key, enabled}`. `app.public_page(key)` is readable by anyone with the link and returns null for a wrong key or a page that is off; otherwise one JSON of the Tournament's latest Season that is not in setup (Teams, Matches once Fixtures are published, group tables, top scorers, goals and cards). Names follow `app.public_name`: a Player who is 18 or over at the Season's start shows by name; a minor shows by name only with the name consent and its own guardian's name (`name_given_by`; it is cleared whenever the photo consent's guardian goes), else "#shirt CODE". No date of birth, photo, document, Staff or contact is in it. `app.photo_consent` gains `name_public` and `name_given_by`, written by `app.set_name_public(command_id, team_id, player_id, name_public, given_by, confirmed)` (the same fences as `edit_player`; `add_player` and `edit_player` are unchanged). The key is never written to the Activity log: turning the page on or off appears as "Public page turned on" or "off". Deploy the app after applying: it adds `/f/<key>`, the "Public page" row in Settings and the name-consent question on the Player form for a minor.

Check: in Settings, "Turn on the public page", "Copy the public link", open it in a private window (no sign-in): matches, table, scorers and Teams show; a minor without consent shows as "#10 ABC". Tick the name consent on the Player form with a guardian's name and the name shows. `check.sh` covers null for a wrong key and a page that is off, the fences (a non-member, anon, a client reading the table), the key shape and its absence from the Activity log, an adult by name, a minor hidden until consent and hidden again when consent or the guardian's name goes, no date of birth or guardian anywhere in the JSON, the walkover flag, unpublished Fixtures not shown, and turning off and on keeping the key.

## Apply 0073_public_live.sql (FT-6b)

Apply after 0072, test first, then live. Paste the file into the SQL Editor as `postgres` and run it; running it again changes nothing. It adds live Match tracking to the public page: while a page is on, a change to a Match, its events or a Player's consents rewrites the live state (score, shootout, period, clock anchor, goals and cards by minute, names gated as in 0072) and broadcasts it on the public Realtime channel `public:<key>`; nothing is stored or sent while the page is off. `app.public_live(key)` reads the same state (anon; null for a wrong key or a page that is off). It is free: no Paid gate, and the Overlay is untouched. Deploy the app after applying: `/f/<key>` then shows live Matches. Ops note: Realtime's Free tier allows 200 concurrent connections, so a busy final needs the Pro limit.

Check: with the page on and a Match live, open the public link on a phone: the live card shows the score and a running clock; record a goal on the console and the score and goal appear without reloading. `check.sh` covers the Match going live, a goal, consent given and withdrawn, a finished Match, the page off and anon fences.

## Apply 0074_overlay_private.sql (Overlay channel private)

Apply after 0073, test first, then live, **then deploy the app** (an Overlay page open on older code stops getting live changes until it reloads; reload it in OBS or PRISM). Paste the file into the SQL Editor as `postgres` and run it; running it again changes nothing. The Overlay's Realtime channel `overlay:<key>` becomes private and receive-only, as the public page's is (0073): anyone holding an Overlay link can still watch it, but no one can broadcast a fake state to the stream. `overlay_refresh` and `rotate_overlay_key` are unchanged apart from sending private.

Check: open the Overlay link, change the score on the console: the Overlay follows within a second, as before. `check.sh` covers the policy, that every Overlay send is private, and that anon cannot insert.

## Apply 0076_withdrawn_forfeits.sql (FT-9)

Apply after 0075, test first, then live. Paste the file into the SQL Editor as `postgres` and run it; running it again changes nothing. It replaces FT-5's void rule with the tournament's own: a **withdrawn Team stays in the table**, greyed out and last in its group, and each of its played league or group Matches is a **3–0 forfeit to the opponent** (`app.match.forfeit_to`; `hg`/`ag` stay as played, so the real score, goals, top scorers and cards are untouched). Two withdrawn Teams that played each other keep the real result. `withdraw_team` no longer voids results: it deletes the unplayed league and group Fixtures as before, sets `forfeit_to` on the finished ones, and still gives knockout ties with both sides known to the opponent as a walkover; a group position it held goes to the next Team (`match_resolve` skips withdrawn Teams). The answer says: "Withdrawn. 2 Fixtures cancelled, 1 results now 3–0 forfeits, 0 walkovers." `standings_calc` counts forfeits and sorts withdrawn Teams last; `season_top_scorers` keeps a withdrawn Team's scorers; `public_page` drops the void flags and adds `forfeit_to` and `withdrawn` on standings and scorers. Backfill: a Team left void by 0071 gets `forfeit_to` on its finished Matches and `results_void` false. Deploy the app after applying.

Check: withdraw a Team that has played a Match: its row stays in the table, greyed and marked "Withdrawn", its opponent has the 3–0 win, the Match card says "3–0 forfeit" and "Played 1–3", and the Team's sheet offers "Rearrange the remaining Matches". `check.sh` covers a mid-group withdrawal (the forfeit, unchanged goals and score, last place, scorers kept), a League, two withdrawn Teams, a position going to the next Team, the `downstream_started` rollback and the backfill.

## Apply 0077_registration_terms.sql (FT-10)

Apply after 0076, test first, then live, **then deploy the app**. Paste the file into the SQL Editor as `postgres` and run it; running it again changes nothing. A Team manager opening a Registration link now reads the Season's **rules** (the Rules field in Settings), ticks that they agree on the Team's behalf, types their full name and signs in a small box before "Send this Team for review". The signature is kept as a PNG in the new private bucket `registration-signatures` (`<tournament>/<team>/<uuid>.png`, 256 KiB, PNG only), with the signer's name, the time and a copy of the rules they signed in `app.terms_acceptance` (every signing is kept). `submit_team` refuses a Registration link's Team with `terms_unsigned` until its latest signing equals the current rules, so rules changed later need a new signature. An Organiser sending a Team from a paper sheet, and a Season with empty rules, need no signature. `registration_terms()` gives the grant's Team the rules text. The Organiser's Team page shows "Signed terms" with the signature and the rules signed. New Seasons' Rules step is pre-filled with a standard list that includes the 10,000 rupee, 2-year-ban clause for a Player who is not from the Team; existing Seasons with empty rules get it only when the Organiser opens that step. Write rules before sharing links.

Check: open a Registration link in a private tab, fill the Squad, tick the box, type a name, draw a signature and send; open the Team as the Organiser and see the signature. `check.sh` covers the happy path, `terms_unsigned`, re-signing after a rules change, `terms_missing`, another Team's grant, a grant-less user and anon being refused, and the rules snapshot coming from the server.

## Apply 0078_delete_team.sql (FT-11)

Apply after 0077 on **tsl-test** (live waits until the new app goes live). Paste the file into the SQL Editor as `postgres` and run it; running it again changes nothing. It adds `app.delete_team(command_id, team_id)`: an Organiser deletes a Team while the Season is in setup or registration, together with its Registration links and the grants made from them. Only an empty Team can go: a Player or Staff entry, a Draw slot, a Match, a later Season's returning Team or a signed acceptance refuses with `team_not_empty`, and nothing is deleted. A withdrawn empty Team can be deleted too. A resent delete gets its stored answer.

Check: add a Team (or email an invite), open it, tap "Delete team" and confirm; it leaves the Teams list and its code can be used again. `check.sh` covers the delete with its link and grant, the log rows, a repeat, a Team in use, a started Season, another Tournament, a withdrawn Team and anon.

## Apply 0079_positions_documents.sql (FT-11)

Apply after 0078 on **tsl-test**. Paste it into the SQL Editor as `postgres` and run it; running it again changes nothing. It adds `squad_entry.positions` (any of `GK`, `DF`, `MF`, `FW`, default none) and `app.set_positions(command_id, team_id, player_id, positions, confirmed)`, which stores them in that order without repeats and refuses anything else with `positions_invalid`. It also changes `app.submit_team`: a Team manager can't send the Team for review until every Player has a document with its type, number and scan (`documents_missing`); an Organiser entering a paper sheet needs the type and number but no scan.

Check: on a Registration link, add a player from the "Add a player" sheet with two positions and a document; the row shows "#7 Name · Goalkeeper, Forward". `check.sh` covers the positions, the refusals and both forms of the document rule.

## Apply 0080_team_applications.sql (FT-12)

Apply after 0079 on **tsl-test**, **before** opening a preview of this branch (the Teams tab reads the new column). Paste it into the SQL Editor as `postgres` and run it; running it again changes nothing. Older previews keep working. It adds the Season's open **sign-up link**: `app.apply_key` (one server-made key per Season, unreadable by clients), `app.set_apply_link(command_id, season_id, enabled)` and `app.apply_link(season)` for Organisers, `app.apply_info(key)` for the sign-up page (no session needed), and `app.apply_team(...)`, which lets any anonymous session behind the sign-in CAPTCHA add an **invited** Team with its own Registration link while registration is open and the deadline day has not ended. The Team's code is made from its name; the applicant's phone number is kept in `app.team.applied_contact` (logged by name only). Limits: 3 Teams per session and 40 self-registered Teams still waiting (`invited`) per Season. Approving, returning, withdrawing and deleting a Team are unchanged.

Check: on the Teams tab tap "Turn on the sign-up link", then "Share the sign-up link" and open it in a private tab; type a Team name and a phone number, tap "Register this Team", save the link and open the Team's form. Back on the Teams tab the Team shows "Registered itself" with the phone number. `check.sh` covers off by default, the key staying out of the log, the Team, its code and link, the phone number logged by name only, every refusal, both limits, the deadline, the link turned off and a started Season.

## Apply 0081_match_settings.sql (FT-13)

Apply after 0080 on **tsl-test**, **before** opening a preview of this branch (the Matches tab reads the new column). Paste it into the SQL Editor as `postgres` and run it; running it again changes nothing. Older previews keep working. It adds `app.match.settings` (null: the Season's settings; else only what differs) and `app.set_match_format(command_id, season_id, match_id, expected_version, settings, whole_round, confirmed)`: until kick-off an Organiser gives one Match, or every scheduled Match of its stage and round, its own periods and lengths, half-time minutes and, for a knockout, extra time or straight to penalties; null goes back to the Season's. After the start it needs `confirmed`, as `set_kick_off` does. Refusals: `match_missing`, `match_started`, `settings_invalid`, `version_conflict`. `app.match_rules(match)` lays a Match's settings over the Season's row; `clock_step`, `end_match`, `event_step`, `console_match` and `overlay_refresh` now read it, and nothing else in them changes.

Check: open a scheduled knockout Match, tap "Change this Match's settings", pick "Straight to penalties" and 15 minutes a half, and save; its card says "2 × 15 min · straight to penalties", its clock stops at 15:00, and level at full time the console asks for the shootout. `check.sh` covers the clock limit, both ways of deciding a level knockout, values equal to the Season's, the reset, a whole round with a live Match, every refusal, a later change to the Season, the Overlay's period count and who may change it.

## Apply 0082_delete_reset.sql (FT-16)

Apply after 0081 on **tsl-test**, **before** opening a preview of this branch. Paste it into the SQL Editor as `postgres` and run it; running it again changes nothing by itself. `app.delete_team` now deletes a Team with its Players, Staff, documents and Draw place (setup and registration only) and clears the Fixtures if the Team was in the Draw or in them. `app.reset_season(command_id, season_id, tournament_name)` deletes the current Season's Teams, Draw, Fixtures and results and takes a started Season back to registration; a finished Season refuses. **Both delete for good**: the only way back is a nightly backup.

Then redeploy the file job once, or deleted Teams' signatures stay in storage: `supabase functions deploy delete-scans --project-ref <project ref> --no-verify-jwt`.

Check, on a throwaway tournament: add a Team with a Player, open it, tap "Delete team"; it leaves the Teams list. Then Settings → "Reset tournament", type the name; the Teams tab is empty and registration is open. `check.sh` covers who may, Players shared with another Team or Season, the queued files, what a reset keeps and the started-to-registration guard.

## Apply 0083_team_logo_contact.sql (FT-17)

Apply after 0082 on **tsl-test**, **before** opening a preview of this branch. Paste it into the SQL Editor as `postgres` and run it; running it again changes nothing (after running 0080 or an earlier file again, run it again too). Older previews keep working, except that their Team managers can't send a Team for review any more, since they can't add a logo. It adds `team.logo_path`, `contact_phone` and `contact_email` (contacts are logged by name only and never public), the public bucket `team-logos` (1 MB a file, 20 files a Team), and `app.set_team_profile(command_id, team_id, logo_path, phone, email)`. `apply_team` takes a phone number, an email or both; `submit_team` refuses a Team manager without a logo (`logo_missing`) or a contact (`contact_missing`), never an Organiser; `public_page` gives each Team's `logo`; a returning Team brings its logo and contacts.

Then redeploy the file job once, or replaced logos stay in storage: `supabase functions deploy delete-scans --project-ref <project ref> --no-verify-jwt`.

Check: open a Team's Registration link on a phone, choose a logo and add an email; the bar at the top moves to "Next: Players", and the logo shows in the Teams tab. `check.sh` covers who may upload and edit, the older app's sign-up, each refusal, the log, the public page, returning Teams and which logos the job deletes.

## Apply 0084_deleted_team_logos.sql (FT-18)

Apply after 0083 on **tsl-test**, as `postgres` in the SQL Editor; safe to run again, and run it again if 0083 is ever run again. A deleted Team's logos are now removed on the next hourly `delete-scans` run, like its photos, documents and signatures, instead of waiting until they are a day old. The function itself needs no new deploy if it was redeployed for 0083.

## Apply 0085_matchday_team_updates.sql (late Teams)

Apply after 0084 on **tsl-test**, as `postgres` in the SQL Editor; safe to run again, and run it again if 0083 or an earlier file is ever run again. Older previews keep working. For a Team that brings its papers on the day: an Organiser may send a Team for review before its Players have documents (a Team manager still can't), and after the start may still change its logo and contacts (`set_team_profile`, new action `edit_profile`) and mark a document verified. A Registration link stays closed after the start, and the Team's name, code and kit colour stay fixed.

Check, on a throwaway tournament: add a Team with enough Players and no documents, tap "Send this Team for review", then approve it. After "Start tournament", open the Team, choose a logo, open a Player, add the document and tap "Mark verified". `check.sh` covers who may, a Registration link after the start and a finished Season.

## Apply 0086_document_number_only.sql (scans optional)

Apply after 0085 on **tsl-test**, as `postgres` in the SQL Editor, **before** the app change goes out: until then a Team manager can add a document number without a scan but sending the Team is refused (`documents_missing`). Safe to run again, and run it again if 0085 or an earlier file is ever run again. For now a Team manager may send a Team once every Player has a document type and number; the scan is optional for every type, and the Organiser checks the numbers by hand and marks them verified. To ask for scans again: run 0085 again and revert the app change.

## Apply 0087_overlay_designs.sql (Overlay designs, formations, goals on the stream)

Apply after 0086 on **tsl-test**, as `postgres` in the SQL Editor, **before** the app change goes out: until then choosing a design is refused (`layout_invalid`) and a formation is dropped without a word. Safe to run again, and run it again if 0081 or an earlier file is ever run again. Older apps keep working, and every stream keeps its present look until an Organiser chooses a design.

Check: Settings → Overlay → "Edit design and layout", choose a design and save; open the Overlay link in a browser. Confirm line-ups with a formation, show the "Line-ups" scene, then record a goal.

## Apply 0088_overlay_cards_subs.sql (cards and substitutions on the stream)

Apply after 0087 on **tsl-test**, as `postgres` in the SQL Editor; safe to run again, and run it again if 0087 or an earlier file is ever run again. Without it the app works as before and announces no cards or substitutions. They show in the four designs, not in Simple.

Check: with a design chosen and a Match on the stream, record a yellow card, then a substitution; each shows for 10 seconds. Delete one while it shows: it goes at once.

## Apply 0090_overlay_maidan_kuna.sql (Overlay designs maidan and kuna, photos in the line-ups)

Apply after 0089 on **tsl-test**, as `postgres` in the SQL Editor, **before** the app change goes out: until then choosing Maidan or Kuna is refused (`layout_invalid`). Safe to run again, and run it again if 0088 or an earlier file is ever run again. No stream changes until an Organiser chooses one of the two.

Their line-ups show the starters' photos. `player-photos` stays private: the new policy `player_photos_on_air` opens a photo to the Overlay page, which has no sign-in, only while that Player starts in a line-up that is on air in one of these designs and their Photo consent is recorded. Anyone could fetch it in that time, as anyone can see it on the stream. Withdrawing consent or changing the scene closes it at once (with 0091, which must follow: 0090 alone also lets anyone sign a link that lasts longer).

Check: choose Maidan, confirm line-ups with a formation and show the "Line-ups" scene. A Player with consent and a cut-out shows their photo, the others a numbered shirt.

## Apply 0091_photo_download_only.sql (Overlay photos: download only)

Apply after 0090 on **tsl-test**, as `postgres` in the SQL Editor, **before** the app change goes out. Safe to run again, and run it again whenever 0090 is run again. It narrows `player_photos_on_air` to the download the Overlay page makes: listing the photos and signing a link to one are refused.

Check: the 0090 check above still shows the photo. If every Player shows a shirt instead, Storage names the download differently (`storage.operation`).
