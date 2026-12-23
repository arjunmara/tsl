-- 0050_overlay_layout.sql: the Overlay's Layout (Story 7.5, FR-40).
-- app.overlay_layout: one row per Tournament (tournament_id pk, layout jsonb, version, updated_at; id mirrors tournament_id for the Activity log).
--   Organisers of the Tournament read it (RLS); no client role writes it; every change is in the Activity log.
-- Layout shape (landscape 16:9 only): {"layers": {score_bug, ticker, popup, break, starting_soon}}, each {"x","y","w","visible"} in % of the stage
--   (x, y the top-left corner, 0 to 100; w 5 to 100; x + w at most 100; the height follows the Layer's fixed aspect ratio). No row, or layout null, is the default Layout.
-- app.save_layout(command_id, tournament_id, layout, expected_version): Organisers only, Paid only (not_paid), the exact shape and ranges (else
--   layout_invalid), a stale expected_version writes nothing and returns the conflict envelope (as 0008 edit_sponsor; no row is version 0).
--   layout = null resets to the default. Returns the new version.
-- app.overlay_refresh is as in 0049, plus state.layout from the table; a trigger on app.overlay_layout refreshes the state.
-- The founder applies this in the Supabase SQL Editor as `postgres`: test first, then live. Safe to run twice.

create table if not exists app.overlay_layout (
  tournament_id uuid primary key references app.tournament (id) on delete cascade,
  id uuid generated always as (tournament_id) stored,
  layout jsonb,
  version int not null default 1,
  updated_at timestamptz not null default now()
);
create or replace trigger log_change after insert or update or delete on app.overlay_layout
  for each row execute function app.log_change('tournament_id', '{}');
alter table app.overlay_layout enable row level security;
drop policy if exists member_read on app.overlay_layout;
create policy member_read on app.overlay_layout for select to authenticated using (app.is_member(tournament_id));
revoke all on app.overlay_layout from public, anon, authenticated;
grant select on app.overlay_layout to authenticated;

-- The exact Layout shape and ranges.
create or replace function app.layout_valid(l jsonb) returns boolean
language plpgsql immutable security definer set search_path = '' as $$
declare
  k text;
  v jsonb;
  n text;
begin
  if jsonb_typeof(l) is distinct from 'object' or (select array_agg(x order by x) from jsonb_object_keys(l) x) is distinct from array['layers'] then return false; end if;
  if jsonb_typeof(l -> 'layers') is distinct from 'object'
    or (select array_agg(x order by x) from jsonb_object_keys(l -> 'layers') x) is distinct from array['break', 'popup', 'score_bug', 'starting_soon', 'ticker'] then
    return false;
  end if;
  for k, v in select * from jsonb_each(l -> 'layers') loop
    if jsonb_typeof(v) is distinct from 'object' or (select array_agg(x order by x) from jsonb_object_keys(v) x) is distinct from array['visible', 'w', 'x', 'y'] then
      return false;
    end if;
    if jsonb_typeof(v -> 'visible') is distinct from 'boolean' then return false; end if;
    foreach n in array array['x', 'y', 'w'] loop
      if jsonb_typeof(v -> n) is distinct from 'number' then return false; end if;
      if (v ->> n)::numeric < (case when n = 'w' then 5 else 0 end) or (v ->> n)::numeric > 100 then return false; end if;
    end loop;
    if (v ->> 'x')::numeric + (v ->> 'w')::numeric > 100 then return false; end if;
  end loop;
  return true;
end $$;

create or replace function app.save_layout(command_id uuid, tournament_id uuid, layout jsonb, expected_version int)
returns jsonb language plpgsql security definer set search_path = '' as $$
#variable_conflict use_variable
declare
  actor uuid := auth.uid();
  denied text := app.authorize(actor, 'save_layout', jsonb_build_object('tournament_id', tournament_id));
  r jsonb;
  cur app.overlay_layout;
  sid uuid;
  gate text;
  l jsonb := case when jsonb_typeof(layout) = 'null' then null else layout end;
  who text;
  who_at timestamptz;
begin
  if denied is not null then
    return jsonb_build_object('ok', false, 'code', denied, 'message', 'Not allowed.');
  end if;
  r := app.claim_command(actor, command_id);
  if r is not null then return r; end if;
  perform set_config('app.actor', actor::text, true), set_config('app.command_id', command_id::text, true);

  -- Two first saves (no row to lock) wait for each other, so only one sees version 0.
  perform pg_advisory_xact_lock(hashtext(tournament_id::text));
  select s.id into sid from app.season s where s.tournament_id = tournament_id order by s.number desc limit 1;
  gate := case when sid is null then 'not_paid' else app.season_allows(sid, 'overlay') end;
  select * into cur from app.overlay_layout x where x.tournament_id = tournament_id for update;
  if gate is not null then
    r := jsonb_build_object('ok', false, 'code', 'not_paid', 'message', 'The Overlay is part of the Paid tier.');
  elsif l is not null and not app.layout_valid(l) then
    r := jsonb_build_object('ok', false, 'code', 'layout_invalid', 'message', 'That Layout is not valid.');
  elsif coalesce(cur.version, 0) is distinct from expected_version then
    select coalesce(split_part(u.email, '@', 1), ''), g.at into who, who_at
    from app.activity_log g left join auth.users u on u.id = g.actor
    where g.tournament_id = tournament_id and g.table_name = 'overlay_layout' order by g.id desc limit 1;
    r := jsonb_build_object('ok', false, 'code', 'version_conflict', 'message', 'Someone else changed this first.',
      'conflict', jsonb_build_object('current_version', coalesce(cur.version, 0), 'current', jsonb_build_object('layout', cur.layout),
        'changed_by', coalesce(who, ''), 'changed_at', coalesce(who_at, now())));
  else
    insert into app.overlay_layout as x (tournament_id, layout) values (tournament_id, l)
    on conflict on constraint overlay_layout_pkey do update set layout = excluded.layout, version = x.version + 1, updated_at = now();
    r := jsonb_build_object('ok', true, 'code', null, 'message', 'Layout saved.', 'version', coalesce(cur.version, 0) + 1);
  end if;
  perform app.finish_command(actor, command_id, r);
  return r;
end $$;

create or replace trigger overlay_refresh after insert or update or delete on app.overlay_layout for each row execute function app.overlay_after();


create or replace function app.overlay_refresh(p_tournament_id uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare
  o app.overlay_state;
  ls app.live_state;
  sid uuid;
  m app.match;
  r record;
  hc app.team;
  ac app.team;
  c jsonb;
  per int;
  sc record;
  st jsonb := '{}';
  mt jsonb;
  nf jsonb;
  ru record;
  pe app.match_event;
  pp jsonb := null;
  sp jsonb;
  sps jsonb;
  ads jsonb;
  scene text;
  first0 boolean := false;
begin
  select * into o from app.overlay_state x where x.tournament_id = p_tournament_id for update;
  if not found then return; end if;
  select * into ls from app.live_state x where x.tournament_id = p_tournament_id;
  select x.season_id into sid from app.match x where x.id = ls.on_air_match_id;
  if sid is null then
    select x.id into sid from app.season x where x.tournament_id = p_tournament_id order by x.number desc limit 1;
  end if;
  if sid is not null and app.season_allows(sid, 'overlay') is null then
    select * into m from app.match x where x.id = ls.on_air_match_id and x.season_id = sid;
    c := coalesce(m.clock, '{"running": false, "anchor_at": null, "elapsed_ms": 0, "period": 0, "interval": false}');
    per := coalesce((c ->> 'period')::int, 0);
    select x.home_team_id as h, x.away_team_id as a into r from app.match_resolve(sid) x where x.match_id = m.id;
    if m.id is not null and r.h is not null and r.a is not null then
      select * into hc from app.team t where t.id = r.h;
      select * into ac from app.team t where t.id = r.a;
      select * into sc from app.match_score(m.id);
      select x.periods, x.foul_warning, x.timeouts_per_period, x.power_play_minutes into ru from app.season x where x.id = sid;
      if ru.power_play_minutes is not null then
        select * into pe from app.match_event e
        where e.match_id = m.id and e.kind = 'card' and e.card = 'red' and e.deleted_at is null and e.team_id in (hc.id, ac.id)
        order by e.period desc, e.entered_at desc limit 1;
        if pe.clock_ms is not null and not exists (select 1 from app.match_event g
            where g.match_id = m.id and g.kind = 'goal' and g.deleted_at is null and g.team_id = case when pe.team_id = hc.id then ac.id else hc.id end
              and (g.period > pe.period or (g.period = pe.period and (g.clock_ms is null or g.clock_ms >= pe.clock_ms)))) then
          pp := jsonb_build_object('short', case when pe.team_id = hc.id then 'home' else 'away' end, 'period', pe.period,
            'start_ms', pe.clock_ms, 'end_ms', pe.clock_ms + ru.power_play_minutes * 60000);
        end if;
      end if;
      mt := jsonb_build_object(
        'id', m.id,
        'status', m.status,
        'periods', ru.periods,
        'rules', jsonb_build_object('foul_warning', ru.foul_warning, 'timeouts_per_period', ru.timeouts_per_period, 'power_play_minutes', ru.power_play_minutes),
        'home', jsonb_build_object('code', hc.code, 'kit', coalesce(
          (select l.kit_colour from app.match_lineup l where l.match_id = m.id and l.team_id = hc.id), hc.kit_colour)),
        'away', jsonb_build_object('code', ac.code, 'kit', coalesce(
          (select l.kit_colour from app.match_lineup l where l.match_id = m.id and l.team_id = ac.id), ac.kit_colour)),
        'score', jsonb_build_object('home', sc.hg, 'away', sc.ag),
        'clock', jsonb_build_object('running', coalesce((c ->> 'running')::boolean, false), 'anchor_at', c -> 'anchor_at',
          'elapsed_ms', coalesce((c ->> 'elapsed_ms')::int, 0), 'period', per,
          'interval', coalesce((c ->> 'interval')::boolean, false)),
        'period', per,
        'fouls', jsonb_build_object(
          'home', (select count(*) from app.match_event e where e.match_id = m.id and e.kind = 'foul' and e.deleted_at is null and e.period = per and e.team_id = hc.id),
          'away', (select count(*) from app.match_event e where e.match_id = m.id and e.kind = 'foul' and e.deleted_at is null and e.period = per and e.team_id = ac.id)),
        'timeouts', jsonb_build_object(
          'home', (select count(*) from app.match_event e where e.match_id = m.id and e.kind = 'timeout' and e.deleted_at is null and e.period = per and e.team_id = hc.id),
          'away', (select count(*) from app.match_event e where e.match_id = m.id and e.kind = 'timeout' and e.deleted_at is null and e.period = per and e.team_id = ac.id)));
    end if;
    -- The next unplayed Match of the Season: Team codes, or the label ("A1") while a side is unknown.
    -- An On-air Match that has not kicked off is the one to announce.
    first0 := mt is not null and per = 0;
    select jsonb_build_object('home', coalesce(th.code, x.home_src), 'away', coalesce(ta.code, x.away_src),
      'home_name', coalesce(th.name, x.home_src), 'away_name', coalesce(ta.name, x.away_src), 'kickoff_at', mm.kick_off) into nf
    from app.match mm join app.match_resolve(sid) x on x.match_id = mm.id
    left join app.team th on th.id = x.home_team_id left join app.team ta on ta.id = x.away_team_id
    where mm.season_id = sid and case when first0 then mm.id = m.id else mm.status = 'scheduled' end
    order by mm.kick_off nulls last, mm.ord limit 1;
    -- The Sponsors' ad images in Sponsor order (at most 30 Sponsors, 5 each).
    select coalesce(jsonb_agg(a.p order by a.sort, a.created_at, a.id, a.n), '[]'::jsonb) into ads
    from (select s.sort, s.created_at, s.id, u.p, u.n
      from (select * from app.sponsor y where y.season_id = sid order by y.sort, y.created_at, y.id limit 30) s
      cross join lateral unnest(s.ad_paths) with ordinality u(p, n)) a;
    -- The scene: the Match's clock decides; a manual choice holds only while the period and interval are those it was set in.
    scene := case when mt is null then case when nf is not null then 'starting_soon' else 'none' end
      when per = 0 then 'starting_soon'
      when coalesce((c ->> 'interval')::boolean, false) or m.status = 'finished' then 'break'
      else 'score_bug' end;
    if ls.scene_override is not null and ls.scene_stamp is not distinct from app.scene_key(m.id) then
      scene := ls.scene_override;
    end if;
    -- The Season's Sponsors in order (the ticker), and the Sponsor pop-up while popup_until is set; the Overlay hides it once server time passes `until`.
    select coalesce(jsonb_agg(jsonb_build_object('caption', y.caption, 'logo_path', y.logo_path) order by y.sort, y.created_at, y.id), '[]'::jsonb) into sps
    from (select * from app.sponsor z where z.season_id = sid order by z.sort, z.created_at, z.id limit 30) y;
    select jsonb_build_object('caption', s.caption, 'logo_path', s.logo_path, 'ad_path', s.ad_paths[1], 'until', ls.popup_until) into sp
    from app.sponsor s where s.id = ls.popup_sponsor_id and ls.popup_until is not null and s.season_id = sid;
    st := jsonb_build_object(
      'match', mt,
      'power_play', pp,
      'scene', scene,
      'ads', ads,
      'next_fixture', nf,
      'layout', (select y.layout from app.overlay_layout y where y.tournament_id = p_tournament_id),
      'branding', (select jsonb_build_object('primary', t.brand_primary, 'secondary', t.brand_secondary, 'logo_path', t.logo_path, 'template', t.template)
        from app.tournament t where t.id = p_tournament_id),
      'sponsors', sps,
      'sponsor', sp);
  end if;
  if st is distinct from o.state then
    update app.overlay_state x set state = st, updated_at = now() where x.tournament_id = p_tournament_id;
    begin
      perform realtime.send(st, 'state', 'overlay:' || o.key, false);
    exception when others then
      null;
    end;
  end if;
end $$;


revoke all on function app.overlay_refresh(uuid), app.layout_valid(jsonb), app.save_layout(uuid, uuid, jsonb, int) from public, anon, authenticated;
grant execute on function app.save_layout(uuid, uuid, jsonb, int) to authenticated;

-- Existing rows take the new shape at once.
select app.overlay_refresh(t.id) from app.tournament t;
