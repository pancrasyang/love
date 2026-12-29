const mediaRequests=new Set();
const thumbnailPreparing=new Map();
const thumbnailAttempted=new Set();
async function dailyUploadRequest(body,signal){
 const response=await fetch('/api/storage-upload',{method:'POST',credentials:'same-origin',cache:'no-store',
  headers:{'Content-Type':'application/json','X-Love-Request':'1'},body:JSON.stringify(body),signal});
 const result=await response.json();
 if(!response.ok)throw Object.assign(Error(result.error||'照片上传失败'),{code:result.code});
 return result;
}

async function uploadImage(file,recordId,content){
 if(!file)return {key:null,path:''};
 if(!['image/jpeg','image/png','image/webp'].includes(file.type)||!file.size||file.size>10*1024*1024)throw Error('请选择不超过 10MB 的 JPEG、PNG 或 WebP 照片。');
 const epoch=authEpoch,controller=new AbortController();mediaRequests.add(controller);
 const {signal}=controller;
 const finish=()=>dailyUploadRequest({action:'finish',id:recordId},signal);
 try{
  const submission=content!==undefined;
  const body=await dailyUploadRequest({id:recordId,type:file.type,size:file.size,...(submission?{action:'prepare',content}:{})},signal);
  if(!isCurrent(epoch))throw Error('登录状态已改变');
  if(body.ready)return body;
  if(body.resume){
   try{return await finish();}catch(error){if(error.code!=='DAILY_UPLOAD_MISSING')throw error;}
  }
  const {data:{session},error}=await sb.auth.getSession();
  if(error||!session||!isCurrent(epoch))throw Error('请重新登录');
  let upload;
  try{
   upload=await fetch(body.upload_url,{method:'POST',cache:'no-store',headers:{'Content-Type':file.type,apikey:body.upload_key,
    Authorization:'Bearer '+session.access_token,'x-upsert':'false'},body:file,signal});
   await upload.body?.cancel();
  }catch(error){if(!submission||signal.aborted)throw error;}
  if(!isCurrent(epoch))throw Error('登录状态已改变');
  if(submission)return await finish();
  if(!upload.ok)throw Error('照片上传失败，请稍后重试');
  return {key:null,path:body.path};
 }finally{mediaRequests.delete(controller);}
}

const photoCache=createLovePhotoCache();
const photoJobs=new Map();
const photoBindings=new Map();
const PHOTO_READ_TIMEOUT=60000;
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
 return {startedAt:Date.now(),requests:0,metadataRequests:0,bodyRequests:0,bodyBytes:0,cacheHits:0,cacheMisses:0,cacheWriteFailures:0,failures:0,automaticRetries:0,versionRechecks:0,thumbnailAttempts:0,thumbnailRetries:0,thumbnailFailures:{},thumbnailGenerationMs:[],firstPhotoMs:null,firstViewportMs:null,originalMs:[],thumbnailMs:[],metadataMs:[],storageMs:[]};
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

function temporaryPhotoError(error){
 return !String(error?.code||'').endsWith('_CONFIG')&&(error?.name==='TypeError'||error?.name==='TimeoutError'||
  ['MEDIA_TIMEOUT','MEDIA_TRUNCATED'].includes(error?.code)||[408,425,429,500,502,503,504].includes(error?.status));
}

function retryDelay(response){
 const value=response.headers?.get('Retry-After');
 if(!value)return 0;
 return /^\d+$/.test(value)?Number(value)*1000:Math.max(0,Date.parse(value)-Date.now())||0;
}

function waitForThumbnailRetry(ms,signal){
 return new Promise(resolve=>{
  const finish=()=>{clearTimeout(timer);signal.removeEventListener('abort',finish);resolve();};
  const timer=setTimeout(finish,ms);
  if(signal.aborted)finish();else signal.addEventListener('abort',finish,{once:true});
 });
}

async function preparePhotoThumbnail(id,epoch,kind='daily'){
 const key=kind==='daily'?id:kind+':'+id;
 if(!isCurrent(epoch)||thumbnailPreparing.has(key)||thumbnailAttempted.has(key))return false;
 const controller=new AbortController();mediaRequests.add(controller);
 thumbnailPreparing.set(key,controller);
 thumbnailAttempted.add(key);
 try{
  for(let attempt=0;attempt<=2;attempt++){
   if(controller.signal.aborted||!isCurrent(epoch))return false;
   const began=Date.now(),metrics=photoLoadMetrics;
   metrics.thumbnailAttempts++;
   if(attempt)metrics.thumbnailRetries++;
   let error;
   const request=new AbortController();
   const stop=()=>request.abort(controller.signal.reason);
   controller.signal.addEventListener('abort',stop,{once:true});
   const timer=setTimeout(()=>request.abort(photoError('缩略图生成超时','MEDIA_TIMEOUT')),30000);
   try{
    const response=await fetch('/api/photo-thumbnail',{method:'POST',credentials:'same-origin',cache:'no-store',signal:request.signal,
     headers:{'Content-Type':'application/json','X-Love-Request':'1'},body:JSON.stringify({source:'storage',id,...(kind==='travel'?{kind}:{})})});
    if(response.ok){
     await response.body?.cancel();
     if(!isCurrent(epoch)||controller.signal.aborted)return false;
     if(kind==='travel')window.dispatchEvent(new CustomEvent('travel-thumbnail-ready',{detail:id}));
     for(const suffix of [':thumbnail',':thumbnail-only']){
      const job=photoJobs.get('storage-v1:'+kind+':'+id+suffix);
      if(!job)continue;
      // Revalidate immediately when nothing has started. Keep a displayed or
      // downloading fallback until the next visit instead of fetching twice.
      job.thumbnailUpgrade=true;
      if((job.state==='idle'||job.state==='empty')&&!job.pending){job.state='idle';job.asset=undefined;job.thumbnailUpgrade=false;}
     }
     return true;
    }
    const info=await response.json().catch(()=>({}));
    error=photoError('缩略图生成失败',info.code||'MEDIA_THUMBNAIL_HTTP',response.status);
    error.retryAfter=retryDelay(response);
   }catch(failure){error=request.signal.reason||failure;}
   finally{clearTimeout(timer);controller.signal.removeEventListener('abort',stop);if(metrics===photoLoadMetrics)markPhotoMetric('thumbnailGenerationMs',Date.now()-began);}
   if(controller.signal.aborted||!isCurrent(epoch))return false;
   const code=/^[A-Z][A-Z_0-9]{0,60}$/.test(error?.code||'')?error.code:'NETWORK';
   metrics.thumbnailFailures[code]=(metrics.thumbnailFailures[code]||0)+1;
   if(attempt===2||!(temporaryPhotoError(error)||['MEDIA_THUMBNAIL_BUSY','MEDIA_VERSION'].includes(error?.code))||error.retryAfter>15000)return false;
   await waitForThumbnailRetry(Math.max([650,1800][attempt],error.retryAfter||0),controller.signal);
  }
  return false;
 }
 finally{
  if(thumbnailPreparing.get(key)===controller)thumbnailPreparing.delete(key);
  mediaRequests.delete(controller);
  schedulePhotos();
 }
}

const travelThumbnailQueue=new Map();
let travelThumbnailsActive=0;
function runTravelThumbnailQueue(){
 while(travelThumbnailsActive<2&&travelThumbnailQueue.size){
  const [id,epoch]=travelThumbnailQueue.entries().next().value;
  travelThumbnailQueue.delete(id);
  travelThumbnailsActive++;
  void preparePhotoThumbnail(id,epoch,'travel').finally(()=>{
   travelThumbnailsActive--;
   runTravelThumbnailQueue();
  });
 }
}
function queueTravelThumbnail(id){
 if(!currentProfile||thumbnailAttempted.has('travel:'+id))return;
 travelThumbnailQueue.set(id,authEpoch);
 runTravelThumbnailQueue();
}

function repairMissingThumbnail(job){
 if(job.variant!=='thumbnail'||job.asset?.variant!=='original')return;
 if(job.kind==='travel'){
  if([...job.images].some(img=>img.dataset.photoAuthorId===job.owner))queueTravelThumbnail(job.id);
  return;
 }
 if(job.kind!=='daily')return;
 const record=dailyRecords.find(row=>row.id===job.id);
 if(record?.author_id!==job.owner||!record.photo_path?.startsWith('private/'+job.owner+'/'+job.id+'/'))return;
 void preparePhotoThumbnail(job.id,authEpoch);
}

function photoDescriptor(img){
 const id=img.dataset.legacyId;
 const kind=img.dataset.legacyKind||'daily';
 const thumbnail=img.dataset.photoVariant==='thumbnail';
 const thumbnailOnly=kind==='travel'&&thumbnail&&img.dataset.photoThumbnailOnly==='true';
 const cacheRef='storage-v1:'+kind+':'+id+(thumbnail?':thumbnail':'');
 const ref=thumbnailOnly?cacheRef+'-only':cacheRef;
 const query=new URLSearchParams({source:'legacy',id,kind});
 if(thumbnail)query.set('variant','thumbnail');
 return {id,kind,variant:thumbnail?'thumbnail':'original',ref,cacheRef,thumbnailOnly,url:'/api/photo?'+query,needsBatch:PHOTO_ID.test(id)&&img.dataset.photoLegacyOnly!=='true'};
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
  clearTimeout(job.retryTimer);
  job.cancelRead?.();
  removePhotoURL(job);
 }
 for(const img of photoBindings.keys()){
  photoObserver?.unobserve(img);
  img.onerror=null;
  img.removeAttribute('src');
  if(photoRetryAnchor(img).nextElementSibling?.matches('.photo-retry'))photoRetryAnchor(img).nextElementSibling.remove();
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
  for(const job of photoJobs.values())if(job.state==='ready'||job.state==='empty'||job.state==='error'&&temporaryPhotoError(job.error)){
   job.state='idle';job.asset=undefined;job.retries=0;job.versionRechecked=false;
  }
 }
 photoPaused=false;
 schedulePhotos();
};

function photoError(message,code,status){
 return Object.assign(new Error(message),{code,status});
}

function validPhotoAsset(asset){
 const limit=asset?.variant==='thumbnail'?MAX_THUMBNAIL_SIZE:MAX_PHOTO_SIZE;
 return ['original','thumbnail'].includes(asset?.variant)&&IMAGE_TYPES.includes(asset.type)&&(asset.variant!=='thumbnail'||asset.type==='image/webp')&&
  Number.isSafeInteger(asset.size)&&asset.size>0&&asset.size<=limit&&typeof asset.version==='string'&&/^[A-Za-z0-9._-]{1,128}$/.test(asset.version);
}

function photoVisible(job){
 return [...job.images].some(img=>img.isConnected&&img._photoVisible);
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
 const jobs=visibleJobs();
 if(!photoBatch&&!photoBatchTimer&&jobs.some(awaitingPhotoMetadata)){
  photoBatchTimer=setTimeout(()=>{photoBatchTimer=null;void verifyVisiblePhotos();},18);
 }
 if(photoActive>=PHOTO_CONCURRENCY&&jobs.some(job=>job.variant==='original'&&job.state==='idle'&&job.asset!==undefined)){
  jobs.find(job=>job.state==='loading'&&photoPriority(job)>1)?.cancelRead?.();
 }
 for(const job of jobs)loadVisiblePhoto(job);
 settlePhotoWaiters();
}

function awaitingPhotoMetadata(job){return job.needsBatch&&job.state==='idle'&&!job.pending&&job.asset===undefined;}

function retryPhoto(job,error,{metadata=false,version=false}={}){
 if(version){
  if(job.versionRechecked)return false;
  job.versionRechecked=true;photoLoadMetrics.versionRechecks++;
 }else{
  if(!temporaryPhotoError(error)||(job.retries||0)>=2||error.retryAfter>15000)return false;
  job.retries=(job.retries||0)+1;photoLoadMetrics.automaticRetries++;
 }
 if(metadata)job.asset=undefined;
 job.state='retrying';
 job.retryTimer=setTimeout(()=>{
  job.retryTimer=null;
  if(photoIsCurrent(job)){job.state='idle';schedulePhotos();}
 },version?18:Math.max(job.retries===1?450:1250,error.retryAfter||0));
 return true;
}

function settlePhotoWaiters(){
 if(!photoActive&&!photoBatch&&!photoBatchTimer)photoWaiters.splice(0).forEach(resolve=>resolve());
}

async function verifyVisiblePhotos(){
 if(photoPaused||photoBatch){settlePhotoWaiters();return;}
 const jobs=visibleJobs().filter(awaitingPhotoMetadata).slice(0,20);
 if(!jobs.length){settlePhotoWaiters();return;}
 const controller=new AbortController(),epoch=authEpoch,began=Date.now();photoBatch=controller;
 const timer=setTimeout(()=>controller.abort(photoError('照片核验超时，请重试','MEDIA_TIMEOUT')),15000);
 jobs.forEach(job=>{job.state='checking';});
 photoLoadMetrics.requests++;photoLoadMetrics.metadataRequests++;
 try{
  const response=await fetch('/api/photo-meta',{method:'POST',credentials:'same-origin',cache:'no-store',signal:controller.signal,
   headers:{'Content-Type':'application/json','X-Love-Request':'1'},body:JSON.stringify({source:'storage',items:jobs.map(({id,kind,variant,thumbnailOnly})=>({id,kind,variant,...(thumbnailOnly?{thumbnailOnly}:{})}))})});
  if(!isCurrent(epoch)||photoBatch!==controller)return;
  if(response.status===410){jobs.forEach(job=>{if(job.kind==='travel')showPhotoFailure(job,photoError('旅行照片暂时无法加载','MEDIA_STORAGE_CHANGED',503));else{job.asset=null;job.state='idle';}});return;}
  const body=await response.json();
  if(!isCurrent(epoch)||photoBatch!==controller)return;
  if(!response.ok){
   if(response.status===401&&isSessionFailure(body)){clearPrivateView();showRoleChoices();$('authMessage').textContent='登录已失效，请重新登录。';return;}
   const error=photoError('照片核验暂时失败，请重试',body.code,response.status);error.retryAfter=retryDelay(response);throw error;
  }
  if(!Array.isArray(body.results)||body.results.length!==jobs.length)throw photoError('照片信息格式异常','MEDIA_METADATA');
  for(const [index,job] of jobs.entries()){
   if(!photoIsCurrent(job)||job.state!=='checking')continue;
   const asset=body.results[index];
   if(job.thumbnailOnly&&asset?.variant!=='thumbnail'){
    job.state='empty';removePhotoURL(job);
    for(const img of job.images){img.removeAttribute('src');img.dataset.photoState='empty';}
    continue;
   }
   if(asset?.legacy){job.asset=null;job.state='idle';continue;}
   if(!validPhotoAsset(asset)||job.variant==='original'&&asset.variant!=='original'){
    void photoCache.remove(job.cacheId);
    photoLoadMetrics.failures++;
    showPhotoFailure(job,photoError('照片不存在或已无权访问','MEDIA_NOT_FOUND',404));
    continue;
   }
   job.asset=asset;job.state='idle';
   if(asset.variant==='thumbnail')job.thumbnailUpgrade=false;
   repairMissingThumbnail(job);
  }
 }catch(error){
  if(isCurrent(epoch)&&photoBatch===controller)for(const job of jobs){
   if(!photoIsCurrent(job)||job.state!=='checking')continue;
   const reason=controller.signal.reason||error;
   if(!retryPhoto(job,reason,{metadata:true})){photoLoadMetrics.failures++;showPhotoFailure(job,reason);}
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

function originalCounterpart(job){
 const base='storage-v1:'+job.kind+':'+job.id;
 return base+(job.variant==='original'?':thumbnail':'');
}

async function readStoredAsset(job,controller,ticket,saved){
 const asset=job.asset,variant=asset.variant;
 const version='storage:v1:'+variant+':'+asset.version;
 const matching=value=>value?.version===version&&value.blob.size===asset.size&&value.blob.type===asset.type;
 if(!matching(saved)&&variant==='original'){
  const ref=originalCounterpart(job),other=photoJobs.get(ref);
  saved=other?.blob?{version:other.etag,blob:other.blob}:await photoCache.get(job.owner+'|'+ref);
 }
 if(controller.signal.aborted||!photoIsCurrent(job))return null;
 if(matching(saved)){
  photoLoadMetrics.cacheHits++;
  return {blob:saved.blob,etag:version};
 }
 photoLoadMetrics.cacheMisses++;
 const began=Date.now(),metrics=photoLoadMetrics;
 try{
  if(controller.signal.aborted||!photoIsCurrent(job))return null;
  const query=new URLSearchParams({source:'legacy',id:job.id,kind:job.kind,variant,stored:'1'});
  metrics.requests++;
  const response=await fetch('/api/photo?'+query,{credentials:'same-origin',cache:'no-store',signal:controller.signal});
  if(response.status!==200){
   const info=await response.json().catch(()=>({}));
   if(response.status===401&&photoIsCurrent(job)&&isSessionFailure(info)){clearPrivateView();showRoleChoices();$('authMessage').textContent='登录已失效，请重新登录。';}
   const error=photoError('照片读取失败',info.code,response.status);error.retryAfter=retryDelay(response);throw error;
  }
  return await readVerifiedAsset(response,asset,version,ticket,metrics);
 }finally{if(metrics===photoLoadMetrics)markPhotoMetric('storageMs',Date.now()-began);}
}

async function readVerifiedAsset(response,asset,version,ticket,metrics){
 const etag=response.headers.get('ETag');
 const expected=`W/"${asset.variant}-v1-${asset.version}"`;
 if(etag!==expected){await response.body?.cancel();throw photoError('照片已更新，请重试','MEDIA_VERSION');}
 const type=response.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase();
 if(type!==asset.type){await response.body?.cancel();throw photoError('照片格式异常','MEDIA_FORMAT');}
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
  const error=photoError(info.error||'照片暂时无法加载',info.code||'MEDIA_HTTP_'+response.status,response.status);error.retryAfter=retryDelay(response);throw error;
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

function photoRetryAnchor(img){
 return img.closest('.travel-photo-view')||img;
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
  if(photoRetryAnchor(img).nextElementSibling?.matches('.photo-retry'))photoRetryAnchor(img).nextElementSibling.remove();
 }
}

function showPhotoFailure(job,error){
 job.state='error';
 job.error=error;
 const preserve=temporaryPhotoError(error)&&Boolean(job.blobURL);
 if(!preserve)removePhotoURL(job);
 for(const img of job.images){
  if(!img.isConnected)continue;
  if(!preserve)img.removeAttribute('src');
  img.dataset.photoState='error';
  if(!preserve)img.alt=error.message||'照片暂时无法加载';
  if(job.thumbnailOnly)continue;
  const anchor=photoRetryAnchor(img);
  if(anchor.nextElementSibling?.matches('.photo-retry'))continue;
  const button=document.createElement('button');
  button.type='button';
  button.className='ghost small-button photo-retry';
  button.textContent=anchor===img?'重试照片':'缩略图不可用，重试';
  button.onclick=()=>{
   if(!photoIsCurrent(job)||job.state!=='error')return;
   button.remove();
   job.state='idle';job.asset=undefined;job.retries=0;job.versionRechecked=false;
   schedulePhotos();
  };
  anchor.after(button);
 }
}

function loadVisiblePhoto(job){
 if(photoPaused||!photoIsCurrent(job)||!photoVisible(job))return;
 if(job.state==='ready'){showPhoto(job);return;}
 if(job.state!=='idle'||job.pending||photoActive>=PHOTO_CONCURRENCY||awaitingPhotoMetadata(job))return;
 if(job.asset?.variant==='original'){
  const other=photoJobs.get(originalCounterpart(job));
  if(other?.pending&&other.asset?.variant==='original'&&other.asset.version===job.asset.version)return;
 }
 const controller=new AbortController();
 job.controller=controller;
 job.state='loading';
 job.startedAt=Date.now();photoActive++;
 const timer=setTimeout(()=>controller.abort(photoError('照片加载超时，请重试','MEDIA_TIMEOUT')),PHOTO_READ_TIMEOUT);
 const ownsRead=()=>job.controller===controller;
 const release=()=>{
  if(!ownsRead())return;
  clearTimeout(timer);job.pending=null;job.controller=null;job.cancelRead=null;photoActive--;
 };
 job.cancelRead=()=>{
  if(!ownsRead())return;
  controller.abort();release();job.state='idle';
 };
 job.pending=readPhoto(job,controller).then(result=>{
  if(!ownsRead()||!photoIsCurrent(job))return;
  if(!result||controller.signal.aborted){
   if(controller.signal.reason?.code==='MEDIA_TIMEOUT')throw controller.signal.reason;
   job.state='idle';
   return;
  }
  if(job.blob!==result.blob)removePhotoURL(job);
  job.blob=result.blob;
  job.etag=result.etag;
  job.state='ready';
  job.retries=0;job.versionRechecked=false;
  showPhoto(job);
  if(result.etag&&result.ticket!==undefined){
   const {blob,etag,ticket,variant}=result;
   void photoCache.put({id:job.cacheId,account:job.owner,ref:job.cacheRef,version:etag,mime:blob.type,variant},blob,ticket).then(stored=>{
    if(photoIsCurrent(job)){if(!stored)photoLoadMetrics.cacheWriteFailures++;void updatePhotoCacheStatus();}
   });
  }else if(result.removeSaved){void photoCache.remove(job.cacheId);}
 }).catch(error=>{
  if(!ownsRead()||!photoIsCurrent(job))return;
  const reason=controller.signal.reason||error;
  if(controller.signal.aborted&&reason.code!=='MEDIA_TIMEOUT')return;
  if(job.needsBatch&&job.asset&&['MEDIA_VERSION','MEDIA_NOT_FOUND'].includes(reason.code)&&retryPhoto(job,reason,{metadata:true,version:true}))return;
  if(retryPhoto(job,reason))return;
  photoLoadMetrics.failures++;
  if([403,404].includes(reason.status))void photoCache.remove(job.cacheId);
  showPhotoFailure(job,reason);
 }).finally(()=>{
  if(!ownsRead())return;
  release();
  schedulePhotos();
  if(photoIsCurrent(job))void updatePhotoCacheStatus();
 });
}

// The observer already includes a 300px prefetch margin. Release offscreen
// gallery blobs; re-entry passes through metadata validation and IndexedDB.
function releaseOffscreenTravel(job){
 if(job.kind!=='travel'||job.variant!=='thumbnail'||photoVisible(job))return;
 job.cancelRead?.();
 if(job.state!=='ready')return;
 for(const img of job.images){
  img.removeAttribute('src');delete img.dataset.photoState;
 }
 removePhotoURL(job);
 job.state='idle';job.asset=undefined;job.thumbnailUpgrade=false;
}
const photoObserver=typeof IntersectionObserver==='function'?new IntersectionObserver(entries=>{
 const changed=new Set();
 for(const {target,isIntersecting} of entries){
  target._photoVisible=isIntersecting;
  const job=photoBindings.get(target);
  if(job)changed.add(job);
 }
 for(const job of changed){
  if(photoVisible(job))continue;
  job.cancelRead?.();
  releaseOffscreenTravel(job);
  if(job.thumbnailUpgrade&&['ready','idle'].includes(job.state)){
   job.state='idle';job.asset=undefined;job.thumbnailUpgrade=false;
  }
 }
 schedulePhotos();
},{rootMargin:'300px 0px'}):null;
function updateFallbackVisibility(){
 if(photoObserver)return;
 for(const img of photoBindings.keys()){
  const rect=img.getBoundingClientRect();
  img._photoVisible=rect.bottom>=-300&&rect.top<=innerHeight+300;
 }
 for(const job of photoJobs.values())releaseOffscreenTravel(job);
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
  clearTimeout(job.retryTimer);job.cancelRead?.();
  removePhotoURL(job);
  photoJobs.delete(job.ref);
 }
 for(const img of document.querySelectorAll(PHOTO_SELECTOR)){
  if(photoBindings.has(img))continue;
  const descriptor=photoDescriptor(img);
  let job=photoJobs.get(descriptor.ref);
  if(!job){
   job={...descriptor,owner:photoOwner,cacheId:photoOwner+'|'+descriptor.cacheRef,state:'idle',images:new Set()};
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
   if(recoverFailures&&temporaryPhotoError(job.error)){job.state='idle';job.asset=undefined;job.retries=0;job.versionRechecked=false;}
   else showPhotoFailure(job,job.error);
  }
 }
 schedulePhotos();
 updateFallbackVisibility();
 if(!photoObserver&&(photoActive||photoBatch||photoBatchTimer))await new Promise(resolve=>photoWaiters.push(resolve));
}

async function forgetCachedPhoto(id,kind='daily'){
 const owner=currentProfile?.id;
 if(!owner)return;
 const thumbnailKey=kind==='daily'?id:kind+':'+id;
 thumbnailPreparing.get(thumbnailKey)?.abort();
 thumbnailAttempted.delete(thumbnailKey);
 if(kind==='travel')travelThumbnailQueue.delete(id);
 const ref='storage-v1:'+kind+':'+id;
 for(const key of [ref,ref+':thumbnail',ref+':thumbnail-only']){
  const job=photoJobs.get(key);
  if(!job)continue;
  clearTimeout(job.retryTimer);job.cancelRead?.();removePhotoURL(job);photoJobs.delete(key);
  for(const img of job.images){photoObserver?.unobserve(img);photoBindings.delete(img);img.removeAttribute('src');}
 }
 await photoCache.prune(owner,{removeRefs:[ref,ref+':thumbnail']});
}
async function updatePhotoCacheStatus(){
 const profile=currentProfile;
 const status=$('photoCacheStatus');
 if(!profile||!status||window.loadTravelView)return;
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
 thumbnailAttempted.clear();
 travelThumbnailQueue.clear();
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
function openOriginalPhoto(id,kind='daily',navigation){
 if(!currentProfile||photoPaused)return;
 closeOriginalPhoto();
 const dialog=document.createElement('dialog');
 dialog.className='original-photo-dialog';
 dialog.setAttribute('aria-label','查看原图');
 const close=document.createElement('button');
 close.type='button';
 close.textContent='关闭原图';
 close.onclick=closeOriginalPhoto;
 let img;
 function show(id){
  const next=document.createElement('img');
  next.dataset.legacyId=id;
  next.dataset.legacyKind=kind;
  next._photoVisible=true;
  next.alt='正在加载原图';
  if(img)img.replaceWith(next);else dialog.append(next);
  img=next;
 }
 dialog.append(close);
 show(id);
 if(navigation){
  const controls=document.createElement('div');
  controls.className='original-photo-controls';
  const previous=document.createElement('button'),next=document.createElement('button');
  previous.type=next.type='button';previous.textContent='上一张';next.textContent='下一张';
  const message=document.createElement('span');message.setAttribute('role','status');
  const refresh=()=>{previous.disabled=!navigation.canMove(id,-1);next.disabled=!navigation.canMove(id,1);};
  let moving=false,touch;
  async function move(direction){
   if(moving||!navigation.canMove(id,direction))return;
   moving=true;previous.disabled=next.disabled=true;message.textContent='';
   try{
    const neighbor=await navigation.neighbor(id,direction);
    if(neighbor&&originalPhotoDialog===dialog){id=neighbor;show(id);void hydratePrivatePhotos();}
   }catch{message.textContent='照片列表暂时无法加载，请重试。';}
   finally{moving=false;refresh();}
  }
  previous.onclick=()=>move(-1);next.onclick=()=>move(1);
  dialog.addEventListener('keydown',event=>{
   const direction={ArrowLeft:-1,ArrowRight:1}[event.key];
   if(direction){event.preventDefault();void move(direction);}
  });
  dialog.addEventListener('touchstart',event=>{if(event.touches.length===1)touch=[event.touches[0].clientX,event.touches[0].clientY];},{passive:true});
  dialog.addEventListener('touchend',event=>{
   if(!touch||!event.changedTouches.length)return;
   const {clientX,clientY}=event.changedTouches[0],dx=clientX-touch[0],dy=clientY-touch[1];touch=null;
   if(Math.abs(dx)>55&&Math.abs(dx)>Math.abs(dy)*1.5)void move(dx<0?1:-1);
  },{passive:true});
  refresh();controls.append(previous,message,next);dialog.append(controls);
 }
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
