import {build} from 'esbuild';
import {createHash} from 'node:crypto';
import {builtinModules} from 'node:module';
import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const cwd=fileURLToPath(new URL('.',import.meta.url));
const out=path.resolve(cwd,'../resources/agent-runtime');
const lock=JSON.parse(await fs.readFile(path.join(cwd,'package-lock.json'),'utf8'));
const hash=data=>createHash('sha256').update(data).digest('hex');
const dependencies={};
for (const [key,p] of Object.entries(lock.packages)) {
  if (!key || p.dev) continue;
  if (!p.integrity || !p.resolved || !p.version) throw Error('Unpinned dependency '+key);
  dependencies[key.slice('node_modules/'.length)]={version:p.version,license:p.license??'SEE LICENSE',
    source:p.resolved,integrity:p.integrity};
}
for (const name of ['@mariozechner/pi-ai','@mariozechner/pi-agent-core','esbuild']) {
  const actual=JSON.parse(await fs.readFile(path.join(cwd,'node_modules',name,'package.json'),'utf8'));
  if (actual.version!==lock.packages['node_modules/'+name].version) throw Error('Unexpected '+name);
}
const lf=source=>Buffer.from(source.replaceAll('\r\n','\n'));
const source=async file=>lf(await fs.readFile(file,'utf8'));
const entry=await source(path.join(cwd,'entry.mjs'));
const buildId=hash(Buffer.concat([entry,Buffer.from(JSON.stringify(lock)),await source(fileURLToPath(import.meta.url))])).slice(0,24);
// Use the locked agent loop with a minimal pi-ai surface. Its default provider
// registry imports third-party SDKs and discovers credentials, so omit it entirely.
const pi=path.join(cwd,'node_modules/@mariozechner/pi-ai/dist/utils');
const result=await build({absWorkingDir:cwd,entryPoints:['entry.mjs'],platform:'node',target:'node22.19',
  format:'esm',bundle:true,write:false,metafile:true,legalComments:'inline',
  define:{__BUILD_ID__:JSON.stringify(buildId)},plugins:[{name:'ipc-only',setup(b) {
    b.onResolve({filter:/^@mariozechner\/pi-ai$/},()=>({path:'pi',namespace:'ipc'}));
    b.onLoad({filter:/.*/,namespace:'ipc'},()=>({resolveDir:pi,contents:
      "export * from './event-stream.js';export {validateToolArguments} from './validation.js';export function streamSimple(){throw Error('IPC required')}"}));
  }}]});
for (const {imports} of Object.values(result.metafile.outputs))
  for(const m of imports) if(!builtinModules.includes(m.path.replace(/^node:/,''))) throw Error('External '+m.path);
const bytes=lf(result.outputFiles[0].text);
const manifest={protocol:1,buildId,bundleSha256:hash(bytes),minNodeVersion:'22.19.0',dependencies};
await fs.mkdir(out,{recursive:true});
await fs.writeFile(path.join(out,'runtime-pi.bundle.mjs'),bytes);
const json=JSON.stringify(manifest,null,2)+'\n';
await fs.writeFile(path.join(out,'manifest.json'),json);
console.log({buildId,bytes:bytes.length,manifestSha256:hash(json)});
