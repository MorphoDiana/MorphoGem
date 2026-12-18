import fs from 'node:fs/promises';
import path from 'node:path';
import {execFile} from 'node:child_process';
import {createHash} from 'node:crypto';
import {promisify} from 'node:util';
import {fileURLToPath} from 'node:url';
import {inspectImage} from '../public/mgem-project.mjs';
import {auditReferenceNode, frontPhase, getNode, incomingEdges, nodeStatus, resolveUpstreamBalanceViewsNode,
  splitAuditFresh, viewsAuditFresh} from '../public/node-graph.mjs';
import {viewBatch} from '../public/style-prompts.mjs';
import {atomicWrite, findVisionPython} from '../server-blender.mjs';
import {imageSettingsPatch, withBanana} from '../server-banana.mjs';
import {generateCodexImage} from './codex-image.mjs';
import {register2DOutputs} from './node-graph-cli.mjs';

const aligner = fileURLToPath(new URL('align_views.py', import.meta.url));
const execute = promisify(execFile);
const preflight = fileURLToPath(new URL('view-preflight.py',import.meta.url));

export async function checkProjection(python, job, signal) {
  const paths = {};
  for (const key of ['front','left','side','top']) {
    const src = job.generated[key] || job.existing[key];
    if (src && job.batch.keys.includes(key)) paths[key] = src;
  }
  const {stdout} = await execute(python,['-B',preflight,JSON.stringify(paths)],
    {signal,windowsHide:true,timeout:60000,env:{...process.env,PYTHONUTF8:'1'}});
  return JSON.parse(stdout);
}
const angles = {
  design:'正面单件设计母版。仅拆出指定部件，补全遮挡，保留真实安装接口，不带邻件或虚构底座。',
  front:'0° 正面，完整展示正面结构，以此图作为其余视角的高度基准。',
  left:'物体自身左侧，严格 90° 侧视，物体正面朝画面左侧。',
  right:'物体自身右侧，严格 90° 侧视，物体正面朝画面右侧。',
  side:'物体自身右侧，严格 90° 侧视，物体正面朝画面右侧。',
  back:'180° 正后方。非对称结构位置相对正面水平镜像，但绝不能将正脸或正面独有细节复制到背面。',
  top:'垂直俯视，物体正面朝画面下方，左右方向与正面一致。',
  bottom:'垂直仰视，物体正面朝画面上方，左右方向与正面一致。',
};

// Only pass creative notes, never the agy system prompt or its filesystem instructions.
const note = value => String(value || '').split(/\r?\n/).filter(line => !/(?:[a-z]:[\\/]|https?:\/\/|file:\/\/|\.mgem\b|\.mjs\b)/i.test(line)).join(' ').trim().slice(0,800);

export function planBananaJobs(graph, ids, manifest, stage) {
  const docs = new Map(manifest.inputs.map(x => [x.nodeId, x]));
  const jobs = [];
  for (const id of new Set(ids)) {
    const node = getNode(graph, id);
    const design = node?.type === 'part_design';
    if (!/^[a-z0-9_-]+$/i.test(id) || (stage === 'split' ? !design : !['balance_views','part_views'].includes(node?.type))) {
      throw Error(`Invalid image target / 无效的生图目标: ${id}`);
    }
    const state = nodeStatus(graph, id);
    if (state.state === 'waiting') throw Error(`${id}: ${state.label}`);
    const source = auditReferenceNode(graph, node);
    const primary = docs.get(source?.id)?.savedPath;
    if (!primary) throw Error(`${id}: missing wired reference / 未找到接线参考图`);
    const pd = design ? node : source?.type === 'part_design' ? source : null;
    const whole = pd && resolveUpstreamBalanceViewsNode(graph,pd.id);
    const guide = manifest.splitGuides?.find(x=>x.nodeId === pd?.id);
    const style = incomingEdges(graph,id,'style')[0];
    const mask = manifest.maskGuides?.find(x=>x.nodeId === id);
    const batch = design ? {generate:['design'],register:['design'],keys:['design']} : viewBatch(graph,node);
    if (!batch.generate.length) throw Error(`${id}: 请先复核当前视图，未指定可返修角度 / Review existing front and views before generation`);
    if (batch.generate.some(k => !batch.keys.includes(k) || !Object.hasOwn(angles,k))) throw Error('Invalid view repair list');
    const existing = docs.get(id)?.views || {};
    const generated = {};
    const audit = design ? (splitAuditFresh(node,graph) && node.data.splitAudit) :
      frontPhase(graph,node) === 'repair' ? node.data.frontAudit : viewsAuditFresh(node,graph) && node.data.viewsAudit;
    const profile = manifest.styleProfiles?.[id] || whole?.data?.frontAudit?.profile;
    const p = node.params;
    const refs = (key, sideReference = generated.left || existing.left || generated.side || existing.side) => {
      const images = new Map();
      const add = (file,role) => { if (file && !images.has(file) && images.size < 8) images.set(file,role); };
      add(primary,source.type === 'part_design' ? '分件母版，锁定身份与配色' : '原始设计，锁定可见结构、主辅色和材质');
      if (!design && key !== 'front') add(generated.front || existing.front, '正面基准，保持尺度、高度与笔触');
      if (design) add(docs.get(id)?.currentDesignPath, '待细化的旧单件');
      add(guide?.sourceCropPath,'目标部件在原画的局部细节');
      add(guide?.guideCrops?.[key === 'design' ? 'front' : key], '装配对应角度的目标区域');
      add(mask?.overlayPath || mask?.maskPath,'仅用于定位遮罩选区，不继承标记颜色');
      if (style) add(docs.get(style.fromNode)?.savedPath,'仅参考线条与画风，不继承主体和配色');
      if (whole) add(docs.get(whole.id)?.views?.[key === 'design' ? 'front' : key] || docs.get(whole.id)?.views?.front,'仅参考整机安装位置与空间关系');
      if (['right','top','bottom','back'].includes(key)) add(sideReference,'侧面基准，仅对齐进深、高度和前后朝向');
      if (['right','back','bottom'].includes(key)) add(generated.top || existing.top,
        key === 'bottom' ? '顶面基准，底面前后方向相反，不得照搬顶面细节' : '顶面基准，核对宽深、前后位置和底座间距');
      if (pd && !design) add(docs.get(auditReferenceNode(graph,pd)?.id)?.savedPath,'整机原画，核对对应部位，禁止画出其他部件');
      if (audit && !design) add(existing[key],'旧图仅参考轮廓布局，禁止沿用旧图的画风与色彩，原画优先');
      if (manifest.proportionSpec?.enabled) add(manifest.proportionRulerPath,'仅参考比例，禁止绘制标尺');
      return images;
    };
    const prompt = (key,images,task) => [
      `仅生成一张独立的正交图，不是拼图或三视图排版。${angles[key]}`,
      `${node.type === 'balance_views' ? '整机完整主体' : '仅指定单件'}：${note(p.partName)}。姿态：${note(p.pose)}。`,
      Array.from(images.values(),(role,i)=>`图${i+1}：${role}`).join('；'),
      '严格平行投影，无透视，无倾斜。纯白背景，主体完整居中留边，不加文字、标尺、网格、地面投影或装饰元素。',
      '保持原画的线条粗细、明暗层次、暗部深度、饱和度和细节密度，不要整体提亮、洗灰或强加描边。',
      profile?.palette?.length && `原画主色参考（仅用于匹配对应材质）：${profile.palette.slice(0,6).map(c=>c.hex).join('、')}`,
      pd?.params?.sourceBbox && `原画目标框（归一化）：${JSON.stringify(pd.params.sourceBbox)}`,
      note(pd?.params?.mountBase), note(pd?.params?.splitHint), note(p.refinePrompt), note(p.promptHint),
      note(p.maskNote), note(p.modCraftRules), note(getNode(graph,style?.fromNode)?.params?.note),
      audit?.measured?.reasons?.includes('global_washout') && '旧图整体偏亮褪色。对照图1恢复暗部深度、中间调饱和度、材质明暗和原有笔触，不使用旧图的灰白配色。',
      ...(audit?.repairActions || []).slice(0,4).map(note),
      ...(audit?.defects || []).filter(d=>!d?.view || [key,'candidate'].includes(d.view)).slice(0,4).map(d=>note(d?.fixAction)),
      note(task), `本次只画：${angles[key]}`,
    ].filter(Boolean).join('\n');
    jobs.push({node,batch,existing,generated,refs,prompt});
  }
  if (!jobs.length) throw Error('No image targets / 无生图目标');
  return jobs;
}

async function checkedImage(file, roots) {
  const actual = await fs.realpath(file);
  if (!roots.includes(path.dirname(actual)) || !/\.(?:png|jpe?g|webp)$/i.test(actual)) throw Error('Unexpected image location / 图片路径不在本次授权目录');
  const stat = await fs.stat(actual);
  if (!stat.isFile() || stat.size > 20*1024*1024) throw Error('Expected still images up to 20 MiB / 图片需小于等于 20 MiB');
  const bytes = await fs.readFile(actual);
  const {width,height} = await inspectImage(bytes,path.extname(actual).slice(1));
  if (width*height > 40000000) throw Error('Image exceeds 40 MP / 参考图超过 4000 万像素');
  return {actual,bytes};
}

export async function alignJob(job, dir, python, signal, revisionNote = 'BananaWebMCP / Flow') {
  const {node,batch,existing,generated} = job;
  const args = [aligner, '--size',String(node.params.resolution || 1024),'--prefix',node.id,'--out-dir',dir];
  if (generated.design) args.push('--single',generated.design);
  else if (batch.frontOnly) args.push('--front-only','--front',generated.front);
  else {
    if (batch.phase === 'locked') args.push('--lock-front');
    for (const k of batch.keys) {
      const file = generated[k] || existing[k];
      if (!file) throw Error(`Missing view: ${k}`);
      args.push(`--${k}`,file);
    }
  }
  await execute(python,args,{windowsHide:true,signal,timeout:180000,env:{...process.env,PYTHONUTF8:'1'}});
  const image = key => path.join(dir,`${node.id}-${key}.png`);
  if (generated.design) return {nodeId:node.id,designImage:image('design'),revisionNote};
  return {nodeId:node.id,views:Object.fromEntries(batch.register.map(k=>[k,image(k)])),
    ...(batch.phase === 'locked' && !batch.frontOnly ? {frontSha256:node.data.views.front.sha256} : {})};
}

const hash = data => createHash('sha256').update(data).digest('hex');

// A receipt is valid only for this exact prompt, node, angle, input pixels and
// resolution. A completed batch consumes its receipts; it is not an image cache.
async function recoverImage(dir, receipt, job, key, fingerprint) {
  const saved = await fs.readFile(receipt,'utf8').then(JSON.parse).catch(err => {
    if (err.code === 'ENOENT') return null;
    throw Error(`Unreadable image receipt / 请核查缓存后再试: ${receipt}`);
  });
  if (!saved || fingerprint !== saved.fingerprint) return false;
  if (!/^[a-f0-9]{64}$/.test(saved.sha256) || !/^\.(?:png|jpe?g|webp)$/i.test(saved.ext) ||
      !/^(banana|codexcli)_dsp_[a-f0-9]{8}$/.test(saved.folder) ||
      saved.folder.split('_')[0] !== path.basename(dir).split('_')[0]) throw Error('Invalid image receipt');
  const folder = path.resolve(path.dirname(receipt),'..',saved.folder);
  const savedImage = path.join(folder,`${job.node.id}_raw_${key}${saved.ext}`);
  if ((await fs.realpath(savedImage)) !== savedImage) throw Error('Unexpected image location');
  const bytes = await fs.readFile(savedImage);
  if (hash(bytes) !== saved.sha256) throw Error(`Pending image changed / 暂存图已改动，已阻止重复生成: ${savedImage}`);
  const raw = path.join(dir,`${job.node.id}_raw_${key}${saved.ext}`);
  await atomicWrite(raw,bytes);
  job.generated[key] = raw;
  return true;
}

export async function runDirectGeneration({settings, projectPath, original, graph, manifest, stage, ids, task, dispatchId,
  signal, assertCurrent, progress, connect = withBanana, codexGenerate = generateCodexImage, resume = true}) {
  const cfg = await imageSettingsPatch(settings,{});
  const codex = cfg.imageProvider === 'codexcli';
  if (!codex && cfg.imageProvider !== 'banana') throw Error('Direct image provider not selected');
  const source = codex ? 'codexcli' : 'flow';
  const label = codex ? 'Codex CLI' : 'BananaWebMCP / Flow';
  const resolution = codex ? '1:1' : cfg.bananaResolution;
  const jobs = planBananaJobs(graph,ids,manifest,stage);
  const total = jobs.reduce((count,j)=>count+j.batch.generate.length,0);
  const work = path.join(path.dirname(projectPath),'work');
  const dir = path.join(work,`${cfg.imageProvider}_${dispatchId}`);
  await fs.mkdir(dir,{recursive:true});
  const roots = await Promise.all([path.join(work,'graph_inputs'),dir].map(p=>fs.realpath(p)));
  const python = await findVisionPython();
  await execute(python,['-c','import PIL'],{signal,windowsHide:true,timeout:15000});
  const items = [];
  const pending = path.join(work,`${source}-pending`);
  await fs.mkdir(pending,{recursive:true});
  const receipts = [];
  let count = 0;
  // Validate the local inputs before submitting even the first image in a multi-part job.
  const validated = new Map();
  for (const job of jobs) for (const key of job.batch.generate) {
    for (const file of job.refs(key).keys()) {
      if (!validated.has(file)) {
        const ref = await checkedImage(file,roots);
        validated.set(file,hash(ref.bytes));
      }
    }
  }
  assertCurrent();
  const render = async (generate,outputDir) => {
    for (const job of jobs) {
      let geometryChecked = false;
      // Keep the single browser sequential while sharing the native dependency order.
      for (const key of ['design','front','left','side','top','right','back','bottom'].filter(k=>job.batch.generate.includes(k))) {
        assertCurrent();
        if (!geometryChecked && ['right','back','bottom'].includes(key) && (job.generated.left || job.generated.side || job.generated.top)) {
          const report = await checkProjection(python, job, signal);
          if (!report.ok) {
            for (const k of report.invalid) await fs.rm(path.join(pending,`${job.node.id}_${k}.json`),{force:true});
            throw Error(`Geometry preflight / 几何预检未通过: ${report.invalid.join(', ')}`);
          }
          progress(`${job.node.id} · Geometry preflight / 几何预检 ✓`);
          geometryChecked = true;
        }
        const refs = job.refs(key);
        const paths = [], digests = [];
        for (const file of refs.keys()) {
          const ref = await checkedImage(file,roots);
          const digest = hash(ref.bytes);
          if (validated.has(file) && digest !== validated.get(file)) throw Error('Image reference changed / 生图期间参考图已更改');
          paths.push(ref.actual);
          digests.push(digest);
        }
        const prompt = job.prompt(key,refs,task);
        const fingerprint = hash(JSON.stringify([manifest.projectId,job.node.id,key,resolution,prompt,digests]));
        const receipt = path.join(pending,`${job.node.id}_${key}.json`);
        receipts.push(receipt);
        if (resume && await recoverImage(dir,receipt,job,key,fingerprint)) {
          progress(`${job.node.id} · ${key} ✓ ${++count}/${total} · 复用已下载图片 / resumed`);
          continue;
        }
        progress(`${job.node.id} · ${key} · ${count+1}/${total} · ${resolution} · ${paths.length} refs`);
        assertCurrent();
        let output;
        try {
          output = await generate({prompt,reference_images:paths});
        } catch (err) {
          const message = String(err.message || err).replace(/^BananaWebMCP: /,'');
          const phase = codex ? 'Codex CLI' : /未提交生图|NOT submitted|未提交生成/.test(message) ? '提交前失败 / not submitted' : '提交状态待核查 / check Flow';
          throw Error(`${job.node.id} · ${key} · ${count}/${total} · ${phase}: ${message}`);
        }
        assertCurrent();
        if (output.provider !== source || output.reference_count !== paths.length || !path.isAbsolute(output.path || '')) {
          throw Error('Image reference count or output mismatch / 生图结果或参考图数量不符');
        }
        const image = await checkedImage(output.path,[await fs.realpath(outputDir || path.dirname(output.path))]);
        const raw = path.join(dir,`${job.node.id}_raw_${key}${path.extname(image.actual)}`);
        const sha256 = hash(image.bytes), ext = path.extname(image.actual);
        await atomicWrite(raw,image.bytes);
        if (resume) await atomicWrite(receipt,JSON.stringify({sha256,ext,fingerprint,folder:path.basename(dir)}));
        job.generated[key] = raw;
        count++;
        progress(`${job.node.id} · ${key} ✓ ${count}/${total} · ${output.price_label || label}`);
      }
      items.push(await alignJob(job,dir,python,signal,label));
    }
  };
  if (codex) {
    await render(input=>codexGenerate(input,{signal}));
  } else await connect(cfg.bananaPath,async ({status,generate})=>{
    if (!status.profile_created) throw Error('请双击 BananaWebMCP.exe 登录 Flow 后关闭专用浏览器 / Sign in to Flow first');
    if (status.busy) throw Error('BananaWebMCP is busy / 服务忙');
    if (!path.isAbsolute(status.output || '')) throw Error('Invalid Banana output directory');
    await render(input=>generate({...input,provider:'flow',model:'Banana 3',resolution:cfg.bananaResolution,
      aspect_ratio:'1:1',max_credits:cfg.bananaMaxCredits,timeout:600}),status.output);
  },{signal});
  assertCurrent();
  await register2DOutputs(projectPath,projectPath,original,items,dir,assertCurrent);
  for (const receipt of receipts) await fs.rm(receipt,{force:true}).catch(() => {});
  return {count, nodes:items.map(item=>item.nodeId)};
}
