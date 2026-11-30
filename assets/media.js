const mediaRequests=new Set();
const thumbnailPreparing=new Map();
async function uploadImage(file,recordId){
 if(!file)return {key:null,path:''};
 if(!['image/jpeg','image/png','image/webp'].includes(file.type)||file.size>10*1024*1024)throw Error('请选择不超过 10MB 的 JPEG、PNG 或 WebP 照片。');
 const epoch=authEpoch,controller=new AbortController();mediaRequests.add(controller);
 try{
  const response=await fetch('/api/storage-upload',{method:'POST',credentials:'same-origin',cache:'no-store',headers:{'Content-Type':'application/json','X-Love-Request':'1'},body:JSON.stringify({id:recordId,type:file.type,size:file.size}),signal:controller.signal});
  const body=await response.json();if(!isCurrent(epoch))throw Error('登录状态已改变');
  if(!response.ok)throw Error(body.error||'照片上传失败');const {data:{session},error}=await sb.auth.getSession();
  if(error||!session||!isCurrent(epoch))throw Error('请重新登录');
  const upload=await fetch(body.upload_url,{method:'POST',cache:'no-store',headers:{'Content-Type':file.type,apikey:body.upload_key,Authorization:'Bearer '+session.access_token,'x-upsert':'false'},body:file,signal:controller.signal});
  await upload.body?.cancel();if(!isCurrent(epoch))throw Error('登录状态已改变');
  if(!upload.ok)throw Error('照片上传失败，请稍后重试');return {key:null,path:body.path};
 }finally{mediaRequests.delete(controller);}
}

const photoCache=createLovePhotoCache();
const photoJobs=new Map();
const photoBindings=new Map();
const PHOTO_READ_TIMEOUT=60000;
const PHOTO_DIRECT_TIMEOUT=10000;
const PHOTO_CONCURRENCY=4;
const MAX_PHOTO_SIZE=20*1024*1024;
const MAX_THUMBNAIL_SIZE=512*1024;
const IMAGE_TYPES=['image/jpeg','image/png','image/webp'];
const PHOTO_SELECTOR='img[data-legacy-id]';
const PHOTO_TAG=/^W\/"[A-Za-z0-9._-]{1,150}"$/;
const PHOTO_ID=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
let photoOwner=null;
let photoPaused=true;
let photoActive=0,photoBatch=null,photoBatchTimer=null,photoWaiters=[];
function newPhotoMetrics(){
 return {startedAt:Date.now(),requests:0,metadataRequests:0,bodyRequests:0,bodyBytes:0,cacheHits:0,cacheMisses:0,cacheWriteFailures:0,failures:0,firstPhotoMs:null,firstViewportMs:null,originalMs:[],thumbnailMs:[],metadataMs:[],storageMs:[],directFallbacks:0};
}
let photoLoadMetrics=newPhotoMetrics();
window.getPhotoLoadMetrics=()=>{
 const {cacheHits,cacheMisses}=photoLoadMetrics;
 return JSON.parse(JSON.stringify({...photoLoadMetrics,cacheHitRate:cacheHits+cacheMisses?cacheHits/(cacheHits+cacheMisses):null}));
};

function markPhotoMetric(key,ms){
 const values=photoLoadMetrics[key];
 if(values.length>=100)values.shift();
 values.push(ms);
}

async function preparePhotoThumbnail(id,epoch){
 if(thumbnailPreparing.has(id))return false;
 const controller=new AbortController();mediaRequests.add(controller);
 thumbnailPreparing.set(id,controller);
 try{
  const response=await fetch('/api/photo-thumbnail',{method:'POST',credentials:'same-origin',cache:'no-store',signal:controller.signal,
   headers:{'Content-Type':'application/json','X-Love-Request':'1'},body:JSON.stringify({source:'storage',id})});
  if(response.ok&&isCurrent(epoch)){
   const job=photoJobs.get('storage-v1:daily:'+id+':thumbnail');
   if(job){job.controller?.abort();job.asset=undefined;job.state='idle';schedulePhotos();}
  }
  await response.body?.cancel();
  return response.ok;
 }catch{return false;}
 finally{
  if(thumbnailPreparing.get(id)===controller)thumbnailPreparing.delete(id);
  mediaRequests.delete(controller);
  schedulePhotos();
 }
}

function photoDescriptor(img){
 const id=img.dataset.legacyId;
 const kind=img.dataset.legacyKind||'daily';
 const thumbnail=img.dataset.photoVariant==='thumbnail';
 const ref='storage-v1:'+kind+':'+id+(thumbnail?':thumbnail':'');
 const query=new URLSearchParams({source:'legacy',id,kind});
 if(thumbnail)query.set('variant','thumbnail');
 return {id,kind,variant:thumbnail?'thumbnail':'original',ref,url:'/api/photo?'+query,needsBatch:PHOTO_ID.test(id)&&img.dataset.photoLegacyOnly!=='true'};
}

function photoIsCurrent(job){
 return currentProfile?.id===job.owner&&photoJobs.get(job.ref)===job&&[...job.images].some(img=>img.isConnected);
}
function removePhotoURL(job){
 if(job.blobURL)URL.revokeObjectURL(job.blobURL);
 job.blobURL=null;
 job.blob=null;
 job.etag=null;
}
function resetPhotoLoads(){
 photoPaused=true;
 photoOwner=null;
 photoBatch?.abort();photoBatch=null;
 clearTimeout(photoBatchTimer);photoBatchTimer=null;
 for(const job of photoJobs.values()){
  job.controller?.abort();
  removePhotoURL(job);
 }
 for(const img of photoBindings.keys()){
  photoObserver?.unobserve(img);
  img.onerror=null;
  img.removeAttribute('src');
  if(img.nextElementSibling?.matches('.photo-retry'))img.nextElementSibling.remove();
 }
 photoJobs.clear();
 photoBindings.clear();
 settlePhotoWaiters();
}

window.pausePhotoLoads=()=>{photoPaused=true;};
window.resumePhotoLoads=owner=>{
 if(photoOwner!==owner){
  resetPhotoLoads();
  photoOwner=owner;
  photoLoadMetrics=newPhotoMetrics();
 }else if(photoPaused){
  for(const job of photoJobs.values())if(job.state==='ready'){job.state='idle';job.asset=undefined;}
 }
 photoPaused=false;
 schedulePhotos();
};

function photoError(message,code,status){
 return Object.assign(new Error(message),{code,status});
}

function acceptsStorage(origin){
 try{const u=new URL(origin);return u.protocol==='https:'&&u.origin===origin&&u.hostname.endsWith('.supabase.co');}catch{return false;}
}

function validPhotoAsset(asset){
 const limit=asset?.variant==='thumbnail'?MAX_THUMBNAIL_SIZE:MAX_PHOTO_SIZE;
 return typeof asset?.path==='string'&&asset.path.split('/').every(part=>{
  try{const value=decodeURIComponent(part);return value&&value!=='.'&&value!=='..'&&!/[\\/?#\x00-\x1f]/.test(value);}catch{return false;}
 })&&
  ['original','thumbnail'].includes(asset.variant)&&IMAGE_TYPES.includes(asset.type)&&(asset.variant!=='thumbnail'||asset.type==='image/webp')&&
  Number.isSafeInteger(asset.size)&&asset.size>0&&asset.size<=limit&&/^[A-Za-z0-9._-]{1,128}$/.test(asset.version);
}

function photoVisible(job){
 return !(job.variant==='thumbnail'&&job.kind==='daily'&&thumbnailPreparing.has(job.id))&&
  [...job.images].some(img=>img.isConnected&&img._photoVisible);
}

function visibleJobs(){
 return [...photoJobs.values()].filter(job=>photoIsCurrent(job)&&photoVisible(job))
  .sort((a,b)=>photoPriority(a)-photoPriority(b));
}

function photoPriority(job){
 if(job.variant==='original')return 0;
 return [...job.images].some(img=>img.isConnected&&img._photoVisible&&img.getBoundingClientRect().top<innerHeight&&img.getBoundingClientRect().bottom>0)?1:2;
}

function schedulePhotos(){
 if(photoPaused){settlePhotoWaiters();return;}
 if(!photoBatch&&!photoBatchTimer&&visibleJobs().some(awaitingPhotoMetadata)){
  photoBatchTimer=setTimeout(()=>{photoBatchTimer=null;void verifyVisiblePhotos();},18);
 }
 for(const job of visibleJobs())loadVisiblePhoto(job);
 settlePhotoWaiters();
}

function awaitingPhotoMetadata(job){return job.needsBatch&&job.state==='idle'&&!job.pending&&job.asset===undefined;}

function settlePhotoWaiters(){
 if(!photoActive&&!photoBatch&&!photoBatchTimer)photoWaiters.splice(0).forEach(resolve=>resolve());
}

async function verifyVisiblePhotos(){
 if(photoPaused||photoBatch){settlePhotoWaiters();return;}
 const jobs=visibleJobs().filter(awaitingPhotoMetadata).slice(0,20);
 if(!jobs.length){settlePhotoWaiters();return;}
 const controller=new AbortController(),epoch=authEpoch,began=Date.now();photoBatch=controller;
 const timer=setTimeout(()=>controller.abort(),15000);
 jobs.forEach(job=>{job.state='checking';});
 photoLoadMetrics.requests++;photoLoadMetrics.metadataRequests++;
 try{
  const response=await fetch('/api/photo-meta',{method:'POST',credentials:'same-origin',cache:'no-store',signal:controller.signal,
   headers:{'Content-Type':'application/json','X-Love-Request':'1'},body:JSON.stringify({source:'storage',items:jobs.map(({id,kind,variant})=>({id,kind,variant}))})});
  if(!isCurrent(epoch)||photoBatch!==controller)return;
  if(response.status===410){jobs.forEach(job=>{job.asset=null;job.state='idle';});return;}
  const body=await response.json();
  if(!isCurrent(epoch)||photoBatch!==controller)return;
  if(!response.ok){
   if(response.status===401&&isSessionFailure(body)){clearPrivateView();showRoleChoices();$('authMessage').textContent='登录已失效，请重新登录。';return;}
   throw photoError('照片核验暂时失败，请重试',body.code,response.status);
  }
  if(!Array.isArray(body.results)||body.results.length!==jobs.length)throw photoError('照片信息格式异常','MEDIA_METADATA');
  const storage=acceptsStorage(body.storage?.origin)&&typeof body.storage.key==='string'?body.storage:null;
  for(const [index,job] of jobs.entries()){
   if(!photoIsCurrent(job)||job.state!=='checking')continue;
   const asset=body.results[index];
   if(asset?.legacy){job.asset=null;job.state='idle';continue;}
   if(!validPhotoAsset(asset)||job.variant==='original'&&asset.variant!=='original'){
    void photoCache.remove(job.cacheId);
    showPhotoFailure(job,photoError('照片不存在或已无权访问','MEDIA_NOT_FOUND',404));
    continue;
   }
   job.asset={...asset,storage};job.state='idle';
  }
 }catch(error){
  if(isCurrent(epoch)&&photoBatch===controller)for(const job of jobs){
   if(photoIsCurrent(job)&&job.state==='checking')showPhotoFailure(job,error);
  }
 }finally{
  clearTimeout(timer);
  if(photoBatch===controller){photoBatch=null;if(isCurrent(epoch))markPhotoMetric('metadataMs',Date.now()-began);}
  schedulePhotos();
 }
}

async function readBody(response,limit,expectedSize,metrics=photoLoadMetrics){
 const rawLength=response.headers.get('Content-Length');
 const length=rawLength===null?null:Number(rawLength);
 if(!response.body||length!==null&&(!Number.isSafeInteger(length)||length<=0||length>limit||expectedSize!=null&&length!==expectedSize)){
  await response.body?.cancel();throw photoError('照片格式或大小异常','MEDIA_FORMAT');
 }
 metrics.bodyRequests++;
 const reader=response.body.getReader(),chunks=[];
 let size=0;
 try{
  for(;;){
   const {done,value}=await reader.read();if(done)break;
   size+=value.byteLength;metrics.bodyBytes+=value.byteLength;
   if(size>limit||expectedSize!=null&&size>expectedSize)throw photoError('照片大小异常','MEDIA_FORMAT');
   chunks.push(value);
  }
 }finally{await reader.cancel().catch(()=>{});}
 if(!size||length!==null&&length!==size||expectedSize!=null&&expectedSize!==size)throw photoError('照片传输不完整，请重试','MEDIA_TRUNCATED');
 return new Blob(chunks,{type:response.headers.get('Content-Type').split(';')[0].trim().toLowerCase()});
}

async function readStoredAsset(job,controller,ticket,saved){
 const asset=job.asset,variant=asset.variant;
 const version='storage:v1:'+variant+':'+asset.version;
 if(saved?.version===version&&saved.blob.size===asset.size&&saved.blob.type===asset.type){
  photoLoadMetrics.cacheHits++;
  return {blob:saved.blob,etag:version};
 }
 photoLoadMetrics.cacheMisses++;
 let response;
 const began=Date.now(),metrics=photoLoadMetrics;
 try{
  if(asset.storage){
   const {data:{session},error}=await sb.auth.getSession();
   if(controller.signal.aborted||!photoIsCurrent(job))return null;
   if(error||session?.user?.id!==job.owner||!session.access_token)throw photoError('无法验证照片会话','MEDIA_SESSION');
   const signal=AbortSignal.any([controller.signal,AbortSignal.timeout(PHOTO_DIRECT_TIMEOUT)]);
   try{
    metrics.requests++;
    response=await fetch(asset.storage.origin+'/storage/v1/object/authenticated/love-photos/'+asset.path,{
     cache:'no-store',credentials:'omit',redirect:'error',referrerPolicy:'no-referrer',signal,
     headers:{apikey:asset.storage.key,Authorization:'Bearer '+session.access_token}
    });
    if(response.status===200)return await readVerifiedAsset(response,asset,version,ticket,false,metrics);
    if(response.status<500){await response.body?.cancel();throw photoError('照片读取失败','MEDIA_HTTP_'+response.status,response.status);}
    await response.body?.cancel();
   }catch(error){if(controller.signal.aborted||error.status||['MEDIA_VERSION','MEDIA_FORMAT'].includes(error.code))throw error;}
   metrics.directFallbacks++;
  }
  if(controller.signal.aborted||!photoIsCurrent(job))return null;
  const query=new URLSearchParams({source:'legacy',id:job.id,kind:job.kind,variant,stored:'1'});
  metrics.requests++;
  response=await fetch('/api/photo?'+query,{credentials:'same-origin',cache:'no-store',signal:controller.signal});
  if(response.status!==200){
   const info=await response.json().catch(()=>({}));
   if(response.status===401&&photoIsCurrent(job)&&isSessionFailure(info)){clearPrivateView();showRoleChoices();$('authMessage').textContent='登录已失效，请重新登录。';}
   throw photoError('照片读取失败',info.code,response.status);
  }
  return await readVerifiedAsset(response,asset,version,ticket,true,metrics);
 }finally{if(metrics===photoLoadMetrics)markPhotoMetric('storageMs',Date.now()-began);}
}

async function readVerifiedAsset(response,asset,version,ticket,proxy,metrics){
 const type=response.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase();
 if(type!==asset.type){await response.body?.cancel();throw photoError('照片格式异常','MEDIA_FORMAT');}
 const etag=response.headers.get('ETag');
 const expected=proxy?`W/"${asset.variant}-v1-${asset.version}"`:`"${asset.version}"`;
 if((proxy||etag!==null)&&etag!==expected){await response.body?.cancel();throw photoError('照片已更新，请重试','MEDIA_VERSION');}
 const blob=await readBody(response,asset.variant==='thumbnail'?MAX_THUMBNAIL_SIZE:MAX_PHOTO_SIZE,asset.size,metrics);
 return {blob,etag:version,ticket,variant:asset.variant};
}

async function readPhoto(job,controller){
 const ticket=await photoCache.ticket();
 const saved=job.blob?{blob:job.blob,version:job.etag}:await photoCache.get(job.cacheId);
 if(controller.signal.aborted||!photoIsCurrent(job))return null;
 if(job.asset)return readStoredAsset(job,controller,ticket,saved);
 const etag=PHOTO_TAG.test(saved?.version||'')?saved.version:null;
 photoLoadMetrics.requests++;
 const response=await fetch(job.url,{
  credentials:'same-origin',cache:'no-store',signal:controller.signal,
  headers:etag?{'X-Photo-If-None-Match':etag}:{}
 });
 if(controller.signal.aborted||!photoIsCurrent(job))return null;
 if(response.status===204&&etag&&response.headers.get('ETag')===etag&&response.headers.has('X-Photo-Request-Id')){
  photoLoadMetrics.cacheHits++;
  return {blob:saved.blob,etag};
 }
 if(response.status!==200){
  const info=await response.json().catch(()=>({}));
  if(!controller.signal.aborted&&photoIsCurrent(job)&&response.status===401&&isSessionFailure(info)){
   clearPrivateView();
   showRoleChoices();
   $('authMessage').textContent='登录已失效，请重新登录。';
  }
  throw photoError(info.error||'照片暂时无法加载',info.code||'MEDIA_HTTP_'+response.status,response.status);
 }
 const type=(response.headers.get('Content-Type')||'').split(';')[0].trim().toLowerCase();
 if(!IMAGE_TYPES.includes(type)){
  await response.body?.cancel();
  throw photoError('照片格式或大小异常','MEDIA_FORMAT');
 }
 photoLoadMetrics.cacheMisses++;
 const blob=await readBody(response,MAX_PHOTO_SIZE);
 if(controller.signal.aborted||!photoIsCurrent(job))return null;
 const receivedTag=response.headers.get('ETag');
 const version=PHOTO_TAG.test(receivedTag||'')?receivedTag:null;
 return {blob,etag:version,ticket,variant:response.headers.get('X-Media-Variant')||job.variant,removeSaved:!version&&Boolean(saved)};
}

function photoPainted(img,job,url){
 if(img._photoMeasured===url)return;
 img._photoMeasured=url;
 const painted=()=>requestAnimationFrame(()=>requestAnimationFrame(()=>{
  if(!photoIsCurrent(job)||img.getAttribute('src')!==url||!img.naturalWidth)return;
  const now=Date.now();
  if(photoLoadMetrics.firstPhotoMs===null)photoLoadMetrics.firstPhotoMs=now-photoLoadMetrics.startedAt;
  markPhotoMetric(job.variant==='thumbnail'?'thumbnailMs':'originalMs',now-job.startedAt);
  const inView=[...photoBindings.keys()].filter(node=>node.isConnected&&node.getBoundingClientRect().top<innerHeight&&node.getBoundingClientRect().bottom>0);
  if(!photoLoadMetrics.firstViewportMs&&inView.length&&inView.every(node=>node.complete&&node.naturalWidth))photoLoadMetrics.firstViewportMs=now-photoLoadMetrics.startedAt;
 }));
 if(img.complete&&img.naturalWidth)painted();else img.addEventListener('load',painted,{once:true});
}

function showPhoto(job){
 if(!job.blob||photoPaused||!photoIsCurrent(job))return;
 if(!job.blobURL)job.blobURL=URL.createObjectURL(job.blob);
 for(const img of job.images){
  if(!img.isConnected||!img._photoVisible)continue;
  if(img.getAttribute('src')!==job.blobURL)img.src=job.blobURL;
  img.alt='私人照片';
  img.dataset.photoState='ready';
  photoPainted(img,job,job.blobURL);
  if(img.nextElementSibling?.matches('.photo-retry'))img.nextElementSibling.remove();
 }
}

function showPhotoFailure(job,error){
 job.state='error';
 job.error=error;
 removePhotoURL(job);
 for(const img of job.images){
  if(!img.isConnected)continue;
  img.removeAttribute('src');
  img.dataset.photoState='error';
  img.alt=error.message||'照片暂时无法加载';
  if(img.nextElementSibling?.matches('.photo-retry'))continue;
  const button=document.createElement('button');
  button.type='button';
  button.className='ghost small-button photo-retry';
  button.textContent='重试照片';
  button.onclick=()=>{
   if(!photoIsCurrent(job)||job.state!=='error')return;
   button.remove();
   job.state='idle';job.asset=undefined;
   schedulePhotos();
  };
  img.after(button);
 }
}

function loadVisiblePhoto(job){
 if(photoPaused||!photoIsCurrent(job)||!photoVisible(job))return;
 if(job.state==='ready'){showPhoto(job);return;}
 if(job.state!=='idle'||job.pending||photoActive>=PHOTO_CONCURRENCY||awaitingPhotoMetadata(job))return;
 const controller=new AbortController();
 job.controller=controller;
 job.state='loading';
 job.startedAt=Date.now();photoActive++;
 let timedOut=false;
 const timer=setTimeout(()=>{timedOut=true;controller.abort();},PHOTO_READ_TIMEOUT);
 job.pending=readPhoto(job,controller).then(result=>{
  if(!photoIsCurrent(job))return;
  if(!result||controller.signal.aborted){
   if(timedOut)throw photoError('照片加载超时，请重试','MEDIA_TIMEOUT');
   job.state='idle';
   return;
  }
  if(job.blob!==result.blob)removePhotoURL(job);
  job.blob=result.blob;
  job.etag=result.etag;
  job.state='ready';
  showPhoto(job);
  if(result.etag&&result.ticket!==undefined){
   const {blob,etag,ticket,variant}=result;
   void photoCache.put({id:job.cacheId,account:job.owner,ref:job.ref,version:etag,mime:blob.type,variant},blob,ticket).then(stored=>{
    if(photoIsCurrent(job)){if(!stored)photoLoadMetrics.cacheWriteFailures++;void updatePhotoCacheStatus();}
   });
  }else if(result.removeSaved){void photoCache.remove(job.cacheId);}
 }).catch(error=>{
  if(!photoIsCurrent(job))return;
  if(controller.signal.aborted&&!timedOut)return;
  photoLoadMetrics.failures++;
  if([403,404].includes(error.status))void photoCache.remove(job.cacheId);
  showPhotoFailure(job,timedOut?photoError('照片加载超时，请重试','MEDIA_TIMEOUT'):error);
 }).finally(()=>{
  clearTimeout(timer);
  job.pending=null;
  job.controller=null;
  photoActive--;
  schedulePhotos();
  if(photoIsCurrent(job))void updatePhotoCacheStatus();
 });
}

const photoObserver=typeof IntersectionObserver==='function'?new IntersectionObserver(entries=>{
 for(const {target,isIntersecting} of entries){
  target._photoVisible=isIntersecting;
 }
 schedulePhotos();
},{rootMargin:'300px 0px'}):null;
function updateFallbackVisibility(){
 if(photoObserver)return;
 for(const img of photoBindings.keys()){
  const rect=img.getBoundingClientRect();
  img._photoVisible=rect.bottom>=-300&&rect.top<=innerHeight+300;
 }
 schedulePhotos();
}

async function hydratePrivatePhotos({recoverFailures=false}={}){
 if(!currentProfile||photoPaused)return;
 for(const [img,job] of photoBindings){
  if(img.isConnected)continue;
  photoObserver?.unobserve(img);
  photoBindings.delete(img);
  job.images.delete(img);
 }
 for(const job of photoJobs.values()){
  if(job.images.size)continue;
  job.controller?.abort();
  removePhotoURL(job);
  photoJobs.delete(job.ref);
 }
 for(const img of document.querySelectorAll(PHOTO_SELECTOR)){
  if(photoBindings.has(img))continue;
  const descriptor=photoDescriptor(img);
  let job=photoJobs.get(descriptor.ref);
  if(!job){
   job={...descriptor,owner:photoOwner,cacheId:photoOwner+'|'+descriptor.ref,state:'idle',images:new Set()};
   photoJobs.set(job.ref,job);
  }
  job.images.add(img);
  photoBindings.set(img,job);
  img.onerror=()=>{
   if(!photoIsCurrent(job)||!job.blobURL)return;
   void photoCache.remove(job.cacheId);
   showPhotoFailure(job,photoError('照片解码失败，请重试','MEDIA_DECODE'));
  };
  photoObserver?.observe(img);
 }
 for(const job of photoJobs.values()){
  if(job.state==='error'){
   if(recoverFailures){job.state='idle';job.asset=undefined;}
   else showPhotoFailure(job,job.error);
  }
 }
 schedulePhotos();
 updateFallbackVisibility();
 if(!photoObserver&&(photoActive||photoBatch||photoBatchTimer))await new Promise(resolve=>photoWaiters.push(resolve));
}

async function forgetCachedPhoto(id){
 const owner=currentProfile?.id;
 if(!owner)return;
 const ref='storage-v1:daily:'+id;
 for(const key of [ref,ref+':thumbnail']){
  const job=photoJobs.get(key);
  if(!job)continue;
  job.controller?.abort();removePhotoURL(job);photoJobs.delete(key);
  for(const img of job.images){photoObserver?.unobserve(img);photoBindings.delete(img);img.removeAttribute('src');}
 }
 await photoCache.prune(owner,{removeRefs:[ref,ref+':thumbnail']});
}
async function updatePhotoCacheStatus(){
 const profile=currentProfile;
 const status=$('photoCacheStatus');
 if(!profile||!status)return;
 const stats=await photoCache.stats();
 if(currentProfile===profile&&status.isConnected){
  status.textContent=stats.available?'本机照片缓存 '+(stats.bytes/1048576).toFixed(1)+'MB / 200MB':'照片缓存暂不可用，使用按需读取';
 }
}
async function clearLocalPhotoCache(broadcast=true){
 const owner=currentProfile?.id;
 resetPhotoLoads();
 await photoCache.clear();
 if(broadcast){try{localStorage.setItem('love-photo-cache-clear',Date.now()+':'+Math.random());}catch{}}
 if(owner&&currentProfile?.id===owner){
  window.resumePhotoLoads(owner);
  await hydratePrivatePhotos();
  await updatePhotoCacheStatus();
 }
}
$('clearPhotoCache')?.addEventListener('click',()=>clearLocalPhotoCache());
window.addEventListener('storage',event=>{if(event.key==='love-photo-cache-clear')clearLocalPhotoCache(false);});
window.addEventListener('scroll',updateFallbackVisibility,true);
window.addEventListener('resize',updateFallbackVisibility);
const clearDailyData=window.clearPrivateData;
window.clearPrivateData=()=>{
 closeOriginalPhoto();
 mediaRequests.forEach(controller=>controller.abort());
 mediaRequests.clear();
 thumbnailPreparing.clear();
 resetPhotoLoads();
 void photoCache.clear();
 clearDailyData?.();
};

let originalPhotoDialog=null;
function closeOriginalPhoto(){
 if(!originalPhotoDialog)return;
 originalPhotoDialog.remove();
 originalPhotoDialog=null;
 hydratePrivatePhotos();
}
function openOriginalPhoto(id,kind='daily'){
 if(!currentProfile||photoPaused)return;
 closeOriginalPhoto();
 const dialog=document.createElement('dialog');
 dialog.className='original-photo-dialog';
 dialog.setAttribute('aria-label','查看原图');
 const close=document.createElement('button');
 close.type='button';
 close.textContent='关闭原图';
 close.onclick=closeOriginalPhoto;
 const img=document.createElement('img');
 img.dataset.legacyId=id;
 img.dataset.legacyKind=kind;
 img._photoVisible=true;
 img.alt='正在加载原图';
 dialog.append(close,img);
 document.body.append(dialog);
 originalPhotoDialog=dialog;
 dialog.addEventListener('cancel',closeOriginalPhoto);
 dialog.showModal();
 hydratePrivatePhotos();
}
$('dailyList').addEventListener('click',event=>{
 const button=event.target.closest('[data-view-photo]');
 if(button)openOriginalPhoto(button.dataset.viewPhoto,button.dataset.photoKind||'daily');
});
