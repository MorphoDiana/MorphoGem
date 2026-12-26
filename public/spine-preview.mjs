// Local preview of MorphoGem's Spine 3.8 exports. No external image resolution.
import {inspectImage,unzip} from './mgem-project.mjs';
import {IDENTITY,applyAffine,multiply} from './live2d/rig-evaluator.mjs';
import {onLocaleChange,tr} from './i18n.mjs';

const check=ok=>{
  if (!ok) throw Error(tr('无法预览该 Spine 任务的结果。','Cannot preview this Spine job result.'));
};
const number=n=>Number.isFinite(n) && Math.abs(n)<=65536;
const size=n=>Number.isInteger(n) && n>0 && n<=4096;
const key=s=>typeof s==='string' && s.length>0 && s.length<=128;
const list=(a,max)=>Array.isArray(a) && a.length>0 && a.length<=max;

// The packed vertices contain a variable number of bone-local positions per UV.
function readMesh({uvs,vertices,triangles},boneCount) {
  check(list(uvs,256) && uvs.length%2===0 && uvs.every(v=>number(v) && v>=0 && v<=1));
  check(list(triangles,768) && triangles.length%3===0 &&
    triangles.every(i=>Number.isInteger(i) && i>=0 && i<uvs.length/2));
  check(list(vertices,8192));
  let at=0;
  const points=[];
  for (let i=0;i<uvs.length;i+=2) {
    const count=vertices[at++],weights=[];
    check(Number.isInteger(count) && count>0 && count<=boneCount);
    let sum=0;
    for (let j=0;j<count;j++) {
      const bone=vertices[at++],x=vertices[at++],y=vertices[at++],w=vertices[at++];
      check(Number.isInteger(bone) && bone>=0 && bone<boneCount &&
        number(x) && number(y) && number(w) && w>=0 && w<=1);
      weights.push({bone,x,y,w});
      sum+=w;
    }
    check(Math.abs(sum-1)<0.001);
    points.push(weights);
  }
  check(at===vertices.length);
  return {points,uvs,triangles};
}

export function parseSpinePreview({skeleton,bones,slots,skins,animations}) {
  check(size(skeleton.width) && size(skeleton.height) && list(bones,65) && list(slots,32));
  const ids=new Map();
  const rig=bones.map(({name,parent,x=0,y=0,length=0},index)=>{
    check(key(name) && !ids.has(name) && (index ? ids.has(parent) : !parent));
    check(number(x) && number(y) && number(length));
    ids.set(name,index);
    return {parent:ids.get(parent),x,y,length};
  });
  const skin=skins.find(s=>s.name==='default')?.attachments;
  const layers=slots.map(({name,bone,attachment})=>{
    check(key(name) && ids.has(bone) && typeof attachment==='string' && /^part_\d{2}$/.test(attachment));
    check(Object.hasOwn(skin,name) && Object.hasOwn(skin[name],attachment));
    const data=skin[name][attachment];
    const path='images/'+attachment+'.png';
    if (data.type==='mesh') return {path,mesh:readMesh(data,rig.length)};
    const {x=0,y=0,width,height,type='region'}=data;
    check(type==='region' && number(x) && number(y) && size(width) && size(height));
    return {path,bone:ids.get(bone),x,y,width,height};
  });
  const clips=Object.entries(animations).map(([name,anim])=>{
    check(key(name));
    const tracks=[];
    let duration=0;
    for (const [bone,track] of Object.entries(anim.bones)) {
      check(ids.has(bone));
      for (const [type,keys] of Object.entries(track)) {
        check(['rotate','translate','scale'].includes(type) && list(keys,60));
        let previous=-1;
        const base=type==='scale'?1:0;
        for (const {time=0,angle=0,x=base,y=base} of keys) {
          check(number(time) && time>=0 && time<=30 && time>previous && number(angle) && number(x) && number(y));
          if (type==='scale') check(x>=.25 && x<=3 && y>=.25 && y<=3);
          previous=time;
        }
        duration=Math.max(duration,previous);
      }
      tracks[ids.get(bone)]=track;
    }
    check(duration>0);
    return {name,duration,tracks};
  });
  check(list(clips,4));
  return {width:skeleton.width,height:skeleton.height,bones:rig,layers,clips};
}

function sample(keys,t,field,base=0) {
  if (!keys || t<(keys[0].time ?? 0)) return base;
  const i=keys.findIndex(k=>k.time>t);
  if (i===-1) return keys.at(-1)[field] ?? base;
  const from=keys[i-1],to=keys[i],start=from.time ?? 0;
  const a=from[field] ?? base;
  let delta=(to[field] ?? base)-a;
  if (field==='angle') {
    delta%=360;
    if (delta>180) delta-=360;
    if (delta< -180) delta+=360;
  }
  return a+delta*(t-start)/(to.time-start);
}

// Compose the hierarchy in Spine's Y-up space. Only the canvas flips the Y axis.
export function poseSpinePreview(model,clip,t) {
  const bones=[];
  for (const {parent,x,y} of model.bones) {
    const {rotate,translate,scale}=clip.tracks[bones.length] || {};
    const a=sample(rotate,t,'angle')*Math.PI/180,cos=Math.cos(a),sin=Math.sin(a);
    const sx=sample(scale,t,'x',1),sy=sample(scale,t,'y',1);
    bones.push(multiply(bones[parent] || IDENTITY,{
      a:cos*sx,b:sin*sx,c:-sin*sy,d:cos*sy,
      tx:x+sample(translate,t,'x'),ty:y+sample(translate,t,'y'),
    }));
  }
  const vertices=model.layers.map(layer=>layer.mesh?.points.map(weights=>{
    let x=0,y=0;
    for (const weight of weights) {
      const p=applyAffine(bones[weight.bone],weight);
      x+=p.x*weight.w;
      y+=p.y*weight.w;
    }
    return {x,y};
  }));
  return {bones,vertices};
}

function drawMesh(ctx,image,{uvs,triangles},vertices,zoom) {
  for (let i=0;i<triangles.length;i+=3) {
    const p=triangles[i],q=triangles[i+1],r=triangles[i+2];
    const u=uvs[p*2],v=uvs[p*2+1];
    const du=uvs[q*2]-u,dv=uvs[q*2+1]-v,eu=uvs[r*2]-u,ev=uvs[r*2+1]-v;
    const det=du*ev-dv*eu;
    const P=vertices[p],Q=vertices[q],R=vertices[r];
    const dx=Q.x-P.x,dy=Q.y-P.y,ex=R.x-P.x,ey=R.y-P.y;
    const area=Math.abs(dx*ey-dy*ex);
    if (!det || !area) continue;
    // Expand only the clip by half a device pixel to cover antialiased seams.
    const pq=Math.hypot(dx,dy),pr=Math.hypot(ex,ey),qr=Math.hypot(dx-ex,dy-ey);
    const length=pq+pr+qr;
    const cx=(P.x*qr+Q.x*pr+R.x*pq)/length,cy=(P.y*qr+Q.y*pr+R.y*pq)/length;
    const pad=Math.min(0.25,0.5*length/(area*zoom));
    ctx.save();
    ctx.beginPath();
    for (const {x,y} of [P,Q,R]) ctx.lineTo(x+(x-cx)*pad,y+(y-cy)*pad);
    ctx.clip();
    // Map texture coordinates to the posed triangle through its two edge vectors.
    const a=(dx*ev-ex*dv)/det,b=(dy*ev-ey*dv)/det,c=(ex*du-dx*eu)/det,d=(ey*du-dy*eu)/det;
    ctx.transform(a/image.width,b/image.width,c/image.height,d/image.height,P.x-a*u-c*v,P.y-b*u-d*v);
    ctx.drawImage(image,0,0);
    ctx.restore();
  }
}

function paint(canvas,model,clip,time,showBones) {
  const {width:w,height:h}=canvas;
  const zoom=0.9*Math.min(w/model.width,h/model.height);
  const {bones,vertices}=poseSpinePreview(model,clip,time);
  const ctx=canvas.getContext('2d');
  ctx.resetTransform();
  ctx.clearRect(0,0,w,h);
  ctx.setTransform(zoom,0,0,-zoom,(w-model.width*zoom)/2,(h+model.height*zoom)/2);
  ctx.strokeStyle='#ffffff30';
  ctx.lineWidth=1/zoom;
  ctx.strokeRect(0,0,model.width,model.height);
  model.layers.forEach(({mesh,image,bone,x,y,width,height},i)=>{
    if (mesh) return drawMesh(ctx,image,mesh,vertices[i],zoom);
    const m=bones[bone];
    ctx.save();
    ctx.transform(m.a,m.b,-m.c,-m.d,m.tx,m.ty);
    ctx.drawImage(image,x-width/2,-y-height/2,width,height);
    ctx.restore();
  });
  if (!showBones) return;
  const unit=w/canvas.clientWidth/zoom;
  ctx.lineWidth=1.5*unit;
  ctx.strokeStyle='#70eaff';
  ctx.fillStyle='#103a4e';
  bones.forEach(({tx,ty,a,b},i)=>{
    const parent=bones[model.bones[i].parent],length=model.bones[i].length;
    ctx.beginPath();
    if (parent) {
      ctx.moveTo(parent.tx,parent.ty);
      ctx.lineTo(tx,ty);
    }
    ctx.moveTo(tx,ty);
    ctx.lineTo(tx+a*length,ty+b*length);
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(tx,ty,3.5*unit,0,2*Math.PI);
    ctx.fill();
    ctx.stroke();
  });
}

async function readPreview(bytes,current) {
  const files=await unzip(bytes,{maxBytes:80*1024*1024,maxEntries:40});
  check(files['skeleton.json']?.length<=16*1024*1024);
  const model=parseSpinePreview(JSON.parse(new TextDecoder().decode(files['skeleton.json'])));
  let pixels=0;
  try {
    for (const layer of model.layers) {
      check(current());
      const raw=files[layer.path];
      const {mime,width,height}=await inspectImage(raw);
      pixels+=width*height;
      check(mime==='image/png' && size(width) && size(height) && pixels<=16777216);
      layer.image=await createImageBitmap(new Blob([raw],{type:mime}));
      check(current() && layer.image.width===width && layer.image.height===height);
    }
    return model;
  } catch (error) {
    dispose(model);
    throw error;
  }
}

function dispose(model) {
  model?.layers.forEach(layer=>layer.image?.close());
}

export function createSpinePreview(root) {
  const view=document.createElement('div');
  view.className='mgw-spine-preview';
  view.innerHTML=`<style>
    .mgw-spine-preview { display:grid; grid-template:minmax(0,1fr) auto / minmax(0,1fr); width:100%; height:100%; min-width:0; }
    .mgw-spine-preview canvas { width:100%; height:100%; min-width:0; min-height:0; background:radial-gradient(#ffffff10 1px,transparent 1px) 50% 50%/16px 16px #191b1f; }
    .mgw-spine-preview footer { display:flex; gap:10px; align-items:center; flex-wrap:wrap; padding:10px 14px; background:var(--bg-panel); }
    .mgw-spine-preview :is(select,button) { padding:5px 9px; border:1px solid #474747; background:#191919; color:inherit; border-radius:4px; font:inherit; cursor:pointer; }
    .mgw-spine-preview select { min-width:70px; max-width:36%; }
    .mgw-spine-preview button { background:#375e96; min-width:62px; }
    .mgw-spine-preview [type=range] { flex:1; min-width:80px; }
    .mgw-spine-preview input { accent-color:#7fb4f8; cursor:pointer; }
    .mgw-spine-preview label { display:flex; gap:4px; align-items:center; cursor:pointer; }
    .mgw-spine-preview span { font-variant-numeric:tabular-nums; }
  </style>
  <canvas></canvas><footer>
    <select></select><button type="button"></button>
    <input type="range" min="0" step="any" value="0"><span></span>
    <label><input type="checkbox"><b></b></label>
  </footer>`;
  const $=selector=>view.querySelector(selector);
  const canvas=$('canvas'),select=$('select'),toggle=$('button'),slider=$('[type=range]'),bones=$('[type=checkbox]');
  const clock=$('span');
  let model,clip,frame,playing=false,time=0,last=0,generation=0,destroyed=false;
  function labels() {
    canvas.setAttribute('aria-label',tr('Spine 动画预览','Spine animation preview'));
    select.setAttribute('aria-label',tr('动画片段','Animation'));
    slider.setAttribute('aria-label',tr('播放位置（秒）','Position in seconds'));
    toggle.textContent=playing?tr('暂停','Pause'):tr('播放','Play');
    $('b').textContent=tr('骨骼','Bones');
  }
  function draw() {
    if (!model || !canvas.clientWidth || !canvas.clientHeight) return;
    paint(canvas,model,clip,time,bones.checked);
    slider.value=String(time);
    clock.textContent=time.toFixed(2)+' / '+clip.duration.toFixed(2)+' s';
  }
  function resize() {
    const ratio=Math.min(devicePixelRatio,2);
    canvas.width=Math.min(4096,Math.round(canvas.clientWidth*ratio));
    canvas.height=Math.min(4096,Math.round(canvas.clientHeight*ratio));
    draw();
  }
  function tick(now) {
    if (!playing) return;
    time=(time+Math.max(0,now-last)/1000)%clip.duration;
    last=now;
    draw();
    frame=requestAnimationFrame(tick);
  }
  function play(run) {
    cancelAnimationFrame(frame);
    playing=run;
    last=performance.now();
    if (playing) frame=requestAnimationFrame(tick);
    labels();
  }
  select.onchange=()=>{
    clip=model.clips[select.selectedIndex];
    slider.max=String(clip.duration);
    time=0;
    draw();
  };
  toggle.onclick=()=>play(!playing);
  slider.oninput=()=>{
    if (playing) play(false);
    time=Number(slider.value);
    draw();
  };
  bones.onchange=draw;
  const unsubscribe=onLocaleChange(labels);
  const observer=new ResizeObserver(resize);
  return {
    async load(bytes) {
      if (destroyed) return;
      const id=++generation,current=()=>id===generation && !destroyed;
      let next;
      try { next=await readPreview(bytes,current); }
      catch {
        if (current()) check(false);
        return;
      }
      if (!current()) return dispose(next);
      dispose(model);
      model=next;
      select.replaceChildren(...model.clips.map(({name})=>new Option(name,name)));
      root.append(view);
      select.onchange();
      resize();
      observer.observe(canvas);
      play(true);
    },
    destroy() {
      destroyed=true;
      play(false);
      observer.disconnect();
      unsubscribe();
      dispose(model);
      model=null;
      view.remove();
    },
  };
}
