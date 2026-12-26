import {tr} from './i18n.mjs';
import {workshopNotice} from './workshop-master.mjs';
import {createSpinePreview} from './spine-preview.mjs';

const MiB=1024*1024;
const canvas=(width,height)=>Object.assign(document.createElement('canvas'),{width,height});

// Keep the source canvas coordinates even when trimming a small floating part.
export function alphaBounds({width,height,data}) {
  let x=width,y=height,right=-1,bottom=-1;
  for (let row=0,i=3;row<height;row++) {
    for (let col=0;col<width;col++,i+=4) {
      if (!data[i]) continue;
      if (col<x) x=col;
      if (row<y) y=row;
      if (col>right) right=col;
      bottom=row;
    }
  }
  if (right<0) throw Error(tr('图层完全透明。','Layer is fully transparent.'));
  return {x,y,width:right-x+1,height:bottom-y+1};
}

export function pngSize(buffer) {
  const v=new DataView(buffer);
  if (v.byteLength<33 || v.getUint32(0)!==0x89504e47 || v.getUint32(4)!==0x0d0a1a0a ||
      v.getUint32(8)!==13 || v.getUint32(12)!==0x49484452 || v.getUint8(24)!==8 || v.getUint8(25)!==6)
    throw Error(tr('请选择 8 位 RGBA PNG。','Choose an 8-bit RGBA PNG.'));
  const width=v.getUint32(16),height=v.getUint32(20);
  if (!width || !height || width>4096 || height>4096)
    throw Error(tr('画布宽高应为 1–4096 像素。','Canvas dimensions must be 1–4096 pixels.'));
  return {width,height};
}

async function encode(image) {
  const blob=await new Promise(resolve=>image.toBlob(resolve,'image/png'));
  if (!blob) throw Error(tr('无法编码图层。','Cannot encode layer.'));
  const reader=new FileReader();
  return new Promise((resolve,reject)=>{
    reader.onload=()=>resolve(reader.result.split(',')[1]);
    reader.onerror=()=>reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

async function readLayers(files,active) {
  if (files.length<1 || files.length>32) throw Error(tr('请选择 1–32 个图层。','Choose 1–32 layers.'));
  const layers=[],names=new Set();
  let width,height,pixels=0,encoded=0;
  // Decode sequentially and discard each full-size bitmap before the next one.
  for (const file of files) {
    if (!active()) return;
    try {
      const name=file.name.replace(/\.png$/i,'').trim();
      if (!name || name.length>80 || /[\x00-\x1f\\/]/.test(name) || names.has(name))
        throw Error(tr('图层名称须唯一，长度为 1–80 个字符。','Use unique layer names of 1–80 characters.'));
      names.add(name);
      if (file.size>64*MiB) throw Error(tr('单张 PNG 上限 64 MiB。','Each PNG must be under 64 MiB.'));
      const size=pngSize(await file.slice(0,33).arrayBuffer());
      width??=size.width;
      height??=size.height;
      if (width!==size.width || height!==size.height)
        throw Error(tr('请从同一画布导出所有图层，保留透明边。','Export all layers at the same canvas size with transparent margins.'));
      const bitmap=await createImageBitmap(file).catch(()=>{throw Error(tr('无法解码 PNG。','Cannot decode PNG.'));});
      const raw=canvas(width,height);
      const ctx=raw.getContext('2d',{willReadFrequently:true});
      try {
        if (!active()) return;
        if (bitmap.width!==width || bitmap.height!==height)
          throw Error(tr('解码尺寸与画布不符。','Decoded size differs from canvas size.'));
        ctx.drawImage(bitmap,0,0);
      } finally { bitmap.close(); }
      const bounds=alphaBounds(ctx.getImageData(0,0,width,height));
      pixels+=bounds.width*bounds.height;
      if (pixels>16*MiB) throw Error(tr('裁切后总面积超过 16,777,216 像素。','Cropped layers exceed 16,777,216 pixels.'));
      const image=canvas(bounds.width,bounds.height);
      image.getContext('2d').drawImage(raw,-bounds.x,-bounds.y);
      raw.width=raw.height=1;
      const png=await encode(image);
      encoded+=png.length;
      if (encoded>64*MiB) throw Error(tr('编码后总大小超过 64 MiB。','Encoded layers exceed 64 MiB.'));
      layers.push({name,image,png,...bounds});
    } catch (error) {
      throw Error(file.name+' · '+error.message);
    }
  }
  return {width,height,layers};
}

// An original lanternfish, drafted on four aligned transparent sheets.
function lanternfish() {
  const sheets=[];
  function sheet(name) {
    const image=canvas(640,480);
    const ctx=image.getContext('2d');
    sheets.push({name,image});
    ctx.lineJoin=ctx.lineCap='round';
    ctx.lineWidth=5;
    ctx.strokeStyle='#172d48';
    return (d,color,outline=true)=>{
      const path=new Path2D(d);
      if (color) {ctx.fillStyle=color;ctx.fill(path);}
      if (outline) ctx.stroke(path);
    };
  }
  let draw=sheet('tail');
  draw('M245 244 Q173 168 100 163 Q95 215 136 249 Q104 298 121 342 Q186 332 245 244Z','#f48b60');
  draw('M105 177 Q116 218 147 238 L183 239Z M125 324 L174 270 L143 279Z','#ffd590',false);
  draw('M159 216 Q194 226 221 246 Q173 273 160 300');
  draw=sheet('body');
  draw('M287 167 Q311 122 358 127 L376 172 Z','#ffae65');
  draw('M206 247 C243 147 399 105 479 207 C571 327 307 413 206 247Z','#44bdb8');
  draw('M216 258 Q311 313 390 265 Q447 231 501 255 C493 341 310 391 216 258Z','#fff0c0',false);
  draw('M206 247 C243 147 399 105 479 207 C571 327 307 413 206 247Z');
  draw('M240 212 Q311 142 401 164 Q328 167 281 210 Z','#91e0ce',false);
  draw('M438 228 a26 26 0 1 0 -52 0 a26 26 0 1 0 52 0','#fff5da');
  draw('M435 227 a17 17 0 1 0 -34 0 a17 17 0 1 0 34 0','#172d48',false);
  draw('M422 221 a5 5 0 1 0 -10 0 a5 5 0 1 0 10 0','#fff',false);
  draw('M455 257 Q475 274 495 251');
  draw('M379 260 q15 -7 30 0 q-12 16 -30 0','#ff916c',false);
  draw=sheet('fin');
  draw('M343 262 Q278 238 257 307 Q319 327 343 262 Z','#ffb760');
  draw('M282 294 Q302 271 323 270');
  draw=sheet('lure');
  draw('M355 166 C364 47 479 46 482 127');
  draw('M507 126 a25 25 0 1 0 -50 0 a25 25 0 1 0 50 0','#ffda67');
  draw('M483 118 a7 7 0 1 0 -14 0 a7 7 0 1 0 14 0','#fff8d5',false);
  return sheets;
}

export function createSpineWorkshop({root,elem,button,section,note,row,scope,valid,render,report,send,openJobs}) {
  let source=null,prompt='',samplePrompt='',loading=null,result=null;
  const sample=()=>tr('灯笼鱼朝右，身体轻轻浮动。尾巴在身体左侧弯曲摆动，前鳍扇动，头顶的灯笼跟随摇晃。做 2 秒循环游泳动画。',
    'The lanternfish faces right. Bob the body, bend the tail on the left, flap the fin and sway the lure above the head. Loop the swim over two seconds.');
  function closeResult() {
    result?.player.destroy();
    result=null;
  }
  async function load(files) {
    const current=scope();
    if (loading || !valid(current)) return;
    const active=()=>loading===current && valid(current);
    loading=current;
    render();
    try {
      const example=!files;
      if (example) files=await Promise.all(lanternfish().map(async({name,image})=>
        new File([await new Promise(resolve=>image.toBlob(resolve))],name+'.png',{type:'image/png'})));
      const next=await readLayers(files,active);
      if (active()) {
        source=next;
        // Never send the built-in fish brief for the user's own layers.
        if (!prompt || prompt===samplePrompt) {
          samplePrompt=example?sample():'';
          prompt=samplePrompt;
        }
      }
    } catch(error) { if (active()) report(error); }
    finally {
      if (loading===current) { loading=null; render(); }
    }
  }
  function drawSource() {
    root.replaceChildren();
    const stage=elem(root,'div','','mgw-spine-stage');
    const {width,height,layers}=source || {width:640,height:480,layers:lanternfish()};
    const sheet=canvas(width,height);
    const ctx=sheet.getContext('2d');
    for (const {image,x=0,y=0} of layers) ctx.drawImage(image,x,y);
    const title=source ? width+' × '+height+' px  ·  '+layers.length+tr(' 图层',' layers')
      : tr('灯笼鱼示例 · 4 图层','Lanternfish example · 4 layers');
    elem(stage,'strong',title);
    sheet.setAttribute('aria-label',title);
    stage.append(sheet);
    const caption=loading ? tr('正在裁切并编码图层…','Cropping and encoding…')
      : source ? tr('图层合成预览 · 动画完成后请在任务中心预览','Layer composite · Preview finished animations in Jobs')
      : tr('选择自己的分层 PNG 或载入示例开始制作','Choose layered PNGs or load the example to begin');
    elem(stage,'span',caption).setAttribute('role','status');
  }
  function renderControls() {
    if (result) {
      const block=section(tr('Spine · 任务预览','Spine · Job preview'));
      note(block,result.job.prompt || result.job.name);
      button(block,tr('返回图层编辑','Back to layers'),()=>{closeResult();render();},'primary');
      button(block,tr('从任务中心下载 ZIP','Get ZIP from Jobs'),openJobs);
      note(block,tr('解压后，在 Spine 3.8 中选择「导入数据」并打开 skeleton.json。','Unzip, then open skeleton.json with Import Data in Spine 3.8.'));
      return;
    }
    drawSource();
    const block=section(tr('Spine 3.8 · 分层素材','Spine 3.8 · Layers'));
    const picker=elem(block,'input');
    Object.assign(picker,{type:'file',multiple:true,accept:'.png',hidden:true});
    picker.onchange=()=>{if (picker.files.length) void load([...picker.files]);};
    button(block,source?tr('重新选择 PNG','Replace PNGs'):tr('选择分层 PNG','Choose layered PNGs'),()=>picker.click(),'primary').disabled=!!loading;
    button(block,tr('载入灯笼鱼示例','Load lanternfish example'),()=>load()).disabled=!!loading;
    note(block,tr('一次选择 1–32 张同画布的 8 位 RGBA PNG，最长边 4096 px。按部位命名，保留透明边。图层只在本次编辑中保留。',
      'Choose 1–32 aligned 8-bit RGBA PNGs, up to 4096 px per side. Name each part and keep transparent margins. Layers stay in this editing session.'));
    const plan=section(tr('Agent 绑定与动画','Agent rig & animation'));
    const input=elem(plan,'textarea');
    Object.assign(input,{rows:4,maxLength:1600,value:prompt,placeholder:tr('描述关节、弯曲部位与节奏，例如尾巴左右摆动，2 秒循环。','Describe joints, bending and timing, e.g. wag the tail in a two-second loop.')});
    input.setAttribute('aria-label',tr('Spine 动画要求','Spine animation instructions'));
    input.oninput=()=>{prompt=input.value;};
    note(plan,workshopNotice('spine'));
    button(plan,tr('提交给 Spine 主控','Generate with Spine Master'),()=>send(prompt),'primary').disabled=!source || !!loading;
    if (!source) return;
    const order=section(tr('绘制顺序 · 从后到前','Draw order · Back to front'));
    const layers=source.layers;
    layers.forEach(({name},i)=>{
      const line=row(order);
      const label=elem(line,'span',(i+1)+'  '+name,'mgw-spine-name');
      label.title=name;
      for (const delta of [-1,1]) {
        const target=i+delta;
        const move=button(line,delta<0?'↑':'↓',()=>{
          [layers[i],layers[target]]=[layers[target],layers[i]];
          render();
        },'narrow');
        move.disabled=!!loading || target<0 || target>=layers.length;
        move.title=delta<0?tr('向后移一层','Move back'):tr('向前移一层','Move forward');
        move.setAttribute('aria-label',name+' · '+move.title);
      }
    });
  }
  return {
    render:renderControls,
    source() {
      if (result) throw Error(tr('请先返回图层编辑。','Return to layers first.'));
      if (loading) throw Error(tr('请等待图层导入完成。','Wait for the layers to finish loading.'));
      return source;
    },
    async preview(job,bytes) {
      loading=null;
      closeResult();
      root.replaceChildren();
      const view=result={job,player:createSpinePreview(elem(root,'div','','mgw-spine-result'))};
      render();
      try { await view.player.load(bytes); }
      catch(error) {
        if (result!==view) return;
        closeResult();
        render();
        throw error;
      }
    },
    leave() {loading=null;closeResult();root.replaceChildren();},
    reset() {loading=null;closeResult();source=null;prompt=samplePrompt='';},
  };
}
