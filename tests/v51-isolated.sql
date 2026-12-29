-- Isolated test database only. Execute this whole transaction, including the rollback.
begin;
do $$
declare
 a uuid:=(select id from public.profiles where role='pengpeng');
 b uuid:=(select id from public.profiles where role='kaikai');
 c uuid:=gen_random_uuid();
 album uuid:=gen_random_uuid();
 sample uuid:=gen_random_uuid();
 othercity uuid:=gen_random_uuid();
 otheralbum uuid:=gen_random_uuid();
 plan jsonb;
 stage jsonb;
 lastrow record;
 seen uuid[]:='{}';
 n integer;
begin
 if a is null or b is null or (select public from storage.buckets where id='love-photos') is distinct from false then raise exception 'wrong fixture'; end if;
 if has_function_privilege('authenticated','public.love_travel_delete_scope(text,uuid,uuid,text)','execute')
   or has_table_privilege('authenticated','public.love_site_private','SELECT')
   or has_table_privilege('anon','public.daily_uploads','SELECT')
   or has_function_privilege('anon','public.love_travel_page(uuid,boolean,date,timestamptz,uuid)','execute')
   or has_function_privilege('authenticated','public.love_finish_daily_upload(uuid,uuid)','execute') then raise exception 'grants'; end if;
 set local role service_role;
 insert into public.travel_cities(id,name,country_code,author_id,longitude,latitude)
   values(c,'QA-'||c::text,'CN',a,12,34);
 insert into public.travel_albums(id,city_id,author_id) values(album,c,a);
 insert into public.travel_photos(album_id,author_id,sha256,state,version,content_type,bytes)
   select album,a,lpad(i::text,64,'0'),'ready','test','image/jpeg',4 from generate_series(1,1000) i;
 for lastrow in select * from public.love_travel_page(c,true,null,null,null) limit 36 loop
  seen:=array_append(seen,lastrow.id);
 end loop;
 delete from public.travel_photos where id=seen[1];
 loop
  n:=0;
  for lastrow in select * from public.love_travel_page(c,true,lastrow.travel_date,lastrow.created_at,lastrow.id) limit 36 loop
    seen:=array_append(seen,lastrow.id);
    n:=n+1;
  end loop;
  exit when n<36;
 end loop;
 if cardinality(seen)<>1000 or (select count(distinct x) from unnest(seen) as x)<>1000 then raise exception 'pagination'; end if;
 update public.travel_photos set state='deleting' where id=seen[2] and author_id=a and state='pending';
 if found then raise exception 'stale cleanup'; end if;
 plan:=public.love_travel_delete_scope('city',c,a,null);
 if (plan->>'total')::int<>999 then raise exception 'unexpected total'; end if;
 stage:=public.love_travel_delete_scope('city',c,a,plan->>'token');
 if jsonb_array_length(stage->'files')<>8 then raise exception 'wrong batch';end if;
 delete from public.travel_photos where album_id=album and state='deleting';
 insert into public.travel_photos(id,album_id,author_id,sha256,state,version,content_type,bytes)
   values(sample,album,a,repeat('e',64),'ready','test','image/jpeg',4);
 if public.love_travel_delete_scope('city',c,a,stage->>'token')->>'error' is distinct from 'changed' then raise exception 'scope'; end if;
 if not exists(select from public.travel_photos where id=sample and state='ready') then raise exception 'new file removed'; end if;
 insert into public.travel_cities(id,name,country_code,author_id,longitude,latitude)
   values(othercity,'QA-'||othercity::text,'CN',a,12,34);
 insert into public.travel_albums(id,city_id,author_id) values(otheralbum,othercity,a);
 update public.travel_photos set album_id=otheralbum where id=sample;
 plan:=public.love_travel_delete_scope('album',album,a,null);
 stage:=public.love_travel_delete_scope('city',c,a,null);
 update public.travel_photos set album_id=album where id=sample;
 if public.love_travel_delete_scope('album',album,a,plan->>'token')->>'error' is distinct from 'changed'
    or public.love_travel_delete_scope('city',c,a,stage->>'token')->>'error' is distinct from 'changed'
    then raise exception 'moved into scope'; end if;
 if exists(select from public.travel_photos where album_id=album and state<>'ready') then raise exception 'claimed before confirmation'; end if;
 update public.travel_photos set author_id=b where id=sample;
 if public.love_travel_delete_scope('album',album,a,null)->>'error' is distinct from 'partner' then raise exception 'partner'; end if;
 insert into public.daily_uploads(id,author_id,content,mime,bytes) values(sample,a,'QA','image/jpeg',4);
 if public.love_finish_daily_upload(sample,a) is not null then raise exception 'missing object'; end if;
 if not exists(select from public.love_storage_usage_v51() where
 daily_original+daily_thumbnail+travel_original+travel_thumbnail+pending_bytes+backup_bytes+other_bytes=bucket_bytes
 and bucket_bytes=(select sum((metadata->>'size')::bigint) from storage.objects where bucket_id='love-photos'
 and archived_at is null and is_delete_marker is not true)) then raise exception 'storage byte count'; end if;
 reset role;
end;
$$;
select 'PASS' as isolated_qa;
rollback;
