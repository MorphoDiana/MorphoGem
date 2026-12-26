// Explicit, local-only conversion for a trusted MorphoGem workshop ZIP. This
// command is never exposed to HTTP, IPC, model arguments or the job queue.
import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {listZipEntryNamesFromFile,readZipEntryFromFile} from '../server/server-zip-directory.mjs';
import {parseSpinePreview} from '../public/spine-preview.mjs';
import {validatePng} from './agent-artifacts.mjs';

const exec=promisify(execFile);
const MiB=1024*1024;
function check(ok,message='Invalid MorphoGem Spine ZIP') {
  if (!ok) throw Error(message);
}
const part=i=>'part_'+String(i+1).padStart(2,'0');

async function readWorkshopZip(file) {
  check((await fs.stat(file)).size<=80*MiB);
  const names=await listZipEntryNamesFromFile(file,{maxEntries:33});
  const raw=await readZipEntryFromFile(file,'skeleton.json',4*MiB);
  check(names && raw);
  const source=JSON.parse(raw.toString('utf8'));
  const {skeleton,skins,slots}=source;
  check(skeleton.spine==='3.8.75' && skeleton.images==='./images/' && skeleton.audio==='./' &&
    skins.length===1 && Object.keys(skins[0].attachments).length===slots.length && slots.length===names.length-1);
  const model=parseSpinePreview(source);
  const images=[];
  let pixels=0,remaining=64*MiB;
  for (const [i,layer] of model.layers.entries()) {
    const name=part(i), entries=skins[0].attachments[name];
    check(slots[i].name===name && slots[i].attachment===name && Object.keys(entries).length===1);
    const region=entries[name];
    check(region.path==null && region.name==null);
    const image=await readZipEntryFromFile(file,layer.path,remaining);
    check(image && image.length>=45 && image.readUInt32BE(16)===region.width && image.readUInt32BE(20)===region.height &&
      region.width<=4096 && region.height<=4096 && image[24]===8 && image[25]===6);
    remaining-=image.length;
    pixels+=region.width*region.height;
    check(pixels<=16777216);
    validatePng(image);
    images.push(image);
  }
  return {source,images};
}

function topology(values,size) {
  const groups=[];
  for (let i=0;i<values.length;i+=size) {
    groups.push(values.slice(i,i+size).sort((a,b)=>a-b).join(','));
  }
  return groups.sort().join('|');
}

// The editor can reorder bones, influences, triangles and animation names,
// omit default values and round numbers. Compare semantic references.
export function verifySpineExport(source,output,atlas) {
  const verify=ok=>check(ok,'Spine 3.8.75 round-trip mismatch');
  const close=(a,b)=>Math.abs(a-b)<.011;
  verify(output.skeleton.spine==='3.8.75' && output.bones.length===source.bones.length &&
    output.slots.length===source.slots.length);
  const byName=new Map(output.bones.map(b=>[b.name,b]));
  for (const bone of source.bones) {
    const b=byName.get(bone.name);
    verify(b && bone.parent===b.parent && close(bone.x??0,b.x??0) && close(bone.y??0,b.y??0));
  }
  const a=parseSpinePreview(source);
  const b=parseSpinePreview({...output,skeleton:source.skeleton});
  const regions=new Set(atlas.split(/\r?\n/).map(s=>s.trim()));
  let meshes=0,frames=0;
  for (const [i,slot] of source.slots.entries()) {
    const other=output.slots[i];
    verify(slot.name===other.name && slot.bone===other.bone && slot.attachment===other.attachment && regions.has(slot.attachment));
    const left=a.layers[i],right=b.layers[i];
    if (!left.mesh) {
      verify(!right.mesh && left.width===right.width && left.height===right.height && close(left.x,right.x) && close(left.y,right.y));
      continue;
    }
    meshes++;
    const p=left.mesh,q=right.mesh;
    const edges=data=>data.skins[0].attachments[slot.name][slot.attachment].edges;
    verify(q && p.points.length===q.points.length && p.uvs.every((v,j)=>close(v,q.uvs[j])) &&
      topology(p.triangles,3)===topology(q.triangles,3) && topology(edges(source),2)===topology(edges(output),2));
    for (const [j,weights] of p.points.entries()) {
      for (const w of weights) {
        const match=q.points[j].find(v=>output.bones[v.bone].name===source.bones[w.bone].name);
        verify(match && close(w.x,match.x) && close(w.y,match.y) && close(w.w,match.w));
      }
    }
  }
  verify(Object.keys(output.animations).length===Object.keys(source.animations).length);
  for (const [name,clip] of Object.entries(source.animations)) {
    for (const [bone,channels] of Object.entries(clip.bones)) {
      for (const [type,keys] of Object.entries(channels)) {
        const track=output.animations[name]?.bones?.[bone]?.[type];
        verify(track?.length===keys.length);
        for (const [i,key] of keys.entries()) {
          frames++;
          for (const [k,v] of Object.entries(key)) {
            const value=track[i][k]??(type==='scale' && k!=='time'?1:0);
            verify(k==='angle' ? close((value-v+540)%360,180) : close(value,v));
          }
        }
      }
    }
  }
  return {spine:output.skeleton.spine,bones:a.bones.length,layers:a.layers.length,meshes,
    animations:a.clips.map(c=>c.name),timelineKeys:frames};
}

export async function createSpineProject(executable,zip,folder) {
  check(path.isAbsolute(executable) && /^(Spine|Spine\.exe|Spine\.com)$/i.test(path.basename(executable)) &&
    (await fs.stat(executable)).isFile(),'Specify the absolute path to your Spine executable');
  const {source,images}=await readWorkshopZip(zip);
  const root=path.resolve(folder);
  // Never merge a new skeleton into a pre-existing user project.
  await fs.mkdir(root);
  const file=name=>path.join(root,name);
  await fs.mkdir(file('images'));
  await fs.mkdir(file('runtime'));
  const write=(name,data)=>fs.writeFile(file(name),data,{flag:'wx'});
  await write('skeleton.json',JSON.stringify(source,null,2));
  for (const [i,image] of images.entries()) await write('images/'+part(i)+'.png',image);
  const edge=Math.max(source.skeleton.width,source.skeleton.height);
  const size=edge>4092?8192:edge>2044?4096:2048;
  await write('export.json',JSON.stringify({class:'export-json',prettyPrint:true,nonessential:true,
    packAtlas:{maxWidth:size,maxHeight:size}}));
  async function run(step,args) {
    try { await exec(executable,args,{cwd:root,windowsHide:true,timeout:120000}); }
    catch { throw Error('Spine '+step+' failed. Check your local 3.8.75 editor and its log.'); }
  }
  await run('import',['-i',file('skeleton.json'),'-o',file('character.spine'),'-r','character']);
  check((await fs.stat(file('character.spine'))).size>0,'Spine project missing');
  await run('export',['-i',file('character.spine'),'-o',file('runtime'),'-e',file('export.json')]);
  const output=JSON.parse(await fs.readFile(file('runtime/character.json'),'utf8'));
  const atlas=await fs.readFile(file('runtime/character.atlas'),'utf8');
  const pages=atlas.split(/\r?\n/).filter(s=>/^character\d*\.png$/.test(s));
  check(pages.length,'Spine atlas page missing');
  for (const page of pages) validatePng(await fs.readFile(file('runtime/'+page)));
  return {project:file('character.spine'),pages:pages.length,...verifySpineExport(source,output,atlas)};
}

if (process.argv[1] && path.resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  try {
    check(process.argv.length===5,'Usage: node scripts/spine-project.mjs <absolute-Spine-executable> <workshop.zip> <new-folder>');
    console.log(JSON.stringify(await createSpineProject(...process.argv.slice(2)),null,2));
  } catch (err) {
    console.error(err.message);
    process.exitCode=1;
  }
}
