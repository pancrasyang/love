import {randomUUID,createHash} from 'node:crypto';
import {privateResponse,authenticate,csrf,upstream,ApiError,failure} from './session.mjs';
import {measure,withDiagnostics} from './diagnostics.mjs';
import {requirePreviewWriteTarget} from './storage-target.mjs';
import {storageThumbnail} from './storage-thumbnail.mjs';
import {UUID,photoRows,storagePath,storageRepresentation,thumbnailPath,readAuthorizedPhoto,storageServiceCredentials,STORAGE_WRITE} from './storage-photos.mjs';

async function lease(token,id,claim,acquire,kind){
 const rpc=kind==='travel'?'love_travel_thumbnail_lease':'love_photo_thumbnail_lease';
 const response=await upstream('/rest/v1/rpc/'+rpc,token,{
  method:'POST',headers:{'Content-Type':'application/json'},
  body:JSON.stringify({target_id:id,lease_token:claim,acquire}),signal:AbortSignal.timeout(3500)
 },'THUMBNAIL_LEASE');
 if(!response.ok){await response.body?.cancel();throw new ApiError(503,'缩略图任务暂时不可用','MEDIA_THUMBNAIL_LEASE');}
 return await response.json()===true;
}

export async function photoThumbnailHandler(req,res){return withDiagnostics(res,async()=>{
 privateResponse(res);
 let release;
 try{
  const {access_token:token,user}=await authenticate(req,res);
  if(req.body?.source!=='storage')throw new ApiError(410,'请刷新页面以使用原照片存储','MEDIA_STORAGE_CHANGED');
  if(req.method!=='POST')throw new ApiError(405,'请求方式不支持','MEDIA_METHOD');
  csrf(req);
  requirePreviewWriteTarget();
  const supplied=req.body.id,kind=req.body.kind??'daily';
  if(typeof supplied!=='string'||!UUID.test(supplied)||!['daily','travel'].includes(kind))throw new ApiError(400,'照片参数不正确','MEDIA_INPUT');
  const id=supplied.toLowerCase();
  const items=[{id,kind}];
  const [row]=await photoRows(items,token);
  const path=storagePath(row?.photo_path);
  const ownedPath=kind==='travel'?path?.startsWith(`travel/${user.id}/${id}.`):path?.startsWith(`private/${user.id}/${id}/`);
  if(row?.author_id!==user.id||!ownedPath)throw new ApiError(404,'照片不存在或已删除','MEDIA_NOT_FOUND');
  const asset=storageRepresentation(row,'thumbnail');
  if(asset?.variant==='thumbnail')return res.status(200).json({ready:true});
  if(!asset||asset.size>10*1024*1024)throw new ApiError(415,'原图无法生成缩略图，原图仍可查看','MEDIA_FORMAT');
  const claim=randomUUID();
  if(!await lease(token,id,claim,true,kind)){
   const retry=new ApiError(409,'缩略图已在处理中','MEDIA_THUMBNAIL_BUSY');retry.retryAfter='2';throw retry;
  }
  release=()=>lease(token,id,claim,false,kind);
  const source=await readAuthorizedPhoto(path,{headers:{'Accept-Encoding':'identity'},signal:AbortSignal.timeout(18000)},'STORAGE_ORIGINAL');
  if(source.status!==200||Number(source.headers.get('Content-Length'))!==asset.size||source.headers.get('Content-Type')?.split(';')[0]!==asset.type||source.headers.get('ETag')!==`"${asset.version}"`){
   await source.body?.cancel();
   throw new ApiError(503,'原图读取失败，记录和原图已保留','MEDIA_SOURCE_UNAVAILABLE');
  }
  const original=await measure('photo_body',()=>source.arrayBuffer());
  if(original.byteLength!==asset.size)throw new ApiError(503,'原图传输不完整','MEDIA_TRUNCATED');
  if(kind==='travel'){
   // Hash the bytes already in memory. Never replace an original or trigger a second download.
   const digest=createHash('sha256').update(Buffer.from(original)).digest('hex');
   const filters=new URLSearchParams({id:'eq.'+id,author_id:'eq.'+user.id,version:'eq.'+asset.version,
    state:'eq.ready',select:'sha256'});
   const check=await upstream('/rest/v1/travel_photos?'+filters,null,{
    method:'PATCH',redirect:'error',headers:{...storageServiceCredentials(),'Content-Type':'application/json',Prefer:'return=representation'},
    body:JSON.stringify({verified_sha256:digest})
   },'TRAVEL_DIGEST');
   if(!check.ok)throw new ApiError(503,'完整性信息暂未保存','MEDIA_VERIFY');
   const [stored]=await check.json();
   if(!stored)throw new ApiError(409,'照片状态已变化','MEDIA_VERSION');
   if(stored.sha256!==digest)throw new ApiError(422,'原图校验不一致，已保留文件，请核对原件','MEDIA_HASH_MISMATCH');
  }
  const thumbnail=await measure('photo_thumbnail',()=>storageThumbnail(Buffer.from(original),{allowLarger:true}));
  if(!thumbnail)throw new ApiError(415,'原图无法生成缩略图，记录和原图已保留','MEDIA_THUMBNAIL_ENCODE');
  const [current]=await photoRows(items,token);
  if(current?.author_id!==user.id||current.photo_path!==row.photo_path)throw new ApiError(404,'照片不存在或已删除','MEDIA_NOT_FOUND');
  const latest=storageRepresentation(current,'thumbnail');
  if(latest?.variant==='thumbnail')return res.status(200).json({ready:true});
  if(latest?.version!==asset.version)throw new ApiError(409,'原图已更新，请重新核验','MEDIA_VERSION');
  const write=await upstream(STORAGE_WRITE+thumbnailPath(path),token,{method:'POST',headers:{'Content-Type':'image/webp','x-upsert':'false','cache-control':'no-store'},body:thumbnail,signal:AbortSignal.timeout(8000)},'STORAGE_THUMBNAIL');
  const status=write.status;
  await write.body?.cancel();
  if(!write.ok){
   const [winner]=await photoRows(items,token);
   if(!winner)throw new ApiError(404,'照片不存在或已删除','MEDIA_NOT_FOUND');
   if(storageRepresentation(winner,'thumbnail')?.variant!=='thumbnail'){
    if([400,401,403,404,413,415].includes(status))throw new ApiError(status,'缩略图无法保存，记录和原图已保留','MEDIA_THUMBNAIL_REJECTED');
    throw new ApiError(503,'缩略图保存失败，记录和原图已保留','MEDIA_THUMBNAIL_WRITE');
   }
  }
  return res.status(200).json({ready:true});
 }catch(error){return failure(res,error);}
 finally{if(release)await release().catch(()=>{});}
},{photo:true});}
