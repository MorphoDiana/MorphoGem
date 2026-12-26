import {getLocale,onLocaleChange,tr} from './i18n.mjs';
import {openImageZoom} from './image-zoom.mjs';
import {createNode} from './node-graph.mjs';
import {highModels} from './agent-model-settings.mjs';
import {settingsCard} from './agent-settings-card.mjs';

export function sourceNode(graph) {
  return graph.nodes.find(n => n.type === 'source_image' && n.data?.image?.path)
    || graph.nodes.find(n => n.type === 'source_image');
}

export function maskNode(graph) {
  // Inline part masks stay in their node's local coordinate space.
  return graph.nodes.find(n => n.type === 'mask_ref' && n.data?.image?.path)
    || graph.nodes.find(n => n.type === 'mask_ref');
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
    <input type="file" accept="image/png,image/jpeg,image/webp" hidden>
    <button class="ng-btn" type="button" data-preview-mask><img alt=""></button>
    <button class="ng-btn" type="button" data-choose-mask></button>
    <input type="file" accept="image/png,image/jpeg,image/webp" data-mask-picker hidden>
    <button class="ng-btn" type="button" data-clear-mask>×</button>`;
  form.prepend(group);
  const pick = group.querySelector('input');
  const choose = group.querySelector('[data-choose]');
  const preview = group.querySelector('[data-preview]');
  const img = group.querySelector('img');
  const maskPicker = group.querySelector('[data-mask-picker]');
  const maskChoose = group.querySelector('[data-choose-mask]');
  const maskPreview = group.querySelector('[data-preview-mask]');
  const maskImg = maskPreview.querySelector('img');
  const clearMask = group.querySelector('[data-clear-mask]');
  let pending = null;
  const blocked = () => pending || send.disabled || input.disabled || busy();
  function sync() {
    const doc = sourceNode(getGraph())?.data?.image;
    const url = fileUrl(doc);
    preview.hidden = !url;
    if (!url) img.removeAttribute('src');
    else if (img.src !== url) img.src = url;
    img.alt = preview.title = doc?.filename || tr('参考图','Reference');
    choose.textContent = pending === 'source_image' ? tr('保存中…','Saving…') : url ? tr('替换参考图','Replace reference') : tr('选择参考图','Choose reference');
    const mask = maskNode(getGraph())?.data?.image;
    const maskUrl = fileUrl(mask);
    clearMask.hidden = !mask;
    maskPreview.hidden = !maskUrl;
    if (!maskUrl) maskImg.removeAttribute('src');
    else if (maskImg.src !== maskUrl) maskImg.src = maskUrl;
    maskImg.alt = maskPreview.title = mask?.filename || tr('拆件遮罩','Part mask');
    maskChoose.textContent = pending === 'mask_ref' ? tr('保存中…','Saving…') : mask ? tr('替换拆件遮罩','Replace mask') : tr('拆件遮罩（可选）','Part mask (optional)');
    maskChoose.title = tr('上传与主图对齐的黑白、透明或多色 ID 图，约束主控拆件。分件节点内嵌遮罩仅用于该节点。',
      'Guide the breakdown with a B/W, alpha or color ID mask aligned to the reference. Inline masks stay local to their part nodes.');
    clearMask.title = tr('移除当前拆件遮罩','Remove this part mask');
    clearMask.setAttribute('aria-label',clearMask.title);
    choose.disabled = maskChoose.disabled = clearMask.disabled = Boolean(blocked());
  }
  function open(type='source_image') {
    if (blocked()) return toast(tr('请等待当前任务结束或退出只读模式。','Wait for the task to finish or exit read-only mode.'));
    const target = getGraph(), picker = type === 'mask_ref' ? maskPicker : pick;
    picker.onchange = () => {
      const file = picker.files?.[0];
      picker.value = '';
      if (file) return save(file,type,target);
    };
    picker.click();
  }
  choose.onclick = () => open();
  maskChoose.onclick = () => open('mask_ref');
  preview.onclick = () => openImageZoom([{url:img.src,label:img.alt}]);
  maskPreview.onclick = () => openImageZoom([{url:maskImg.src,label:maskImg.alt}]);
  clearMask.onclick = () => save(null,'mask_ref');
  async function save(file,type='source_image',target=getGraph()) {
    if (!['source_image','mask_ref'].includes(type) || (!file && type !== 'mask_ref')) return false;
    if (blocked()) {
      toast(tr('请等待当前任务结束或退出只读模式。','Wait for the task to finish or exit read-only mode.'));
      return false;
    }
    if (getGraph() !== target) {
      toast(tr('工程已切换，请重新选择。','Project changed. Choose the image again.'));
      return false;
    }
    const node = type === 'mask_ref' ? maskNode(target) : sourceNode(target);
    if (!file && !node?.data?.image) return true;
    pending = type;
    sync();
    try { return await upload(file,node?.id,type) === true; }
    catch (error) { toast(error.message); return false; }
    finally { pending = null; sync(); }
  }
  form.addEventListener('submit',event => {
    if (!pending) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    toast(tr('请等待参考图或遮罩保存完成。','Wait for the reference or mask to finish saving.'));
  },true);
  new MutationObserver(sync).observe(send,{attributes:true,attributeFilter:['disabled']});
  onLocaleChange(sync);
  sync();
  return {open,save,sync,pending:()=>Boolean(pending)};
}
