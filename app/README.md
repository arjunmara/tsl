# TSL app

The multi-organiser PWA. Unlike the rest of the repo it has a build step (Vite) and deploys to Cloudflare Pages.

## Run and build

Node 22 (`.node-version`).

```sh
cd app
npm ci
npm run dev        # local dev server
npm run typecheck
npm run lint       # includes the layer rule
npm run build      # tsc -b && vite build -> dist/
npm run preview    # serve dist/
```

The database comes only from `VITE_SUPABASE_URL` and `VITE_SUPABASE_PUBLISHABLE_KEY` in the build environment; `src/domain/env.ts` is the only reader. Without them a local or CI build still works and the page shows "No database configured". On Cloudflare Pages (`CF_PAGES=1`) a missing variable fails the build. Never commit a `.env` file or a key.

## Design tokens

Tokens live in `src/ui/tokens.css`; sample at `/tokens.html`. `npm run check:a11y` (after build, needs Google Chrome) checks contrast, colour literals, themes, 200% text and reduced motion.

Components in `src/ui`: `PrimaryButton`, `SecondaryButton`, `DestructiveButton` (always via a Confirm sheet), `Field` with `focusFirstInvalid`, `StatusPill`, `ConfirmSheet`; sample at `/components.html`, checked by `npm run check:ui`.

## Writing labels

Every button and link is a verb plus its object and makes sense on its own: "Create new tournament", not "New tournament"; "Email me a reset code", not "Send code"; "Try the link again", not "Try again". No "Submit", "OK", "Continue" or "Done". Exceptions: wizard "Next"/"Back" and Confirm-sheet "Cancel". Messages come from `src/domain/messages.ts` and follow EXPERIENCE.md Voice and Tone. When you touch a screen, check its labels against this and fix any that fail.

## Layers

`src/ui` (tokens, components) imports nothing below it. `src/features/<area>` may import `ui` and `domain`. Only `src/domain` and `src/outbox` import Supabase. `eslint.config.js` enforces this with `no-restricted-imports`.

## Decisions

Installed by the first story that uses them, not before.

- Routing: react-router 8.5.1. The maintained default for React; data routers cover the few screens we need.
- Styling: plain CSS with custom-property tokens and Vite CSS Modules. No runtime or extra dependency; Vite supports both natively.
- Tests: Vitest 5.1.0. Shares the Vite config and transforms, so no second toolchain.
- Graphic capture: modern-screenshot 4.7.0. Actively maintained; html-to-image has had no release since Apr 2025.
- Hosting: Cloudflare Pages. Per-branch preview URLs with separate Preview and Production variables built in.
- Service worker: `registerType: 'prompt'`, so a new version waits until a later story activates it with an empty outbox (AD-25).

## Cloudflare Pages setup (founder)

1. Cloudflare dashboard > Workers & Pages > Create > Pages > Connect to Git > `arjunmara/tsl`.
2. Production branch `main`. Framework preset: None. Root directory `app`. Build command `npm run build`. Output directory `dist`.
3. Settings > Variables and Secrets:
   - Production: `VITE_SUPABASE_URL` and `VITE_SUPABASE_PUBLISHABLE_KEY` of the live (existing TSL) project.
   - Preview: the same two names with the `tsl-test` project's values.
4. Node version comes from `app/.node-version` (22); set `NODE_VERSION=22` in both environments if the build picks another.
5. Check: a branch push gives a preview URL showing the test project ref; `main` shows the live ref.

## Auth (Story 1.5)

Supabase Auth, email + password. Screens in `src/features/auth`; only `src/domain/auth.ts` talks to Supabase, and every failure text comes from `src/domain/messages.ts`. Email links go to `/auth/callback` (base from `VITE_APP_URL`, else the page's origin); the code (OTP) and the link work equally for verifying and for password recovery. `npm run check:auth` (needs Google Chrome) builds the app with a fake Supabase URL into `node_modules/.auth-dist` and runs every case against mocked Supabase and Turnstile.

Email goes through Supabase's built-in sender for now: free, rate-limited, for testing only. **Before real Organisers sign up**, switch to Resend or Postmark in Supabase > Authentication > SMTP Settings (no code change).

Founder setup, in each Supabase project (test, then live):

1. Cloudflare dashboard > Turnstile > Add widget: hostnames `tsl-eby.pages.dev` (covers previews) and the live domain, mode Managed. Copy the site key and the secret key.
2. Supabase > Authentication > Attack Protection > Enable CAPTCHA protection > Cloudflare Turnstile, paste the secret key. This also guards sign-in, resend and password reset, so the app sends a Turnstile token on those too (the widget there shows only when Cloudflare wants an interaction, and turns visible if the hidden check fails).
3. Authentication > Sign In / Providers > Email: Confirm email on; Email OTP length 6. Password minimum length 8 with no extra character requirements (the app's only rule is "at least 8 characters").
4. Authentication > Email Templates:
   - Confirm signup: show the code `{{ .Token }}` and the link `{{ .SiteURL }}/auth/callback?token_hash={{ .TokenHash }}&type=signup`.
   - Reset password: show `{{ .Token }}` and `{{ .SiteURL }}/auth/callback?token_hash={{ .TokenHash }}&type=recovery`.
   - Magic Link (Story 1.14b; **tsl-test only for now**): the invite page and Sign in → "Email me a sign-in code" send it to existing, verified accounts, and the app asks for the code. Subject `Your Tamghas Super League sign-in code`, body:
     ```html
     <h2>Your sign-in code</h2>
     <p>Enter this code in the app: <strong>{{ .Token }}</strong></p>
     <p>Or tap this link on the phone you're signing in on: <a href="{{ .SiteURL }}/auth/callback?token_hash={{ .TokenHash }}&type=email">Sign in</a></p>
     <p>If you didn't ask for this, ignore this email.</p>
     ```
     New or unconfirmed emails get the Confirm signup email instead (it already shows the code), so an invitee with no account needs nothing else.
5. Authentication > URL Configuration: Site URL = the live app URL (test project: the preview URL you use). Redirect URLs: the live URL, `https://*.tsl-eby.pages.dev/**`, `http://localhost:5173/**`.
6. Cloudflare Pages > Settings > Variables and Secrets: `VITE_TURNSTILE_SITE_KEY` in both Production and Preview (a Cloudflare build fails without it). Optional `VITE_APP_URL` fixes the base for email links.

Local builds without `VITE_TURNSTILE_SITE_KEY` skip the widget; sign-up then only works against a project with CAPTCHA off.

The theme override (account menu: Device / Light / Dark) is stored per device in `localStorage` key `theme` and applied before first paint by the inline script in `index.html`.

## Outbox (Story 1.7)

Every change goes through `send(name, args, { scope })` from `src/domain/commands.ts`; features never call `runCommand` or import `src/outbox`. `send` stores the command on the device (Dexie/IndexedDB) before any network call, replays in order with the same `command_id` on every attempt, and resolves with the server's answer or `{ ok: false, code: 'queued' }` when it couldn't reach the server (treat that as accepted: it sends later).

- Give a scope: the Tournament or Season id the change belongs to, or `'global'`. A refused change stops later changes in its scope only.
- Add a `commandLabels` entry in `src/features/save-status/labels.ts` for every new command, in plain words ("Create tournament ‘Gulmi Cup’"); the Save status lists waiting changes with it.
- Network failures, `unknown` (5xx), `in_progress` and `not_signed_in` retry (2 s doubling to 60 s, and at once on reconnect, any auth change and app start); any other code (4xx is `request_failed`) marks the change `failed`, and `version_conflict` marks it `conflict`. Either stops its scope until the user chooses in the hand-back sheet. Nothing is dropped without the user: a screen that shows a refusal itself (like the create form) calls `forgetRefused(commandId)`.
- Hand-back sheet (`src/features/save-status/HandBack.tsx`, opened by "Review this change" / "Review refused changes" beside the Save status; tapping the status itself lists the changes, refused first): one refused change at a time, oldest first. A conflict shows "Your change" / "Their version" for the fields that differ (add words for new fields to `fieldLabels` in `labels.ts`) with "Keep their version" (logged discard) or "Send my version" (same command, `expected_version` set). Any other refusal offers "Try sending again" or "Discard this change" (confirmed, logged). A resend always gets a new command id in the same queue place, since the server stores the refusal under the old one. Discards are the `discard_command` command, each queued in its own scope `discard:<discarded command id>`. A `version_conflict` without a valid `conflict` payload is treated as a plain refusal (`request_failed`).
- Only the signed-in user's entries replay and count for the Save status, the leave warning and the update gate. `send` with nobody signed in returns `not_signed_in` and stores nothing.
- A new service worker activates only once this user has nothing pending and the page is hidden (or right at app start); closing the tab with changes waiting asks first.
- `npm run check:outbox` (needs Google Chrome) runs every case against a mocked server.
- The server-corrected `enteredAt` takes its offset from `app.server_now()` at app start, on reconnect and when the page is shown again (round-trip midpoint; answers slower than 5 s or older than the last applied one are ignored). Replay's first pass waits up to 3 s for the first answer; until one arrives the offset is 0 and the device clock is used.

### Versioned edits

`send(name, args, { scope, versionOf: rowId })` queues an edit of a versioned row without `expected_version`. The outbox keeps a base version per row on the device (Dexie table `versions`): set from a read (`noteVersion`, only when nothing of this user's for that row is pending) and from every ok answer that carries `version` (commands return the row's new version). Replay fills `expected_version` from the base as it is at that moment, so a refused-and-discarded edit, a lost answer or another device's change never shifts later edits. "Send my version" sets the base to the conflict's `current_version`, so the edits queued behind it follow.

### Conflict envelope (for edit commands)

An edit of a versioned row takes `expected_version int` and, when the row's `version` differs, returns without writing:

```json
{ "ok": false, "code": "version_conflict", "message": "…",
  "conflict": { "current_version": 4, "current": { "name": "Gulmi Cup", "…": "…" }, "changed_by": "Sita", "changed_at": "2026-11-10T04:15:00Z" } }
```

`current` uses the command's argument names as keys, so the sheet can compare it with what was sent; `changed_by` is a display name. `runCommand` passes `conflict` through unchanged.

## Setup wizard (Story 1.8)

`src/features/setup/Setup.tsx`: "Create new tournament" opens `/new`, which makes the Tournament and Season ids once (kept in `history.state` and `sessionStorage`, so a reload or retry creates the same Tournament). Leaving the name field the first time sends `create_tournament` and moves to `/t/:id/setup/1`; later edits send `set_tournament_branding` with only the changed field, queued with `versionOf: <tournament id>` and no `expected_version` (see Versioned edits). Colours or a logo picked before the name wait and follow the create. Next sends `set_setup_step`.

- A logo is resized in the browser to fit 512×512, encoded WebP, and queued with the command: `send(..., { upload })` stores the blob in the outbox, and replay uploads it (upsert) to the `tournament-assets` bucket before running the command. That bucket is public: no personal data in it.
- The sample Graphic uses only the brand colours and navy/white text from the tokens; when neither reaches 4.5:1 on the main colour, the panel behind the text is darkened (`src/features/setup/brand.ts`).
- My tournaments shows a Resume card for each Tournament whose latest Season is in setup with `setup_step < 7`, read from the server.
- Steps 2–7 load the Tournament and go back to step 1 when it is missing or the step is past the furthest finished one + 1; an id that isn't a UUID shows "This tournament isn't available." Back and Next replace the history entry.
- `npm run check:setup` (needs Google Chrome) runs every case against a mocked server; `npm run check:sponsors` does the same for step 7.

Steps 2 and 3 (Story 1.9, `src/features/setup/RulesDates.tsx`) edit the Season with `set_season_rules` and `set_season_dates`, queued with `versionOf: <season id>`; each field sends only itself when left, Next sends every field, then `set_setup_step`. Each step re-reads the Tournament and lays pending changes over it; offline it uses the last read. A Season created offline gets base version 1 (`noteNewSeason`), so its edits replay without a conflict. Step 2 needs the photo-consent statement before Next; step 3 needs all three dates, with the deadline on or before the start and the end on or after it.

Step 4 (Story 1.10, `src/features/setup/Format.tsx`) reads the Format presets from `app.format_preset` (`formatPresets()` keeps the last answer in localStorage so the step opens offline) and edits the Season's Match settings with `set_match_settings`, `versionOf: <season id>`. Picking a preset sends only its key (the server copies the row; the client lays the same row over pending entries); numbers send themselves when left, choices when changed. Switching preset when the settings differ from the current preset's row opens a Confirm sheet first. "Limited" substitutions are sent only with a valid maximum. Fouls, timeouts and power play show only for presets with `futsal_rules`.

Steps 5 and 6 (Story 1.11, `src/features/setup/LineupStructure.tsx`) edit the Season with `set_lineup_rules` and `set_structure`, `versionOf: <season id>`, each field sending only itself when left (Next sends the numbers too). Step 5's Starters and Maximum bench show the Format preset's defaults (`app.format_preset.starters`, `max_bench`) until the Season has its own; Staff roles are a fixed list (keys and words in `STAFF_ROLES`, checked by `app.season`). Step 6 asks the groups only for groups then knockout (qualifiers per group 1 to Teams per group − 1), and points and tie-breaks only when there is a table; tie-breaks reorder with Move up / Move down, Remove and Add back buttons (focus stays on the item, a polite live region says where it went), each sending the whole order. Tie-break and every other setup edit is refused with `season_started` once the Season starts (Sponsors excepted: they stay editable until the Season finishes). The shared rule check `app.lineup_violations(season_id, squad)` returns the reasons in words for registration and line-up commands to call; it has no client grant. Step 7 (Story 1.13, `src/features/setup/Sponsors.tsx`) lists the Season's Sponsors (`seasonSponsors()`, an empty list when there are none) with Edit, Move up / Move down and Delete (a Confirm sheet naming the Sponsor, opening on Cancel). "Add a Sponsor" and Edit open the editor in place of the list: caption (one line, 1–120 characters), logo (required, fits 512×512) and up to 5 ad images (fit 1280×1280), all WebP under 1 MiB. A new Sponsor is sent with "Add this Sponsor": `add_sponsor` carrying the logo upload, then one `edit_sponsor` per ad image, since an outbox entry carries one upload; an existing Sponsor saves each change at once (`versionOf: <sponsor id>`). The order is `reorder_sponsors` with the whole list. Pending Sponsor commands and their queued pictures are laid over the read, so the list is right offline. "Skip for now" (no Sponsors) or "Finish setup" sends `set_setup_step(7)` and opens the Tournament home on Teams (`state.tab`); the Resume card then no longer shows, also while that step is still queued.

## Tournament home and Settings (Story 1.12)

`src/features/home`: `/t/:id` is the Tournament home. The App bar has "Back to My tournaments", the 32px round logo, the name, the Season line ("Season 1 · Setup ▾", a disclosure that lists only the current Season until new Seasons exist) and "Open settings"; the Save status renders inside it (App.tsx hides the page-wide one on `/t/:id` and `/t/:id/settings`). The Tab bar is Matches / Teams / Graphics (`role="tab"`, arrow keys, Home/End); the last tab is kept per Tournament in `localStorage` `tsl-tab:<id>`. Tabs are empty states until their epics; Matches offers "Continue setup" while setup is unfinished.

`/t/:id/settings` lists the setup sections; each (`/t/:id/settings/:section`, `SECTIONS` in `Setup.tsx`) renders the wizard step itself inside `SettingsMode` (`Frame.tsx`): heading "Settings · <step>", only "Back to settings", no step redirect, no `set_setup_step`, Enter never submits. So every setup answer is edited by the same fields, commands and validation as in the wizard; a new step only needs a `SECTIONS` entry. Back in a step goes through `useLeave`. Settings → Sponsors is step 7 in the same frame. `npm run check:home` (needs Google Chrome) runs the cases against a mocked server.

## Co-organisers (Story 1.14)

Settings → "Manage co-organisers" (`/t/:id/settings/co-organisers`, `src/features/home/CoOrganisers.tsx`) lists the Organisers (`organisers` read helper, with their emails), the invites waiting (`app.organiser_invite`, readable only by that Tournament's Organisers) and an invite form. "Send invite" sends `invite_organiser`; its answer carries the token, and the page shows `inviteUrl(token)` (`<appUrl()>/invite/<token>`) as selectable text with "Share invite link" (Web Share API, else copied to the clipboard). There is no invite email yet: the Organiser sends the link themselves. Each waiting invite has "Share invite link" and "Cancel invite" (Confirm sheet); each Organiser "Remove organiser", and you "Leave this tournament" (Confirm sheets; the last Organiser gets `last_organiser`). Refusals show beside the form or the lists and are dropped from the queue (`forgetRefused`).

`/invite/:token` (`src/features/auth/Invite.tsx`) is outside the signed-in routes. Signed out, it reads `invite_preview` (migration 0010; the invited email and Tournament name while pending, else only why the link is dead) and offers "Email me a code": a code sent to exactly the invited email (`emailSignInCode`, Supabase email OTP with `shouldCreateUser: true` and the Turnstile token), then the code field and "Accept this invite", which signs in (`verifySignInCode`, which also verifies the email) and accepts in one step; no password. "Sign in with a password" stays as the other way in. Unverified, it goes to "Check your email". Either way the token is kept in `localStorage` `tsl-invite`, and My tournaments (where sign-in, sign-up and verify all land) sends the person back to it; a verified visit drops it. "Accept this invite" sends `accept_invite` (scope `invite`) and opens the Tournament home. Any refusal (different email, used, cancelled, expired, unknown) is shown in words; a different email also offers "Sign out and use the invited email", which signs out and stays on the invite. A removed Organiser's queued changes come back `not_authorized` and wait in the hand-back sheet. `npm run check:organisers` (needs Google Chrome) runs every case against a mocked server.

## Teams and Registration links (Story 2.1)

The Teams tab (`src/features/home/Teams.tsx`) lists the Season's Teams (`seasonTeams`, kept on the device for offline; pending `add_team` / `reissue_registration_link` / `revoke_registration_link` laid over by `overlayTeams`) with a kit dot (`ui/KitDot`), name, Team code, status pill and "Share link". It asks to finish setup first while the photo-consent statement or a date is missing. "Add this Team" sends `add_team` with a code suggested from the name (`suggestCode` in `src/domain/teamCode.ts`; editable, checked against the list before sending) and, while the Season is in setup, `open_registration` once. The Teams tab is one "Add a Team" form at the top (Team name, Team code, "Team manager's email (optional)"), then "N Teams · M approved" and the rows (name on its own line; code and status pill under it; "Share link" beside), then a closed "Other ways to add Teams" fold holding "Add returning Teams" and the CSV import. The form needs a name, an email, or both (`team_name_or_email`). With only an email the Team is named after it (≤80 characters) with a code from its local part; with an email the button reads "Add team and email invite", and after `add_team`, `emailInvite()` (`src/domain/teams.ts`) asks the Edge Function `supabase/functions/invite-team` to email the Registration link from the Organiser's Gmail through a Google Apps Script web app (`supabase/functions/invite-team/apps-script.gs`, which needs a shared secret). The function checks the token hashes to a live link the caller can read (RLS: that Tournament's Organisers only), writes a fixed plain-text email, and points the link at the calling page's origin only when it is `APP_URL`'s host or a subdomain of it (branch previews), else at `APP_URL`; the token is never stored. When it can't send (not set up, offline, the script refused), "Email the invite from my mail app" (a mailto link with the link and deadline) appears instead. The manager sets the real name and code in the Registration form. Only approved Teams are public, so the email-as-name never shows on the public page unless the Organiser approves the Team without renaming it. A Team added by mistake (a typo, a wrong email) is removed with "Delete team" on its page (Review section, Confirm sheet): only while the Season is in setup or registration and the Team is Invited or withdrawn, through `delete_team` (migration 0078), which refuses a Team with Players, Staff or a Draw place (`team_not_empty`); the page then goes back to the Teams tab. `npm run check:review` covers it. `deno test supabase/functions/invite-team` checks the link origin rule and the script call with `fetch` mocked.

**Founder setup for invite emails (tsl-test):** free, no card, no domain; Gmail allows about 100 recipients a day.
1. Signed in as the Gmail the invites should come from, open script.google.com > New project and paste `supabase/functions/invite-team/apps-script.gs`.
2. Project Settings > Script properties > Add: `SECRET` = a long random text (e.g. from `openssl rand -hex 32`).
3. Deploy > New deployment > type Web app: Execute as **Me**, Who has access **Anyone** > Deploy, allow the Gmail permission, and copy the Web app URL (ends in `/exec`).
4. `supabase secrets set --project-ref yebipcahvgvkywhoeeue MAIL_SCRIPT_URL=<that URL> MAIL_SCRIPT_SECRET=<the same SECRET> APP_URL=<the app's URL>` (`APP_URL` may already be set for payments).
5. `supabase functions deploy invite-team --project-ref yebipcahvgvkywhoeeue --no-verify-jwt` (the function reads the caller's session itself).
Until then the button falls back to the mail-app link. Editing the script later needs Deploy > Manage deployments > edit > New version, or the URL keeps running the old code.

A Registration link is `<appUrl()>/register#<token>` (`registrationUrl`): 256 random bits as base64url, made on the Organiser's phone by `newLink()`; only its SHA-256 hex is sent and stored. The token stays only in this phone's `localStorage` (`tsl-link:<link id>` = token), so "Share link" (Web Share, else link and message copied) works only on the phone that made the link; elsewhere it opens the Team page (`/t/:id/teams/:teamId`, `TeamPage.tsx`), which offers "Make a new link" (a reissue). The Team page shows the link as selectable text with "Share link", "Reissue link" and "Revoke link" (Confirm sheets). Redeeming a link is the Registration link page below. `npm run check:teams` (needs Google Chrome) runs every case against a mocked server, plus unit asserts of `suggestCode` and the token.

**Sign-up link (FT-12, migration 0080).** "Let Teams register themselves" on the Teams tab (`ApplyLinkCard.tsx`) turns on one open link per Season, `<appUrl()>/register?apply=<key>` (`applyUrl`), to share or print as a QR code; turning it on opens registration, as adding the first Team does. On that page (`features/register/Apply.tsx`, Nepali included) a manager types the Team's name and a phone number; the anonymous session and its CAPTCHA start only at "Register this Team". `apply_team` adds an invited Team with a Registration link whose token is made on the applicant's phone (`newApplication`; only the hash is sent, and a retry after a lost answer resends the same command), kept in `localStorage` (`tsl-applied:<key>`) and offered to copy or share before "Open my Team's form". From there everything is the invited Team's flow, and the Organiser approves as before; the Teams tab marks such a Team "Registered itself · <phone>". A lost link is replaced with "Make a new link" on the Team page.

## Registration link (Story 2.2)

`/register#<token>` (`src/features/register/Register.tsx`) is sealed: no App bar, tabs, Settings or link to any other route. On that path the Supabase client keeps its session under its own storage key `tsl-register-auth` (`onRegistrationLink` in `src/domain/supabase.ts`), so a Team manager's session never mixes with an Organiser's on the same phone; the outbox already sends each entry only as the user who queued it. Without a session the page runs Turnstile and signs in anonymously (`signInAnonymously`), then sends the token to `redeem_registration_link` on every open (the server hashes it; `link_dead` for an unknown, revoked or replaced link). The grant lets that anonymous user read only its Team (RLS) and `registration_form()` (Tournament name, Season number and status, deadline), and run `edit_team` on it; revoking or reissuing the link ends it at once. Team name, Team code and kit colour save on leaving each field (`send('edit_team', …, { scope: teamId, versionOf: teamId })`). The last form read is kept on the device with its link's hash, so the page opens offline. After the deadline day (Asia/Kathmandu, server-corrected clock) or once the Season has started, the form is read-only with no Save status. The server does not refuse late edits yet: deadline enforcement with the outbox's `entered_at` grace is Story 2.9. `npm run check:register` (needs Google Chrome) runs every case against mocked Supabase and Turnstile, including an Organiser session in the same browser.

Players and Staff (Story 2.3, `src/features/register/Squad.tsx`): below the Team card, "Players · n" lists each Player as a summary line (name, shirt number, consent's name) that opens its card; each field saves on leaving it (`edit_player`, `versionOf: <player id>`), and "Remove from the Squad" asks in a Confirm sheet. "Add player" takes the name, shirt number (1–99, unique in the Team), date of birth (shown in BS and AD) and Photo consent with the Season's statement; consent needs a name: "Parent or guardian's name" for a minor (under 18 today, Asia/Kathmandu, `isMinor`), else "Name of the person giving consent". "Add this Player" sends one `add_player`. "Add staff" offers only the roles the Line-up rules allow (`registration_rules`). "Send this Team for review" sends `submit_team`; the Team then shows Submitted. Line-up rule refusals come back as `lineup_violation` with the server's reasons, shown beside the form, or in the hand-back sheet when the change was queued (the outbox keeps that message). The form read also reads the Squad and Staff (RLS) and lays pending Squad commands over them (`overlaySquad`); the kept offline copy includes them, so personal data of this Team sits in this phone's storage until the link stops working. Once closed, Players and Staff show as text with the consent's name and no date of birth. `npm run check:squad` (needs Google Chrome) runs every case against mocked Supabase and Turnstile.

Adding a Player (FT-11, `AddPlayer` in `Squad.tsx`): "Add a player" opens one sheet with the name, shirt number, date of birth, "Positions" (Goalkeeper, Defender, Midfielder, Forward; several allowed), the document (type, number and a photo; the photo is optional only in an Organiser's paper entry) and consent. "Add this Player" sends `add_player`, then `set_positions` and `add_eligibility` (scan uploaded first); the sheet stays open and empty for the next Player until "Finish adding players". Once the Season has started the same form sits in the page, since each add opens its own Confirm sheet. Each row reads "#7 Ram Thapa · Goalkeeper, Defender" with the document and consent below it; the Player's card changes positions through `set_positions`. `submit_team` refuses a Team whose Players lack documents (`documents_missing`, migration 0079).

Eligibility proof (Story 2.4, `EligibilityProof` in `src/features/register/Squad.tsx`): inside each Player card, "Document type" (EMIS number, Birth certificate, Citizenship, Passport), "Document number" and "Upload the document scan" (camera or gallery). The first detail sends `add_eligibility` (client record id); later ones `edit_eligibility` (`versionOf: <record id>`), one at a time per card. The scan is resized on the phone (`resizeImage` in `src/domain/image.ts`, longest side 1600px, WebP, at most 1 MiB) and queued as the command's upload to the private `eligibility-scans` bucket at `<tournament>/<team>/<player>/<uuid>.webp`, **without upsert** (`Upload.upsert: false`): a Team manager may add a scan but never read one, so a retry that finds the file (409) counts as uploaded. After upload the card shows only the file name ("Uploaded · only the organiser sees it"), never the picture or its path. A refused upload says "Document didn't upload. Try again." in that Player's card (or, for a queued one, in the hand-back sheet). The read is `registration_eligibility()` (no scan path). Once closed, only the document type shows, and the kept copy drops numbers and file names. `npm run check:eligibility` (needs Google Chrome) runs every case against mocked Supabase, Storage and Turnstile.

Photos (Story 2.5, `PhotoSection` in `src/features/register/Squad.tsx`, `src/domain/cutout.ts`): each Player and Staff card has "Add photo" / "Change photo" (camera or gallery, any format the browser decodes). The picture is scaled to 1024px and shown with "Removing background…" (polite) while MediaPipe selfie_segmenter (`@mediapipe/tasks-vision` 1.2.2, CPU) cuts the person out on the phone; the library loads only then, from a lazy chunk, with its wasm (copied from the package into `public/mediapipe/` by `prebuild`, not committed) and model (`public/mediapipe/selfie_segmenter.tflite`) self-hosted and cached by the service worker on first use. The transparent WebP is uploaded without upsert to the private `player-photos` bucket, then `set_photo` (versioned on the person). Failure (or no clear person) says "Couldn't remove the background." (assertive) with "Try removing the background again" and "Keep the photo with its background" (`is_cutout = false`); a refused upload says "Photo didn't upload. Try again." in that card only. A stored photo downloads as PNG. Graphics read photos only from `app.player_photo_public`. `npm run check:photos` (needs Google Chrome) stubs the segmenter with `window.tslSegment`, runs every case against mocked Supabase, and fails on any AGPL package (incl. `@imgly/background-removal`) or MediaPipe in the main chunk.

Paper sheets (Story 2.6, `src/features/home/TeamPage.tsx`): an open Team (`/t/:id/teams/:teamId`) shows inside the Tournament home with its App bar and tabs (Teams selected): the Registration link card, then the Team manager's own form sections (`TeamEditor` / `ClosedTeam` from `Register.tsx`, `Squad`) read through the Organiser's membership by `teamForm` in `src/domain/registration.ts` and saved through the same commands, which `app.authorize` allows for the Tournament's Organisers. Editable while the Season is in setup or registration; then text. Not kept on the device: opening a Team needs the signal, but changes made offline queue as usual. Above 1024px the Team list sits beside the open Team. `npm run check:paper` (needs Google Chrome) runs every case against mocked Supabase.

Verifying Eligibility (Story 2.7, `ScanViewer` in `src/features/register/Squad.tsx`): only in an Organiser's read (`teamForm` sets `organiser`; the Registration link form never shows it). "View document" signs a five-minute URL (`signScan` in `src/domain/registration.ts`) and shows the scan inside the Player card at 144px with its file name and alt "[document type] for [Player], uploaded [date]"; tapping it shows full resolution in a scrolling box in the card, where two fingers zoom it (`ZoomBox`), then the document number and "Mark verified" (`verify_eligibility`, `versionOf: <record id>`). A paper record without a scan shows "Mark verified" under its number. Verified: "Verified. Scan deleted; EMIS number kept." in saved green with a "Verified" pill; Storage stops serving the scan at once and the hourly job (`supabase/functions/delete-scans`) deletes it. `npm run check:verify` (needs Google Chrome) runs every case against mocked Supabase and Storage.

Reviewing a Team (Story 2.8, `Review` in `src/features/home/TeamPage.tsx`): while the Season is in setup or registration the open Team has a Review card. "Approve team" (Submitted only) sends `approve_team`; the server re-checks the Line-up rules and a refusal shows its reasons in words. "Return with note" (Submitted or Approved) asks for a note (1–500 characters) and "Send note and return team" sends `return_team`. "Withdraw team" (any status) asks in a Confirm sheet naming the Team, then `withdraw_team`. All three carry only `team_id`, scope the Tournament, and `overlayTeams` lays pending ones over the list (`reviewStatus`). Status pills: Invited, Submitted, Approved (gold), Returned, Withdrawn. What a status locks (server, `app.authorize`): Approved is read-only for the Team manager (the Organiser may still edit or return it); Withdrawn is read-only for everyone; Submitted stays editable. The Registration link form shows a returned Team's note at the top, and an approved or withdrawn Team as text. The Draw (Epic 3) reads `app.draw_team`: approved Teams only. `npm run check:review` (needs Google Chrome) runs every case against mocked Supabase.

Registration deadline (Story 2.9): a link is open through the deadline day in Asia/Kathmandu, or the Team's reopen date if later (`lastOpenDay`, `closesAt`, `registrationClosed` in `src/domain/registration.ts`). The Registration form re-reads the server-corrected clock every 15 s (not while a field has focus), shows "Closes in N minutes" in its polite banner from 30 minutes before, then turns read-only by itself; a reopened link shows the reason and the new closing date. The server decides the same in `app.season_allows(season, action, team)`, counting a change by its outbox `entered_at`, which `runCommand` sends as the header `x-entered-at`, within `app.grace_window()`; a late change returns `registration_closed`. After the deadline the Organiser's Team page has a "Registration deadline" card: "Reopen link" asks for a reason and a new closing date and sends `reopen_registration_link`. `npm run check:deadline` (needs Google Chrome) runs every case against mocked Supabase, moving the clock through the mocked `server_now`.

CSV import (`src/features/home/TeamImport.tsx`, `src/domain/teamCsv.ts`): while the Season is in setup or registration, "Import teams from a CSV file" on the Teams tab reads a file on the phone and shows what it would add and change before anything is sent. Columns, header row required, any order, case-insensitive: `team_name`, `team_code`, `kit_colour` (`#rrggbb` or blank), `player_name`, `shirt_number`, `date_of_birth` (YYYY-MM-DD); one row per Player, and a Team's name and kit come from its first row. UTF-8 (BOM allowed), comma separator, `"` quotes with `""` escapes, CRLF or LF; "Download the CSV template" gives the header row. A Team matches by `team_code` and a Player by name within that Team; anything else is new, and Teams and Players not in the file are left alone. Every problem is listed by row (the header is row 1) and blocks the import. It sends `add_team`, `edit_team` (kit colour), `add_player` (no consent) and `edit_player` (shirt number, date of birth) in file order through the outbox, all in the Tournament's scope, so sending works offline and shows in the Save status (choosing the file needs a signal, to compare it with the Season's Teams and Squads); in a Season still in setup the first new Team also sends `open_registration`, as "Add this Team" does, and a withdrawn Team or an unclosed quote is a row error; a Player whose personal data was erased never gets a date of birth back; uploading the same file again says "Nothing to change." A shirt swap between two existing Players can be refused by the server (`shirt_taken`) while the first edit lands; it stops there and the file can be chosen again. `npm run check:team-import` (needs Google Chrome) runs every case against a mocked server; `scripts/fixtures/teams-sample.csv` is dummy data (8 Teams, 80 Players).

**Founder setup (tsl-test now, live later):** Supabase > Authentication > Sign In / Providers > **Allow anonymous sign-ins**: on, then Save. CAPTCHA protection (Auth step 2) already covers anonymous sign-ins, so the Turnstile widget guards them. Anonymous users never get an email or a password and can only redeem a Registration link. Optional clean-up later: anonymous users with no grant can be deleted from Authentication > Users (filter "Anonymous").

## Confirm before changes after start (Story 3.6)

Once the Season has started, an Organiser's Squad changes (`Squad.tsx`: the `run` wrapper is the one choke point), Fixture swaps (buttons and drag, `Fixtures.tsx`) and kick-off moves (`MatchDetail.tsx`) open a Confirm sheet first: the question, before → after and "This is logged.". Confirm sends the command with `send(..., { confirmed: true })`; the outbox stores `confirmed` on the entry and adds it to the args of every attempt, so an offline change replays with no second sheet. Cancel sends nothing and the field shows its saved value. Removals use the Destructive sheet (focus on Cancel). Before start nothing asks. The description (Settings, step 2) saves on leaving the field with no sheet; the rules and photo-consent statement lock. `npm run check:confirm` (needs Google Chrome) runs the cases against a mocked server.

## Dates and money

Every date the app shows goes through `src/domain/format.ts`: `formatDate('2026-10-31')` gives "Saturday · Kartik 14, 2083 BS (31 Oct 2026)". Dates are stored as AD (`date`, or `timestamptz` shown as its day in Asia/Kathmandu with `inZone`). BS comes only from the month-length table there (2040–2090 BS, so dates of birth show BS too; Season date inputs stay within 2080–2090 BS); add a year's row when the calendar committee publishes it, and dates past the table show in AD only. Date inputs use `BS_RANGE` as min/max. `npm run check:dates` checks the first and last day of every month of 2082–2084 BS.

Money is stored and passed as integer paisa plus an ISO 4217 currency code (`Money` in `format.ts`), never a float.

## Client errors

`src/domain/report.ts` sends uncaught errors, unhandled rejections and the error boundary's errors (App.tsx: "Something went wrong on this screen." + "Reload this page") straight to `app.report_client_error`, at most 5 per page load (a bare cross-origin `Script error.` is ignored). The route has UUID segments replaced by `:id` and no query or hash; the route, error name and message have emails, UUIDs, phone numbers (8+ digits, grouped or with +) and runs of 6+ digits replaced by `[removed]`; the first stack frame is sent as file:line only. The boundary wraps the routes only (the Save status stays) and resets on navigation. They appear in Supabase > Logs > Postgres as a `client_error` JSON line. `/__crash` (dev, or any build with `?crashtest`) throws on purpose to check this.

## Make the release gate block merges

GitHub > `arjunmara/tsl` > Settings > Rules > Rulesets (or Branches > Branch protection) > target `main` > Require status checks to pass > add `gate` (from `.github/workflows/release-gate.yml`). Also require a pull request before merging.

## Result Graphic (Story 5.1)

`src/features/graphics`: a finished Match page (`MatchDetail.tsx`) shows a Result Graphic card. `Classic.tsx` is the Classic Template at a fixed 1080×1350 and serves the thumbnail (scaled with CSS) and the PNG (`modern-screenshot`, `scale: 1`, after `document.fonts.ready`, rendered twice for iOS Safari). `domain/graphics.ts` builds its data and the caption (also the thumbnail's alt text) from `readConsole`, the Tournament and the Season's Sponsors. "Share this Graphic" opens the share sheet with the PNG and caption where files can be shared; otherwise, and for "Download this Graphic", the PNG `{home code}-v-{away code}.png` is saved and the caption copied (shown as text if the clipboard is blocked). Nothing is uploaded or stored. The "Made with" name is `VITE_PLATFORM_NAME` (per environment, default "Tamghas Super League"); no Tournament can change it. The Season's venue (migration 0037, `set_season_venue`) is set in Settings → Dates and stays editable after the Season starts. `npm run check:graphic` (needs Google Chrome) runs every case against a mocked server; `GRAPHIC_SAVE=<file>` also saves the full Graphic's PNG for a look.

## Templates (Story 5.7)

`tournament.template` (migration 0039, `set_template`, default `classic`) is read with `tournamentSetup` and carried in every Graphic's data (`ResultData`, `PlayerData.base`, `Brand`/`ListData`); no Graphic stores it, so a change shows the next time any Graphic or past pack opens. `features/graphics/templates.tsx` picks Classic, `Split.tsx`, `Minimal.tsx`, `Gradient.tsx` or `Spotlight.tsx` for a Result; `Player.tsx` and `List.tsx` change palette and header by `data.template`. Settings → Graphics (`TemplatePicker.tsx`, "Choose a graphics template") shows scaled real components in a scroll-snap row with arrow keys, a name list and a kind switch; "Use this template" sends `set_template` at once. Gradient and Spotlight (Story 5.8, migration 0040) widen the check and `set_template`; Gradient's root carries its lightest stop as `data-worst-fill` (`gradientOf`, which the contrast audit reads), and Spotlight's Player Graphic puts the cut-out (from `cutOutUrls` only) in a field above a solid panel, with no photo box when there is none. `npm run check:graphic` covers every kind in all five Templates.

## Custom templates (Story 8.8)

A delivered custom Template is a sixth choice, "Custom", in Settings → Graphics for that Tournament only. The server stores `template = 'custom'` and the key in `app.custom_template`; `tournamentSetup` reads both and carries the Template as `custom:<key>`. To deliver one:

1. Add a component in `src/features/graphics/custom/` (a `forwardRef` taking `{ data: ResultData }`, 1080x1350, the same fixed system elements as the standard Templates: BS and AD date, Team codes and kit dots, `ui/brand` contrast, cut-out rules; copy `Sample.tsx`). It never renders a "Made with" mark.
2. Add one line to the registry in `custom/index.ts`: `mykey: MyTemplate`.
3. Deploy the app, then run `select app.deliver_custom_template('<tournament id>', 'mykey');` in the SQL Editor (see `supabase/migrations/README.md`).

A key that is not in the registry renders from the Tournament's stored design when it has one (TB-1, migration 0063: `Designed` in `custom/Designed.tsx`, drawn from `app.template_design`'s layout, read once as `template_design_for` and carried as `design` on `ResultData` and `Brand`), else as Classic, with Classic's mark rules. A design changes layout and background only: fonts, Team colours and the contrast rules stay the system's, and over a background image every block sits on a solid panel so text keeps 4.5:1. The registry wins over a design with the same key. The layout type, its default and its client check are in `src/domain/templateDesign.ts`; the server checks the same shape. `Player.tsx` and `List.tsx` keep the Classic palette for a custom Template but print no mark. `sample` is for the checks and as a starting point.

## Payments (Story 8.3)

`start_payment` (migration 0054) records a pending `app.payment` with the amount from `app.price`; the Edge Function `supabase/functions/pay-esewa` signs the eSewa ePay v2 form (`/start`) and, when the payer returns to `/pay/return`, asks the provider (eSewa status API, or Khalti lookup) and calls `app.payment_confirmed` or `app.payment_failed` (`/confirm`). `payment_confirmed` is callable by the service role only and is the only writer of payment entitlements. `startPayment()` in `src/domain/plans.ts` is the app's entry point. No secret is in `app/`, the repo or Cloudflare; `env.ts` reads only the Supabase URL.

Founder setup (tsl-test first, live later):

1. Live only: move Supabase to the Pro plan before setting live merchant credentials.
2. Apply `supabase/migrations/0054_payments.sql` in the SQL Editor.
3. `supabase secrets set ESEWA_PRODUCT_CODE=... ESEWA_SECRET_KEY=... ESEWA_ENV=test APP_URL=https://<the app URL>` (`ESEWA_ENV=live` for the real merchant; the sandbox merchant details are on eSewa's developer site).
4. `supabase functions deploy pay-esewa --no-verify-jwt`.
5. Sandbox round on test season 99: start a payment from the app, pay with eSewa's sandbox account, check the return page, the Season's tier and the Activity log ("Payment"); delete the test rows afterwards.

See supabase/migrations/README.md for the Khalti adapter (Story 8.5). `deno test supabase/functions/pay-esewa` checks signing and the status mapping with `fetch` mocked.

## Public tournament page (FT-6a)

`/f/<key>` (`src/features/public/PublicPage.tsx`) is the fans' page: no sign-in, its own lazy chunk, left out of the idle prefetch like `/register` and the Overlay. It reads `app.public_page(key)` once (`src/domain/publicPage.ts`, last read kept on the device for offline) and shows Matches, Table, Scorers and Teams; English only for now. An Organiser turns it on in Settings → Public page (`src/features/home/PublicPageCard.tsx`) and copies the link. The database decides every name (a minor without consent is "#shirt CODE"); the page never works one out. `npm run check:public` (needs Google Chrome) runs it against a mocked server.
