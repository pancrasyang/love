-- Requires the deployed V4.1 Storage policies and photo metadata functions.
begin;

create table public.travel_cities (
 id uuid primary key default gen_random_uuid(),
 author_id uuid not null references public.profiles(id),
 catalog_id integer check (catalog_id > 0),
 name text not null check (length(btrim(name)) between 1 and 120),
 name_en text not null default '' check (length(name_en) <= 120),
 country_code text not null check (country_code ~ '^[A-Z]{2}$'),
 region text not null default '' check (length(region) <= 120),
 longitude double precision not null check (longitude between -180 and 180),
 latitude double precision not null check (latitude between -90 and 90),
 first_date date,
 description text not null default '' check (length(description) <= 2000),
 cover_photo_id uuid,
 created_at timestamptz not null default now(),
 unique (catalog_id)
);
create function public.travel_normalize_name(value text) returns text
language sql immutable strict parallel safe set search_path='' as $$
 select regexp_replace(lower(normalize(value, NFKC)), '[[:space:][:punct:]]+', '', 'g')
$$;
create unique index travel_cities_name on public.travel_cities (
 country_code, public.travel_normalize_name(region), public.travel_normalize_name(name)
);
create unique index travel_cities_english_name on public.travel_cities (
 country_code, public.travel_normalize_name(region), public.travel_normalize_name(name_en)
) where name_en <> '';

create table public.travel_albums (
 id uuid primary key default gen_random_uuid(),
 city_id uuid not null references public.travel_cities(id) on delete restrict,
 author_id uuid not null references public.profiles(id),
 travel_date date,
 description text not null default '' check (length(description) <= 2000),
 created_at timestamptz not null default now(),
 unique nulls not distinct (city_id, travel_date)
);

create table public.travel_photos (
 id uuid primary key default gen_random_uuid(),
 album_id uuid not null references public.travel_albums(id) on delete restrict,
 author_id uuid not null references public.profiles(id),
 description text not null default '' check (length(description) <= 2000),
 source text not null default 'supabase' check (source = 'supabase'),
 content_type text not null check (content_type in ('image/jpeg','image/png','image/webp')),
 bytes integer not null check (bytes between 1 and 10485760),
 sha256 text not null check (sha256 ~ '^[a-f0-9]{64}$'),
 original_path text generated always as ('travel/' || author_id::text || '/' || id::text ||
  case content_type when 'image/jpeg' then '.jpg' when 'image/png' then '.png' else '.webp' end) stored unique,
 version text,
 state text not null default 'pending' check (state in ('pending','ready','deleting')),
 created_at timestamptz not null default now(),
 check (state <> 'ready' or version is not null),
 unique (album_id, author_id, sha256)
);
create index travel_photos_album_page on public.travel_photos (album_id, created_at, id) where state='ready';
create index travel_photos_recovery on public.travel_photos (author_id, created_at) where state <> 'ready';
alter table public.travel_cities add constraint travel_cities_cover
 foreign key (cover_photo_id) references public.travel_photos(id) on delete set null;
create index travel_cities_cover_index on public.travel_cities(cover_photo_id) where cover_photo_id is not null;

alter table public.travel_cities enable row level security;
alter table public.travel_albums enable row level security;
alter table public.travel_photos enable row level security;
revoke all on public.travel_cities, public.travel_albums, public.travel_photos from public, anon, authenticated;
grant select on public.travel_cities, public.travel_albums, public.travel_photos to authenticated;
grant all on public.travel_cities, public.travel_albums, public.travel_photos to service_role;
create policy travel_cities_read on public.travel_cities for select to authenticated using ((select public.is_love_member()));
create policy travel_albums_read on public.travel_albums for select to authenticated using ((select public.is_love_member()));
create policy travel_photos_read on public.travel_photos for select to authenticated using (
 (select public.is_love_member()) and (state='ready' or author_id=(select auth.uid()))
);

create function public.travel_cover_guard() returns trigger
language plpgsql set search_path='' as $$
begin
 if new.cover_photo_id is not null and not exists (
  select 1 from public.travel_photos p join public.travel_albums a on a.id=p.album_id
  where p.id=new.cover_photo_id and p.state='ready' and a.city_id=new.id for share of p
 ) then
  raise exception 'Cover must be a ready photo in this city' using errcode='23514';
 end if;
 return new;
end;
$$;
create trigger travel_cover_guard before insert or update of cover_photo_id on public.travel_cities
 for each row execute function public.travel_cover_guard();

create function public.travel_clear_cover() returns trigger
language plpgsql set search_path='' as $$
begin
 update public.travel_cities c set cover_photo_id=null
 where c.cover_photo_id=new.id and (new.state<>'ready' or not exists (
  select 1 from public.travel_albums a where a.id=new.album_id and a.city_id=c.id
 ));
 return new;
end;
$$;
create trigger travel_clear_cover after update of album_id,state on public.travel_photos
 for each row when (old.album_id is distinct from new.album_id or old.state is distinct from new.state)
 execute function public.travel_clear_cover();
revoke all on function public.travel_cover_guard(), public.travel_clear_cover() from public, anon, authenticated;

-- The storage insert and changes of photo state serialize on the same row.
create schema travel_private;
revoke all on schema travel_private from public, anon;
grant usage on schema travel_private to authenticated;
create function travel_private.can_insert_photo(object_name text) returns boolean
language sql volatile security definer set search_path='' as $$
 select coalesce((
  select true from public.travel_photos p
  where p.author_id=(select auth.uid()) and (
   (p.original_path=object_name and p.state='pending') or
   (p.original_path=substring(object_name from 11 for greatest(length(object_name)-15,0))
    and object_name='_thumb/v1/' || p.original_path || '.webp' and p.state='ready')
  ) for share
 ), false) and (select public.is_love_member())
$$;
revoke all on function travel_private.can_insert_photo(text) from public, anon;
grant execute on function travel_private.can_insert_photo(text) to authenticated;

-- Preserve the installed daily/spot policy expressions, including any later hardening.
do $$
declare previous_read text; previous_insert text;
begin
 select qual into strict previous_read from pg_catalog.pg_policies
 where schemaname='storage' and tablename='objects' and policyname='storage_restore_read';
 select with_check into strict previous_insert from pg_catalog.pg_policies
 where schemaname='storage' and tablename='objects' and policyname='storage_restore_insert';
 execute format($policy$alter policy storage_restore_read on storage.objects using (
  case when bucket_id='love-photos' and (name like 'travel/%%' or name like '_thumb/v1/travel/%%') then
   (select public.is_love_member()) and (nullif(storage.operation(),'') is null or storage.allow_any_operation(array['object.upload']))
   and exists (select 1 from public.travel_photos p where p.original_path=objects.name
    or '_thumb/v1/' || p.original_path || '.webp'=objects.name)
  else (%s) end)$policy$, previous_read);
 execute format($policy$alter policy storage_restore_insert on storage.objects with check (
  case when bucket_id='love-photos' and (name like 'travel/%%' or name like '_thumb/v1/travel/%%') then
   owner_id=(select auth.uid())::text and travel_private.can_insert_photo(name)
  else (%s) end)$policy$, previous_insert);
end;
$$;

create function public.love_travel_photo_metadata(photo_ids uuid[])
returns table(kind text, record_id uuid, photo_path text, photo_url text, author_id uuid, original jsonb, thumbnail jsonb)
language sql stable security invoker set search_path='' as $$
 select 'travel'::text, p.id, p.original_path, null::text, p.author_id,
  case when o.name is not null then jsonb_build_object('type',o.metadata->>'mimetype','size',o.metadata->'size','tag',o.metadata->>'eTag') end,
  case when t.name is not null then jsonb_build_object('type',t.metadata->>'mimetype','size',t.metadata->'size','tag',t.metadata->>'eTag') end
 from public.travel_photos p join public.travel_albums a on a.id=p.album_id
 join public.travel_cities c on c.id=a.city_id
 left join storage.objects o on o.bucket_id='love-photos' and o.name=p.original_path and o.archived_at is null and o.is_delete_marker is not true
 left join storage.objects t on t.bucket_id='love-photos' and t.name='_thumb/v1/' || p.original_path || '.webp' and t.archived_at is null and t.is_delete_marker is not true
 where cardinality(photo_ids) between 1 and 20 and p.state='ready' and p.id=any(photo_ids)
$$;

create table public.travel_thumbnail_leases (
 photo_id uuid primary key references public.travel_photos(id) on delete cascade,
 token uuid not null,
 expires_at timestamptz not null
);
alter table public.travel_thumbnail_leases enable row level security;
revoke all on public.travel_thumbnail_leases from public, anon, authenticated;
create policy travel_thumbnail_lease_owner on public.travel_thumbnail_leases for all to authenticated using (
 (select public.is_love_member()) and exists (select 1 from public.travel_photos p where p.id=photo_id and p.author_id=(select auth.uid()))
) with check (
 (select public.is_love_member()) and expires_at <= now()+interval '90 seconds'
 and exists (select 1 from public.travel_photos p where p.id=photo_id and p.state='ready' and p.author_id=(select auth.uid()))
);
grant select,insert,update,delete on public.travel_thumbnail_leases to authenticated;
create function public.love_travel_thumbnail_lease(target_id uuid, lease_token uuid, acquire boolean)
returns boolean language plpgsql security invoker set search_path='' as $$
begin
 if acquire then
  insert into public.travel_thumbnail_leases as l(photo_id,token,expires_at)
  values(target_id,lease_token,now()+interval '90 seconds')
  on conflict(photo_id) do update set token=excluded.token,expires_at=excluded.expires_at where l.expires_at<=now();
 else
  delete from public.travel_thumbnail_leases l where l.photo_id=target_id and l.token=lease_token;
 end if;
 return found;
end;
$$;

create function public.love_travel_cities()
returns table(id uuid, author_id uuid, name text, country_code text, region text, longitude double precision,
 latitude double precision, first_date date, last_date date, cover_photo_id uuid, photo_count bigint)
language sql stable security invoker set search_path='' as $$
 select c.id,c.author_id,c.name,c.country_code,c.region,c.longitude,c.latitude,least(c.first_date,s.first_date),s.last_date,
  case when exists (select 1 from storage.objects o where o.bucket_id='love-photos' and o.name='_thumb/v1/' || p.original_path || '.webp'
   and o.archived_at is null and o.is_delete_marker is not true) then p.id end,
  coalesce(s.photo_count,0)
 from public.travel_cities c
 left join public.travel_photos p on p.id=c.cover_photo_id and p.state='ready'
 left join (
  select a.city_id, min(a.travel_date) filter(where n.photo_count>0) as first_date,
   max(a.travel_date) filter(where n.photo_count>0) as last_date, sum(n.photo_count)::bigint as photo_count
  from public.travel_albums a
  join (select album_id,count(*) as photo_count from public.travel_photos where state='ready' group by album_id) n on n.album_id=a.id
  group by a.city_id
 ) s on s.city_id=c.id
 order by c.created_at desc,c.id
$$;

create function public.love_travel_photos(city uuid, newest boolean, page_offset integer)
returns table(id uuid, album_id uuid, author_id uuid, description text, travel_date date, created_at timestamptz)
language sql stable security invoker set search_path='' as $$
 select p.id,p.album_id,p.author_id,p.description,a.travel_date,p.created_at
 from public.travel_photos p join public.travel_albums a on a.id=p.album_id
 where a.city_id=city and p.state='ready'
 order by case when newest then a.travel_date end desc nulls last,
  case when not newest then a.travel_date end asc nulls last,
  case when newest then p.created_at end desc, case when not newest then p.created_at end asc, p.id
 limit 37 offset greatest(page_offset,0)
$$;

create function public.love_travel_albums(city uuid)
returns table(id uuid, author_id uuid, travel_date date, photo_count bigint)
language sql stable security invoker set search_path='' as $$
 select a.id,a.author_id,a.travel_date,count(p.id)
 from public.travel_albums a left join public.travel_photos p on p.album_id=a.id and p.state='ready'
 where a.city_id=city group by a.id order by a.travel_date desc nulls last,a.id
$$;

-- Only the server calls these object inventory queries, after validating the member.
create function public.love_travel_storage_usage()
returns table(daily_original bigint, daily_thumbnail bigint, travel_original bigint, travel_thumbnail bigint, other_bytes bigint, bucket_bytes bigint)
language sql stable security invoker set search_path='' as $$
 with objects as (
  select o.name,case when o.metadata->>'size' ~ '^[0-9]{1,15}$' then (o.metadata->>'size')::bigint else 0 end as bytes,
   case when o.name like 'travel/%' then 'travel_original'
    when o.name like '_thumb/v1/travel/%' then 'travel_thumbnail'
    when exists (select 1 from public.daily_checkins d where d.photo_path=o.name) then 'daily_original'
    when o.name like '_thumb/v1/%' and exists (select 1 from public.daily_checkins d
      where d.photo_path=substring(o.name from 11 for length(o.name)-15)) then 'daily_thumbnail'
    else 'other' end as kind
  from storage.objects o where o.bucket_id='love-photos' and o.archived_at is null and o.is_delete_marker is not true
 )
 select coalesce(sum(bytes) filter(where kind='daily_original'),0)::bigint,
  coalesce(sum(bytes) filter(where kind='daily_thumbnail'),0)::bigint,
  coalesce(sum(bytes) filter(where kind='travel_original'),0)::bigint,
  coalesce(sum(bytes) filter(where kind='travel_thumbnail'),0)::bigint,
  coalesce(sum(bytes) filter(where kind='other'),0)::bigint, coalesce(sum(bytes),0)::bigint from objects
$$;

revoke all on function public.love_travel_photo_metadata(uuid[]), public.love_travel_thumbnail_lease(uuid,uuid,boolean),
 public.love_travel_cities(), public.love_travel_albums(uuid), public.love_travel_photos(uuid,boolean,integer), public.love_travel_storage_usage() from public, anon, authenticated;
grant execute on function public.love_travel_photo_metadata(uuid[]), public.love_travel_thumbnail_lease(uuid,uuid,boolean),
 public.love_travel_cities(), public.love_travel_albums(uuid), public.love_travel_photos(uuid,boolean,integer) to authenticated;
grant execute on function public.love_travel_storage_usage() to service_role;
notify pgrst,'reload schema';
commit;
