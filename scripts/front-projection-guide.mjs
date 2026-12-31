import {bomPartGeometry,normalizePlacementScale} from './agent-artifacts.mjs';
import {encodeRgbaPng} from './mask-and-ratio-guides.mjs';
import {canonicalJson,guard} from './master-schema.mjs';
import {projectView} from './whole-view-prompts.mjs';

export function validFrontLayout(layout) {
  if (!Array.isArray(layout) || !layout.length || layout.length>64) return false;
  try {
    canonicalJson(layout,3);
    return layout.every(item=>{
      if (!item || Object.keys(item).length!==3 ||
          !['shape','bounds','tone'].every(key=>Object.hasOwn(item,key))) return false;
      const {shape,bounds,tone}=item;
      return ['box','ellipse','taper'].includes(shape) &&
        Number.isInteger(tone) && tone>=1 && tone<=5 &&
        Array.isArray(bounds) && bounds.length===4 && bounds.every(n=>Number.isFinite(n) && n>=0 && n<=1) &&
        bounds[0]<bounds[2] && bounds[1]<bounds[3];
    });
  } catch {return false;}
}

const size=1024,side=2*size;
const tones=[0,105,135,164,192,218];
const triple=v=>Array.isArray(v) && v.length===3 && v.every(Number.isFinite);
const dimensions=v=>triple(v) && v.every(n=>n>0);

function frame(w,h) {
  const scale=.88*side/Math.max(w,h);
  return {left:(side-w*scale)/2,top:(side-h*scale)/2,width:w*scale,height:h*scale};
}

// Measured width/depth describes the foreground, excluding any padding
// inside the worker's plan. Keep all primitives in one shared frame.
function fitPlanLayout(layout) {
  const left=Math.min(...layout.map(item=>item.bounds[0]));
  const top=Math.min(...layout.map(item=>item.bounds[1]));
  const width=Math.max(...layout.map(item=>item.bounds[2]))-left;
  const height=Math.max(...layout.map(item=>item.bounds[3]))-top;
  return layout.map(({shape,tone,bounds:[l,t,r,b]})=>({
    shape,tone,bounds:[(l-left)/width,(t-top)/height,(r-left)/width,(b-top)/height],
  }));
}

// A short matte bevel on the lit and shaded edges gives the surfaces
// separation without adding outlines or changing their projected extents.
function bevel(distance,radius,light) {
  if (distance>=radius) return 0;
  const t=1-distance/radius;
  return light*t*(2-t);
}

function drawLayout(pixels,rect,layout) {
  for (const {shape,bounds:[l,t,r,b],tone} of layout) {
    const x0=rect.left+l*rect.width,y0=rect.top+t*rect.height;
    const w=(r-l)*rect.width,h=(b-t)*rect.height;
    const radius=Math.min(8,Math.min(w,h)*.1);
    for (let y=Math.floor(y0);y<y0+h;y++) {
      const v=(y+.5-y0)/h;
      if (v<0 || v>=1) continue;
      const inset=shape==='taper' ? .14*(1-v) : 0;
      for (let x=Math.floor(x0);x<x0+w;x++) {
        const u=(x+.5-x0)/w;
        if (u<inset || u>=1-inset) continue;
        let light=tones[tone]+8*(.5-v)+3*(.5-u);
        if (shape==='ellipse') {
          const dx=2*u-1,dy=2*v-1,q=dx*dx+dy*dy;
          if (q>1) continue;
          light+=6-9*q-6*dy-3*dx+bevel((1-q)*Math.min(w,h)/4,radius,-12*dx-19*dy);
        } else {
          light+=bevel((u-inset)*w,radius,11)+bevel((1-inset-u)*w,radius,-14)+
            bevel(v*h,radius,20)+bevel((1-v)*h,radius,-23);
        }
        pixels[y*side+x]=Math.min(248,Math.round(light));
      }
    }
  }
}

// Local mounts are bottom centres. Apply uniform scale, Blender XYZ Euler
// rotations and translation, then project into the chosen camera.
function projectedBox(part,parts,role) {
  const {dimensions:d,placement:p}=bomPartGeometry(part,parts);
  if (!dimensions(d) || !triple(p?.position)) return;
  const rotation=p.rotation??[0,0,0];
  if (!triple(rotation)) return;
  const [rx,ry,rz]=rotation.map(n=>n*Math.PI/180);
  const scale=normalizePlacementScale(p.scale);
  function screen(xyz) {
    const [right,up,toward]=projectView(role,xyz);
    return [right,-up,-toward];
  }
  function rotate(x,y,z) {
    [y,z]=[y*Math.cos(rx)-z*Math.sin(rx),y*Math.sin(rx)+z*Math.cos(rx)];
    [x,z]=[x*Math.cos(ry)+z*Math.sin(ry),z*Math.cos(ry)-x*Math.sin(ry)];
    [x,y]=[x*Math.cos(rz)-y*Math.sin(rz),x*Math.sin(rz)+y*Math.cos(rz)];
    return screen([x,y,z]);
  }
  const axes=[rotate(1,0,0),rotate(0,1,0),rotate(0,0,1)];
  const edges=axes.map((axis,i)=>axis.map(c=>c*d[i]*scale));
  const corner=screen(p.position).map((c,i)=>c-(edges[0][i]+edges[1][i])/2);
  return {corner,axes,edges};
}

// Rasterize each visible parallelogram directly. A per-sample depth test
// also handles intersecting rotated parts whose centres sort incorrectly.
function drawFace(pixels,depth,origin,a,b,light) {
  const [x0,y0,z0]=origin;
  const det=a[0]*b[1]-b[0]*a[1];
  if (Math.abs(det)<1e-8) return;
  const w=Math.abs(det)/Math.hypot(b[0],b[1]),h=Math.abs(det)/Math.hypot(a[0],a[1]);
  const radius=Math.min(8,Math.min(w,h)*.1);
  const left=Math.floor(x0+Math.min(0,a[0])+Math.min(0,b[0]));
  const right=x0+Math.max(0,a[0])+Math.max(0,b[0]);
  const top=Math.floor(y0+Math.min(0,a[1])+Math.min(0,b[1]));
  const bottom=y0+Math.max(0,a[1])+Math.max(0,b[1]);
  for (let y=top;y<bottom;y++) for (let x=left;x<right;x++) {
    const dx=x+.5-x0,dy=y+.5-y0;
    const u=(dx*b[1]-dy*b[0])/det,v=(dy*a[0]-dx*a[1])/det;
    if (u<0 || u>1 || v<0 || v>1) continue;
    const index=y*side+x,z=z0+u*a[2]+v*b[2];
    if (depth[index]<=z) continue;
    depth[index]=z;
    const du=Math.min(u,1-u)*w,dv=Math.min(v,1-v)*h;
    const [nx,ny]=du<dv?[b[1],-b[0]]:[-a[1],a[0]];
    const sign=Math.sign(det)*((du<dv?u:v)<.5?1:-1);
    const edge=sign*(12*nx+20*ny)/Math.hypot(nx,ny);
    pixels[index]=Math.round(light+8*(.5-y/side)+bevel(Math.min(du,dv),radius,edge));
  }
}

function drawBoxes(pixels,boxes,d,aspect) {
  const range=i=>[
    Math.min(...boxes.map(({corner,edges})=>corner[i]+edges.reduce((n,a)=>n+Math.min(0,a[i]),0))),
    Math.max(...boxes.map(({corner,edges})=>corner[i]+edges.reduce((n,a)=>n+Math.max(0,a[i]),0))),
  ];
  const [left,right]=range(0),[top,bottom]=range(1);
  const w=right-left,h=bottom-top;
  const rect=aspect?frame(aspect,1):frame(d?.[0]??w,d?.[1]??h);
  // Fit only the guide to a measured target. Never stretch candidate pixels.
  const sx=aspect?rect.width/w:Math.min(rect.width/w,rect.height/h);
  const sy=aspect?rect.height/h:sx;
  const depth=new Float64Array(pixels.length).fill(Infinity);
  for (const {corner,axes,edges} of boxes) {
    const centreY=corner[2]+edges.reduce((n,e)=>n+e[2]/2,0);
    const light=173-38*Math.max(-.5,Math.min(.5,centreY/(d?.[2]??Math.max(w,h))));
    const start=[side/2+(corner[0]-(left+right)/2)*sx,side/2+(corner[1]-(top+bottom)/2)*sy,corner[2]];
    const screen=edges.map(([x,y,z])=>[x*sx,y*sy,z]);
    for (const [i,[x,y,z]] of axes.entries()) {
      if (Math.abs(z)<1e-10) continue;
      const origin=z>0?start:start.map((c,k)=>c+screen[i][k]);
      drawFace(pixels,depth,origin,screen[(i+1)%3],screen[(i+2)%3],
        light+Math.sign(z)*(10*x+18*y)-12*(1-Math.abs(z)));
    }
  }
}

// This is a composition aid only. No material colors, annotations, camera
// perspective, cast shadows or inferred structures enter the image.
export function frontProjectionGuide(source,layout,{role='front',aspect}={}) {
  const d=dimensions(source?.dimensions)?source.dimensions:null;
  const parts=source?.parts??[];
  const bounds=d??(parts.length===1 && dimensions(parts[0].dimensions)?parts[0].dimensions:[1,1,1]);
  const [width,height,depth]=projectView(role,bounds).map(Math.abs);
  const envelope=aspect?frame(aspect,1):frame(width,height);
  const pixels=new Uint8Array(side*side).fill(255);
  if (layout!==undefined) {
    guard(validFrontLayout(layout),'INVALID_REQUEST','frontLayout');
    drawLayout(pixels,envelope,role==='top' && aspect?fitPlanLayout(layout):layout);
  } else {
    const boxes=parts.map(part=>projectedBox(part,parts,role)).filter(Boolean);
    if (boxes.length>1 || (parts.length===1 && boxes.length===1))
      drawBoxes(pixels,boxes,d && [width,height,depth],aspect);
    else drawLayout(pixels,envelope,[{shape:'box',bounds:[0,0,1,1],tone:3}]);
  }
  // Supersample the silhouettes, then map neutral values to cool grey clay.
  const rgba=Buffer.alloc(4*size*size,255);
  for (let y=0;y<size;y++) for (let x=0;x<size;x++) {
    const p=2*(side*y+x),out=4*(size*y+x);
    const v=Math.round((pixels[p]+pixels[p+1]+pixels[p+side]+pixels[p+side+1])/4);
    rgba[out]=v-Math.round((255-v)*.09);
    rgba[out+1]=v;
    rgba[out+2]=v+Math.round((255-v)*.10);
  }
  return encodeRgbaPng(size,size,rgba);
}
