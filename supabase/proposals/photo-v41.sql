begin;

create table if not exists public.love_photo_thumbnail_leases (
 record_id uuid primary key references public.daily_checkins(id) on delete cascade,
 token uuid not null,
 expires_at timestamptz not null
);
alter table public.love_photo_thumbnail_leases enable row level security;
revoke all on public.love_photo_thumbnail_leases from public, anon, authenticated;

-- A short lease serializes encoding across Vercel instances and regions.
create or replace function public.love_photo_thumbnail_lease(target_id uuid, lease_token uuid, acquire boolean)
returns boolean
language plpgsql security definer set search_path='' as $$
begin
 if not public.is_love_member() or lease_token is null or not exists (
  select 1 from public.daily_checkins d where d.id=target_id and d.author_id=auth.uid()
   and d.photo_path ~ ('^private/' || d.author_id::text || '/' || d.id::text || '/[0-9a-f-]{36}[.](jpg|png|webp)$')
 ) then
  return false;
 end if;
 if acquire then
  insert into public.love_photo_thumbnail_leases as l(record_id,token,expires_at)
  values(target_id,lease_token,clock_timestamp()+interval '90 seconds')
  on conflict(record_id) do update set token=excluded.token,expires_at=excluded.expires_at
  where l.expires_at<=clock_timestamp();
 else
  delete from public.love_photo_thumbnail_leases l where l.record_id=target_id and l.token=lease_token;
 end if;
 return found;
end;
$$;
revoke all on function public.love_photo_thumbnail_lease(uuid,uuid,boolean) from public, anon, authenticated;
grant execute on function public.love_photo_thumbnail_lease(uuid,uuid,boolean) to authenticated;
notify pgrst,'reload schema';
commit;
