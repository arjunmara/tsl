-- 0061_holder_named.sql (UX-5): the console says whose phone scores. app.holder_label returns the Scorer-phone label as before; for a phone
-- with no label held by an Organiser it returns the name from their sign-in email ("arjun.marasini10@x.com" gives "Arjun Marasini's phone"; dots, digits and the like become spaces), but only to
-- another Organiser of that Tournament (a Scorer phone keeps reading null, so no email-derived name leaves the organisers); else null.
-- Same signature and grants as 0035 (internal, called by scoring_state and takeover_requests). Safe to run twice.
create or replace function app.holder_label(p_season_id uuid, p_actor uuid) returns text
language sql stable security definer set search_path = '' as $$
  select coalesce(
    (select d.label from app.scorer_device d where d.user_id = p_actor and d.season_id = p_season_id order by (d.status = 'approved') desc, d.created_at desc limit 1),
    (select initcap(nullif(btrim(regexp_replace(split_part(u.email, '@', 1), '[._0-9+-]+', ' ', 'g')), '')) || '''s phone'
       from app.organiser_membership m join app.season s on s.tournament_id = m.tournament_id
       join auth.users u on u.id = m.user_id
      where s.id = p_season_id and m.user_id = p_actor and u.email like '_%@%' and app.is_member(m.tournament_id)))
$$;
