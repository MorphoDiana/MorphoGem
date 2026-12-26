import {onLocaleChange,tr} from './i18n.mjs';
import {connectedAssemblyMeshes} from './node-graph.mjs';
import {createCharacterPlayer} from './character-player.mjs';
import {library,prepareAsset,commitAsset,removeAsset,setJointMap,MAX_ASSET_BYTES} from './workshop-assets.mjs';
import {referenceFigure,jointTestMotion,compileVideo} from './workshop-motion.mjs';
import {trackVideo} from './workshop-video.mjs';
import {assembleForWorkshop,extractRigFromZip} from './workshop-assembly.mjs';
import {createTaskCenter} from './workshop-tasks.mjs';
import {createWorkshopMaster,validExpressionPreset,workshopNotice} from './workshop-master.mjs';
import {createSpineWorkshop} from './workshop-spine.mjs';

const modes={rig:['绑定','Rig'],expression:['表情','Expressions'],motion:['动作','Motion'],spine:['Spine','Spine']};
const defaults=()=>({model:'',motion:'',assembly:'',profile:'humanoid22',facing:'+Z',ratio:'',instructions:'',prompt:'',expression:''});
const elem=(parent,tag,text='',cls='')=>{
  const node=document.createElement(tag);
  node.className=cls;
  node.textContent=text;
  parent.append(node);
  return node;
};

export function initWorkshops({hooks,canvas,isSwitching,taskState}) {
  const panel=document.getElementById('characterWorkshop');
  const sidebar=document.getElementById('workshopLibrary');
  const root=document.getElementById('workshopPlayer');
  const anchor=document.querySelector('.workspace-mode-btn[data-ws-mode="viewport2d"]');
  const tabs={};
  for (const key in modes) {
    const btn=tabs[key]=document.createElement('button');
    btn.type='button';
    btn.className='workspace-mode-btn';
    btn.dataset.wsMode=key;
    anchor.before(btn);
  }

  let player,mode='',generation=0,form=defaults(),demo,check;
  const scope=()=>({id:hooks.get().project.id,generation});
  const valid=s=>s.generation===generation && !isSwitching() && s.id===hooks.get().project.id;
  const db=()=>hooks.get().project.workshop || {assets:[],presets:[]};
  const items=role=>db().assets.filter(a=>a.role===role);
  const find=id=>db().assets.find(a=>a.id===id);
  const file=item=>item && {...item,bytes:hooks.get().files.get(item.path)};
  const report=err=>hooks.toast(err.message || String(err),6500);
  const tasks=createTaskCenter({hooks,canvas,taskState,scope,valid,accept,acceptExpression,
    async previewSpine(current,job,bytes) {
      if (!valid(current)) return;
      if (mode!=='spine') canvas.setWorkspaceMode('spine');
      await spine.preview(job,bytes);
    },
  });
  const submitMaster=createWorkshopMaster({
    scope,valid,submit:tasks.submit,confirmEachStage:hooks.confirmEachStage,
    selection(kind) {
      if (kind!==mode) throw Error(tr('工作区已切换，请在对应工坊发送。','Workspace changed. Send from the matching workshop.'));
      if (kind==='spine') return {spine:spine.source()};
      return {form,model:kind==='rig' && file(find(form.model)),
        keys:kind==='expression' && player?.expressionKeys(form.model)};
    },
  });

  function button(parent,label,action,cls=''){
    const node=elem(parent,'button',label,cls);
    node.type='button';
    node.onclick=async()=>{
      if (isSwitching()) return;
      node.disabled=true;
      try { await action(); } catch(err) { report(err); }
      finally { node.disabled=false; }
    };
    return node;
  }
  const section=title=>{
    const block=elem(sidebar,'section');
    elem(block,'h3',title);
    return block;
  };
  const note=(parent,text)=>elem(parent,'small',text);
  const row=parent=>elem(parent,'div','','mgw-row');
  const spine=createSpineWorkshop({root,elem,button,section,note,row,scope,valid,render,report,
    send:prompt=>submitMaster('spine',prompt,{showJobs:true}),openJobs:tasks.open});
  function select(parent,label,key,pairs,change){
    const input=elem(parent,'select');
    input.setAttribute('aria-label',label);
    for (const [id,name] of pairs) input.add(new Option(name,id));
    input.value=form[key];
    input.onchange=()=>{ form[key]=input.value; change?.(); };
    return input;
  }
  function textBox(parent,key,hint,limit){
    const input=elem(parent,'textarea');
    input.rows=3;
    input.maxLength=limit;
    input.value=form[key];
    input.placeholder=hint;
    input.setAttribute('aria-label',hint);
    input.oninput=()=>{form[key]=input.value;};
  }
  function choose(parent,label,role) {
    const input=elem(parent,'input');
    input.type='file';
    input.hidden=true;
    input.accept=role==='video'?'video/*':'.glb,.vrm,.fbx';
    input.onchange=()=>{
      const selected=input.files[0];
      input.value='';
      if (selected) void importFile(role,selected).catch(report);
    };
    const btn=button(parent,label,()=>input.click());
    if (role!=='video') {
      btn.ondragover=e=>{ e.preventDefault(); e.stopPropagation(); e.dataTransfer.dropEffect='copy'; };
      btn.ondrop=e=>{
        e.preventDefault(); e.stopPropagation();
        const file=e.dataTransfer.files[0];
        if (file) void importFile(role,file).catch(report);
      };
    }
    return btn;
  }

  async function accept(s,role,name,bytes,open=false) {
    const asset=await prepareAsset(role,name,bytes);
    if (!valid(s)) return;
    const item=commitAsset(hooks.get(),asset,bytes);
    hooks.changed();
    if (open) {
      if (role==='model') {
        form.model=item.id;
        if (form.motion==='@test') form.motion='';
      }
      else form.motion=item.id;
      const where=role==='motion'?'motion':'rig';
      if (mode!==where && (role==='motion'||!mode||mode==='spine')) canvas.setWorkspaceMode(where);
      else update();
    } else {
      render();
      hooks.toast(item.name+tr(' 已加入项目素材。',' added to the project.'));
    }
  }

  async function acceptExpression(s,job,data) {
    if (!valid(s)) return;
    if (!data || !validExpressionPreset(data))
      throw Error(tr('生成的表情预设无效。','The generated expression preset is invalid.'));
    let model=find(data.modelId);
    if(data.modelId==='@demo') {
      const item=await prepareAsset('model',tr('练习人偶.glb','Practice.glb'),demo??=referenceFigure());
      if(!valid(s)) return;
      model=commitAsset(hooks.get(),item,demo);
    }
    if(!model) throw Error(tr('请先重新导入生成表情时使用的角色版本。','Reimport the original character version for this expression.'));
    const id='expression-'+job.id;
    const {presets}=library(hooks.get().project);
    if(!presets.some(p=>p.id===id)) {
      presets.push({id,name:job.name.replace(/\.json$/i,''),modelId:model.id,weights:data.weights});
      hooks.changed();
    }
    form.model=model.id;
    form.previewPreset=data.weights;
    if(mode!=='expression') canvas.setWorkspaceMode('expression');
    else update();
  }

  async function importFile(role,file) {
    const s=scope(),from=mode;
    if (!valid(s)) return;
    if (role==='video') {
      return tasks.runVideo(file,async options=>{
        const poses=await trackVideo(file,options);
        options.signal.throwIfAborted();
        const name=file.name.replace(/\.[^.]*$/,'')+'-capture.glb';
        await accept(s,'motion',name,compileVideo(poses),false);
      });
    }
    if (file.size>MAX_ASSET_BYTES) throw Error(tr('单个文件上限为 128 MiB。','File limit is 128 MiB.'));
    await accept(s,role,file.name,new Uint8Array(await file.arrayBuffer()),from===mode);
  }

  function assetControls(parent,item){
    if (!item) return;
    const actions=row(parent);
    button(actions,tr('下载原件','Download'),()=>hooks.download(new Blob([file(item).bytes]),item.name));
    button(actions,tr('移除','Remove'),()=>{
      if (!confirm(tr('从项目移除素材和关联的表情预设？','Remove this asset and linked expression presets?')+'\n'+item.name)) return;
      removeAsset(hooks.get(),item.id);
      hooks.changed();
      update();
    });
  }

  function models() {
    const block=section(tr('项目角色','Characters'));
    const roles=items('model');
    const choices=roles.map(a=>[a.id,a.name+' · '+a.sha256.slice(0,6)]);
    choices.unshift(['@demo',tr('练习人偶 · 17 骨','Practice rig · 17 joints')]);
    if (mode==='motion') choices.push(['@source',tr('仅看动作源','Motion source only')]);
    select(block,tr('当前角色','Character'),'model',choices,update);
    choose(block,tr('＋ 导入角色','＋ Import character'),'model').className='primary';
    note(block,tr('GLB / FBX / VRM，支持拖到导入按钮。','GLB / FBX / VRM. Drop on Import.'));
    assetControls(block,find(form.model));
  }

  function rig() {
    const input=find(form.model);
    const block=section(tr('人形自动绑定','Auto-rig'));
    select(block,tr('绑定方案','Rig profile'),'profile',[
      ['humanoid22',tr('本地 Blender · 22 骨','Local Blender · 22 joints')],
      ['agent',tr('Agent 规划 + Blender','Agent + Blender')],
    ],render);
    const pair=row(block);
    select(pair,tr('角色正面','Facing'),'facing',[['+Z',tr('正面 +Z','Face +Z')],['-Z',tr('正面 −Z','Face −Z')]]);
    const ratio=elem(pair,'input');
    Object.assign(ratio,{type:'number',min:'1.5',max:'9.5',step:'any',placeholder:tr('头身比 · 自动','Heads · Auto'),value:form.ratio});
    ratio.setAttribute('aria-label',ratio.placeholder);
    ratio.oninput=()=>{ form.ratio=ratio.value; };
    const ai=form.profile==='agent';
    if(ai) textBox(block,'instructions',tr('可选，例如肩位稍低，注意头身比','Optional rig notes, e.g. lower shoulders'),2000);
    note(block,tr('使用未蒙皮的 T 姿 GLB 或二进制 FBX。输出独立 GLB，保留原件。','Use an unskinned T-pose GLB or binary FBX. Produces a separate GLB.'));
    if(ai) note(block,workshopNotice('rig'));
    button(block,ai?tr('提交 Agent 绑定','Plan and rig'):tr('开始本地绑定','Rig locally'),async()=>{
      if(!ratio.reportValidity()) return;
      if(ai) return submitMaster('rig',form.instructions,{showJobs:true});
      const params={kind:'rig',name:input.name,profile:form.profile,facing:form.facing,headRatio:form.ratio};
      return tasks.submit(params,file(input).bytes,false);
    },'primary').disabled=!input || !/\.(glb|fbx)$/i.test(input.name);

    const graph=hooks.get().project.nodeGraph;
    const assemblies=(graph?.nodes||[]).filter(n=>n.type==='assembly_export' && connectedAssemblyMeshes(graph,n.id).length);
    const src=section(tr('从建模接入','From modeling'));
    if (!assemblies.length) {
      note(src,tr('将部件连入合并节点后，可在这里取用模型或执行 VRM 绑定。','Connect components to an Assembly node to import or run the VRM pipeline.'));
      return;
    }
    if(!assemblies.some(a=>a.id===form.assembly)) form.assembly=assemblies[0].id;
    select(src,tr('合并节点','Assembly'),'assembly',assemblies.map((a,i)=>[a.id,(i+1)+' · '+(a.params?.title || tr('合并模型','Assembly'))]));
    button(src,tr('取用合并模型','Import assembly'),async()=>{
      const s=scope();
      const result=await assembleForWorkshop(hooks.get(),form.assembly);
      await accept(s,'model',result.name,result.bytes,mode==='rig');
    });
    button(src,tr('VRM / Tripo 绑定并导出','VRM / Tripo rig + export'),()=>{
      const s=scope();
      if(taskState().busy || taskState().rigExportInFlight)
        throw Error(tr('传统导出需等待工程空闲。','Wait for the project to be idle before VRM export.'));
      if(!confirm(tr('使用原有绑定流程，可能消耗 Tripo 积分。下载 ZIP 并将 GLB 加入角色库？','Use the legacy pipeline? May spend Tripo credits. Download ZIP and add GLB to this project?'))) return;
      return hooks.exportRiggedAssets(form.assembly,async blob=>{
        try {
          const result=await extractRigFromZip(blob);
          await accept(s,'model',result.name,result.bytes);
        } catch(err) { report(err); }
      });
    });
  }

  function motion(){
    const block=section(tr('动作源','Motion source'));
    const choices=[['',tr('角色自带片段','Embedded clips')],['@test',tr('关节测试 · 4 秒','Joint test · 4 s')],
      ...items('motion').map(a=>[a.id,a.name+' · '+a.sha256.slice(0,6)])];
    select(block,tr('动作源','Motion source'),'motion',choices,update);
    choose(block,tr('＋ 导入动作','＋ Import animation'),'motion');
    assetControls(block,find(form.motion));
    const prompt=section(tr('文字生成动作','Text to motion'));
    textBox(prompt,'prompt',tr('例如，先向右转身，接着抬右手挥两次，4 秒后回正。','Turn right, wave twice, then return to rest in four seconds.'),1600);
    note(prompt,workshopNotice('motion'));
    button(prompt,tr('提交给动作主控','Generate with Motion Master'),
      ()=>submitMaster('motion',form.prompt,{showJobs:true}),'primary');
    const video=section(tr('视频动捕','Video capture'));
    choose(video,tr('选择本地视频','Choose video'),'video');
    note(video,tr('单人全身，取前 30 秒，每秒 15 帧。仅在本机解算原地身体动作，完成后加入动作源。','One full body, first 30 s at 15 fps. Local, in-place body motion is added to Sources.'));
  }

  function saveJointMap(modelId,mapping) {
    if (modelId!==form.model || isSwitching()) return;
    setJointMap(hooks.get().project,modelId,mapping);
    hooks.changed();
  }
  function savePreset(weights){
    const modelId=form.model,s=scope();
    if(!find(modelId) && modelId!=='@demo') return;
    const box=elem(document.body,'dialog','','mgw-preset');
    const editor=elem(box,'form');
    editor.method='dialog';
    elem(editor,'h3',tr('保存表情预设','Save expression'));
    const input=elem(editor,'input');
    input.required=true;
    input.maxLength=120;
    input.placeholder=tr('预设名称','Preset name');
    if(modelId==='@demo') note(editor,tr('保存时将练习人偶加入角色库。','Saving also adds the practice rig to Characters.'));
    const buttons=row(editor);
    button(buttons,tr('取消','Cancel'),()=>box.close());
    elem(buttons,'button',tr('保存','Save'),'primary').type='submit';
    editor.onsubmit=async e=>{
      e.preventDefault();
      const name=input.value.trim();
      if (!name || !valid(s)) return;
      const save=editor.querySelector('button[type=submit]');
      if(save.disabled) return;
      save.disabled=true;
      try {
        if(modelId==='@demo') {
          const item=await prepareAsset('model',tr('练习人偶.glb','Practice.glb'),demo);
          if (!valid(s) || !box.open) return;
          form.model=commitAsset(hooks.get(),item,demo).id;
        }
        if(!find(form.model)) return;
        library(hooks.get().project).presets.push({id:crypto.randomUUID(),name,modelId:form.model,weights});
        hooks.changed();
        box.close();
        render();
        if(modelId==='@demo') await preview(weights);
      } catch(err) { report(err); }
      finally { save.disabled=false; }
    };
    box.onclose=()=>box.remove();
    box.showModal();
    input.focus();
  }

  function expression(){
    const prompt=section(tr('文字生成表情','Text to expression'));
    textBox(prompt,'expression',tr('例如，嘴角上扬，双眼轻轻眯起。','A gentle smile with slightly narrowed eyes.'),1600);
    note(prompt,workshopNotice('expression'));
    button(prompt,tr('提交给表情主控','Generate with Expression Master'),
      ()=>submitMaster('expression',form.expression,{showJobs:true}),'primary');
    const box=section(tr('表情预设','Expression presets'));
    const list=db().presets.filter(p=>p.modelId===form.model);
    if(!list.length) note(box,tr('导入含 BlendShape 的角色，调节右侧滑杆后保存。预设跟随当前角色版本。','Import a character with blend shapes. Adjust the sliders and save a preset for this version.'));
    for(const p of list){
      const pair=row(box);
      button(pair,p.name,()=>preview(p.weights)).title=p.name;
      button(pair,tr('移除','Remove'),()=>{
        if(!confirm(tr('移除此表情预设？','Remove this preset?'))) return;
        removeAsset(hooks.get(),p.id);
        hooks.changed();
        render();
      }).className='narrow';
    }
  }

  function render(){
    if (!mode) return;
    const scroll=sidebar.scrollTop;
    sidebar.replaceChildren();
    if (mode==='spine') {
      spine.render();
      sidebar.scrollTop=scroll;
      return;
    }
    models();
    if(mode==='rig') rig();
    else if(mode==='motion') motion();
    else expression();
    if (mode==='rig' || mode==='motion') {
      const team=section(tr('项目组','Team'));
      button(team,tr('管理项目组 Skill 规范','Manage group skills'),()=>
        window.dispatchEvent(new CustomEvent('morphogem-open-skill-manager')));
      note(team,mode==='rig'
        ? tr('Agent 读取本组已批准的角色绑定经验。','The Agent uses approved rigging guidance.')
        : tr('文字生成读取本组已批准的动作编排经验。','Text to motion uses approved choreography guidance.'));
    }
    sidebar.scrollTop=scroll;
  }

  function preview(preset) {
    if(!mode) return;
    const model=form.model==='@demo'
      ? {id:'@demo',name:tr('练习人偶.glb','Practice.glb'),bytes:demo??=referenceFigure()}
      : file(find(form.model));
    const motion=mode!=='motion'?null:form.motion==='@test'
      ? {id:'@test',name:tr('关节测试.glb','Joint test.glb'),bytes:check??=jointTestMotion()}
      : file(find(form.motion));
    return player.load({mode,model,motion,preset});
  }

  function normalize(){
    if(!find(form.model) && form.model!=='@demo' && !(form.model==='@source' && mode==='motion'))
      form.model=items('model').at(-1)?.id || '@demo';
    if(!find(form.motion) && form.motion!=='@test') form.motion='';
  }
  // This is a user's viewing preference. It must never dirty the shared
  // project, or change what another artist sees when opening the same file.
  const libraryId = globalThis.morphogemDesktop?.libraryScope;
  const selectionKey=()=>'mgem.workshop.selection.'+(libraryId ? libraryId+'.' : '')+scope().id;
  function update(){
    if (mode==='spine') return render();
    normalize();
    try { localStorage.setItem(selectionKey(),JSON.stringify([form.model,form.motion])); } catch {}
    render();
    void preview(form.previewPreset);
    delete form.previewPreset;
  }
  function sync(){
    if (mode==='spine') return;
    const {model,motion}=form;
    normalize();
    if(model!==form.model || motion!==form.motion) return update();
    render();
  }
  function modeChanged(next){
    const previous=mode;
    mode=Object.hasOwn(modes,next)?next:'';
    panel.hidden=!mode;
    document.body.classList.toggle('character-workshop-active',!!mode);
    if (mode===previous) return;
    if (previous==='spine') {
      spine.leave();
      sidebar.replaceChildren();
    }
    if(!mode || mode==='spine') {
      player?.dispose();
      player=null;
      if (mode==='spine') {
        render();
        sidebar.scrollTop=0;
      }
      return;
    }
    player??=createCharacterPlayer({root,toast:hooks.toast,onPreset:savePreset,onJointMap:saveJointMap});
    normalize();
    if(mode==='motion' && form.model==='@demo' && !form.motion) form.motion=items('motion').at(-1)?.id || '@test';
    update();
    sidebar.scrollTop=0;
  }
  function translate(){
    for (const key in modes) tabs[key].textContent=tr(...modes[key]);
    render();
    tasks.draw();
  }
  onLocaleChange(translate);
  translate();
  return {modeChanged,sync,submitMaster,masterJobs:tasks.masterJobs,openJobs:tasks.open,reset(){
    generation++;
    spine.reset();
    form=defaults();
    try {
      const [model,motion]=JSON.parse(localStorage.getItem(selectionKey()) || '[]');
      if (typeof model==='string') form.model=model;
      if (typeof motion==='string') form.motion=motion;
    } catch {}
    tasks.reset();
    if (mode) update();
  }};
}
