-- After v51.sql. Keep V5.0's aggregate callable for rollback.
begin;
create function public.love_storage_usage_v51()
returns table(daily_original bigint, daily_thumbnail bigint, travel_original bigint,
 travel_thumbnail bigint, pending_bytes bigint, backup_bytes bigint, other_bytes bigint, bucket_bytes bigint)
language sql stable security invoker set search_path='' as $$
 with retained as (
  select case when o.metadata->>'size' ~ '^[0-9]{1,15}$' then (o.metadata->>'size')::bigint else 0 end as bytes,
    exists(select from public.daily_uploads u where u.path=o.name) as pending
  from storage.objects o
  where o.bucket_id='love-photos' and o.archived_at is null and o.is_delete_marker is not true
    and (starts_with(o.name,'private/') or starts_with(o.name,'_thumb/v1/private/'))
    and not exists(select from public.daily_checkins d where d.photo_path=o.name
       or ('_thumb/v1/'||d.photo_path||'.webp')=o.name)
 ), breakdown as (
  select coalesce(sum(bytes) filter(where pending),0)::bigint as unlinked,
    coalesce(sum(bytes) filter(where not pending),0)::bigint as backups from retained
 )
 select v.daily_original,v.daily_thumbnail,v.travel_original,v.travel_thumbnail,
   b.unlinked,b.backups,v.other_bytes-b.unlinked-b.backups,v.bucket_bytes
 from public.love_travel_storage_usage() v cross join breakdown b
$$;
revoke all on function public.love_storage_usage_v51() from public,anon,authenticated;
grant execute on function public.love_storage_usage_v51() to service_role;
notify pgrst,'reload schema';
commit;
