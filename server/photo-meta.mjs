import {privateResponse,authenticate,csrf,ApiError,failure} from './session.mjs';
import {withDiagnostics} from './diagnostics.mjs';
import {UUID,photoRows,storageRepresentation} from './storage-photos.mjs';

export async function photoMetaHandler(req,res){return withDiagnostics(res,async()=>{
 privateResponse(res);
 try{
  const session=await authenticate(req,res);
  if(req.body?.source!=='storage')throw new ApiError(410,'请刷新页面以使用原照片存储','MEDIA_STORAGE_CHANGED');
  if(req.method!=='POST')throw new ApiError(405,'请求方式不支持','MEDIA_METHOD');
  csrf(req);
  const items=req.body.items;
  if(!Array.isArray(items)||!items.length||items.length>20||items.some(item=>!UUID.test(item?.id||'')||!['daily','spot'].includes(item.kind)||!['original','thumbnail'].includes(item.variant)))throw new ApiError(400,'照片参数不正确','MEDIA_INPUT');
  const key=item=>item.kind+':'+item.id;
  const rows=new Map((await photoRows([...new Map(items.map(item=>[key(item),item])).values()],session.access_token)).map(row=>[key({id:row.record_id,kind:row.kind}),row]));
  const results=items.map(item=>{
   const row=rows.get(key(item));
   if(!row)return null;
   const asset=storageRepresentation(row,item.variant);
   return asset||(row.photo_url&&!row.photo_path?{legacy:true}:null);
  });
  const direct=process.env.LOVE_PHOTO_DIRECT_READS==='1'&&results.some(r=>r?.path);
  const storage=direct?{origin:new URL(process.env.SUPABASE_URL).origin,key:process.env.SUPABASE_PUBLISHABLE_KEY}:null;
  return res.status(200).json({results,storage});
 }catch(error){return failure(res,error);}
},{photo:true});}
