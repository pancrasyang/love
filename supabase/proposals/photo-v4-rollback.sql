begin;
drop function if exists public.love_photo_metadata_v4(uuid[],uuid[]);
alter policy storage_restore_read on storage.objects using (
 bucket_id <> 'love-photos' or (public.is_love_member() and (
  exists (select 1 from public.daily_checkins d where d.photo_path=name)
  or exists (select 1 from public.spot_checkins s where s.photo_path=name)
 ))
);
alter policy storage_restore_insert on storage.objects with check (
 bucket_id <> 'love-photos' or (public.is_love_member() and owner_id=auth.uid()::text
 and name ~ ('^private/' || auth.uid()::text || '/[0-9a-f-]{36}/[0-9a-f-]{36}[.](jpg|png|webp)$'))
);
drop index if exists public.daily_photo_path_v4_idx;
drop index if exists public.spot_photo_path_v4_idx;
notify pgrst,'reload schema';
commit;
