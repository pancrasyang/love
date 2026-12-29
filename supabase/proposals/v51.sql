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

notify pgrst,'reload schema';
commit;
