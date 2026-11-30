import {ApiError,upstream} from './session.mjs';

export const MAX_ORIGINAL_BYTES=20*1024*1024;
export const MAX_THUMBNAIL_BYTES=512*1024;
export const IMAGE_TYPES=['image/jpeg','image/png','image/webp'];
export const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const STORAGE_READ='/storage/v1/object/authenticated/love-photos/';
export const STORAGE_WRITE='/storage/v1/object/love-photos/';
export const thumbnailPath=path=>'_thumb/v1/'+path+'.webp';

// Resolve and authorize the record with the user's session before reading bytes.
export function readAuthorizedPhoto(path,options={},stage='STORAGE_PHOTO'){
 const key=process.env.LOVE_PHOTO_STORAGE_READ_KEY;
 if(!key)throw new ApiError(503,'私人照片服务尚未配置','PHOTO_STORAGE_CONFIG');
 const credentials=key.startsWith('sb_secret_')?{apikey:key}:{apikey:key,Authorization:'Bearer '+key};
 return upstream(STORAGE_READ+path,null,{...options,redirect:'error',headers:{...options.headers,...credentials}},stage);
}

export function storagePath(path){
 if(typeof path!=='string'||path.length>1024||path.startsWith('_thumb/')||path.split('/').some(s=>!s||s==='.'||s==='..')||/[\\\x00-\x1f?#]/.test(path))return null;
 return path.split('/').map(encodeURIComponent).join('/');
}

export function storageRepresentation(row,variant){
 const original=storagePath(row.photo_path);
 if(!original)return null;
 const thumb=variant==='thumbnail'&&asset(row.thumbnail,thumbnailPath(original),'thumbnail');
 return thumb||asset(row.original,original,'original');
}

function asset(metadata,path,variant){
 const type=metadata?.type,size=Number(metadata?.size),tag=metadata?.tag;
 const match=typeof tag==='string'&&/^(?:"([A-Za-z0-9._-]{1,128})"|([A-Za-z0-9._-]{1,128}))$/.exec(tag);
 if(!match||!IMAGE_TYPES.includes(type)||!Number.isSafeInteger(size)||size<=0||size>(variant==='thumbnail'?MAX_THUMBNAIL_BYTES:MAX_ORIGINAL_BYTES))return null;
 if(variant==='thumbnail'&&type!=='image/webp')return null;
 return {path,type,size,variant,version:match[1]||match[2]};
}

export async function photoRows(items,token){
 const daily_ids=[],spot_ids=[];
 for(const {id,kind} of items)(kind==='daily'?daily_ids:spot_ids).push(id);
 const response=await upstream('/rest/v1/rpc/love_photo_metadata_v4',token,{
  method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({daily_ids,spot_ids})
 },'PHOTO_METADATA');
 if(response.status===404){
  const body=await response.json().catch(()=>null);
  if(['PGRST202','42883'].includes(body?.code))throw new ApiError(410,'照片批量读取尚未启用','MEDIA_STORAGE_CHANGED');
 }
 if(response.status===429)throw Object.assign(new ApiError(429,'照片请求过于频繁','MEDIA_SOURCE_RATE_LIMITED'),{retryAfter:response.headers.get('Retry-After')});
 if(response.status===401||response.status===403)throw new ApiError(401,'照片会话已失效','AUTH_USER');
 if(!response.ok)throw new ApiError(503,'照片信息暂时无法加载','MEDIA_METADATA');
 const rows=await response.json();
 if(!Array.isArray(rows))throw new ApiError(503,'照片信息格式异常','MEDIA_METADATA');
 return rows;
}
