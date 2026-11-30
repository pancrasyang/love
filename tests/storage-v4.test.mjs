import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,readdirSync} from 'node:fs';
import {app,A} from './browser-harness.mjs';
import {database,asUser,B,C} from './db-harness.mjs';

const id='10000000-0000-4000-8000-000000000001';
const name=`private/${A}/${id}/20000000-0000-4000-8000-000000000001.jpg`;
const thumb='_thumb/v1/'+name+'.webp';

test('Storage RLS admits attached originals and derivatives, rejects signing, listing, nonmembers and revoked sessions',async()=>{
 const db=await database(readdirSync('supabase/migrations').sort());
 try{
  await db.exec(`alter table storage.objects add column metadata jsonb, add column archived_at timestamptz, add column is_delete_marker boolean, add column owner_id text;
    create table storage.buckets(id text primary key,public boolean);
    insert into storage.buckets values('love-photos',false);
    create function storage.operation() returns text language sql stable as $$ select current_setting('storage.operation',true) $$;
    create function storage.allow_any_operation(text[]) returns boolean language sql stable as $$ select storage.operation() = any($1) $$;`);
  await db.exec(readFileSync('supabase/proposals/restore-storage.sql','utf8'));
  await db.exec(readFileSync('supabase/proposals/photo-v4.sql','utf8'));
  const add=(path,owner,type)=>`insert into storage.objects(bucket_id,name,owner_id,metadata) values('love-photos','${path}','${owner}','{"size":4,"mimetype":"${type}","eTag":"v1"}')`;
  await asUser(db,A,add(name,A,'image/jpeg'));
  await assert.rejects(asUser(db,A,add(thumb,A,'image/webp')));
  await asUser(db,A,`insert into daily_checkins(id,content,photo_path) values('${id}','test', '${name}')`);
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
  assert.equal((await asUser(db,B,'select name from storage.objects')).rows.length,2);
  await db.exec(`reset role;delete from auth.sessions where user_id='${B}'`);
  assert.equal((await asUser(db,B,'select name from storage.objects')).rows.length,0);
  assert.equal((await asUser(db,B,rpc)).rows.length,0);
  await asUser(db,A,`delete from daily_checkins where id='${id}'`);
  assert.equal((await asUser(db,A,'select name from storage.objects')).rows.length,0);
  await db.exec('reset role');
  await db.exec(readFileSync('supabase/proposals/photo-v4-rollback.sql','utf8'));
  assert.equal((await db.query("select count(*)::int as count from storage.objects where name like '_thumb/%'")).rows[0].count,1);
 }finally{await db.close();}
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

const meta={results:[{path:thumb,type:'image/webp',size:4,variant:'thumbnail',version:'thumb-etag'}],storage:{origin:'https://test-fixture.supabase.co',key:'public-test-key'}};
async function settle(a){
 for(let i=0;i<100;i++){
  if(a.run('!photoActive&&!photoBatch&&!photoBatchTimer')){await a.run('photoCache.stats()');return;}
  await new Promise(resolve=>setTimeout(resolve,5));
 }
 throw Error('Photo queue did not settle');
}

test('batch verifies one direct whole-file read, and revalidation uses a cached blob with zero body reads',async()=>{
 const handler=async(url,options)=>{
  if(url==='/api/photo-meta'){assert.equal(JSON.parse(options.body).items.length,1);return Response.json(meta);}
  assert.equal(url,'https://test-fixture.supabase.co/storage/v1/object/authenticated/love-photos/'+thumb);
  assert.equal(options.headers.Authorization,'Bearer test');assert.equal(options.headers.Range,undefined);
  return new Response('webp',{headers:{'Content-Type':'image/webp',ETag:'"thumb-etag"'}});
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

test('direct network failure uses stored-thumbnail proxy once, and a direct permissions denial never falls back',async()=>{
 for(const deny of [false,true]){
  const handler=async url=>{
   if(url==='/api/photo-meta')return Response.json(meta);
   if(url.startsWith('https://')){if(deny)return new Response(null,{status:403});throw new TypeError('CORS');}
   assert.match(url,/variant=thumbnail&stored=1$/);
   return new Response('webp',{headers:{'Content-Type':'image/webp',ETag:'W/"thumbnail-v1-thumb-etag"'}});
  };
  handler.run=async(a,requests)=>{
   a.visible([0]);await settle(a);
   assert.equal(requests.length,deny?2:3);
   assert.equal(a.w.document.querySelector('#dailyList img').dataset.photoState,deny?'error':'ready');
  };
  await browserFixture(handler);
 }
});
