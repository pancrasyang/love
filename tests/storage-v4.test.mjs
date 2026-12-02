import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,readdirSync} from 'node:fs';
import {app,A} from './browser-harness.mjs';
import {database,asUser,B,C} from './db-harness.mjs';

const id='10000000-0000-4000-8000-000000000001';
const name=`private/${A}/${id}/20000000-0000-4000-8000-000000000001.jpg`;
const thumb='_thumb/v1/'+name+'.webp';

test('Storage RLS keeps attached metadata and denies direct access to private file bodies after cutover',async()=>{
 const db=await database(readdirSync('supabase/migrations').sort());
 try{
  await db.exec(`alter table storage.objects add column metadata jsonb, add column archived_at timestamptz, add column is_delete_marker boolean, add column owner_id text;
    create table storage.buckets(id text primary key,public boolean);
    insert into storage.buckets values('love-photos',false);
    create function storage.operation() returns text language sql stable as $$ select current_setting('storage.operation',true) $$;
    create function storage.allow_any_operation(text[]) returns boolean language sql stable as $$ select storage.operation() = any($1) $$;`);
  await db.exec(readFileSync('supabase/proposals/restore-storage.sql','utf8'));
  await db.exec(readFileSync('supabase/proposals/photo-v4.sql','utf8'));
  await db.exec(readFileSync('supabase/proposals/photo-v41.sql','utf8'));
  const add=(path,owner,type)=>`insert into storage.objects(bucket_id,name,owner_id,metadata) values('love-photos','${path}','${owner}','{"size":4,"mimetype":"${type}","eTag":"v1"}')`;
  await asUser(db,A,add(name,A,'image/jpeg'));
  await assert.rejects(asUser(db,A,add(thumb,A,'image/webp')));
  await asUser(db,A,`insert into daily_checkins(id,content,photo_path) values('${id}','test', '${name}')`);
  const first='30000000-0000-4000-8000-000000000001',second='30000000-0000-4000-8000-000000000002';
  const claim=(token,acquire)=>`select public.love_photo_thumbnail_lease('${id}','${token}',${acquire}) as ok`;
  assert.equal((await asUser(db,B,claim(first,true))).rows[0].ok,false);
  await assert.rejects(asUser(db,null,claim(first,true)));
  assert.equal((await asUser(db,A,claim(first,true))).rows[0].ok,true);
  assert.equal((await asUser(db,A,claim(second,true))).rows[0].ok,false);
  assert.equal((await asUser(db,A,claim(second,false))).rows[0].ok,false);
  assert.equal((await asUser(db,A,claim(first,false))).rows[0].ok,true);
  assert.equal((await asUser(db,A,claim(second,true))).rows[0].ok,true);
  await assert.rejects(asUser(db,B,add(thumb,B,'image/webp')));
  await asUser(db,A,add(thumb,A,'image/webp'));
  const rpc=`select original,thumbnail from public.love_photo_metadata_v4(array['${id}']::uuid[],array[]::uuid[])`;
  assert.equal((await asUser(db,B,rpc)).rows[0].thumbnail.type,'image/webp');
  assert.equal((await asUser(db,C,rpc)).rows.length,0);
  await assert.rejects(asUser(db,null,rpc));
  for(const op of ['object.sign','object.sign_many','object.list','object.list_v2']){
   await db.exec(`set storage.operation='${op}'`);
   assert.equal((await asUser(db,B,'select name from storage.objects')).rows.length,0);
  }
  await db.exec("set storage.operation='object.get_authenticated'");
  assert.equal((await asUser(db,B,'select name from storage.objects')).rows.length,1);
  await db.exec('reset role');
  await db.exec(readFileSync('supabase/proposals/photo-v4-server-only.sql','utf8'));
  assert.equal((await asUser(db,B,'select name from storage.objects')).rows.length,0);
  await db.exec("reset storage.operation");
  assert.equal((await asUser(db,B,rpc)).rows[0].thumbnail.type,'image/webp');
  await db.exec(`reset role;delete from auth.sessions where user_id='${B}'`);
  assert.equal((await asUser(db,B,'select name from storage.objects')).rows.length,0);
  assert.equal((await asUser(db,B,rpc)).rows.length,0);
  await asUser(db,A,`delete from daily_checkins where id='${id}'`);
  assert.equal((await asUser(db,A,claim(first,true))).rows[0].ok,false);
  assert.equal((await asUser(db,A,'select name from storage.objects')).rows.length,0);
  await db.exec('reset role');
  await db.exec(readFileSync('supabase/proposals/photo-v4-rollback.sql','utf8'));
  assert.equal((await db.query("select count(*)::int as count from storage.objects where name like '_thumb/%'")).rows[0].count,1);
 }finally{await db.close();}
});

const originalMeta={results:[{type:'image/jpeg',size:4,variant:'original',version:'original-etag'}]};
const imageResponse=(type,variant,tag)=>new Response('file',{headers:{'Content-Type':type,ETag:`W/"${variant}-v1-${tag}"`}});

async function eventually(predicate){
 for(let i=0;i<150;i++){if(predicate())return;await new Promise(resolve=>setTimeout(resolve,5));}
 throw Error('Expected photo state did not arrive');
}

test('a pending or transiently failing thumbnail leaves the original available and upgrades on the next visit',async()=>{
 let finishGeneration,generated=false,attempts=0;
 const handler=async url=>{
  if(url==='/api/photo-meta')return Response.json(generated?meta:originalMeta);
  if(url==='/api/photo-thumbnail'){
   if(++attempts===1)return Response.json({code:'MEDIA_THUMBNAIL_WRITE'},{status:503});
   return new Promise(resolve=>{finishGeneration=()=>{generated=true;resolve(Response.json({ready:true}));};});
  }
  if(url.includes('variant=original'))return imageResponse('image/jpeg','original','original-etag');
  assert.match(url,/variant=thumbnail&stored=1$/);
  return imageResponse('image/webp','thumbnail','thumb-etag');
 };
 handler.run=async(a,requests)=>{
  a.visible([0]);await settle(a);await eventually(()=>finishGeneration);
  assert.equal(a.w.document.querySelector('#dailyList img').dataset.photoState,'ready');
  assert.equal(requests.filter(x=>x.startsWith('/api/photo?')).length,1);
  finishGeneration();await eventually(()=>a.run('thumbnailPreparing.size===0'));
  assert.equal(requests.filter(x=>x.includes('variant=thumbnail')).length,0);
  a.visible([]);a.visible([0]);await settle(a);
  assert.equal(requests.filter(x=>x.includes('variant=thumbnail')).length,1);
  assert.equal(a.w.getPhotoLoadMetrics().thumbnailRetries,1);
 };
 await browserFixture(handler);
});

test('permanent thumbnail failures are tried once while the proxy serves the original',async()=>{
 const handler=async url=>{
  if(url==='/api/photo-meta')return Response.json(originalMeta);
  if(url==='/api/photo-thumbnail')return Response.json({code:'MEDIA_THUMBNAIL_ENCODE'},{status:415});
  return imageResponse('image/jpeg','original','original-etag');
 };
 handler.run=async(a,requests)=>{
  a.visible([0]);await settle(a);await eventually(()=>a.run('thumbnailPreparing.size===0'));
  a.run(`pausePhotoLoads();resumePhotoLoads('${A}')`);await settle(a);
  assert.equal(requests.filter(x=>x==='/api/photo-thumbnail').length,1);
  assert.equal(requests.filter(x=>x.startsWith('/api/photo?')).length,1);
  assert.equal(a.w.getPhotoLoadMetrics().thumbnailFailures.MEDIA_THUMBNAIL_ENCODE,1);
 };
 await browserFixture(handler);
});

test('a changed ETag rechecks metadata before downloading the new version',async()=>{
 let checks=0,reads=0;
 const handler=async url=>{
  if(url==='/api/photo-meta'){
   if(++checks===1)return Response.json(meta);
   return Response.json({results:[{...meta.results[0],version:'new-etag'}]});
  }
  reads++;
  return imageResponse('image/webp','thumbnail','new-etag');
 };
 handler.run=async(a)=>{
  a.visible([0]);await settle(a);
  assert.equal(a.w.document.querySelector('#dailyList img').dataset.photoState,'ready');
  assert.equal(checks,2);assert.equal(reads,2);
  assert.equal(a.w.getPhotoLoadMetrics().versionRechecks,1);
 };
 await browserFixture(handler);
});

async function browserFixture(handler){
 const a=await app({observer:true});
 try{
  a.login();
  a.rows.daily_checkins.push({id,author_id:A,photo_path:name,content:'fixture',created_at:'2026-11-30'});
  const requests=[];
  a.w.fetch=async(url,options)=>{requests.push(String(url));return handler(url,options);};
  await a.run('restoreSession()');
  await handler.run(a,requests);
 }finally{await a.close();}
}

const meta={results:[{type:'image/webp',size:4,variant:'thumbnail',version:'thumb-etag'}]};
async function settle(a){
 for(let i=0;i<100;i++){
  if(a.run('!photoActive&&!photoBatch&&!photoBatchTimer&&[...photoJobs.values()].every(job=>job.state!=="retrying")')){await a.run('photoCache.stats()');return;}
  await new Promise(resolve=>setTimeout(resolve,5));
 }
 throw Error('Photo queue did not settle');
}

test('batch verifies one same-origin whole-file read and revalidation reuses its cached bytes',async()=>{
 const handler=async(url,options)=>{
  if(url==='/api/photo-meta'){assert.equal(JSON.parse(options.body).items.length,1);return Response.json(meta);}
  assert.match(url,/^\/api\/photo\?.*variant=thumbnail&stored=1$/);
  assert.equal(options.credentials,'same-origin');
  assert.equal(options.headers?.Range,undefined);
  return new Response('webp',{headers:{'Content-Type':'image/webp',ETag:'W/"thumbnail-v1-thumb-etag"'}});
 };
 handler.run=async(a,requests)=>{
  a.visible([0]);await settle(a);
  assert.equal(a.w.document.querySelector('#dailyList img').dataset.photoState,'ready');
  assert.equal(requests.length,2);
  a.run(`pausePhotoLoads();resumePhotoLoads('${A}')`);await settle(a);
  assert.equal(requests.length,3);
  assert.equal(requests[2],'/api/photo-meta');
 };
 await browserFixture(handler);
});

test('a denied or failed stored-thumbnail request uses no alternative source',async()=>{
 for(const status of [403,503]){
  const handler=async url=>{
   if(url==='/api/photo-meta')return Response.json(meta);
   assert.match(url,/variant=thumbnail&stored=1$/);
   return Response.json({code:'MEDIA_SOURCE_DENIED'},{status});
  };
  handler.run=async(a,requests)=>{
   a.visible([0]);await settle(a);
   assert.equal(requests.length,status===503?4:2);
   assert.equal(a.w.document.querySelector('#dailyList img').dataset.photoState,'error');
  };
  await browserFixture(handler);
 }
});
