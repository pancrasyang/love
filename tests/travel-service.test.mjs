import test from 'node:test';
import assert from 'node:assert/strict';
import travel from '../api/travel.js';
import meta from '../api/photo-meta.js';
import {setSession} from '../server/session.mjs';

const author = '10000000-0000-4000-8000-000000000001';
const partner = '10000000-0000-4000-8000-000000000002';
const city = '20000000-0000-4000-8000-000000000001';
const album = '30000000-0000-4000-8000-000000000001';
const id = '40000000-0000-4000-8000-000000000001';
const path = `travel/${author}/${id}.jpg`;
const hash = 'a'.repeat(64);
const json = (body, status = 200) => Response.json(body, {status});

function adapter(method, url, body, cookie) {
  return {method, url, body, headers: {host:'love.invalid', origin:'https://love.invalid', 'x-love-request':'1',
    'content-type':'application/json', ...(cookie ? {cookie} : {})}};
}

function response() {
  return {headers:new Map(), code:200, setHeader(name,value){this.headers.set(name,value);},
    status(code){this.code=code;return this;}, json(payload){this.payload=payload;return this;}};
}

async function call(handler, ...args) {
  const result = response();
  await handler(adapter(...args),result);
  return result;
}

test('travel reserve/finalize retries keep one file and only manage the session author’s record', async () => {
  const previous = globalThis.fetch;
  const oldEnv = {...process.env};
  Object.assign(process.env,{SUPABASE_URL:'https://test.supabase.invalid',SUPABASE_PUBLISHABLE_KEY:'public',
    LOVE_PHOTO_STORAGE_READ_KEY:'fixture-service-key',LOVE_SESSION_SECRET:'test-secret-for-fixtures-32-characters'});
  delete process.env.VERCEL_ENV;
  const from = response();
  setSession(from,{access_token:'member',refresh_token:'refresh',expires_in:3600});
  const cookie = from.headers.get('Set-Cookie').split(';')[0];
  let row, file, photoInserts = 0, deletes = 0, partnerView = false, failDeletion = false;
  globalThis.fetch = async (value, options) => {
    const url = new URL(value), isService = options.headers.Authorization === 'Bearer fixture-service-key';
    if (url.pathname === '/auth/v1/user') return json({id:partnerView ? partner : author});
    if (url.pathname === '/rest/v1/profiles') return json([{id:partnerView ? partner : author,role:partnerView ? 'kaikai' : 'pengpeng'}]);
    if (url.pathname === '/storage/v1/bucket/love-photos') return json({public:false});
    assert(isService);
    if (url.pathname === '/rest/v1/travel_albums') return json([{id:album}]);
    if (url.pathname === '/rest/v1/travel_photos') {
      if (options.method === 'POST') {
        const data=JSON.parse(options.body);
        assert.equal(data.author_id,author);
        assert.equal(url.searchParams.get('on_conflict'),'album_id,author_id,sha256');
        assert(!Object.hasOwn(data,'original_path'));
        if (row) return json([]);
        photoInserts++;
        row = {...data,id,state:'pending',original_path:path};
        return json([row]);
      }
      if (!row || url.searchParams.get('author_id')!=='eq.'+row.author_id) return json([]);
      if (options.method==='PATCH') {
        const state=url.searchParams.get('state');
        if(state && state!=='eq.'+row.state) return json([]);
        Object.assign(row,JSON.parse(options.body));
      }
      if (options.method==='DELETE') { row=null;deletes++; return json([{id}]); }
      return json([row]);
    }
    if (url.pathname==='/storage/v1/object/authenticated/love-photos/'+path) {
      assert.equal(options.method,'HEAD');
      return file ? new Response(null,{headers:{ETag:'"v1"','Content-Type':'image/jpeg','Content-Length':'4'}}) : new Response(null,{status:404});
    }
    if (url.pathname==='/storage/v1/object/love-photos') {
      assert.equal(options.method,'DELETE');
      assert.deepEqual(JSON.parse(options.body).prefixes,[path,'_thumb/v1/'+path+'.webp']);
      assert.equal(row.state,'deleting');
      if (failDeletion) return new Response(null,{status:503});
      file=false; return json([]);
    }
    throw Error('Unexpected endpoint: '+url.pathname);
  };
  const post=(action,body,authentication=cookie)=>call(travel,'POST','/api/travel?action='+action,body,authentication);
  try {
    assert.equal((await call(travel,'GET','/api/travel?action=overview')).code,401);
    const input={city_id:city,type:'image/jpeg',size:4,sha256:hash,path:'untrusted/path'};
    assert.equal((await post('reserve-photo',input)).payload.id,id);
    assert.equal((await post('finalize-photo',{id})).code,409);
    file=true;
    assert.equal((await post('reserve-photo',input)).payload.resume,true);
    assert.equal((await post('finalize-photo',{id})).payload.state,'ready');
    assert.equal((await post('reserve-photo',input)).payload.state,'ready');
    assert.equal(photoInserts,1);
    // An old recovery dialog must not erase a photo archived in another tab.
    assert.equal((await post('delete-photo',{id,confirm:true,expected_state:'pending'})).code,409);
    assert.equal((await post('delete-photo',{id,confirm:true,expected_state:'deleting'})).code,409);
    assert.equal((await post('delete-photo',{id,confirm:true})).code,400);
    assert.equal(row.state,'ready');
    assert(file);
    partnerView=true;
    assert.equal((await post('delete-photo',{id,confirm:true,expected_state:'ready'})).code,404);
    partnerView=false;failDeletion=true;
    assert.equal((await post('delete-photo',{id,confirm:true,expected_state:'ready'})).code,503);
    assert.equal(row.state,'deleting');
    assert(file);
    failDeletion=false;
    assert.equal((await post('delete-photo',{id,confirm:true,expected_state:'deleting'})).code,200);
    assert.equal(deletes,1);
    assert(!file);
    process.env.VERCEL_ENV='preview';
    process.env.SUPABASE_URL='https://oemwxlvdpowjxhipcqil.supabase.co';
    process.env.LOVE_STORAGE_PREVIEW_WRITES='isolated';
    assert.equal((await post('reserve-photo',input)).payload.code,'PREVIEW_READ_ONLY');
  } finally {
    globalThis.fetch=previous;
    for (const key of ['SUPABASE_URL','SUPABASE_PUBLISHABLE_KEY','LOVE_PHOTO_STORAGE_READ_KEY','LOVE_SESSION_SECRET','VERCEL_ENV','LOVE_STORAGE_PREVIEW_WRITES']) {
      if (oldEnv[key]===undefined) delete process.env[key]; else process.env[key]=oldEnv[key];
    }
  }
});

test('strict travel map cover reports missing thumbnail without requesting the original', async () => {
  const previous=globalThis.fetch;
  const before={url:process.env.SUPABASE_URL,key:process.env.SUPABASE_PUBLISHABLE_KEY,secret:process.env.LOVE_SESSION_SECRET};
  Object.assign(process.env,{SUPABASE_URL:'https://test.supabase.invalid',SUPABASE_PUBLISHABLE_KEY:'public',
    LOVE_SESSION_SECRET:'test-secret-for-fixtures-32-characters'});
  const from=response();
  setSession(from,{access_token:'member',refresh_token:'refresh',expires_in:3600});
  const cookie=from.headers.get('Set-Cookie').split(';')[0];
  let requests=0;
  globalThis.fetch=async (value,options)=>{
    requests++;
    assert(value.endsWith('/rest/v1/rpc/love_travel_photo_metadata'));
    assert.deepEqual(JSON.parse(options.body),{photo_ids:[id]});
    return json([{record_id:id,kind:'travel',photo_path:path,original:{type:'image/jpeg',size:4,tag:'v1'},thumbnail:null}]);
  };
  try {
    const result=await call(meta,'POST','/api/photo-meta',{source:'storage',items:[
      {id,kind:'travel',variant:'thumbnail',thumbnailOnly:true},{id,kind:'travel',variant:'thumbnail'}
    ]},cookie);
    assert.equal(result.code,200);
    assert.deepEqual(result.payload.results,[{missingThumbnail:true},{type:'image/jpeg',size:4,variant:'original',version:'v1'}]);
    assert.equal(requests,1);
  } finally {
    globalThis.fetch=previous;
    for (const [key,value] of [['SUPABASE_URL',before.url],['SUPABASE_PUBLISHABLE_KEY',before.key],['LOVE_SESSION_SECRET',before.secret]]) {
      if (value===undefined) delete process.env[key]; else process.env[key]=value;
    }
  }
});

test('catalog names are editable and reselecting a place updates its identity', async t=>{
 const env={...process.env},previous=globalThis.fetch;
 t.after(()=>{globalThis.fetch=previous;process.env=env;});
 Object.assign(process.env,{SUPABASE_URL:'https://test.supabase.invalid',SUPABASE_PUBLISHABLE_KEY:'public',LOVE_PHOTO_STORAGE_READ_KEY:'fixture',LOVE_SESSION_SECRET:'test-secret-for-fixtures-32-characters'});
 const from=response();
 setSession(from,{access_token:'member',refresh_token:'refresh',expires_in:3600});
 const cookie=from.headers.get('Set-Cookie').split(';')[0];
 let row;
 globalThis.fetch=async (url,options)=>{
  if(url.endsWith('/user'))return json({id:author});
  if(url.includes('profiles?'))return json([{id:author,role:'pengpeng'}]);
  if(options.method!=='GET')row={...row,id:city,...JSON.parse(options.body)};
  return json([row]);
 };
 const save=body=>call(travel,'POST','/api/travel?action=save-city',body,cookie);
 const base={country_code:'CN',longitude:104.06,latitude:30.67};
 const first=await save({...base,name:'成都'});
 assert.equal(first.payload.catalog_id,1815286);
 assert.equal((await save({...base,id:city,name:'成都之旅',catalog_id:1815286})).payload.name,'成都之旅');
 assert.equal((await save({...base,id:city,name:'舟山',catalog_id:1886762})).payload.catalog_id,1886762);
 assert.equal((await save({...base,id:city,name:'自定义地点',catalog_id:null})).payload.catalog_id,null);
});
