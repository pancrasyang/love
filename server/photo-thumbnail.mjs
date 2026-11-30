import {privateResponse,authenticate,csrf,upstream,ApiError,failure} from './session.mjs';
import {measure,withDiagnostics} from './diagnostics.mjs';
import {requirePreviewWriteTarget} from './storage-target.mjs';
import {storageThumbnail} from './storage-thumbnail.mjs';
import {UUID,photoRows,storagePath,storageRepresentation,thumbnailPath,STORAGE_READ,STORAGE_WRITE} from './storage-photos.mjs';

export async function photoThumbnailHandler(req,res){return withDiagnostics(res,async()=>{
 privateResponse(res);
 try{
  const {access_token:token,user}=await authenticate(req,res);
  if(req.body?.source!=='storage')throw new ApiError(410,'请刷新页面以使用原照片存储','MEDIA_STORAGE_CHANGED');
  if(req.method!=='POST')throw new ApiError(405,'请求方式不支持','MEDIA_METHOD');
  csrf(req);
  requirePreviewWriteTarget();
  const id=req.body.id;
  if(!UUID.test(id||''))throw new ApiError(400,'照片参数不正确','MEDIA_INPUT');
  const items=[{id,kind:'daily'}];
  const [row]=await photoRows(items,token);
  const path=storagePath(row?.photo_path);
  if(row?.author_id!==user.id||!path?.startsWith(`private/${user.id}/${id}/`))throw new ApiError(404,'照片不存在或已删除','MEDIA_NOT_FOUND');
  const asset=storageRepresentation(row,'thumbnail');
  if(asset?.variant==='thumbnail')return res.status(200).json({ready:true});
  if(!asset||asset.size>10*1024*1024)throw new ApiError(503,'原图信息异常','MEDIA_METADATA');
  const source=await upstream(STORAGE_READ+path,token,{headers:{'Accept-Encoding':'identity'}},'STORAGE_ORIGINAL');
  if(source.status!==200||Number(source.headers.get('Content-Length'))!==asset.size||source.headers.get('Content-Type')?.split(';')[0]!==asset.type||source.headers.get('ETag')!==`"${asset.version}"`){
   await source.body?.cancel();
   throw new ApiError(503,'原图读取失败，记录和原图已保留','MEDIA_SOURCE_UNAVAILABLE');
  }
  const original=await measure('photo_body',()=>source.arrayBuffer());
  if(original.byteLength!==asset.size)throw new ApiError(503,'原图传输不完整','MEDIA_TRUNCATED');
  const thumbnail=await measure('photo_thumbnail',()=>storageThumbnail(Buffer.from(original),{allowLarger:true}));
  if(!thumbnail)throw new ApiError(503,'缩略图生成失败，记录和原图已保留','MEDIA_THUMBNAIL_ENCODE');
  const write=await upstream(STORAGE_WRITE+thumbnailPath(path),token,{method:'POST',headers:{'Content-Type':'image/webp','x-upsert':'false','cache-control':'no-store'},body:thumbnail},'STORAGE_THUMBNAIL');
  await write.body?.cancel();
  if(!write.ok){
   const [winner]=await photoRows(items,token);
   if(!winner||storageRepresentation(winner,'thumbnail')?.variant!=='thumbnail')throw new ApiError(503,'缩略图保存失败，记录和原图已保留','MEDIA_THUMBNAIL_WRITE');
  }
  return res.status(200).json({ready:true});
 }catch(error){return failure(res,error);}
},{photo:true});}
