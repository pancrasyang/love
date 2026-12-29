import {test} from 'node:test';
import assert from 'node:assert/strict';
import {scryptSync} from 'node:crypto';
import {readFileSync} from 'node:fs';
import site from '../api/site.js';
import {setSession} from '../server/session.mjs';

test('site decoration and private letter require a live member, letter also requires its own password', async t=>{
 const previous=globalThis.fetch;
 const env={...process.env};
 t.after(()=>{globalThis.fetch=previous;process.env=env});
 Object.assign(process.env,{SUPABASE_URL:'https://test.invalid',SUPABASE_PUBLISHABLE_KEY:'test',LOVE_SESSION_SECRET:'a'.repeat(36),LOVE_PHOTO_STORAGE_READ_KEY:'fixture'});
 const shell=readFileSync('letter.html','utf8');
 assert(!shell.includes('const password='));assert(!shell.includes('const text='));
 const password='sample only',salt='a'.repeat(32);
 const hash=scryptSync(password,salt,64).toString('hex');
 let reads=0,member=true;
 globalThis.fetch=async(url,opt)=>{
  if(url.endsWith('/user'))return Response.json({id:'owner'});
  if(url.includes('/profiles?'))return Response.json(member?[{id:'owner',role:'pengpeng'}]:[]);
  assert.equal(opt.headers.apikey,'fixture');reads++;
  return Response.json([{letter_body:'fixture text',password_salt:salt,password_hash:hash,cover_webp:'dGVzdA=='}]);
 };
 const call=async(asset,pwd,loggedIn=true)=>{
  const r={headers:{},setHeader(k,v){this.headers[k]=v},status(code){this.code=code;return this},json(v){this.body=v},end(v){this.body=v}};
  if(loggedIn)setSession(r,{access_token:'user',refresh_token:'refresh'});
  await site({method:asset==='letter'?'POST':'GET',url:'/api/site?asset='+asset,body:{password:pwd},
   headers:{cookie:r.headers['Set-Cookie']?.split(';')[0],origin:'https://test.invalid',host:'test.invalid','x-love-request':'1'}},r);
  assert.equal(r.headers['Cache-Control'],'private, no-store');return r;
 };
 assert.equal((await call('cover',null,false)).code,401);
 assert.equal((await call('letter',password,false)).code,401);
 member=false;assert.equal((await call('letter',password)).code,401);assert.equal(reads,0);
 member=true;
 assert.equal((await call('cover')).body.toString(),'test');
 const failed=await call('letter','wrong');
 assert.equal(failed.code,403);assert(!JSON.stringify(failed.body).includes('fixture text'));
 assert.deepEqual((await call('letter',password)).body,{text:'fixture text'});
});
