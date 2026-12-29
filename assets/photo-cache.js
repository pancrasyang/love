/* Private, account-scoped application cache. HTTP responses remain no-store. */
function createLovePhotoCache({factory,name='love-private-photos-v1',limit=200*1024*1024,ttl=30*86400000,now=()=>Date.now()}={}){
 try{if(factory===undefined)factory=window.indexedDB;}catch{factory=null;}
 const request=r=>new Promise((resolve,reject)=>{r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error);});
 let opening;
 async function database(){
  if(!factory)return null;
  if(!opening)opening=new Promise((resolve,reject)=>{
   const r=factory.open(name,2);
   r.onupgradeneeded=event=>{
    if(event.oldVersion===0){
     for(const store of ['meta','photos','control'])r.result.createObjectStore(store,{keyPath:'id'});
    }
    const meta=r.transaction.objectStore('meta'),control=r.transaction.objectStore('control');
    meta.createIndex('ref',['account','ref']);
    meta.createIndex('expires','expiresAt');
    meta.createIndex('eviction',['priority','lastAccess']);
    const cursor=meta.openCursor();
    let bytes=0;
    cursor.onsuccess=()=>{
     const current=cursor.result;
     if(!current){control.put({id:'bytes',value:bytes});return;}
     const row=current.value;
     bytes+=row.size;
     current.update({...row,priority:Number(row.variant==='thumbnail')});
     current.continue();
    };
   };
   r.onsuccess=()=>{const db=r.result;db.onversionchange=()=>{db.close();opening=null;};resolve(db);};
   r.onerror=()=>reject(r.error);r.onblocked=()=>reject(Error('CACHE_BLOCKED'));
  }).catch(()=>null);
  return opening;
 }
 async function transaction(action){
  const db=await database();if(!db)return null;
  const tx=db.transaction(['meta','photos','control'],'readwrite');
  const finished=new Promise((resolve,reject)=>{tx.oncomplete=resolve;tx.onerror=()=>reject(tx.error);tx.onabort=()=>reject(tx.error||Error('CACHE_ABORTED'));});
  try{const value=await action(Object.fromEntries(['meta','photos','control'].map(k=>[k,tx.objectStore(k)])));await finished;return value;}
  catch(error){try{tx.abort();}catch{}await finished.catch(()=>{});throw error;}
 }
 // Keep accounting in the same read-write transaction as every blob change.
 async function inventory(s){
  let total=(await request(s.control.get('bytes')))?.value||0;
  function drop(row){
   if(!row)return;
   total-=row.size;
   s.meta.delete(row.id);s.photos.delete(row.id);
  }
  function evict(index,shouldRemove){
   return new Promise((resolve,reject)=>{
    const r=s.meta.index(index).openCursor();
    r.onerror=()=>reject(r.error);
    r.onsuccess=()=>{
     const cursor=r.result;
     if(!cursor||!shouldRemove(cursor.value)){resolve();return;}
     drop(cursor.value);cursor.continue();
    };
   });
  }
  return {
   drop,
   async forget(account,ref){
    for(const row of await request(s.meta.index('ref').getAll([account,ref])))drop(row);
   },
   async trim(target){
    const time=now();
    await evict('expires',row=>row.expiresAt<=time);
    if(total>target)await evict('eviction',()=>total>target);
   },
   commit(added=0){s.control.put({id:'bytes',value:total+added});}
  };
 }
 return {
  async ticket(){try{return await transaction(async s=>(await request(s.control.get('generation')))?.value||0);}catch{return null;}},
  async get(id){try{return await transaction(async s=>{
   const meta=await request(s.meta.get(id));if(!meta)return null;
   const data=meta.expiresAt>now()?await request(s.photos.get(id)):null;
   if(!data?.blob||data.blob.size!==meta.size){
    const index=await inventory(s);index.drop(meta);index.commit();return null;
   }
   meta.lastAccess=now();s.meta.put(meta);return {blob:data.blob,...meta};
  });}catch{return null;}},
  async put(meta,blob,ticket){
   if(ticket===null||!blob||blob.size>limit)return false;
   async function save(){return transaction(async s=>{
    const generation=(await request(s.control.get('generation')))?.value||0;if(generation!==ticket)return false;
    const index=await inventory(s);
    index.drop(await request(s.meta.get(meta.id)));
    await index.forget(meta.account,meta.ref);
    await index.trim(limit-blob.size);
    const time=now();
    s.meta.put({...meta,priority:Number(meta.variant==='thumbnail'),size:blob.size,createdAt:time,expiresAt:time+ttl,lastAccess:time});
    s.photos.put({id:meta.id,blob});index.commit(blob.size);
    return true;
   });}
   try{return Boolean(await save());}catch(error){
    if(error?.name!=='QuotaExceededError')return false;
    await this.trim(Math.max(0,limit/2));try{return Boolean(await save());}catch{return false;}
   }
  },
  async remove(id){try{await transaction(async s=>{
   const index=await inventory(s);index.drop(await request(s.meta.get(id)));index.commit();
  });}catch{}},
  async prune(account,{removeRefs=[]}={}){try{await transaction(async s=>{
   const index=await inventory(s);
   for(const ref of new Set(removeRefs))await index.forget(account,ref);
   await index.trim(limit);index.commit();
  });}catch{}},
  async trim(target=limit){try{await transaction(async s=>{
   const index=await inventory(s);await index.trim(target);index.commit();
  });}catch{}},
  async clear(){try{return await transaction(async s=>{
   const value=((await request(s.control.get('generation')))?.value||0)+1;
   s.meta.clear();s.photos.clear();s.control.put({id:'bytes',value:0});s.control.put({id:'generation',value});return value;
  });}catch{return null;}},
  async stats(){try{return await transaction(async s=>({
   count:await request(s.meta.count()),bytes:(await request(s.control.get('bytes')))?.value||0,available:true
  }))||{count:0,bytes:0,available:false};}catch{return {count:0,bytes:0,available:false};}}
 };
}
