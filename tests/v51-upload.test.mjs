import test from 'node:test';
import assert from 'node:assert/strict';
import {createUploadQueue} from '../assets/travel/upload.js';
import {app} from './browser-harness.mjs';

test('1,000-file queue emits incremental updates, caps concurrency, retains only failures for retry',async t=>{
 let completed=0,initial=0,changes=0,peak=0,active=0,fail=true,latest,rows,idle;
 const old=globalThis.XMLHttpRequest;
 t.after(()=>{globalThis.XMLHttpRequest=old;});
 globalThis.XMLHttpRequest=class {
  upload={};
  open(){} setRequestHeader(){}
  send(){
   peak=Math.max(peak,++active);
   for(let i=1;i<=4;i++)this.upload.onprogress({lengthComputable:true,loaded:i,total:4});
   setImmediate(()=>{active--;this.status=200;this.onload();});
  }
 };
 const q=createUploadQueue({
  signal:new AbortController().signal,session:async()=>'synthetic',
  request:async(action,body)=>{
   if(action==='reserve-photo')return {state:'pending',id:body.sha256};
   if(fail){fail=false;throw Error('offline');}
   return {state:'ready'};
  },
  ready:()=>completed++,update:(items,change,stats)=>{rows=items;latest=stats;if(change)changes++;else initial++;},
  idle:()=>idle()
 });
 await new Promise(resolve=>{idle=resolve;q.start(Array.from({length:1000},(_,i)=>new File([String(i)],i+'.jpg',{type:'image/jpeg'})),'city','')});
 assert.equal(completed,999);assert.equal(initial,1);assert.equal(peak,2);assert.equal(latest.errors,1);
 assert.equal(rows.filter(r=>r.file).length,1);assert(changes<=9000);
 await new Promise(resolve=>{idle=resolve;q.retry(rows.findIndex(r=>r.file))});
 assert.deepEqual(latest,{completed:1000,errors:0,progress:100});assert(!rows.some(r=>r.file));
});
test('travel thumbnails outside the viewport release blobs and revalidate on reentry without a second body', async()=>{
 const a=await app({observer:true});
 try{
  a.login();await a.run('restoreSession()');
  const d=a.w.document;
  const img=d.createElement('img');
  Object.assign(img.dataset,{legacyKind:'travel',legacyId:crypto.randomUUID(),photoVariant:'thumbnail'});
  d.body.append(img);let meta=0,bodies=0;
  a.w.fetch=async url=>{
   if(url==='/api/photo-meta'){meta++;return Response.json({results:[{variant:'thumbnail',type:'image/webp',size:4,version:'v1'}]});}
   bodies++;return new Response('file',{headers:{'Content-Type':'image/webp',ETag:'W/"thumbnail-v1-v1"'}});
  };
  await a.run('hydratePrivatePhotos()');a.visible([0]);await a.idle();await a.run('photoCache.stats()');
  a.visible([]);assert(!img.hasAttribute('src'));assert.equal(a.revoked.length,1);
  a.visible([0]);await a.idle();
  assert.equal(meta,2);assert.equal(bodies,1);assert(img.src);
 }finally{await a.close()}
});
