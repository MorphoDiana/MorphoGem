// Run from the repository root with desktop/node_modules/.bin/electron test/node-canvas-smoke.cjs
const {app, BrowserWindow} = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {pathToFileURL} = require('node:url');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mgem-canvas-'));
app.setPath('userData', tmp);
app.disableHardwareAcceleration();

async function exerciseCanvas() {
  window.fetch = async () => new Response('{}');
  const {initNodeCanvas} = await import('./node-canvas.mjs');
  const {createTemplateGraph, syncAutoSplitDownstreamBranches, validateNodeGraph} = await import('./node-graph.mjs');
  const graph = createTemplateGraph('blender_mcp_auto_pipeline');
  const split = graph.nodes.find(n => n.type === 'auto_split');
  for (let i = 0; i < 40; i++) split.data.bomParts.push({partId: 'part_' + i, partName: 'part ' + i});
  syncAutoSplitDownstreamBranches(graph, split.id);
  const state = {project: {nodeGraph: graph}, files: new Map()};
  validateNodeGraph(state.project);
  const lock = {active: false, lockedNodeIds: []};
  const check = (ok, name) => { if (!ok) throw Error(name); };
  let reads = 0;
  const ui = initNodeCanvas({
    get() { reads++; return state; }, changed() {}, toast() {},
    session: () => ({getNodeLockState: () => lock}),
  });
  await new Promise(resolve => requestAnimationFrame(resolve));
  const layer = document.querySelector('#ngNodesLayer');
  const stage = document.querySelector('#ngStage');
  const svg = document.querySelector('#ngEdgesSvg');
  const firstPath = () => svg.querySelector('.ng-edge-path').getAttribute('d');
  const head = layer.querySelector('.ng-node-head');
  head.setPointerCapture = () => {};
  head.dispatchEvent(new PointerEvent('pointerdown', {button: 0, pointerId: 5, clientX: 100, clientY: 100}));
  const initial = firstPath();
  let queries = 0;
  const select = layer.querySelector.bind(layer);
  layer.querySelector = selector => { queries++; return select(selector); };
  // Time synchronous event handling only. Use operation counts for the regression check, not wall time.
  const samples = [];
  for (let i = 0; i < 15; i++) {
    reads = queries = 0;
    const event = new PointerEvent('pointermove', {pointerId: 5, clientX: 140 + i, clientY: 100});
    const start = performance.now();
    window.dispatchEvent(event);
    if (i >= 4) samples.push(performance.now() - start);
  }
  const report = {
    nodes: graph.nodes.length, edges: graph.edges.length, reads, queries,
    medianDragMs: Number(samples.sort((a, b) => a - b)[5].toFixed(2)),
  };
  window.dispatchEvent(new PointerEvent('pointerup', {pointerId: 5}));
  check(firstPath() !== initial && svg.childElementCount === graph.edges.length, 'all edges follow the drag');

  // Rebuild with the same IDs but new cards and positions. Both ends must track the live DOM after zoom.
  graph.nodes = graph.nodes.filter(n => [graph.edges[0].fromNode, graph.edges[0].toNode].includes(n.id));
  graph.edges = graph.edges.slice(0, 1);
  graph.nodes[1].x += 400;
  lock.active = true;
  lock.lockedNodeIds = [graph.edges[0].toNode];
  ui.render();
  stage.dispatchEvent(new WheelEvent('wheel', {clientX: 120, clientY: 90, deltaY: -100}));
  check(!head.isConnected && svg.childElementCount === 1 && svg.firstChild.classList.contains('locked'), 'rebuilt locked edge');
  const point = (dir, port) => {
    const r = select('.ng-port-dot.' + dir + '[data-port-id="' + port + '"]').getBoundingClientRect();
    return [r.x + r.width / 2, r.y + r.height / 2];
  };
  const a = point('out', graph.edges[0].fromPort);
  const b = point('in', graph.edges[0].toPort);
  const line = svg.querySelector('.ng-edge-path');
  const endpoints = [0, line.getTotalLength()].map(d => line.getPointAtLength(d).matrixTransform(line.getScreenCTM()));
  for (const [i, [x, y]] of [a, b].entries()) {
    check(Math.hypot(endpoints[i].x - x, endpoints[i].y - y) < 1, 'edge endpoint ' + i);
  }
  const cut = () => {
    const clientX = (a[0] + b[0]) / 2;
    stage.dispatchEvent(new PointerEvent('pointerdown', {altKey: true, clientX, clientY: 0}));
    window.dispatchEvent(new PointerEvent('pointermove', {clientX, clientY: Math.max(a[1], b[1]) + 100}));
    window.dispatchEvent(new PointerEvent('pointerup'));
  };
  cut();
  check(graph.edges.length === 1, 'knife respects a lock');
  lock.active = false;
  cut();
  check(graph.edges.length === 0, 'knife cuts an unlocked edge');
  return report;
}

app.whenReady().then(async () => {
  const win = new BrowserWindow({show: false, width: 1280, height: 800, webPreferences: {backgroundThrottling: false}});
  const base = pathToFileURL(path.resolve('public') + path.sep).href;
  const file = path.join(tmp, 'canvas.html');
  const html = fs.readFileSync('public/index.html', 'utf8').replace('<head>', `<head><base href="${base}">`);
  // Keep the app's layout, CSS and import map without booting the studio or its services.
  fs.writeFileSync(file, html.replace(/<script\b(?![^>]*type="importmap")[^>]*>[\s\S]*?<\/script>/gi, ''));
  await win.loadFile(file);
  const report = await win.webContents.executeJavaScript(`(${exerciseCanvas})()`);
  console.log(JSON.stringify(report));
  if (report.reads > 10 || report.queries > 10) throw Error('Unexpected per-port graph reads or layer scans');
  win.destroy();
  app.exit(0);
}).catch(err => { console.error(err); app.exit(1); });
