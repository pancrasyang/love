import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {setup} from './travel-db.mjs';
import {A,B,asUser} from './db-harness.mjs';

async function fixture(t) {
  const db=await setup();
  t.after(()=>db.close());
  await db.exec(readFileSync('supabase/proposals/v51.sql','utf8'));
  await db.exec(readFileSync('supabase/proposals/v51-storage.sql','utf8'));
  return db;
}

test('deletion checks the confirmed city/album membership on every batch, even for equal counts', async t=>{
  const db=await fixture(t);
  for (const kind of ['city','album']) {
    const city=crypto.randomUUID(), album=crypto.randomUUID(), target=kind==='city'?city:album;
    await db.exec(`reset role; insert into travel_cities(id,author_id,name,country_code,longitude,latitude) values('${city}','${A}','${kind}','CN',1,2);
      insert into travel_albums(id,city_id,author_id) values('${album}','${city}','${A}')`);
    const add=(i,n,user=A)=>db.exec(`insert into travel_photos(album_id,author_id,bytes,sha256,content_type,state,version)
      select '${album}','${user}',4,lpad(i::text,64,'0'),'image/jpeg','ready',i::text from generate_series(${i},${n}) i`);
    await add(1,9);
    const scope=(token=null,user=A)=>db.query('select love_travel_delete_scope($1,$2,$3,$4) as result',[kind,target,user,token]).then(r=>r.rows[0].result);
    const plan=await scope();
    assert.equal(plan.total,9);
    assert.equal((await scope(null,B)).error,'missing');
    await db.exec("delete from travel_photos where version='1'");
    await add(10,10);
    assert.equal((await scope(plan.token)).error,'changed');
    const batch=await scope((await scope()).token);
    assert.equal(batch.files.length,8);
    await db.exec("delete from travel_photos where state='deleting'");
    await add(11,11);
    assert.equal((await scope(batch.token)).error,'changed');
    assert.equal((await db.query("select id from travel_photos where version='11' and state='ready'")).rows.length,1);
    await add(12,12,B);
    assert.equal((await scope()).error,'partner');
    await db.exec("delete from travel_photos where version='12'");
    const last=await scope((await scope()).token);
    assert.equal(last.files.length,2);
    await db.exec("delete from travel_photos where state='deleting'");
    assert.equal((await scope(last.token)).done,true);
    assert.equal((await db.query('select id from travel_albums')).rows.length,0);
  }
  await assert.rejects(asUser(db,A,"select love_travel_delete_scope('city',gen_random_uuid(),auth.uid(),null)"),{code:'42501'});
});

test('travel cursors span null dates, ties and a removed first-page row in both directions',async t=>{
 const db=await fixture(t);
 const city=crypto.randomUUID();
 await db.exec(`insert into travel_cities(id,author_id,name,country_code,longitude,latitude) values('${city}','${A}','上海','CN',1,2);
   insert into travel_albums(city_id,author_id,travel_date)
    select '${city}','${A}',d from (values ('2026-01-01'::date),('2026-01-02'),(null)) as dates(d);
   insert into travel_photos(album_id,author_id,bytes,sha256,content_type,state,version,created_at)
    select id,'${A}',4,lpad(i::text,64,'0'),'image/jpeg','ready','v1','2026-01-01 12:00:00.123456+00'
    from travel_albums cross join generate_series(1,40) i;`);
 for (const newest of [true,false]) {
   const seen=new Set();
   const total=Number((await db.query('select count(*) from travel_photos')).rows[0].count);
   let cursor, nulls=false;
   for(;;){
     const page=(await db.query('select id,travel_date::text,created_at::text from love_travel_page($1,$2,$3,$4,$5)',[city,newest,cursor?.travel_date??null,cursor?.created_at??null,cursor?.id??null])).rows;
     if (!cursor)await db.query('delete from travel_photos where id=$1',[page[0].id]);
     for(const row of page.slice(0,36)){
       assert(!seen.has(row.id));seen.add(row.id);
       if(row.travel_date===null)nulls=true;
       else assert(!nulls);
     }
     if(page.length<=36)break;
     cursor=page[35];
   }
   assert.equal(seen.size,total);
 }
 assert.equal((await asUser(db,'00000000-0000-4000-8000-000000000003',`select * from love_travel_page('${city}',true,null,null,null)`)).rows.length,0);
});

test('daily upload retries use one immutable path, verify metadata and release the reservation atomically',async t=>{
 const db=await fixture(t);
 const id=crypto.randomUUID();
 for(const table of ['daily_uploads','love_site_private']){
   await assert.rejects(asUser(db,A,'select * from '+table),{code:'42501'});
   await assert.rejects(asUser(db,null,'select * from '+table),{code:'42501'});
 }
 await db.exec(`reset role;set role service_role;insert into daily_uploads(id,author_id,content,mime,bytes)
   values('${id}','${A}','sample','image/jpeg',4)`);
 const finish=actor=>db.query('select love_finish_daily_upload($1,$2) as id',[id,actor]).then(r=>r.rows[0].id);
 assert.equal(await finish(A),null);
 await db.exec(`insert into storage.objects(bucket_id,name,metadata)
 select 'love-photos',path,'{"size":4,"mimetype":"image/jpeg"}' from daily_uploads`);
 const usage=async()=> (await db.query('select * from public.love_storage_usage_v51()')).rows[0];
 assert.equal(Number((await usage()).pending_bytes),4);
 assert.equal(await finish(B),null);
 assert.equal(await finish(A),id);
 assert.equal(await finish(A),id);
 assert.equal((await db.query('select id from daily_uploads')).rows.length,0);
 assert.equal(Number((await usage()).daily_original),4);
 await db.exec(`insert into storage.objects(bucket_id,name,metadata)
   values('love-photos','private/backup.jpg','{"size":8}'),('love-photos','_thumb/v1/private/backup.jpg.webp','{"size":2}'),
   ('love-photos','legacy.jpg','{"size":3}')`);
 const totals=await usage();
 assert.equal(Number(totals.pending_bytes),0);
 assert.equal(Number(totals.backup_bytes),10);
 assert.equal(Number(totals.other_bytes),3);
 assert.equal(Number(totals.bucket_bytes),17);
 await assert.rejects(asUser(db,A,'select * from love_storage_usage_v51()'),{code:'42501'});
 assert.equal((await asUser(db,B,`select id from daily_checkins where author_id='${A}'`)).rows.length,1);
 await assert.rejects(asUser(db,B,`select love_finish_daily_upload('${id}','${A}')`),{code:'42501'});
});
