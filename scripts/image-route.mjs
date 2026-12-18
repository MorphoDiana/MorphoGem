import fs from 'node:fs/promises';
import path from 'node:path';
import {getNode, nodeStatus} from '../public/node-graph.mjs';
import {viewBatch} from '../public/style-prompts.mjs';
import {unpackProject, inspectImage, sha256} from '../public/mgem-project.mjs';
import {findVisionPython} from '../server-blender.mjs';
import {register2DOutputs} from './node-graph-cli.mjs';
import {alignJob} from './banana-generation.mjs';

// Scope this to each agy invocation. Do not change the user's plugin config or queue.
export const imageToolPolicy = JSON.stringify({permissions:{deny:[
  'api_generate_image','api_image_status','flow_check_task','open_control_panel','app_import_download',
  'app_copy_image','app_copy_text','app_manage_task','app_save_settings',
].map(tool => `mcp(api-image-gen_gateway/${tool})`)}});

export function imageRouteError(code, en = false) {
  const messages = {
    IMAGE_STALLED: ['该视角在等待期内未收到可用图片，已暂停；软件未重新提交。','No usable image was received before the deadline. Paused without resubmitting.'],
    IMAGE_CAPACITY: ['agy 生图服务暂时无容量（503）。可稍后重试，或在生图来源选择 Banana 直连。', 'agy image capacity unavailable (503). Retry later or choose Banana direct.'],
    IMAGE_HANDOFF: ['检测到外部人工生图队列，未将其当作成图。请先核查已有任务，不要重复提交。', 'External manual handoff is not an image. Check the existing task before resubmitting.'],
    IMAGE_MISSING: ['本轮没有写回所需的新图。已暂停，未使用旧图或启动评分。', 'Required new images were not registered. Paused without scoring old images.'],
    IMAGE_CHANGED: ['工程或当前输出已发生变化，已阻止跨通道重复提交，请核查后再试。', 'Project or output changed. Provider switch blocked; inspect the result first.'],
  };
  return Object.assign(Error(messages[code][en ? 1 : 0]),{code});
}

export async function nativeImageTask(graph, ids, projectDir, dispatchId, prompt, en) {
  const work = path.join(projectDir, 'work', `agy_${dispatchId}`);
  await fs.mkdir(work, {recursive:true});
  const target = work.replace(/\\/g, '/');
  const root = projectDir.replace(/\\/g,'/').replace(/\/+$/,'');
  const isolated = prompt.replaceAll(`${root}/images`, target)
    .replaceAll(`${root}/work/register-`, `${target}/register-`)
    .replaceAll(`${root}/work/`, (match, offset, text) => /^[-\w]+_raw_/.test(text.slice(offset+match.length)) ? `${target}/` : match);
  const expected = [];
  for (const id of ids) {
    const node = getNode(graph,id);
    if (!node || !['part_design','part_views','balance_views'].includes(node.type)) continue;
    const batch = node.type === 'part_design' ? null : viewBatch(graph,node);
    if ((batch?.repairing || node.data.repairBaseline) && !batch.generate.length) throw imageRouteError('IMAGE_MISSING',en);
    const keys = batch ? batch.generate : ['design'];
    for (const key of keys) {
      const doc = key === 'design' ? node.data.image : node.data.views?.[key];
      expected.push({id,key,hash:doc?.sha256,required:nodeStatus(graph,id).state === 'dirty' && !node.data.confirmed});
    }
  }
  const rule = en
    ? 'Generate exactly ONE candidate per assigned angle. Immediately copy it to the specified raw location, align and register; never request a second pass. Independent scoring decides further repairs. Native image-generator ONLY. No api-image-gen, Google Flow handoff, clipboard or Downloads watcher. Never reuse earlier raw files. Use only this run directory for new outputs. On an explicit HTTP 503 before any image is created, stop and return exactly MORPHOGEM_IMAGE_HTTP_503. For any other failure or partial work report the problem without retrying or switching providers.'
    : '每个指定角度只生成一张候选图，首张成功立即复制到指定 raw 路径，对齐后写回，禁止自行精修、生成第二版或反复调用子智能体。由独立评分决定是否返工。只用内置 image-generator。严禁 api-image-gen 人工队列、Flow 转交、复制剪贴板或监听下载。新图仅写本轮目录，不得复用过去的 raw 或已对齐成图。若明确收到 HTTP 503 且本轮没有生成任何图，立即停下，仅返回 MORPHOGEM_IMAGE_HTTP_503。其他故障或部分成功如实报告，不重试不换通道。';
  const filename = expected.length === 1 ? `${expected[0].id}_raw_${expected[0].key}` : '';
  const naming = !filename ? '' : en ? `\nUse this exact image-generator filename stem: ${filename}` : `\n请给 image-generator 指定文件名前缀：${filename}`;
  return {work,expected,prompt:`${isolated}\n\n${rule}${naming}\n${target}`};
}

// Only salvage an unambiguous single output in the unique dispatch directory.
// Never search Downloads, shared work folders or another conversation's images.
async function recoverSingle(task, original, file, manifest, assertCurrent) {
  if (!manifest || task.expected.length !== 1) return false;
  const {id,key,required} = task.expected[0];
  if (!required || !/^[a-z0-9_-]+$/i.test(id) || !/^[a-z]+$/.test(key)) return false;
  const {project} = await unpackProject(original);
  const node = getNode(project.nodeGraph,id);
  const batch = key === 'design' ? {keys:['design'],register:['design']} : viewBatch(project.nodeGraph,node);
  const raw = path.join(task.work,`${id}_raw_${key}.png`);
  const stat = await fs.lstat(raw).catch(()=>null);
  if (!stat?.isFile() || stat.size > 25*1024*1024) return false;
  const {width,height} = await inspectImage(await fs.readFile(raw));
  if (width*height > 40_000_000) return false;
  const existing = manifest.inputs.find(n=>n.nodeId===id)?.views || {};
  assertCurrent();
  const item = await alignJob({node,batch,existing,generated:{[key]:raw}},task.work,await findVisionPython(),undefined,'Recovered agy image');
  const aligned = item.designImage || item.views[key];
  if (await sha256(await fs.readFile(aligned)) === task.expected[0].hash) return false;
  await register2DOutputs(file,file,original,[item],task.work,assertCurrent);
  return true;
}

export async function verifyImageTurn({task, response, error, original, file, fallback, en, manifest, assertCurrent = () => {}}) {
  const text = String(error?.message || response || '').trim();
  if (/waiting_user_flow|\bflow-[\da-f]{6,}\b|Flow\s*(?:协同队列|人工队列)|(?:clipboard|剪贴板).{0,120}(?:下载|download)/is.test(text)) {
    throw imageRouteError('IMAGE_HANDOFF',en);
  }
  const capacity = !error && text === 'MORPHOGEM_IMAGE_HTTP_503';
  const mentions503 = capacity || /HTTP\s*503\b|no capacity available/i.test(text);
  const required = task.expected.filter(item => item.required);
  const expected = required.length ? required : task.expected;
  let bytes = await fs.readFile(file);
  const wasUnchanged = bytes.equals(original);
  const salvaged = wasUnchanged && (!error || mentions503 || error.code === 'IMAGE_STALLED') &&
    await recoverSingle(task,original,file,manifest,assertCurrent);
  if (salvaged) bytes = await fs.readFile(file);
  if (!bytes.equals(original) && expected.length) {
    const {project,files} = await unpackProject(bytes);
    const complete = expected.every(({id,key,hash}) => {
      const data = getNode(project.nodeGraph,id)?.data;
      const doc = key === 'design' ? data?.image : data?.views?.[key];
      return doc?.sha256 && doc.sha256 !== hash && files.has(doc.path);
    });
    if (complete && (!error || mentions503 || error.code === 'IMAGE_STALLED')) {
      return salvaged || mentions503 || error ? 'recovered' : 'agy';
    }
    if (!complete && mentions503) throw imageRouteError('IMAGE_CHANGED',en);
    if (!complete && required.length) throw imageRouteError('IMAGE_MISSING',en);
  }
  if (mentions503) {
    if (!capacity || !fallback || !task.expected.length) throw imageRouteError('IMAGE_CAPACITY',en);
    if (!wasUnchanged || (await fs.readdir(task.work)).length) throw imageRouteError('IMAGE_CHANGED',en);
    return 'banana';
  }
  if (error) throw error;
  if (wasUnchanged && required.length) throw imageRouteError('IMAGE_MISSING',en);
  return 'agy';
}
