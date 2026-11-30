-- Apply after the V4 application and its server-only Storage key are verified.
begin;

-- Normal member JWTs still participate in record/metadata RLS and photo uploads.
-- Only the server's Storage credential can read file bodies over HTTP.
alter policy storage_restore_read on storage.objects using (
 bucket_id <> 'love-photos' or ((select public.is_love_member()) and
  (nullif(storage.operation(),'') is null or storage.allow_any_operation(array['object.upload'])) and (
  exists (select 1 from public.daily_checkins d where nullif(d.photo_path,'') is not null
          and (d.photo_path = name or '_thumb/v1/' || d.photo_path || '.webp' = name))
  or exists (select 1 from public.spot_checkins s where nullif(s.photo_path,'') is not null
             and (s.photo_path = name or '_thumb/v1/' || s.photo_path || '.webp' = name))
 ))
);

commit;
