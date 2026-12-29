import {scrypt,timingSafeEqual} from 'node:crypto';
import {promisify} from 'node:util';
import {authenticate,csrf,privateResponse,ApiError,upstream,failure} from '../server/session.mjs';
import {storageServiceCredentials} from '../server/storage-photos.mjs';

const derive=promisify(scrypt);
export default async function site(req,res){
 privateResponse(res);
 try {
  if(req.headers['sec-fetch-site']==='cross-site')throw new ApiError(403,'请求来源验证失败','CSRF_REJECTED');
  const asset=new URL(req.url,'https://local.invalid').searchParams.get('asset');
  const cover=asset==='cover'&&req.method==='GET';
  const letter=asset==='letter'&&req.method==='POST';
  if(!cover&&!letter)throw new ApiError(405,'请求方式不支持','SITE_METHOD');
  if(letter)csrf(req);
  await authenticate(req,res);
  const password=req.body?.password;
  if(letter&&(typeof password!=='string'||!password||password.length>256))throw new ApiError(400,'请输入情书密码','LETTER_INPUT');
  const columns=cover?'cover_webp':'password_salt,password_hash,letter_body';
  const response=await upstream('/rest/v1/love_site_private?singleton=eq.true&select='+columns,null,
    {headers:storageServiceCredentials(),redirect:'error'},'SITE_PRIVATE');
  const [row]=response.ok?await response.json():[];
  if(!row)throw new ApiError(503,'内容暂未就绪，请稍后重试','SITE_UNAVAILABLE');
  if(cover){
   res.setHeader('Content-Type','image/webp');
   return res.status(200).end(Buffer.from(row.cover_webp,'base64'));
  }
  const digest=await derive(password,row.password_salt,64);
  if(!timingSafeEqual(digest,Buffer.from(row.password_hash,'hex')))throw new ApiError(403,'密码不正确','LETTER_DENIED');
  return res.status(200).json({text:row.letter_body});
 }catch(error){return failure(res,error);}
}
