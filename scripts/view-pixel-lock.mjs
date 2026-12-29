import fs from 'node:fs/promises';
import {canonicalJson,guard,sha256Hex} from './master-schema.mjs';
import {validatePng} from './agent-artifacts.mjs';
import {decodePngToRgba,encodeRgbaPng} from './mask-and-ratio-guides.mjs';

function validateBoxes(boxes) {
  guard(Array.isArray(boxes) && boxes.length>0 && boxes.length<=16);
  for (const box of boxes) {
    guard(Array.isArray(box) && box.length===4 &&
      box.every(v=>Number.isFinite(v) && v>=0 && v<=1) && box[0]<box[2] && box[1]<box[3]);
  }
}

export function validateViewEdit(edit,roles) {
  // Also reject sparse arrays, accessors and non-JSON fields before inspecting the edit.
  canonicalJson(edit,4);
  guard(edit && Object.keys(edit).every(k=>k==='redrawViews' || k==='redrawBoxes'));
  const {redrawViews,redrawBoxes}=edit;
  guard(Array.isArray(redrawViews) && redrawViews.length>0 && redrawViews.length<=roles.length &&
    new Set(redrawViews).size===redrawViews.length && redrawViews.every(role=>roles.includes(role)));
  if (redrawBoxes!==undefined) {
    guard(redrawBoxes && typeof redrawBoxes==='object' && !Array.isArray(redrawBoxes) && Object.keys(redrawBoxes).length);
    for (const [role,boxes] of Object.entries(redrawBoxes)) {
      guard(redrawViews.includes(role));
      validateBoxes(boxes);
    }
  }
  return edit;
}

// Both sources are local aligned PNGs. Verify the saved bytes before using
// their pixels, including hidden RGB in fully transparent regions.
export async function readViewPng(file,expectedHash) {
  const stat=await fs.lstat(file);
  guard(stat.isFile() && stat.nlink===1 && stat.size<=25*1024*1024,'ARTIFACT_CORRUPT');
  const bytes=await fs.readFile(file);
  guard((expectedHash===undefined || sha256Hex(bytes)===expectedHash) &&
    bytes.length>=45 && bytes.readUInt32BE(16)*bytes.readUInt32BE(20)<=16000000,'ARTIFACT_CORRUPT');
  try {
    validatePng(bytes);
    return {...decodePngToRgba(bytes),bytes};
  } catch {guard(false,'ARTIFACT_CORRUPT');}
}

// Aligned views normally have identical canvases. For an older checkpoint
// at a different resolution, interpolate in premultiplied alpha to prevent
// invisible edge colors from leaking into the patch.
function resizedPixel(src,x,y,width,height,out,offset) {
  const u=Math.min(src.width-1,Math.max(0,(x+.5)*src.width/width-.5));
  const v=Math.min(src.height-1,Math.max(0,(y+.5)*src.height/height-.5));
  const ix=Math.floor(u),iy=Math.floor(v),dx=u-ix,dy=v-iy;
  let a=0,r=0,g=0,b=0;
  for (let j=0;j<2;j++) for (let i=0;i<2;i++) {
    const p=4*(Math.min(iy+j,src.height-1)*src.width+Math.min(ix+i,src.width-1));
    const w=(i?dx:1-dx)*(j?dy:1-dy)*src.rgba[p+3];
    a+=w;r+=w*src.rgba[p];g+=w*src.rgba[p+1];b+=w*src.rgba[p+2];
  }
  out[offset]=a?Math.round(r/a):0;
  out[offset+1]=a?Math.round(g/a):0;
  out[offset+2]=a?Math.round(b/a):0;
  out[offset+3]=Math.round(a);
}

function edge(value,size) {
  const scaled=value*size,nearest=Math.round(scaled);
  // Decimal edges such as 0.29 on a 100 px image can land just below
  // an integer. Never unlock an adjacent column due to round-off.
  return Math.abs(scaled-nearest)<=Number.EPSILON*scaled?nearest:scaled;
}

// A review box can straddle two slightly different silhouettes. Look for a
// straight cut introduced by the paste: both neighbouring pixels are solid in
// one source and clear in the other. Real edges in either image do not count.
function cutsSilhouette(base,next,editable,width,height) {
  const limit=Math.max(6,Math.ceil(Math.min(width,height)/160));
  const columns=new Uint16Array(width);
  const cut=(i,j)=>{
    if (editable[i]===editable[j]) return false;
    const a=i*4+3,b=j*4+3;
    return (base[a]>=192 && base[b]>=192 && next[a]<=48 && next[b]<=48) ||
      (next[a]>=192 && next[b]>=192 && base[a]<=48 && base[b]<=48);
  };
  for (let y=0;y<height;y++) {
    let run=0;
    for (let x=0,i=y*width;x<width;x++,i++) {
      run=y && cut(i,i-width)?run+1:0;
      columns[x]=x && cut(i,i-1)?columns[x]+1:0;
      if (run>=limit || columns[x]>=limit) return true;
    }
  }
  return false;
}

export async function lockViewPixels(basePath,candidatePath,outputPath,boxes,{auditRedraw=false}={}) {
  if (boxes!==undefined) validateBoxes(boxes);
  const candidate=await readViewPng(candidatePath);
  if (boxes===undefined) {
    await fs.writeFile(outputPath,candidate.bytes,{flag:'wx'});
    return outputPath;
  }
  const {width,height,rgba}=await readViewPng(basePath);
  const pixels=rgba.slice(),editable=new Uint8Array(width*height);
  const same=candidate.width===width && candidate.height===height;
  // Normalized top-left coordinates. Include every pixel touched by a box,
  // with the rounded right and bottom edges exclusive.
  for (const [x0,y0,x1,y1] of boxes) {
    const left=Math.floor(edge(x0,width)),right=Math.ceil(edge(x1,width));
    const top=Math.floor(edge(y0,height)),bottom=Math.ceil(edge(y1,height));
    guard(left<right && top<bottom);
    for (let y=top;y<bottom;y++) {
      const start=y*width+left,end=y*width+right;
      editable.fill(1,start,end);
      if (same) pixels.set(candidate.rgba.subarray(start*4,end*4),start*4);
      else for (let x=left;x<right;x++) resizedPixel(candidate,x,y,width,height,pixels,4*(y*width+x));
    }
  }
  // Only automatic whole-view reviews may reuse the complete aligned proposal
  // for this direction. Never widen an explicit user edit or a part sheet.
  if (auditRedraw && same && cutsSilhouette(rgba,candidate.rgba,editable,width,height)) {
    await fs.writeFile(outputPath,candidate.bytes,{flag:'wx'});
    return outputPath;
  }
  await fs.writeFile(outputPath,encodeRgbaPng(width,height,pixels),{flag:'wx'});
  const verified=await readViewPng(outputPath);
  guard(verified.width===width && verified.height===height,'ARTIFACT_CORRUPT');
  for (let i=0;i<editable.length;i++) {
    const expected=editable[i]?pixels:rgba;
    for (let c=i*4;c<i*4+4;c++) guard(verified.rgba[c]===expected[c],'ARTIFACT_CORRUPT');
  }
  return outputPath;
}
