import {getLocale,tr} from './i18n.mjs';

const ongoing = job => ['running','queued'].includes(job.status);
const label = status => ({
  queued:tr('等待中','Queued'),running:tr('运行中','Running'),completed:tr('已完成','Completed'),
  failed:tr('失败','Failed'),cancelled:tr('已取消','Cancelled'),dispatching:tr('启动中','Starting'),
})[status] || status;

async function request(path, params, options) {
  const res = await fetch('/api/workshop/jobs'+path+'?'+new URLSearchParams({locale:getLocale(),...params}),options);
  if (!res.ok) {
    const msg=await res.json().catch(()=>({}));
    throw Error(msg.error || 'HTTP '+res.status);
  }
  return res;
}

export function createTaskCenter({hooks,canvas,taskState,scope,valid,accept,acceptExpression,previewSpine}) {
  const toggle=document.getElementById('workshopJobs');
  const panel=document.createElement('dialog');
  panel.className='mgw-tasks';
  document.body.append(panel);
  let jobs=[], video=null, warning='', prev='', checking=false, pending=false, requestId=0;

  function setJobs(next) {
    const changed=jobs.length!==next.length || next.some((j,i)=>j.id!==jobs[i].id ||
      j.status!==jobs[i].status || j.updatedAt!==jobs[i].updatedAt || j.progress!==jobs[i].progress);
    jobs=next;
    if(changed) window.dispatchEvent(new Event('morphogem-workshop-jobs-change'));
  }
  function masterJobs(kind) {
    return jobs.filter(j=>j.kind===kind && (kind!=='rig' || j.profile==='agent'))
      .map(j=>({...j,prompt:j.prompt || j.instructions || ''}));
  }

  function draw() {
    const {busy,lock,rigExportInFlight,draftPending}=taskState();
    const local=canvas.getLive2DQueue?.() || [];
    const count=jobs.filter(ongoing).length + local.length + Number(busy) + Number(rigExportInFlight) + Number(!!video);
    const title=tr('任务中心','Jobs');
    const text=title+(count ? ' · '+count : '');
    if (toggle.textContent!==text) toggle.textContent=text;
    toggle.classList.toggle('is-busy',!!count);
    if (!panel.open) return;
    const key=JSON.stringify([getLocale(),text,draftPending,busy,lock?.stage,rigExportInFlight,local,video?.percent,warning,
      jobs.map(j=>[j.id,j.status,j.progress,j.usage?.state])]);
    if (prev===key) return;
    prev=key;
    const list=document.createDocumentFragment();
    function add(parent,tag,content,run) {
      const el=document.createElement(tag);
      el.textContent=content;
      if (run) el.onclick=async()=>{
        el.disabled=true;
        try { await run(); } catch(err) { hooks.toast(err.message,6000); }
        finally { el.disabled=false; }
      };
      parent.append(el);
      return el;
    }
    const head=add(list,'header',title);
    add(head,'button',tr('关闭','Close'),()=>panel.close());
    const row=(name,status,detail,cancel)=>{
      const card=add(list,'article','');
      add(card,'strong',name);
      add(card,'span',status);
      if (detail) add(card,'small',detail);
      if (cancel) add(card,'button',tr('取消','Cancel'),cancel);
      return card;
    };
    if (busy) row(tr('建模主控','Modeling Master'),lock?.stage || label('running'),tr('在建模主控面板查看进度或停止。','See the modeling Master for progress and stop controls.'));
    if (draftPending) add(list,'p',tr('本地编辑暂存中，主控结束后自动合并。','Local edits are staged until the Master finishes.'));
    if (rigExportInFlight) row(tr('VRM 绑定导出','VRM rig export'),label('running'));
    for (const item of local) row('Live2D · '+item.label,label(item.status),
      tr('等待主控和工程同步，关闭应用会清空等待项。','Waiting for the Master and sync. Pending requests expire on exit.'),
      item.status==='queued' ? ()=>canvas.cancelLive2DJob(item.id) : null);
    if (video) row(tr('本地动捕','Video capture'),video.percent+'%',video.name,()=>video.controller.abort());
    if (warning) add(list,'p',warning);
    if (!count && !jobs.length && !warning) add(list,'p',tr('暂无任务','No jobs yet'));
    const current=scope();
    for (const j of jobs) {
      const rig=j.kind==='rig', expression=j.kind==='expression', spine=j.kind==='spine';
      const prefix=spine ? 'Spine' : rig ? tr('绑定','Rig') : expression ? tr('表情','Expression') : tr('动作','Motion');
      const input=rig ? j.sourceHash?.slice(0,6) : '';
      const revisions=Array.isArray(j.skillSnapshot) && j.skillSnapshot.map(s=>s?.skillId+'@'+String(s?.version).slice(0,6)).join(', ');
      const cost=j.usage?.state==='reported' ? tr('估算费用 ','Estimated cost ')+'$'+(j.usage.costMicros/1e6).toFixed(4)
        : j.usage?.state==='unconfirmed' ? tr('费用待确认','Charge unconfirmed') : '';
      const info=[new Date(j.createdAt).toLocaleString(getLocale()),input,j.group,revisions,cost,j.error].filter(Boolean).join(' · ');
      const card=row(prefix+' · '+j.name,label(j.status)+(j.status==='running'?' '+j.progress+'%':''), info,
        ongoing(j) ? async()=>{
          await request('/'+j.id+'/cancel',{projectId:current.id},{method:'POST'});
          await refresh();
        }:null);
      if(j.status!=='completed') continue;
      if (spine) {
        const meta=j.metadata;
        if (Array.isArray(meta?.animations)) add(card,'small',[
          meta.layers+tr(' 图层',' layers'),meta.bones+tr(' 骨骼',' bones'),meta.meshes+tr(' 网格',' meshes'),
          ...meta.animations,
        ].join(' · '));
        add(card,'small',tr('解压 ZIP，在 Spine 3.8 中用「导入数据」选择 skeleton.json。保留旁边的 images 文件夹。',
          'Unzip, then use Import Data in Spine 3.8 to select skeleton.json. Keep images beside it.'));
      }
      const result=async open=>{
        const res=await request('/'+j.id+'/result',{projectId:current.id});
        if (!valid(current)) return;
        if (expression && open) {
          await acceptExpression(current,j,await res.json());
          panel.close();
          return;
        }
        const file=await res.blob();
        if (!valid(current)) return;
        const name=j.name.replace(/\.[^.]+$/,'')+(spine?'-spine.zip':expression?'-expression.json':rig?'-rigged.glb':'-motion.glb');
        if (!open) return hooks.download(file,name);
        if (spine) {
          await previewSpine(current,j,new Uint8Array(await file.arrayBuffer()));
          if (valid(current)) panel.close();
          return;
        }
        await accept(current,rig?'model':'motion',name,new Uint8Array(await file.arrayBuffer()),true);
        panel.close();
      };
      add(card,'button',spine?tr('预览动画','Preview'):tr('载入项目','Add to project'),()=>result(true)).className='primary';
      add(card,'button',spine?tr('下载 ZIP','Download ZIP'):tr('下载','Download'),()=>result(false));
    }
    panel.replaceChildren(list);
    panel.setAttribute('aria-label',title);
  }

  async function refresh() {
    if (checking) { pending=true; return; }
    const current=scope();
    if (!valid(current)) return;
    const seq=++requestId;
    checking=true;
    try {
      const data=await (await request('',{projectId:current.id},{cache:'no-store'})).json();
      if (seq!==requestId || !valid(current)) return;
      const existing=new Map(jobs.map(j=>[j.id,j]));
      for (const job of data.jobs) {
        const prior=existing.get(job.id);
        // Full descriptions stay in the current UI session. The job ledger
        // still stores only the short filename for text-generated assets.
        if (prior?.prompt) job.prompt=prior.prompt;
        if (!prior || !ongoing(prior)) continue;
        if (job.status==='completed') hooks.toast(job.name+(job.kind==='spine'
          ? tr(' 已完成，可在任务中心预览或下载。',' is ready to preview or download in Jobs.')
          : tr(' 已完成，可从任务中心载入。',' is ready in Jobs.')),5000);
        if (job.status==='failed') hooks.toast(job.error,6000);
      }
      setJobs(data.jobs);
      warning='';
    } catch (err) {
      if (valid(current)) warning=err.message;
    } finally {
      checking=false;
      draw();
      if (pending) { pending=false; void refresh(); }
    }
  }

  function open() {
    if (!panel.open) panel.show();
    prev='';
    draw();
    void refresh();
  }
  toggle.onclick=()=>panel.open?panel.close():open();
  window.addEventListener('pointerdown',event=>{
    if(panel.open && !panel.contains(event.target) && !toggle.contains(event.target)) panel.close();
  });
  window.addEventListener('keydown',event=>{ if(panel.open && event.key==='Escape') panel.close(); });
  window.addEventListener('morphogem-live2d-queue-change',draw);
  setInterval(()=>{
    draw();
    if(panel.open || jobs.some(ongoing)) void refresh();
  },1400);

  return {
    open,draw,masterJobs,
    reset(){
      video?.controller.abort();
      video=null; setJobs([]); warning=''; panel.close(); requestId++;
      draw();
      setTimeout(refresh,250);
    },
    async submit(params,body,agent,{prompt,showJobs=true}={}){
      const current=scope();
      if (!valid(current)) return;
      const headers={'Content-Type':'application/octet-stream'};
      if (agent) headers['X-Workshop-Agent']='confirm-once';
      const {job}=await (await request('',{...params,projectId:current.id},{method:'POST',body,headers})).json();
      if (!valid(current)) return;
      if (prompt) job.prompt=prompt;
      setJobs([job,...jobs.filter(row=>row.id!==job.id)]);
      requestId++;
      if(showJobs) open();
      else draw();
      return job;
    },
    async runVideo(file,run){
      if(video) throw Error(tr('本地动捕正在运行，请先等待或取消。','Wait for or cancel the current video capture.'));
      const task=video={name:file.name,percent:0,controller:new AbortController()};
      const {signal}=task.controller;
      open();
      try {
        await run({signal,progress:percent=>{
          if (task===video && task.percent!==percent) { task.percent=percent; draw(); }
        }});
      } catch (err) {
        if (!signal.aborted) throw err;
      } finally {
        if (task===video) { video=null; draw(); }
      }
    }
  };
}
