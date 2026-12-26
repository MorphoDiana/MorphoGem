// Self-contained motion interchange. The 17 anatomical joints are a source
// rig only. Loading an existing character never changes its skeleton.
import {Euler, Matrix4, Quaternion, Vector3, SphereGeometry} from './vendor/three.module.js';
import {tr} from './i18n.mjs';

import {joints,jointNames} from './workshop-joints.mjs';
export {jointNames};
const vector=(...xyz)=>new Vector3(...xyz);
const identity=()=>new Quaternion();

function makeGlb(frames, name, mannequin=false) {
  const nodes=joints.map(([name,,...translation])=>({name,translation}));
  const rest=[];
  joints.forEach(([,p,...t],i)=>{
    if(p!==-1) (nodes[p].children??=[]).push(i);
    rest.push(vector(...t).add(rest[p]||vector()));
  });
  const data={asset:{version:'2.0',generator:'MorphoGem'}, scene:0, scenes:[{nodes:[0]}], nodes,
    bufferViews:[],accessors:[],skins:[{joints:joints.map((_,i)=>i),skeleton:0}]};
  const chunks=[];
  let length=0;
  function add(values,type,range={},ushort=false) {
    const array=ushort?new Uint16Array(values):new Float32Array(values);
    const count=array.length/({SCALAR:1,VEC3:3,VEC4:4,MAT4:16})[type];
    if (!Number.isInteger(count) || array.some(v=>!Number.isFinite(v))) throw Error('Invalid animation buffer');
    const bufferView=data.bufferViews.push({buffer:0,byteOffset:length,byteLength:array.byteLength})-1;
    chunks.push(new Uint8Array(array.buffer));
    length+=array.byteLength;
    return data.accessors.push({type,count,componentType:ushort?5123:5126,bufferView,...range})-1;
  }
  data.skins[0].inverseBindMatrices=add(rest.flatMap(p=>new Matrix4().makeTranslation(-p.x,-p.y,-p.z).toArray()),'MAT4');
  if (mannequin) {
    // Original articulated reference figure. Each shell moves rigidly with its joint.
    const positions=[], normals=[], indices=[], weights=[], colors=[];
    const sphere=new SphereGeometry(1,20,14).toNonIndexed();
    const a=sphere.attributes;
    const bounds=[vector(Infinity,Infinity,Infinity),vector(-Infinity,-Infinity,-Infinity)];
    function shell(bone,center,scale,color=[.52,.66,.82]){
      for(let k=0;k<a.position.count;k++) {
        const p=vector().fromBufferAttribute(a.position,k).multiply(scale).add(center);
        const normal=vector().fromBufferAttribute(a.normal,k).divide(scale).normalize();
        bounds[0].min(p); bounds[1].max(p);
        positions.push(...p.toArray()); normals.push(...normal.toArray()); colors.push(...color);
        indices.push(bone,0,0,0); weights.push(1,0,0,0);
      }
    }
    const jointColor=[.073,.125,.205],accent=[.08,.62,.74];
    shell(0,rest[0],vector(.16,.12,.11),jointColor);
    shell(1,vector(0,1.135,0),vector(.135,.17,.093));
    shell(2,vector(0,1.355,0),vector(.203,.155,.116));
    shell(2,vector(0,1.37,.109),vector(.061,.014,.009),accent);
    shell(3,vector(0,1.538,0),vector(.061,.1,.063),jointColor);
    shell(4,vector(0,1.695,0),vector(.108,.137,.109));
    shell(4,vector(0,1.701,.091),vector(.094,.044,.03),jointColor);
    const visorStart=positions.length;
    shell(4,vector(0,1.702,.12),vector(.059,.009,.005),accent);
    const visorEnd=positions.length;
    for(const side of [0,1]){
      const arm=5+side*3, leg=11+side*3;
      for(const i of [arm,arm+1,leg,leg+1]){
        const r=i===arm?.06:i===arm+1?.047:i===leg?.085:.064;
        const half=rest[i].distanceTo(rest[i+1])*.51;
        shell(i,rest[i].clone().lerp(rest[i+1],.5),i<11?vector(half,r,r):vector(r,half,r));
        shell(i,rest[i],vector(r,r,r).multiplyScalar(.86),jointColor);
      }
      shell(arm+2,rest[arm+2].clone().add(vector(side?-.045:.045,0,0)),vector(.08,.037,.051),jointColor);
      shell(leg+2,rest[leg+2].clone().add(vector(0,-.023,.05)),vector(.065,.057,.133),jointColor);
    }
    sphere.dispose();
    // The two lit visor deformations let expression artists test weights and
    // save a preset even when a character mesh has not arrived yet.
    function visorTarget(displace) {
      const offsets=new Float32Array(positions.length);
      let low=0,high=0;
      for(let i=visorStart;i<visorEnd;i+=3) {
        offsets[i+1]=displace(positions[i]/.059,positions[i+1]-1.702);
        low=Math.min(low,offsets[i+1]);
        high=Math.max(high,offsets[i+1]);
      }
      return {POSITION:add(offsets,'VEC3',{min:[0,low,0],max:[0,high,0]})};
    }
    const targets=[visorTarget((x,y)=>-.94*y),visorTarget((x,y)=>(x*x-.28)*.032-.3*y)];
    data.meshes=[{extras:{targetNames:['Blink','Smile']},weights:[0,0],primitives:[{targets,attributes:{
      POSITION:add(positions,'VEC3',{min:bounds[0].toArray(),max:bounds[1].toArray()}),
      NORMAL:add(normals,'VEC3'),COLOR_0:add(colors,'VEC3'),
      JOINTS_0:add(indices,'VEC4',{},true),WEIGHTS_0:add(weights,'VEC4')
    }}]}];
    data.scenes[0].nodes.push(nodes.push({name:'Studio mannequin',mesh:0,skin:0})-1);
  }
  if(frames.length){
    const anim={name,samplers:[],channels:[]};
    const input=add(frames.map(f=>f.time),'SCALAR',{min:[0],max:[frames.at(-1).time]});
    function channel(node,path,output){
      const sampler=anim.samplers.push({input,output,interpolation:'LINEAR'})-1;
      anim.channels.push({sampler,target:{node,path}});
    }
    channel(0,'translation',add(frames.flatMap(f=>f.root.clone().add(rest[0]).toArray()),'VEC3'));
    joints.forEach((_,i)=>{
      let prior=null;
      channel(i,'rotation',add(frames.flatMap(f=>{
        const q=f.rotations[i].clone().normalize();
        if(prior && q.dot(prior)<0) q.set(-q.x,-q.y,-q.z,-q.w);
        prior=q;
        return q.toArray();
      }),'VEC4'));
    });
    data.animations=[anim];
  }
  data.buffers=[{byteLength:length}];
  const meta=new TextEncoder().encode(JSON.stringify(data));
  const padded=(meta.length+3)&~3, out=new Uint8Array(28+padded+length);
  const view=new DataView(out.buffer);
  [0x46546c67,2,out.length,padded,0x4e4f534a].forEach((v,i)=>view.setUint32(i*4,v,true));
  out.fill(32,20,20+padded); out.set(meta,20);
  view.setUint32(20+padded,length,true); view.setUint32(24+padded,0x004e4942,true);
  let at=28+padded;
  for(const c of chunks){out.set(c,at);at+=c.length;}
  return out;
}

export const referenceFigure=()=>makeGlb([],null,true);
const triple=(v,bound)=>Array.isArray(v) && v.length===3 && v.every(n=>Number.isFinite(n)&&Math.abs(n)<=bound);
export function compilePoses(plan) {
  const error=()=>{throw Error(tr('关键姿势无效，请检查关节名、角度和时间。','Invalid poses. Check joint names, angles and timing.'));};
  if (!Array.isArray(plan?.poses) || plan.poses.length<2 || plan.poses.length>100) error();
  let last=-1;
  const frames=plan.poses.map(({time,root=[0,0,0],rotations},i)=>{
    if (!Number.isFinite(time) || time>30 || time-last < .01-1e-8 || (!i && time!==0) || !triple(root,30) ||
        !rotations || typeof rotations!=='object' || Array.isArray(rotations) ||
        Object.entries(rotations).some(([key,r])=>!jointNames.includes(key)||!triple(r,360))) error();
    last=time;
    return {time,root:vector(...root),rotations:jointNames.map(key=>{
      const r=rotations[key]||[0,0,0];
      return identity().setFromEuler(new Euler(...r.map(n=>n*Math.PI/180),'XYZ'));
    })};
  });
  if(!frames.some(f=>f.root.distanceTo(frames[0].root)>1e-6 ||
    f.rotations.some((q,i)=>q.angleTo(frames[0].rotations[i])>1e-5))) error();
  return makeGlb(frames,String(plan.name||'Motion').slice(0,80));
}

export function jointTestMotion() {
  const neutral={LeftUpperArm:[0,0,-78], RightUpperArm:[0,0,78]};
  const angles=[neutral,{...neutral,RightUpperArm:[0,0,-12],RightLowerArm:[0,0,-78]},
    {...neutral,RightUpperArm:[0,0,-12],RightLowerArm:[0,0,-123]},
    {...neutral,RightUpperArm:[0,0,-12],RightLowerArm:[0,0,-78]},neutral,
    {...neutral,LeftUpperLeg:[-56,0,0],LeftLowerLeg:[66,0,0]},neutral];
  return compilePoses({name:'Joint check',poses:angles.map((rotations,i)=>({time:[0,.8,1.2,1.6,2.4,3.2,4][i],rotations}))});
}

// MediaPipe uses downward Y and camera depth. Solve upper/lower bones in
// their parent's frame; a frame of reference at the pelvis retains body yaw.
export function compileVideo(frames) {
  const out=[];
  let prev=null;
  for (const {time,points} of frames) {
    if (!Number.isFinite(time) || points?.length!==33 ||
        !points.every(p=>p && [p.x,p.y,p.z].every(Number.isFinite))) continue;
    if (out.length && time<=prev) continue;
    const p=points.map(({x,y,z})=>vector(x,-y,-z));
    const center=(a,b)=>p[a].clone().lerp(p[b],.5);
    const hips=center(23,24), shoulders=center(11,12);
    const up=shoulders.clone().sub(hips).normalize();
    const frame=(a,b)=>{
      const x=p[a].clone().sub(p[b]).normalize();
      const z=x.clone().cross(up).normalize();
      if(z.lengthSq()<.1) return identity();
      return identity().setFromRotationMatrix(new Matrix4().makeBasis(x,z.clone().cross(x).normalize(),z));
    };
    const q=joints.map(identity), world=joints.map(identity);
    const set=(i,w)=>{
      const parent=joints[i][1];
      world[i]=w;
      q[i]=parent===-1?w.clone():world[parent].clone().invert().multiply(w);
    };
    set(0,frame(23,24));
    set(1,world[0].clone().slerp(frame(11,12),.45));
    set(2,frame(11,12)); set(3,world[2]); set(4,frame(7,8));
    for (const [i,a,b,x,y] of [
      [5,11,13,1,0],[6,13,15,1,0],[7,15,19,1,0],
      [8,12,14,-1,0],[9,14,16,-1,0],[10,16,20,-1,0],
      [11,23,25,0,-1],[12,25,27,0,-1],[14,24,26,0,-1],[15,26,28,0,-1],
      [13,27,31,0,0],[16,28,32,0,0]
    ]) {
      const parent=world[joints[i][1]];
      const delta=p[b].clone().sub(p[a]).applyQuaternion(parent.clone().invert());
      const visible=Math.min(points[a].visibility??1,points[b].visibility??1)>.35;
      const rest=vector(x,y,x===0&&y===0?1:0);
      const rel=visible && delta.lengthSq()>1e-7?identity().setFromUnitVectors(rest,delta.normalize()):
        out.at(-1)?.rotations[i]?.clone()||identity();
      set(i,parent.clone().multiply(rel));
    }
    if(out.length) q.forEach((v,i)=>v.slerp(out.at(-1).rotations[i],.36));
    const relative=out.length?out.at(-1).time+time-prev:0;
    prev=time;
    out.push({time:relative,root:vector(),rotations:q});
  }
  if (out.length<3 || out.at(-1).time>31) throw Error(tr('未找到连续人体姿势。','No continuous body poses found.'));
  return makeGlb(out,'Video · in place');
}
