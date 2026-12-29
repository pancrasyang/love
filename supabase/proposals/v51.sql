-- After travel-v5.sql. All changes are additive, existing rows and bucket policies stay intact.
begin;

-- A preview returns only counts and a fingerprint. Each subsequent call locks the
-- parent(s) and children, checks the remaining set and claims up to eight files.
-- FK key-share locks serialize new inserts/moves with each critical section.
create function public.love_travel_delete_scope(kind text, target uuid, actor uuid, expected text)
returns jsonb language plpgsql security invoker set search_path='' as $$
declare
  owner_id uuid;
  title text;
  albums uuid[];
  header jsonb;
  members jsonb;
  scope_token text;
  total integer;
  pending integer;
  batch uuid[];
  files jsonb;
begin
  if kind='city' then
    select author_id,name into owner_id,title from public.travel_cities where id=target for update;
    perform id from public.travel_albums where city_id=target order by id for update;
  elsif kind='album' then
    select author_id,travel_date::text into owner_id,title from public.travel_albums where id=target for update;
  else
    return jsonb_build_object('error','missing');
  end if;
  if owner_id is null or owner_id is distinct from actor then return jsonb_build_object('error','missing'); end if;
  select coalesce(array_agg(id order by id),'{}'::uuid[]) into albums from public.travel_albums
    where case when kind='city' then city_id=target else id=target end;
  perform id from public.travel_photos where album_id=any(albums) order by id for update;
  if exists(select from public.travel_albums where id=any(albums) and author_id<>actor)
    or exists(select from public.travel_photos where album_id=any(albums) and author_id<>actor) then
    return jsonb_build_object('error','partner');
  end if;
  header:=jsonb_build_array(kind,target,actor,title,albums);
  select coalesce(jsonb_agg(jsonb_build_array(id,album_id,state,version) order by id),'[]'::jsonb),
         count(*),count(*) filter(where state<>'ready')
    into members,total,pending from public.travel_photos where album_id=any(albums);
  scope_token:=encode(sha256(convert_to((header||members)::text,'UTF8')),'hex');
  if expected is null then
    return jsonb_build_object('token',scope_token,'total',total,'pending',pending,'title',title);
  end if;
  if expected<>scope_token then return jsonb_build_object('error','changed'); end if;
  if total=0 then
    delete from public.travel_albums where id=any(albums) and author_id=actor;
    if kind='city' then delete from public.travel_cities where id=target and author_id=actor; end if;
    return jsonb_build_object('done',true);
  end if;
  select array_agg((e->>0)::uuid) into batch from jsonb_array_elements(members) with ordinality q(e,n) where n<=8;
  with claimed as (
    update public.travel_photos set state='deleting' where id=any(batch) and author_id=actor returning id,original_path
  ) select jsonb_agg(to_jsonb(claimed)) into files from claimed;
  select coalesce(jsonb_agg(e order by n),'[]'::jsonb) into members
    from jsonb_array_elements(members) with ordinality q(e,n) where n>8;
  return jsonb_build_object('done',false,'files',files,'token',encode(sha256(convert_to((header||members)::text,'UTF8')),'hex'));
end;
$$;
revoke all on function public.love_travel_delete_scope(text,uuid,uuid,text) from public,anon,authenticated;
grant execute on function public.love_travel_delete_scope(text,uuid,uuid,text) to service_role;

-- Null dates always sort last. Keep the full database timestamp (including microseconds).
create function public.love_travel_page(city uuid, newest boolean, after_date date,
 after_created timestamptz, after_id uuid)
returns table(id uuid, album_id uuid, author_id uuid, description text, travel_date date, created_at timestamptz)
language sql stable security invoker set search_path='' as $$
 select p.id,p.album_id,p.author_id,p.description,a.travel_date,p.created_at
 from public.travel_photos p join public.travel_albums a on a.id=p.album_id
 where a.city_id=city and p.state='ready' and (
  after_id is null
  or (after_date is not null and (a.travel_date is null or
    case when newest then a.travel_date<after_date else a.travel_date>after_date end))
  or (a.travel_date is not distinct from after_date and
    case when newest then (p.created_at,p.id)<(after_created,after_id)
     else (p.created_at,p.id)>(after_created,after_id) end)
 )
 order by case when newest then a.travel_date end desc nulls last,
  case when not newest then a.travel_date end asc nulls last,
  case when newest then p.created_at end desc, case when not newest then p.created_at end asc,
  case when newest then p.id end desc, case when not newest then p.id end asc
 limit 37
$$;
revoke all on function public.love_travel_page(uuid,boolean,date,timestamptz,uuid) from public,anon;
grant execute on function public.love_travel_page(uuid,boolean,date,timestamptz,uuid) to authenticated;

-- One small site decoration, not a second album. Only the server reads this row.
create table public.love_site_private (
 singleton boolean primary key default true check(singleton),
 letter_body text not null check(length(letter_body) between 1 and 20000),
 password_salt text not null check(password_salt ~ '^[a-f0-9]{32}$'),
 password_hash text not null check(password_hash ~ '^[a-f0-9]{128}$'),
 cover_webp text not null check(length(cover_webp) between 16 and 699052)
);
alter table public.love_site_private enable row level security;
revoke all on public.love_site_private from public,anon,authenticated;
grant select,insert,update on public.love_site_private to service_role;

-- A separate digest records what the thumbnail worker actually read.
alter table public.travel_photos add column verified_sha256 text
 check(verified_sha256 is null or verified_sha256 ~ '^[a-f0-9]{64}$');

-- Reserve the original before upload. Only the author with a live session
-- may publish. The content and path come from the frozen reservation.
create table public.daily_uploads (
 id uuid primary key,
 author_id uuid not null references public.profiles(id),
 content text not null check(length(btrim(content)) between 1 and 10000),
 mime text not null check(mime in ('image/jpeg','image/png','image/webp')),
 bytes integer not null check(bytes between 1 and 10485760),
 path text generated always as ('private/'||author_id::text||'/'||id::text||'/'||id::text||
   case mime when 'image/jpeg' then '.jpg' when 'image/png' then '.png' else '.webp' end) stored,
 created_at timestamptz not null default now()
);
create index daily_uploads_author_idx on public.daily_uploads(author_id,created_at);
alter table public.daily_uploads enable row level security;
revoke all on public.daily_uploads from public,anon,authenticated;
grant select,insert,update,delete on public.daily_uploads to service_role;
-- The server verifies the private object before calling this function.
-- Commit publication and retire the reservation in the same transaction.
create function public.love_finish_daily_upload(target uuid, actor uuid)
returns uuid language plpgsql security invoker set search_path='' as $$
declare item public.daily_uploads;
begin
 select * into item from public.daily_uploads where id=target and author_id=actor for update;
 if not found then
  return (select id from public.daily_checkins where id=target and author_id=actor);
 end if;
 if not exists (select 1 from storage.objects o where o.bucket_id='love-photos' and o.name=item.path
   and o.archived_at is null and o.is_delete_marker is not true
   and o.metadata->>'size'=item.bytes::text and o.metadata->>'mimetype'=item.mime) then
   return null;
 end if;
 insert into public.daily_checkins(id,author_id,content,photo_url,photo_path,created_at)
 values(item.id,item.author_id,item.content,'',item.path,now());
 delete from public.daily_uploads where id=target and author_id=actor;
 return item.id;
end;
$$;
revoke all on function public.love_finish_daily_upload(uuid,uuid) from public,anon,authenticated;
grant execute on function public.love_finish_daily_upload(uuid,uuid) to service_role;

notify pgrst,'reload schema';
commit;
