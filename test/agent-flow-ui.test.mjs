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
    if (req.url === '/') return res.end(`<style>body{display:flex;height:700px}</style>
      <div id="root"></div><script type="module">
      import {createAgentFlow} from './agent-flow.mjs';
      (${exercise})(createAgentFlow).then(() => document.body.textContent='FLOW_OK',
        error => document.body.textContent=error.stack);
      </script>`);
    if (!['/agent-flow.mjs','/i18n.mjs','/image-zoom.mjs','/agent-flow.css'].includes(req.url)) {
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
  let args,preview;
  const flow = createAgentFlow(root,{onRefine:a => { args=a; },onPreview:a => { preview=a; }});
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
  q('message').value='hi';
  q('message').dispatchEvent(new Event('input',{bubbles:true}));
  const transform = q('world').style.transform;
  flow.update({...data,running:true,selectedId:'c'});
  check(q('feedback').disabled && q('message').value==='hi' && transform===q('world').style.transform,'poll');
  flow.update(data);
  q('refine').click();
  await Promise.resolve();
  check(args.checkpointId==='a' && args.throughStage==='material' && args.message==='hi','submit');
  root.querySelector('[data-id=inspection-1]').click();
  check(q('feedback').hidden,'inspect');
  q('parent').click();
  check(root.querySelector('[aria-pressed=true]').dataset.id==='b','parent');
  flow.update({...data,steps:[],published:[{nodeId:'node',candidateId:'123',stage:'clay'}]});
  q('preview').click();
  check(preview.nodeId==='node' && q('feedback').hidden,'fallback');
  flow.clear();
  check(!q('published'),'clear');
}
