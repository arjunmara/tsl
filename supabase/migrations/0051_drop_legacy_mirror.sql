-- 0051_drop_legacy_mirror.sql: TSL streams from the new Overlay, so the one-way copy into public.live goes (Story 7.6, AR-38).
-- Apply ONLY after a full Match on test season 99 looked right on the new Overlay (score bug, break screen, ticker) and TSL's current
-- Season holds the complimentary entitlement; see README "Switch TSL to the new Overlay (0051)". Legacy tables and TSL pages are untouched.
-- Undoes 0036. The founder applies this in the Supabase SQL Editor as `postgres`: test first, then live. Safe to run twice.

drop trigger if exists legacy_mirror on app.live_state;
drop trigger if exists legacy_mirror on app.match;
drop trigger if exists legacy_mirror on app.match_lineup;
drop function if exists app.legacy_mirror_push();
drop table if exists app.legacy_mirror;
