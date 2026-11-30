-- Apply after restore-storage.sql. This migration does not change the bucket or any object.
begin;

-- Existing member, update and delete restrictions remain in force.
alter policy storage_restore_read on storage.objects using (
 bucket_id <> 'love-photos' or ((select public.is_love_member()) and
  (nullif(storage.operation(),'') is null or storage.allow_any_operation(array['object.upload']) or
   (name not like '_thumb/%' and storage.allow_any_operation(array[
   'object.get_authenticated','object.get_authenticated_info','object.head_authenticated_info'
  ]))) and (
  exists (select 1 from public.daily_checkins d where nullif(d.photo_path,'') is not null
          and (d.photo_path = name or '_thumb/v1/' || d.photo_path || '.webp' = name))
  or exists (select 1 from public.spot_checkins s where nullif(s.photo_path,'') is not null
             and (s.photo_path = name or '_thumb/v1/' || s.photo_path || '.webp' = name))
 ))
);

-- A member can add an immutable derivative only for their own attached upload.
-- The same owner is already allowed to choose the bytes of that original.
alter policy storage_restore_insert on storage.objects with check (
 bucket_id <> 'love-photos' or ((select public.is_love_member()) and owner_id = (select auth.uid())::text and (
  name ~ ('^private/' || (select auth.uid())::text || '/[0-9a-f-]{36}/[0-9a-f-]{36}[.](jpg|png|webp)$')
  or exists (select 1 from public.daily_checkins d
             where d.author_id = (select auth.uid())
             and d.photo_path ~ ('^private/' || d.author_id::text || '/' || d.id::text || '/[0-9a-f-]{36}[.](jpg|png|webp)$')
             and name = '_thumb/v1/' || d.photo_path || '.webp')
 ))
);

create index if not exists daily_photo_path_v4_idx on public.daily_checkins(photo_path) where nullif(photo_path,'') is not null;
create index if not exists spot_photo_path_v4_idx on public.spot_checkins(photo_path) where nullif(photo_path,'') is not null;

-- SECURITY INVOKER keeps both business and Storage RLS active. No path comes from the caller.
create or replace function public.love_photo_metadata_v4(daily_ids uuid[], spot_ids uuid[])
returns table(kind text, record_id uuid, photo_path text, photo_url text, author_id uuid,
              original jsonb, thumbnail jsonb)
language sql stable security invoker set search_path='' as $$
 with allowed as (
  select public.is_love_member() and coalesce(cardinality(daily_ids),0) + coalesce(cardinality(spot_ids),0) between 1 and 20 as ok
 ), records as (
  select 'daily'::text kind, d.id, d.photo_path, d.photo_url, d.author_id
  from public.daily_checkins d where (select ok from allowed) and d.id = any(daily_ids)
  union all
  select 'spot', s.id, s.photo_path, s.photo_url, null::uuid
  from public.spot_checkins s where (select ok from allowed) and s.id = any(spot_ids)
 )
 select r.kind,r.id,r.photo_path,r.photo_url,r.author_id,
  case when o.name is not null then jsonb_build_object('type',o.metadata->>'mimetype','size',o.metadata->'size','tag',o.metadata->>'eTag') end,
  case when t.name is not null then jsonb_build_object('type',t.metadata->>'mimetype','size',t.metadata->'size','tag',t.metadata->>'eTag') end
 from records r
 left join storage.objects o on o.bucket_id='love-photos' and o.name=nullif(r.photo_path,'') and o.archived_at is null and o.is_delete_marker is not true
 left join storage.objects t on t.bucket_id='love-photos' and t.name='_thumb/v1/' || nullif(r.photo_path,'') || '.webp' and t.archived_at is null and t.is_delete_marker is not true;
$$;
revoke all on function public.love_photo_metadata_v4(uuid[],uuid[]) from public,anon,authenticated;
grant execute on function public.love_photo_metadata_v4(uuid[],uuid[]) to authenticated;
notify pgrst,'reload schema';
commit;
