import {mkdirSync,rmSync,copyFileSync,cpSync} from 'node:fs';
import {build} from 'esbuild';
rmSync('dist',{recursive:true,force:true});mkdirSync('dist');
for(const file of ['index.html','letter.html'])copyFileSync(file,'dist/'+file);
cpSync('assets','dist/assets',{recursive:true});
await build({entryPoints:['assets/travel/world-map.js'],outfile:'dist/assets/travel/world-map.js',
 bundle:true,minify:true,format:'esm',legalComments:'linked',target:['es2020']});
for(const file of ['LICENSE','NOTICE'])copyFileSync('node_modules/echarts/'+file,'dist/assets/travel/ECHARTS-'+file+'.txt');
console.log('Static site built; server functions remain in api/.');
