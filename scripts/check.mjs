import {readFileSync,readdirSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import assert from 'node:assert/strict';
const base=JSON.parse(readFileSync('tests/baseline.json'));
const shell=readFileSync('letter.html','utf8');
assert.equal(createHash('sha256').update(shell).digest('hex'),base.letter_shell_sha256,'Check the private letter template');
assert(!/const (?:password|text)=/.test(shell)&&shell.includes('/api/site?asset=letter'),'Keep the original outside dist');
for (const file of ['index.html','letter.html']) {
 const html=readFileSync(file,'utf8');
 assert(html.trim().endsWith('</html>'),file+' truncated');
 for (const match of html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)) new Function(match[1]);
}
function check(dir){for(const e of readdirSync(dir,{withFileTypes:true})){if(e.name.startsWith('.')||e.name==='node_modules')continue; const f=dir+'/'+e.name; if(e.isDirectory())check(f);else if(/\.(m?js)$/.test(f))execFileSync(process.execPath,['--check',f]);}}
check('.');
execFileSync(process.execPath,['scripts/build-worker.mjs','--check'],{stdio:'inherit'});
execFileSync(process.execPath,['scripts/build-sdk.mjs','--check'],{stdio:'inherit'});
console.log('JS syntax, HTML endings, and private letter shell passed');
