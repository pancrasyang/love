import {storageThumbnail} from '../server/storage-thumbnail.mjs';
import {storagePath,thumbnailPath,STORAGE_READ,STORAGE_WRITE,MAX_ORIGINAL_BYTES,IMAGE_TYPES} from '../server/storage-photos.mjs';

// Default is a read-only inventory. This script is server-side and never logs paths or keys.
const {SUPABASE_URL,SUPABASE_SERVICE_ROLE_KEY}=process.env;
const base=new URL(SUPABASE_URL||'https://invalid.invalid');
const args=process.argv.slice(2),apply=args.includes('--apply');
const project=base.hostname.split('.')[0];
if(base.protocol!=='https:'||!base.hostname.endsWith('.supabase.co')||!SUPABASE_SERVICE_ROLE_KEY||
   args.some(arg=>arg!=='--apply'&&arg!==`--project=${project}`)||apply&&!args.includes(`--project=${project}`)){
 console.error('Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY on the operator machine. For writes use --apply --project=<target ref>.');
 process.exit(1);
}
const headers={apikey:SUPABASE_SERVICE_ROLE_KEY};
if(!SUPABASE_SERVICE_ROLE_KEY.startsWith('sb_secret_'))headers.Authorization='Bearer '+SUPABASE_SERVICE_ROLE_KEY;
const request=(path,options={})=>fetch(new URL(path,base),{...options,redirect:'error',headers:{...headers,...options.headers},signal:AbortSignal.timeout(45000)});
const counts={found:0,existing:0,missing:0,written:0,skipped:0,errors:0};

async function json(path){
 const response=await request(path);
 if(!response.ok){await response.body?.cancel();throw Error('Storage inventory unavailable');}
 return response.json();
}

async function exists(path){
 const response=await request(STORAGE_READ+path,{method:'HEAD'});
 if(response.ok)return true;
 if(![400,404].includes(response.status))throw Error('Thumbnail check failed');
 return false;
}

async function backfill(row,table){
 counts.found++;
 const path=storagePath(row.photo_path);
 if(!path){counts.skipped++;return;}
 const derived=thumbnailPath(path);
 if(await exists(derived)){counts.existing++;return;}
 counts.missing++;
 if(!apply)return;
 const original=await request(STORAGE_READ+path,{headers:{'Accept-Encoding':'identity'}});
 const length=Number(original.headers.get('Content-Length'));
 if(original.status!==200||!Number.isSafeInteger(length)||length<1||length>MAX_ORIGINAL_BYTES||!IMAGE_TYPES.includes(original.headers.get('Content-Type')?.split(';')[0])){
  await original.body?.cancel();throw Error('Unsupported original');
 }
 const bytes=Buffer.from(await original.arrayBuffer());
 if(bytes.length!==length)throw Error('Truncated original');
 const thumb=await storageThumbnail(bytes,{allowLarger:true});
 if(!thumb)throw Error('Thumbnail encoding failed');
 const matches=await json(`/rest/v1/${table}?select=id&id=eq.${row.id}&photo_path=eq.${encodeURIComponent('"'+row.photo_path.replace(/["\\]/g,'\\$&')+'"')}`);
 if(!matches.length){counts.skipped++;return;}
 const upload=await request(STORAGE_WRITE+derived,{method:'POST',headers:{'Content-Type':'image/webp','x-upsert':'false','cache-control':'no-store'},body:thumb});
 await upload.body?.cancel();
 if(upload.ok)counts.written++;
 else if(await exists(derived))counts.existing++;
 else throw Error('Thumbnail write failed');
}

try{
 const bucket=await json('/storage/v1/bucket/love-photos');
 if(bucket.public!==false)throw Error('Expected a private bucket');
 for(const table of ['daily_checkins','spot_checkins']){
  let after='';
  for(;;){
   const rows=await json(`/rest/v1/${table}?select=id,photo_path&and=(photo_path.not.is.null,photo_path.neq.%22%22)&order=id.asc&limit=100${after?'&id=gt.'+after:''}`);
   for(const row of rows){try{await backfill(row,table);}catch{counts.errors++;}}
   if(rows.length<100)break;
   after=rows.at(-1).id;
  }
 }
}catch{counts.errors++;}
console.log(JSON.stringify({mode:apply?'write-missing-thumbnails':'read-only',...counts}));
if(counts.errors)process.exitCode=1;
