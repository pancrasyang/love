// Operator-only export for a private import. Keep the original outside the web root.
import {readFileSync,writeFileSync} from 'node:fs';
import {createHash,randomBytes,scryptSync} from 'node:crypto';
import {resolve,relative} from 'node:path';
import {storageThumbnail} from '../server/storage-thumbnail.mjs';
const [source,cover,destination]=process.argv.slice(2);
if(!source||!cover||!destination||!relative(resolve('.'),resolve(destination)).startsWith('..'+(process.platform==='win32'?'\\':'/'))) {
 throw Error('Provide the archived original letter, cover and a new output path outside the repository.');
}
const original=readFileSync(source,'utf8');
const baseline=JSON.parse(readFileSync('tests/baseline.json','utf8'));
if(createHash('sha256').update(original).digest('hex')!==baseline.letter_sha256)throw Error('Original letter differs from the preserved baseline');
const letter_body=/^const text=`([\s\S]*?)`;/m.exec(original)?.[1]?.replaceAll('\\n','\n');
const password=process.env.NEW_LETTER_PASSWORD||/^const password="([^"]+)";/m.exec(original)?.[1];
const thumbnail=await storageThumbnail(readFileSync(cover),{allowLarger:true});
if(!password||!letter_body||!thumbnail)throw Error('Invalid private site material');
const password_salt=randomBytes(16).toString('hex');
const password_hash=scryptSync(password,password_salt,64).toString('hex');
writeFileSync(destination,JSON.stringify({letter_body,password_salt,password_hash,cover_webp:thumbnail.toString('base64')}),{flag:'wx',mode:0o600});
