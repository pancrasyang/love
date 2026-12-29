import {test} from 'node:test';
import assert from 'node:assert/strict';
import upload from '../api/storage-upload.js';
import {setSession} from '../server/session.mjs';

test('daily API scopes retries to the live author, uses a reserved path and discards no files',async t=>{
 const restore=globalThis.fetch,env={...process.env};
 t.after(()=>{globalThis.fetch=restore;process.env=env;});
 delete process.env.VERCEL_ENV;
 Object.assign(process.env,{SUPABASE_URL:'https://db.invalid',SUPABASE_PUBLISHABLE_KEY:'fixture',
  LOVE_SESSION_SECRET:'z'.repeat(40),LOVE_PHOTO_STORAGE_READ_KEY:'service'});
 const author=crypto.randomUUID(),id=crypto.randomUUID(),path='private/'+author+'/'+id+'/'+id+'.jpg';
 const res=()=>({setHeader(k,v){this[k]=v},status(code){this.code=code;return this},json(value){this.value=value}});
 const login=res();
 setSession(login,{access_token:'owner',refresh_token:'test'});
 let member=true,published=false,pending,storageCalls=0;
 const call=async(body,authenticated=true)=>{
  const r=res();
  await upload({method:'POST',body,headers:{cookie:authenticated?login['Set-Cookie'].split(';')[0]:'',
   host:'test.invalid',origin:'https://test.invalid','x-love-request':'1'}},r);
  return r;
 };
 globalThis.fetch=async(url,options)=>{
  const {pathname,searchParams}=new URL(url);
  if(pathname==='/auth/v1/user')return Response.json({id:author});
  if(pathname==='/rest/v1/profiles')return Response.json(member?[{id:author,role:'pengpeng'}]:[]);
  if(pathname.startsWith('/storage/')){
   storageCalls++;
   assert.equal(pathname,'/storage/v1/bucket/love-photos');
   assert.ok(!options.method||options.method==='GET');
   return Response.json({public:false});
  }
  assert.equal(options.headers.apikey,'service');
  if(pathname.endsWith('/rpc/love_finish_daily_upload')){
   assert.deepEqual(JSON.parse(options.body),{target:id,actor:author});
   if(published)pending=undefined;
   return Response.json(published?id:null);
  }
  if(options.method==='POST'){
   const values=JSON.parse(options.body);
   assert.equal(values.author_id,author);
   assert.equal(searchParams.get('on_conflict'),'id');
   assert.ok(!('path' in values));
   if(pending)return Response.json([]);
   pending={...values,path};
   return Response.json([pending]);
  }
  assert.equal(searchParams.get('author_id'),'eq.'+author);
  if(pathname.endsWith('/daily_checkins'))return Response.json(published?[{id}]:[]);
  if(options.method==='DELETE'){assert.equal(searchParams.get('id'),'eq.'+id);pending=undefined;}
  return Response.json(pending?[pending]:[]);
 };
 const body={id,action:'prepare',content:'text',size:4,type:'image/jpeg',path:'ignored',author_id:'ignored'};
 assert.equal((await call(body,false)).code,401);
 member=false;assert.equal((await call(body)).code,401);assert.equal(storageCalls,0);
 member=true;
 assert.equal((await call(body)).value.upload_url,'https://db.invalid/storage/v1/object/love-photos/'+path);
 assert.equal((await call(body)).value.resume,true);
 assert.equal((await call({...body,content:'other'})).code,409);
 assert.equal((await call({id,action:'finish'})).code,409);
 assert.equal((await call({id,action:'discard',confirm:true})).code,200);
 assert.equal(pending,undefined);
 assert.equal((await call(body)).value.resume,false);
 published=true;
 assert.deepEqual((await call({id,action:'finish'})).value,{id,ready:true});
 assert.deepEqual((await call(body)).value,{id,ready:true});
});
