import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {readFileSync} from 'node:fs';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';

// Run against a local Chromium without adding a browser dependency to npm test.
const chrome = process.env.MORPHOGEM_TEST_CHROME;
test('Agent flow: forks, polling, feedback, inspection and offline publications', {
  skip: !chrome && 'Set MORPHOGEM_TEST_CHROME to a Chromium executable'
}, async t => {
  const server = createServer((req,res) => {
    if (req.url === '/') return res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'}).end(`<style>body{display:flex;height:700px}</style>
      <div id="root"></div><script type="module">
      import {createAgentFlow} from './agent-flow.mjs';
      (${exercise})(createAgentFlow).then(() => document.body.textContent='FLOW_OK',
        error => document.body.textContent=error.stack);
      </script>`);
    if (!['/agent-flow.mjs','/agent-flow-layout.mjs','/i18n.mjs','/image-zoom.mjs','/agent-flow.css'].includes(req.url)) {
      res.writeHead(404).end();
      return;
    }
    res.setHeader('Content-Type',req.url.endsWith('css') ? 'text/css' : 'text/javascript');
    res.end(readFileSync(new URL('../public'+req.url,import.meta.url)));
  });
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
  t.after(() => server.close());
  const {stdout} = await promisify(execFile)(chrome,['--headless','--disable-gpu','--window-size=1150,820',
    '--dump-dom','--virtual-time-budget=1500',`http://127.0.0.1:${server.address().port}`],{timeout:20000});
  assert.match(stdout,/<body>FLOW_OK<\/body>/);
});

async function exercise(createAgentFlow) {
  const root = document.getElementById('root');
  const q = key => root.querySelector(`[data-af="${key}"]`);
  const check = (ok,label) => { if (!ok) throw Error(label); };
  const step = id => root.querySelector(`[data-af=step][data-id="${id}"]`);
  const change = (el,value) => {
    el.value = value;
    el.dispatchEvent(new Event('change',{bubbles:true}));
  };
  const type = (field,value) => {
    q(field).value = value;
    q(field).dispatchEvent(new Event('input',{bubbles:true}));
  };
  let args,preview,exported;
  const flow = createAgentFlow(root,{
    onRefine:a => { args=a; },
    onPreview:a => { preview=a; },
    onExport:async a => { exported=a; return {filename:'out.zip',exportDir:'/tmp/exports',count:a.ids?.length || a.count || 1}; },
  });
  const data = {key:'k &',projectId:'p',selectedId:'a',steps:[
    {id:'a',stage:'clay',parts:[{name:'<svg onload=1>'}],images:['geometry/iso.png']},
    {id:'b',stage:'coloring',parent:'a'}, {id:'c',stage:'material',parent:'a'},
    {id:'inspection-1',stage:'',parent:'b'}
  ]};
  flow.update(data);
  await new Promise(resolve => setTimeout(resolve,100));
  flow.fit();
  check(q('viewport').clientWidth>0 && q('step').offsetWidth===184,'layout');
  check(root.querySelector('path[data-from=a][data-to=b]') && root.querySelector('path[data-from=a][data-to=c]'),'fork');
  check(q('through').value==='material','default end');
  check(!q('details').querySelector('svg'),'text only');
  check(q('step').querySelector('img').src.includes('geometry%2Fiso.png'),'url');
  const fitted = q('world').style.transform;
  q('viewport').dispatchEvent(new WheelEvent('wheel',{deltaY:-100,cancelable:true}));
  check(q('world').style.transform!==fitted,'zoom');
  q('output').click();
  const zoom = document.querySelector('dialog.image-zoom');
  check(zoom?.open && zoom.querySelector('img').src.includes('id=a'),'original image preview');
  zoom.close();
  q('message').value='hi';
  q('message').dispatchEvent(new Event('input',{bubbles:true}));
  const transform = q('world').style.transform;
  flow.update({...data,running:true,selectedId:'c'});
  check(q('feedback').disabled && q('message').value==='hi' && transform===q('world').style.transform,'poll');
  flow.update(data);
  q('refine').click();
  await Promise.resolve();
  check(args.checkpointId==='a' && args.throughStage==='material' && args.message==='hi','submit');
  check(args.stages.join() === 'clay,coloring,material','legacy route');
  root.querySelector('[data-id=inspection-1]').click();
  check(q('feedback').hidden,'inspect');
  q('parent').click();
  check(root.querySelector('[aria-pressed=true]').dataset.id==='b','parent');
  flow.update({...data,steps:[],published:[{nodeId:'node',candidateId:'123',stage:'clay'}]});
  q('preview').click();
  check(preview.nodeId==='node' && q('feedback').hidden,'fallback');
  flow.update({...data,key:'published',steps:[{id:'one',stage:'clay',sha256:'x'},{id:'two',stage:'clay',sha256:'y'}],
    published:[{id:'one',nodeId:'source',candidateId:'original',stage:'clay',sha256:'x'}]});
  change(q('version'),'one');
  q('preview').click();
  check(preview.candidateId==='original' && step('one') && !q('feedback').hidden,'matched publication');
  flow.update({...data,key:'references',selectedId:'paint',steps:[
    {id:'old',stage:'part_views',partId:'arm',images:['ref_front.png','ref_left.png','ref_design.png']},
    {id:'new',stage:'part_views',partId:'arm',images:['ref_back.png']},
    {id:'mesh',stage:'clay',partId:'arm',viewId:'old',sha256:'x'},
    {id:'paint',stage:'coloring',partId:'arm',parent:'mesh',sha256:'y',images:['render_iso.png']}
  ],published:[{nodeId:'node',candidateId:'v1',id:'mesh',stage:'clay',sha256:'x'}]});
  q('mesh').click();
  check(preview.references.map(v=>v.key).join()==='front,left' && preview.references[0].url.includes('id=old'),'inherited original references');
  step('mesh').click();
  q('preview').click();
  check(preview.references.get('v1')[1].key==='left','published references');
  flow.clear();
  check(!q('published'),'clear');

  const iterations = Array.from({length:36},(_,i) => ({id:`v${i}`,stage:'clay',parent:i ? `v${i-1}` : null,summary:`summary ${i}`}));
  const repeated = {...data,key:'repeat',steps:iterations,selectedId:'v35'};
  flow.update(repeated);
  check(root.querySelectorAll('[data-af=step]').length===1 && step('v35') && q('version').options.length===36,'36 compact versions');
  check(q('world').querySelector('svg').width.baseVal.value<800 && !q('world').querySelector('path[data-from^=v][data-to^=v]'),'no version self-loops');
  q('prev').click();
  check(step('v34') && q('summary').textContent.includes('summary 34'),'previous');
  check(q('version').getBoundingClientRect().bottom<=step('v34').getBoundingClientRect().bottom,'picker inside card');
  q('next').click();
  check(step('v35'),'next');
  change(q('version'),'v7');
  type('message','revise v7');
  type('part','manual');
  change(q('through'),'coloring');
  const polled = {...repeated,steps:[...iterations,{id:'v36',stage:'clay',parent:'v35'}],selectedId:'v36'};
  flow.update({...polled,running:true,activity:'RUN'});
  check(q('working').textContent.includes('RUN') && q('feedback').disabled,'live');
  flow.update(polled);
  check(step('v7') && q('version').value==='v7' && q('message').value==='revise v7' && q('through').value==='coloring','pinned edit');
  q('refine').click();
  await Promise.resolve();
  check(args.checkpointId==='v7' && args.part==='manual' && args.stages.join()==='clay,coloring','version request');
  q('parent').click();
  check(step('v6'),'same-group parent');
  flow.update({...data,key:'legacy',selectedId:'old',steps:[{id:'refs',stage:'whole_views',legacy:true,readOnly:true},{id:'old',stage:'clay'}]});
  check(q('through').options.length===3 && q('through').value==='clay','legacy model range');
  step('refs').click();
  check(q('feedback').hidden,'read-only legacy');

  const clayOnly={...data,key:'assembled-clay',selectedId:'plan',steps:[
    {id:'plan',stage:'bom',parts:[{id:'a',name:'Tail',surfaceType:'organic'},{id:'b',name:'Base',surfaceType:'hard_surface'}]},
    {id:'tail',stage:'clay',partId:'a',surfaceType:'organic',parent:'plan'},
    {id:'base',stage:'clay',partId:'b',surfaceType:'hard_surface',parent:'plan'},
    {id:'joined',stage:'assembly',parents:['tail','base']},
    {id:'approved',stage:'final',parent:'joined',readOnly:true}
  ]};
  flow.update(clayOnly);
  check(!q('metrics').textContent.includes('Tripo') &&
    [...q('through').options].map(o=>o.value).join()==='bom,clay,assembly,final','clay BOM shows only the recorded stages');
  for (const id of ['tail','base']) {
    step(id).click();
    check(q('summary').textContent.includes('Blender') && !q('summary').textContent.includes('Tripo'),
      'local clay uses Blender for both surface types');
  }
  flow.update({...clayOnly,status:'completed',steps:clayOnly.steps.map(s=>
    s.stage==='clay'?{...s,partRefinementStages:['clay']}:s)});
  step('plan').click();
  check(q('through').value==='final','whole-model replay retains final review');
  step('tail').click();
  check(q('through').value==='clay' && q('through').options.length===1 &&
    /existing assembly and final review stay unchanged|整机装配和终审保持原版本/.test(q('route').textContent),
    'completed part feedback stays within the approved branch: '+[q('through').value,q('through').options.length,q('route').textContent]);
  type('message','Adjust the tail');
  q('refine').click();
  await Promise.resolve();
  check(args.checkpointId==='tail' && args.partId==='a' && args.throughStage==='clay' && args.stages.join()==='clay',
    'submit a part-only request without assembly or final');
  flow.update({...data,key:'tripo-mesh',selectedId:'organic',steps:[
    {id:'organic',stage:'tripo_mesh',partId:'a',surfaceType:'organic',readOnly:true}
  ]});
  check(q('summary').textContent.includes('Tripo'),'historical Tripo check remains labeled');

  const split = {...data,key:'split',selectedId:'bom',steps:[
    {id:'bom',stage:'bom',parts:[{id:'a',name:'Wing'},{id:'b',name:'Body'}]},
    {id:'design',stage:'part_design',partId:'a',partName:'Wing',parent:'bom'},
    {id:'view',stage:'part_views',partId:'b',partName:'Body',parent:'bom'},
    {id:'wing',stage:'clay',partId:'a',partName:'Wing',parent:'design'},
    {id:'body',stage:'clay',partId:'b',partName:'Body',parent:'view'},
    {id:'paint',stage:'material',partId:'a',parent:'wing'},
    {id:'join',stage:'assembly',parent:'paint',parents:['paint','body']},
    {id:'audit',stage:'inspect',parents:['join']},
    {id:'done',stage:'final',readOnly:true,parent:'audit'}
  ]};
  flow.update(split);
  check(step('wing').offsetLeft===step('body').offsetLeft && step('wing').offsetTop!==step('body').offsetTop,'parallel lanes');
  check(step('join').offsetTop===(step('wing').offsetTop+step('body').offsetTop)/2,'centered join');
  check(root.querySelectorAll('path[data-to=join]').length===2 && !root.querySelector('[data-stage=coloring]'),'real edges only');
  check(step('wing').textContent.includes('Wing') && q('metrics').textContent.includes('Body'),'part names');
  check(q('through').value==='final' && q('targetPart').options.length===3,'full rerun');
  type('message','whole');
  q('refine').click();
  await Promise.resolve();
  check(!args.partId && args.stages.join()==='bom,part_design,part_views,clay,coloring,material,assembly,final','whole rerun');
  change(q('targetPart'),'b');
  type('message','part B');
  q('refine').click();
  await Promise.resolve();
  check(args.partId==='b' && args.stages.join()==='bom,part_views,clay,assembly,final','part rerun skips unrelated stages');
  step('wing').click();
  check(q('target').hidden && q('through').value==='final','fixed part');
  change(q('through'),'material');
  type('message','wing');
  q('refine').click();
  await Promise.resolve();
  check(args.checkpointId==='wing' && args.partId==='a' && args.stages.join()==='clay,coloring,material','model range');
  flow.update({...split,status:'completed',steps:split.steps.map(s=>s.id==='wing'?
    {...s,partRefinementStages:['clay','coloring','material']}:s)});
  step('wing').click();
  check(q('through').value==='material' && [...q('through').options].map(o=>o.value).join()==='clay,coloring,material',
    'completed full-model feedback can still reach materials');
  step('done').click();
  check(q('feedback').hidden,'read-only final');
  q('parent').click();
  check(step('audit').getAttribute('aria-pressed')==='true' && q('feedback').hidden,'inspect via final');
  q('parent').click();
  check(root.querySelectorAll('[data-af=parent]').length===2,'multiple parents');
  root.querySelector('[data-parent-id=body]').click();
  check(step('body').getAttribute('aria-pressed')==='true','source navigation');
  flow.update({...split,steps:[...split.steps,{id:'retry',stage:'clay',partId:'a',parent:'paint'}]});
  change(step('wing').querySelector('[data-af=version]'),'retry');
  check(root.querySelector('path.af-return[data-from=paint][data-to=retry]') && step('retry').offsetLeft===step('body').offsetLeft,'reverse edge');

  const parts = ['left','right','top'].map(partId=>({partId,partName:partId,runId:`worker-${partId}`,status:'queued',headId:''}));
  const parallel = {baseId:'whole',limit:4,parts};
  const stages = ['part_design','part_views','clay','coloring','material'];
  const chain = (p,base='whole',prefix='') => stages.map((stage,i)=>({
    id:prefix+p.partId+stage,stage,partId:p.partId,createdBy:p.runId,parent:i ? prefix+p.partId+stages[i-1] : base
  }));
  const edge = (a,b) => root.querySelector(`path[data-from="${a}"][data-to="${b}"]`);
  const status = id => root.querySelector(`[data-part-id="${id}"][data-status]`)?.dataset.status;
  const live = {key:'parallel',projectId:'p',running:true,runId:'master',parallel,selectedId:'oldJoin',steps:[
    {id:'old',stage:'bom',parts:[{id:'oldPart',name:'oldPart'}]},...chain(parts[0],'old','old'),
    {id:'oldJoin',stage:'assembly',parents:['oldleftmaterial']},
    {id:'new',stage:'bom',parent:'old',run:'master',parts:parts.map(p=>({id:p.partId,name:p.partName}))},
    {id:'whole',stage:'whole_views',parent:'new',run:'master'}
  ]};
  flow.update(live);
  check(parts.every(p=>status(p.partId)==='queued') && !step('oldJoin') && !step('oldleftmaterial'),'only this split queued');
  parts[0].status='running'; parts[1].status='failed';
  flow.update(live);
  check(status('left')==='running' && status('right')==='failed','status-only poll');
  live.steps.push(...chain(parts[2]),...chain(parts[0]),...chain(parts[1]));
  for (const p of parts) { p.status='completed'; p.headId=p.partId+'material'; }
  flow.update(live);
  check(parts.every(p=>status(p.partId)==='completed') && !step('oldJoin'),'completed heads without a premature join');
  const complete = {...live,running:false,parallel:null,selectedId:'finished',steps:[...live.steps,
    {id:'assembled',stage:'assembly',parents:parts.map(p=>p.headId)}, {id:'finished',stage:'final',parent:'assembled'}]};
  flow.update(complete);
  for (const p of parts) {
    const ids = chain(p).map(s=>s.id);
    check(ids.every((id,i)=>edge(ids[i-1] || 'whole',id)?.classList.contains('af-active') && step(id).offsetTop===step(ids[0]).offsetTop),'independent active chain');
    check(edge(p.headId,'assembled') && edge('assembled','finished'),'join then final');
  }
  check(step('leftclay').offsetTop<step('rightclay').offsetTop && step('rightclay').offsetTop<step('topclay').offsetTop,'stable BOM order');
  change(step('new').querySelector('select'),'old');
  check(step('oldJoin') && edge('old','oldleftpart_design') && !step('whole') && !step('assembled') && !step('rightclay'),'old BOM isolated');
  check(![...q('targetPart').options].some(o=>o.value==='right'),'old rerun isolated');
  change(step('old').querySelector('select'),'new');
  check(edge('new','whole') && step('assembled') && !step('oldJoin'),'return to current BOM');
  step('finished').click();
  const revised = {...complete,steps:[...complete.steps,{id:'later',stage:'material',partId:'left',parent:'leftcoloring'},
    {id:'laterJoin',stage:'assembly',parents:['later','rightmaterial','topmaterial']}]};
  flow.update(revised);
  check(step('leftmaterial') && !step('later') && edge('leftmaterial','assembled'),'selected final freezes exact inputs');
  change(step('assembled').querySelector('select'),'laterJoin');
  check(step('later') && edge('later','laterJoin') && !step('finished'),'revised join does not inherit stale final');

  // Verify historical attempt budget caption, stale-version jump pill, and auto-follow on new runId.
  const run1 = {key:'budget',projectId:'p',running:false,runId:'run-1',selectedId:'c5',steps:[
    {id:'c1',stage:'clay',partId:'wall',run:'w1',score:79,quality:{target:90,attempt:1,limit:5,runAttempts:5,bestId:'c2',bestScore:82,passed:false}},
    {id:'c2',stage:'clay',partId:'wall',run:'w1',parent:'c1',score:82,quality:{target:90,attempt:2,limit:5,runAttempts:5,bestId:'c2',bestScore:82,passed:false}},
    {id:'c5',stage:'clay',partId:'wall',run:'w1',parent:'c2',score:81,quality:{target:90,attempt:5,limit:5,runAttempts:5,bestId:'c2',bestScore:82,passed:false},audit:{bestId:'c2',rolledBack:true,critique:'fix'}}
  ]};
  flow.update(run1);
  check(step('c5').textContent.includes('5/5') && !step('c5').dataset.staleVersion,'latest attempt shows 5/5');
  change(step('c5').querySelector('[data-af=version]'),'c2');
  check(step('c2').dataset.staleVersion==='true' && step('c2').textContent.includes('5/5') && step('c2').querySelector('.af-newer'),'historical attempt shows cumulative 5/5 and newer pill');
  const run2 = {...run1,running:true,runId:'run-2',selectedId:'c6',steps:[
    ...run1.steps,
    {id:'c6',stage:'clay',partId:'wall',run:'w2',parent:'c2',score:91,quality:{target:90,attempt:1,limit:5,runAttempts:1,bestId:'c6',bestScore:91,passed:true}}
  ]};
  flow.update(run2);
  check(step('c6') && step('c6').textContent.includes('1/5') && !step('c6').dataset.staleVersion,'new run auto-follows fresh 1/5 when not editing feedback');
  change(q('detailVersion'),'c1');
  check(step('c1') && q('overallBest').textContent.includes('91'),'detail picker and best across runs');
  q('overallBest').click();
  check(step('c6') && q('detailVersion').value==='c6','jump directly to overall best');
  flow.update({...data,key:'inspect-history',selectedId:'new',steps:[
    {id:'old',stage:'clay',partId:'arm',score:0,sha256:'one',images:['render_iso.png','render_front.png']},
    {id:'other',stage:'clay',partId:'head',score:98,sha256:'two'},
    {id:'new',stage:'clay',partId:'arm',score:null,sha256:'three',images:['render_front.png']}
  ]});
  q('mesh').click();
  check(preview.history.map(v=>v.id).join()==='old,new' && preview.selectedId==='new','mesh versions scoped to part');
  q('output').click();
  const viewer=document.querySelector('dialog.image-zoom[open]');
  check(viewer.querySelector('select').value==='new','image starts at selected version');
  viewer.querySelector('header button').click();
  check(viewer.querySelector('select').value==='old' && viewer.querySelector('img').src.includes('id=old') && viewer.querySelector('img').src.includes('render_front'),'image best keeps angle and counts zero');
  check(q('detailVersion').value==='new','image switch does not change selected checkpoint');
  viewer.close();
  flow.update({...data,key:'sheet',selectedId:'six',steps:[
    {id:'four',stage:'part_views',partId:'arm',images:['front','left','right','back']},
    {id:'six',stage:'part_views',partId:'arm',images:['front','back','left','right','top','bottom','design'].map(k=>`ref_${k}.png`)}
  ]});
  step('six').querySelector('[data-af=allViews]').click();
  const sheet=document.querySelector('dialog.af-sheet[open]');
  check(sheet.querySelectorAll('img').length===6,'all directions, no unrelated design image');
  change(sheet.querySelector('select'),'four');
  check(sheet.querySelectorAll('img').length===4 && step('six'),'sheet changes independently');
  sheet.querySelector('.af-sheet-grid button').click();
  const enlarged=document.querySelector('dialog.image-zoom[open]');
  check(enlarged.querySelector('img').src.includes('id=four'),'zoom from overview');
  enlarged.close(); sheet.close();

  // Verify quad topology pill and per-part topology readout in Diagnostics panel.
  flow.update({...data,key:'topo-ui',selectedId:'qlow',steps:[
    {id:'qhigh',stage:'clay',faces:100,topologyStats:{faces:100,quadFaces:90,triFaces:8,ngonFaces:2,quadPct:90},parts:[{name:'Hull',faces:100,quadPct:90,ngonFaces:2}]},
    {id:'qlow',stage:'lowpoly',parent:'qhigh',faces:64,topology:'quad',topologyStats:{faces:64,quadFaces:64,triFaces:0,ngonFaces:0,quadPct:100}}
  ]});
  const lowPill = q('metrics').querySelector('.af-topo');
  check(lowPill?.dataset.state==='ok' && lowPill.textContent.includes('100%'),'quad lowpoly ok badge');
  step('qhigh').click();
  const warnPill = q('metrics').querySelector('.af-topo');
  check(warnPill?.dataset.state==='warn' && q('metrics').textContent.includes('Hull') && q('metrics').textContent.includes('90%'),'non-quad warn badge and per-part readout');

  // Verify direct node export (even when unpassed/vetoed) and top-N export dialog.
  flow.update({...data,key:'export-ui',selectedId:'u1',steps:[
    {id:'u1',stage:'clay',partId:'p1',partName:'Part 1',score:72,sha256:'h1',quality:{target:90,attempt:2,limit:5,passed:false},audit:{hardVeto:true,critique:'veto'}},
    {id:'u2',stage:'material',partId:'p2',partName:'Part 2',score:84,sha256:'h2',quality:{target:90,attempt:1,limit:5,passed:false}}
  ]});
  check(!q('exportTop').disabled,'exportTop enabled for unpassed mesh checkpoints');
  step('u1').querySelector('[data-af=cardExport]').click();
  await Promise.resolve();
  check(exported?.mode==='ids' && exported.ids[0]==='u1' && exported.formats.join()==='fbx,glb','card quick export on unpassed/vetoed node');
  q('exportGlb').click();
  await Promise.resolve();
  check(exported?.mode==='ids' && exported.ids[0]==='u1' && exported.formats.join()==='glb','detail GLB export');
  q('exportTop').click();
  const expDlg = document.querySelector('dialog.af-export-dlg[open]');
  check(expDlg && expDlg.querySelectorAll('.af-exp-item').length===2,'top export dialog previews unpassed checkpoints');
  expDlg.querySelector('.af-exp-submit').click();
  await Promise.resolve();
  check(exported?.mode==='top_n' && exported.includeVetoed===true && exported.formats.join()==='fbx,glb','top export dialog submits batch request');
  expDlg.close();

  // A resumed Master can have multiple workers without any legacy parallel batch.
  const now=Date.now();
  const resumed={...split,key:'ledger',running:true,activeMs:32000,ticking:true,serverNow:now,
    activeNodes:[
      {runId:'review',stage:'clay',partId:'a',partName:'Wing',role:'audit',headId:'wing',sourceId:'wing',startedAt:now-8000},
      {runId:'build',stage:'coloring',partId:'b',partName:'Body',role:'builder',sourceId:'body',startedAt:now-3000},
    ]};
  flow.update(resumed);
  const chip=id=>root.querySelector('[data-af=workingChip][data-part-id="'+id+'"]');
  check(root.querySelectorAll('[data-working=true]').length===2 && !q('working'),'two jobs, no scheduler');
  check(chip('a').textContent.includes('Wing') && chip('b').textContent.includes('Body'),'distinct job labels');
  check(step('wing').dataset.working==='true' && edge('body','job:build'),'review and build targets');
  check(q('total').textContent.includes('32s') && chip('b').textContent.includes('3s'),'task and stage clocks');
  const beforeFocus=q('world').style.transform;
  chip('b').click();
  check(beforeFocus!==q('world').style.transform,'focus work in progress');
  chip('a').click();
  check(step('wing').getAttribute('aria-pressed')==='true','focus exact review checkpoint');
  check(q('summary').querySelector('[data-af-since]'),'review clock on exact version');
  step('design').click();
  check(!q('summary').querySelector('[data-af-since]'),'no review clock on upstream checkpoint');
  flow.update({...resumed,activeMs:35000,serverNow:now+3000});
  check(q('total').textContent.includes('35s') && chip('a').textContent.includes('11s'),'sync without redrawing');
  for (const status of ['pausing','stalled','aborted']) {
    flow.update({...resumed,running:false,status,activeMs:35500,parallel});
    check(!root.querySelector('[data-af-since],[data-working=true]') && q('liveBar').hidden,'frozen '+status);
    check(q('total').textContent.includes('35s'),'retain elapsed '+status);
  }
  flow.update({...resumed,serverNow:now+90000,activeMs:37000,
    activeNodes:[{...resumed.activeNodes[1],startedAt:now+88500}]});
  check(q('total').textContent.includes('37s') && chip('b').textContent.includes('1s') && !chip('a'),'resume without gap');
}
