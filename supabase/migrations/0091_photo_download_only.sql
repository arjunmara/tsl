-- 0091_photo_download_only.sql: the Overlay's photo policy (0090) allows the download itself and nothing else.
-- In 0090 anyone could also list the photos on air and sign a link to one, and a signed link keeps working after the scene is changed or Photo consent is withdrawn.
-- Storage names each request in the setting storage.operation (what storage.operation() reads); a download is storage.object.get_authenticated, older servers without "storage.".
-- The founder applies this in the Supabase SQL Editor as `postgres`, after 0090 and before the app change goes out. Safe to run twice; run it again after 0090.

drop policy if exists player_photos_on_air on storage.objects;
create policy player_photos_on_air on storage.objects for select to anon, authenticated
  using (bucket_id = 'player-photos'
    and current_setting('storage.operation', true) in ('storage.object.get_authenticated', 'object.get_authenticated')
    and app.photo_on_air(name));
