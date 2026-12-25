import {getLocale,onLocaleChange,tr} from './i18n.mjs';
import {openImageZoom} from './image-zoom.mjs';
import {createNode} from './node-graph.mjs';
import {highModels} from './agent-model-settings.mjs';
import {settingsCard} from './agent-settings-card.mjs';

export function sourceNode(graph) {
  return graph.nodes.find(n => n.type === 'source_image' && n.data?.image?.path)
    || graph.nodes.find(n => n.type === 'source_image');
}

// Don't insert an empty node just for opening the panel. Keep focused controls
// intact when only the trace or round counter changed during polling.
export function inlineSettings({getGraph,busy,pushUndo,changed,preview,generate,toast}) {
  let lastGraph, lastNode, signature;
  return (panel,running) => {
    const graph = getGraph();
    let existing = graph.nodes.find(n => n.type === 'agent_settings');
    const locked = running || busy();
    const key = () => JSON.stringify([getLocale(),locked,existing?.params,
      highModels(graph).map(({nodeId,candidate:c}) => [nodeId,c.id,c.checkpointId,c.version,c.faces])]);
    if (panel.firstChild && lastGraph === graph && lastNode === existing && signature === key()) return;
    const node = existing || createNode('agent_settings',Math.min(0,...graph.nodes.map(n=>n.x))-380,80);
    const check = () => {
      if (panel.firstChild !== card || getGraph() !== graph || graph.nodes.find(n => n.type === 'agent_settings') !== existing || busy() || running) {
        throw Error(tr('任务运行中或工程已更改，请刷新。','Job running or project changed. Refresh first.'));
      }
    };
    const card = settingsCard(graph,node,{
      busy:locked,toast,preview,
      generate(candidate) { check(); return generate(candidate); },
      change(settings) {
        check();
        if (!existing && graph.nodes.length >= 192) throw Error(tr('画布节点已达上限','Canvas is full'));
        pushUndo();
        if (!existing) graph.nodes.push(node);
        if (!('topology' in settings)) delete node.params.topology;
        Object.assign(node.params,settings);
        lastNode = existing = node;
        signature = key();
        changed();
      }
    });
    lastGraph = graph;
    lastNode = existing;
    signature = key();
    panel.replaceChildren(card);
  };
}

export function attachReferencePicker(form,{getGraph,fileUrl,upload,busy,toast}) {
  const input = form.querySelector('#agyFollowupInput');
  const send = form.querySelector('[type=submit]');
  const group = document.createElement('div');
  group.className = 'agent-reference';
  group.innerHTML = `<button class="ng-btn" type="button" data-preview><img alt=""></button>
    <button class="ng-btn" type="button" data-choose></button>
    <input type="file" accept="image/png,image/jpeg,image/webp" hidden>`;
  form.prepend(group);
  const pick = group.querySelector('input');
  const choose = group.querySelector('[data-choose]');
  const preview = group.querySelector('[data-preview]');
  const img = group.querySelector('img');
  let pending = false, target;
  const blocked = () => pending || send.disabled || input.disabled || busy();
  function sync() {
    const doc = sourceNode(getGraph())?.data?.image;
    const url = fileUrl(doc);
    preview.hidden = !url;
    if (!url) img.removeAttribute('src');
    else if (img.src !== url) img.src = url;
    img.alt = preview.title = doc?.filename || tr('参考图','Reference');
    choose.textContent = pending ? tr('保存中…','Saving…') : url ? tr('替换参考图','Replace reference') : tr('选择参考图','Choose reference');
    choose.disabled = blocked();
  }
  function open() {
    if (blocked()) return toast(tr('请等待当前任务结束或退出只读模式。','Wait for the task to finish or exit read-only mode.'));
    target = getGraph();
    pick.click();
  }
  choose.onclick = open;
  preview.onclick = () => openImageZoom([{url:img.src,label:img.alt}]);
  pick.onchange = async () => {
    const file = pick.files?.[0];
    pick.value = '';
    if (!file || blocked()) return;
    if (getGraph() !== target) return toast(tr('工程已切换，请重新选择。','Project changed. Choose the image again.'));
    pending = true;
    sync();
    try { await upload(file,sourceNode(target)?.id); }
    catch (error) { toast(error.message); }
    finally { pending = false; sync(); }
  };
  form.addEventListener('submit',event => {
    if (!pending) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    toast(tr('请等待参考图保存完成。','Wait for the reference image to finish saving.'));
  },true);
  new MutationObserver(sync).observe(send,{attributes:true,attributeFilter:['disabled']});
  onLocaleChange(sync);
  sync();
  return {open,sync};
}
