import {ApiError,upstream} from './session.mjs';
import {storageServiceCredentials,UUID,IMAGE_TYPES,storagePath} from './storage-photos.mjs';

async function records(path,method='GET',data){
 const response=await upstream('/rest/v1/'+path,null,{
  method,redirect:'error',headers:{...storageServiceCredentials(),'Content-Type':'application/json',
   Prefer:path==='daily_uploads?on_conflict=id'?'return=representation,resolution=ignore-duplicates':'return=representation'},
  ...(data?{body:JSON.stringify(data)}:{})
 },'DAILY_UPLOAD');
 if(!response.ok)throw new ApiError(503,'待发布记录暂时无法读取，请稍后重试。','DAILY_UPLOAD_STORE');
 return response.json();
}

export async function dailyUpload(body,session){
 const {action,type,size,content}=body;
 const id=typeof body.id==='string'?body.id.toLowerCase():null;
 const actor=session.user.id;
 const mine='author_id=eq.'+actor;
 if(action==='list'){
  const offset=body.offset??0;
  if(!Number.isSafeInteger(offset)||offset<0)throw new ApiError(400,'页码不正确','DAILY_UPLOAD_PAGE');
  return records('daily_uploads?'+mine+'&select=id,content,bytes,created_at&order=created_at.desc,id&limit=50&offset='+offset);
 }
 if(typeof id!=='string'||!UUID.test(id))throw new ApiError(400,'记录编号不正确','DAILY_UPLOAD_ID');
 const scope=mine+'&id=eq.'+id;
 if(action==='discard'&&body.confirm===true){
  // Daily backups are retained. Discard only a still-unpublished reservation.
  await records('daily_uploads?'+scope,'DELETE');
  return {done:true};
 }
 if(action==='finish'){
  const saved=await records('rpc/love_finish_daily_upload','POST',{target:id,actor});
  if(saved!==id)throw new ApiError(409,'尚未找到完整原图，请选择原文件重试。','DAILY_UPLOAD_MISSING');
  return {id,ready:true};
 }
 if(action!=='prepare'||!IMAGE_TYPES.includes(type)||!Number.isInteger(size)||size<1||size>10485760||
    typeof content!=='string'||!content.trim()||content.length>10000)throw new ApiError(400,'请核对文字及照片。','DAILY_UPLOAD_INPUT');
 const bucket=await upstream('/storage/v1/bucket/love-photos',session.access_token,{},'STORAGE_CONFIG');
 if(!bucket.ok||(await bucket.json()).public!==false)throw new ApiError(503,'私人照片存储尚未启用','MEDIA_STORAGE_CONFIG');
 const [saved]=await records('daily_checkins?'+scope+'&select=id');
 if(saved)return {ready:true,id};
 const [created]=await records('daily_uploads?on_conflict=id','POST',{id,author_id:actor,content,mime:type,bytes:size});
 const [row]=created?[created]:await records('daily_uploads?'+scope);
 // A second tab can finish publishing between the first lookup and the reservation.
 if(created||!row){
  const [published]=await records('daily_checkins?'+scope+'&select=id');
  if(published){
   if(created)await records('daily_uploads?'+scope,'DELETE');
   return {ready:true,id};
  }
 }
 if(!row||row.bytes!==size||row.mime!==type||row.content!==content)throw new ApiError(409,'提交内容已变化，请检查待发布记录。','DAILY_UPLOAD_CHANGED');
 return {path:row.path,resume:!created,upload_key:process.env.SUPABASE_PUBLISHABLE_KEY,
  upload_url:process.env.SUPABASE_URL+'/storage/v1/object/love-photos/'+storagePath(row.path)};
}
