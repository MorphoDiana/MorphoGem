import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {unzipSync} from '../public/vendor/fflate.module.js';

const root=fileURLToPath(new URL('../',import.meta.url));
const pack=path.join(root,'resources/vision/cp313-win_amd64');
const site=path.join(pack,'site-packages');
const hash=data=>createHash('sha256').update(data).digest('hex');
const raw=fs.readFileSync(path.join(pack,'manifest.json'));
if (hash(raw)!=='3548a3fedba4f13de15c51a4946fac76b831ae551cd93a6c261fa78c0bdb3060')
  throw Error('Unexpected vision manifest');
const {packages,files,fileCount}=JSON.parse(raw);
const start=Date.now();

function verify(dir) {
  let checked=0;
  function visit(folder,prefix) {
    if (!fs.lstatSync(folder).isDirectory()) throw Error('Invalid directory '+prefix);
    for (const entry of fs.readdirSync(folder,{withFileTypes:true})) {
      const name=prefix+'/'+entry.name,file=path.join(folder,entry.name);
      if (entry.isDirectory()) visit(file,name);
      else {
        if (!entry.isFile() || !Object.hasOwn(files,name) || fs.lstatSync(file).nlink!==1 ||
            hash(fs.readFileSync(file))!==files[name]) throw Error('Vision file mismatch '+name);
        checked++;
      }
    }
  }
  visit(dir,'site-packages');
  if (checked!==fileCount) throw Error('Incomplete vision pack '+checked+'/'+fileCount);
}

async function download(url) {
  const r=await fetch(url,{redirect:'error',signal:AbortSignal.timeout(120000)});
  if (!r.ok) throw Error('Wheel download failed '+r.status);
  return r;
}
async function restore() {
  const tmp=path.join(root,'.codex-tmp');
  const created=fs.mkdirSync(tmp,{recursive:true});
  const stage=fs.mkdtempSync(path.join(tmp,'vision-'));
  try {
    for (const [name,{version,wheel,wheelSha256}] of Object.entries(packages)) {
      const info=await (await download('https://pypi.org/pypi/'+name.replaceAll('_','-')+'/'+version+'/json')).json();
      const row=info.urls.find(f=>f.filename===wheel && f.digests.sha256===wheelSha256);
      if (!row || new URL(row.url).origin!=='https://files.pythonhosted.org') throw Error('Missing pinned wheel '+wheel);
      const bytes=new Uint8Array(await (await download(row.url)).arrayBuffer());
      if (hash(bytes)!==wheelSha256) throw Error('Wheel mismatch '+wheel);
      for (const [rel,data] of Object.entries(unzipSync(bytes,{filter:f=>!f.name.endsWith('/')}))) {
        if (!Object.hasOwn(files,'site-packages/'+rel)) throw Error('Unexpected wheel entry '+rel);
        const file=path.join(stage,rel);
        fs.mkdirSync(path.dirname(file),{recursive:true});
        fs.writeFileSync(file,data,{flag:'wx'});
      }
    }
    verify(stage);
    fs.renameSync(stage,site);
  } finally {
    fs.rmSync(stage,{recursive:true,force:true,maxRetries:3});
    try { if (created) fs.rmdirSync(tmp); } catch (e) { if (!['ENOTEMPTY','ENOENT'].includes(e.code)) throw e; }
  }
}
if (process.argv.slice(2).some(a=>a!=='--verify-only')) throw Error('Expected --verify-only or no arguments');
if (fs.existsSync(site) || process.argv.includes('--verify-only')) verify(site);
else await restore();
console.log('Vision SHA-256 verified '+fileCount+'/'+fileCount+' ('+(Date.now()-start)+' ms)');
