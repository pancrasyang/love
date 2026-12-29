import test from 'node:test';import assert from 'node:assert/strict';import vm from 'node:vm';import {readFileSync} from 'node:fs';import {IDBFactory} from 'fake-indexeddb';
function cache(factory,options={}){const context=vm.createContext({window:{indexedDB:factory},Date,Promise,Error,Object});vm.runInContext(readFileSync('assets/photo-cache.js','utf8'),context);return context.createLovePhotoCache({factory,...options})}
const meta=(id,account='a',ref=id)=>({id,account,ref,version:'v1',mime:'image/jpeg'});
test('IndexedDB photo survives a new page instance, expires after 30 days and cannot cross an account namespace',async()=>{const factory=new IDBFactory();let time=1;const a=cache(factory,{now:()=>time});const ticket=await a.ticket();assert.equal(ticket,0);assert(await a.put(meta('a:key:v1'),new Blob(['abc']),ticket));const next=cache(factory,{now:()=>time});assert.equal(await (await next.get('a:key:v1')).blob.text(),'abc');assert.equal(await next.get('b:key:v1'),null);time+=30*86400000;assert.equal(await next.get('a:key:v1'),null);assert.equal((await next.stats()).bytes,0)});
test('LRU size limit, replacement version and explicit record pruning',async()=>{let time=0;const a=cache(new IDBFactory(),{limit:9,now:()=>++time});const ticket=await a.ticket();await a.put(meta('one','a','ref-one'),new Blob(['111']),ticket);await a.put(meta('two','a','ref-two'),new Blob(['222']),ticket);await a.get('one');await a.put(meta('three'),new Blob(['3333']),ticket);assert.equal(await a.get('two'),null);assert.equal((await a.stats()).bytes,7);await a.put({...meta('one-new','a','ref-one'),version:'v2'},new Blob(['1']),ticket);assert.equal(await a.get('one'),null);await a.prune('a',{removeRefs:['three']});assert.equal((await a.stats()).count,1)});
test('pagination does not prune valid photos that are absent from the current page',async()=>{const a=cache(new IDBFactory());const ticket=await a.ticket();await a.put(meta('page-one','a','r2:first:thumbnail'),new Blob(['1']),ticket);await a.put(meta('page-two','a','r2:later:thumbnail'),new Blob(['2']),ticket);await a.prune('a');assert.equal((await a.stats()).count,2);await a.prune('a',{removeRefs:['r2:first:thumbnail']});assert.equal((await a.stats()).count,1);assert(await a.get('page-two'))});
test('clear in another tab prevents a previously started download from repopulating persistent cache',async()=>{const factory=new IDBFactory(),a=cache(factory),b=cache(factory);const oldTicket=await a.ticket();await b.clear();assert.equal(await a.put(meta('stale'),new Blob(['old']),oldTicket),false);assert.equal((await a.stats()).count,0);assert(await a.put(meta('fresh'),new Blob(['new']),await a.ticket()));await b.clear();assert.equal(await a.get('fresh'),null)});
test('IndexedDB unavailable degrades gracefully without blocking photo reads',async()=>{const a=cache(null);assert.equal(await a.ticket(),null);assert.equal(await a.get('x'),null);assert.equal(await a.put(meta('x'),new Blob(['x']),null),false);assert.equal((await a.stats()).available,false)});
test('blocked IndexedDB getter does not crash the photo module',async()=>{const w={};Object.defineProperty(w,'indexedDB',{get(){throw Error('Storage blocked')}});const context=vm.createContext({window:w,Date,Promise,Error,Object});vm.runInContext(readFileSync('assets/photo-cache.js','utf8'),context);const a=context.createLovePhotoCache();assert.equal((await a.stats()).available,false)});
test('v1 upgrade preserves blob bytes and invalidation generation across tabs',async()=>{
 const factory=new IDBFactory();
 await new Promise((resolve,reject)=>{
  const req=factory.open('love-private-photos-v1',1);
  req.onupgradeneeded=()=>{
   const v1=req.result;
   v1.createObjectStore('control',{keyPath:'id'}).put({id:'generation',value:7});
   v1.createObjectStore('photos',{keyPath:'id'}).put({id:'old',blob:new Blob(['123'])});
   v1.createObjectStore('meta',{keyPath:'id'}).put({...meta('old'),size:3,lastAccess:1,expiresAt:200});
  };
  req.onsuccess=()=>{req.result.close();resolve()};req.onerror=()=>reject(req.error);
 });
 const v2=cache(factory,{now:()=>5,limit:5});
 assert.equal(await v2.ticket(),7);assert.equal((await v2.stats()).bytes,3);
 assert.equal(await (await v2.get('old')).blob.text(),'123');
 assert(await v2.put(meta('new'),new Blob(['1234']),7));
 assert.equal(await v2.get('old'),null);assert.equal((await v2.stats()).bytes,4);
 await v2.remove('new');assert.equal((await v2.stats()).bytes,0);
});
