#!/usr/bin/env node
import { callTripoDaemon } from './src/rpc.mjs';
import { runTripoAction } from './src/operations.mjs';
import fs from 'node:fs/promises';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { TripoController } from './src/tripo-controller.mjs';
import { DAEMON_STATE_FILE, createTripoDispatcher } from './daemon.mjs';

async function selectTransport() {
  let state;
  try {
    state = JSON.parse(await fs.readFile(DAEMON_STATE_FILE,'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT' && !process.env.TRIPO_DAEMON_STATE_FILE) return direct;
    throw err;
  }
  return callTripoDaemon.bind(null,state.port,state.token);
}

function parseCliArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--ws-endpoint' && argv[i + 1]) opts.wsEndpoint = argv[++i];
    else if (arg.startsWith('--ws-endpoint=')) opts.wsEndpoint = arg.slice('--ws-endpoint='.length);
    else if (arg === '--browser-url' && argv[i + 1]) opts.browserURL = argv[++i];
    else if (arg.startsWith('--browser-url=')) opts.browserURL = arg.slice('--browser-url='.length);
  }
  return opts;
}

const controller = new TripoController(parseCliArgs(process.argv.slice(2)));
const direct = createTripoDispatcher(controller);

const server = new McpServer({
  name: 'tripo-studio',
  version: '1.0.0',
});

function jsonResult(data) {
  return {
    content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
  };
}

function errorResult(err) {
  return {
    isError: true,
    content: [{ type: 'text', text: err?.message || String(err) }],
  };
}

function wrapTool(action) {
  return async (args) => {
    try {
      return jsonResult(await runTripoAction(await selectTransport(),action,args));
    } catch (err) {
      return errorResult(err);
    }
  };
}

server.tool(
  'tripo_status',
  '检查桌面 Chrome 或 MorphoGem 内置视图中 Tripo Studio 的连接状态、登录状态、剩余积分、当前模型设置及最近生成的资产列表（不会改动或刷新本地 MorphoGem 应用标签页）。',
  {
    screenshotPath: z.string().optional().describe('可选：保存当前 Tripo 视口截图的绝对路径'),
  },
  wrapTool('status')
);

server.tool(
  'tripo_generate',
  '在已登录的 Tripo Studio 中提交一次建模。返回 createdOpId，可选等待结果。Submit one model operation and optionally wait for its results.',
  {
    mode: z.enum(['multiview', 'single']).default('multiview').describe('生成输入模式：multiview（四视图）或 single（单图）'),
    front: z.string().optional().describe('正视图 PNG 绝对路径（multiview 必填）'),
    left: z.string().optional().describe('左视图 PNG 绝对路径（角色/物件自身左侧，multiview 必填）'),
    right: z.string().optional().describe('右视图 PNG 绝对路径（角色/物件自身右侧，multiview 必填）'),
    back: z.string().optional().describe('背视图 PNG 绝对路径（multiview 必填）'),
    image: z.string().optional().describe('单图模式下的图片绝对路径'),
    smartMesh: z.boolean().default(false).describe('false = HD Model 高精度网格模式（最高 500 万面）；true = 智能网格 Smart Mesh（P2.0，默认 Quad 四边面 500~25,000 面，可选 Triangle 三角面 500~50,000 面）'),
    aiModel: z.string().optional().describe('AI 模型版本，如 "H3.5"、"H3.1"、"P2.0"（默认：HD 模式用 H3.5，Smart Mesh 用 P2.0）'),
    ultraMesh: z.boolean().optional().describe('是否启用 Ultra Mesh Quality 超高精度网格（HD 模式默认 true）'),
    texture: z.boolean().default(true).describe('是否生成贴图（默认 true）'),
    textureQuality: z.enum(['2K', '4K', '8K']).default('4K').describe('贴图分辨率（默认 4K，可选 8K）'),
    pbr: z.boolean().default(true).describe('是否启用 PBR 材质贴图（默认 true）'),
    removeLighting: z.boolean().default(false).describe('是否启用 Remove Lighting 去光影（MorphoGem 默认 false）'),
    topology: z.enum(['Triangle', 'Quad']).optional().describe('网格拓扑：Quad（智能网格默认四边面）或 Triangle（三角面）'),
    polycount: z.number().int().optional().describe('最大面数上限（HD 模式 500~5,000,000 默认 500 万面；智能网格 Quad 500~25,000 / Triangle 500~50,000 默认 25,000）'),
    generateInParts: z.boolean().default(false).describe('是否开启 Generate in Parts（默认 false）'),
    count: z.literal(1).default(1).describe('每次只提交一次 / One submission per call'),
    wait: z.boolean().default(true).describe('是否在本地静默轮询直至全部候选模型构建完成（默认 true）'),
    timeoutMs: z.number().int().min(30000).default(600000).describe('等待完成的最大超时毫秒数（默认 10 分钟）'),
  },
  wrapTool('generate')
);

server.tool(
  'tripo_wait',
  '按 createdOpId 查询原任务，返回终态和模型编号。Wait for the original operation by createdOpId.',
  {
    createdOpId: z.string().trim().min(1).describe('提交时返回的原任务号 / Original operation ID'),
    timeoutMs: z.number().int().min(30000).default(600000).describe('最大超时毫秒数'),
  },
  wrapTool('wait')
);

server.tool(
  'tripo_export',
  '将一个已完成的 Tripo 模型导出为 FBX 或 GLB（默认 FBX + Blender 预设 + 4K 贴图），自动监听本机 Downloads 文件夹直至下载完成，校验二进制文件头与 SHA256，安全解压 FBX 及 .fbm 贴图到 outputDir 并生成 download-record.json。',
  {
    modelIds: z.array(z.string()).length(1).optional().describe('一个模型 ID，省略则使用当前视口模型 / One model ID or the current model'),
    previousOpId: z.string().optional().describe('可选，已等待成功的任务号，需指定模型 / Completed operation ID with selected model'),
    format: z.enum(['FBX', 'GLB']).default('FBX').describe('导出格式：FBX 或 GLB'),
    preset: z.enum(['Blender', 'Mixamo', '3dsmax']).default('Blender').describe('FBX 导出预设（默认 Blender）'),
    textureResolution: z.enum(['8k', '4k', '2k']).default('4k').describe('导出贴图分辨率（默认 4k，可选 8k）'),
    outputDir: z.string().describe('保存解压后 FBX、贴图及 download-record.json 的本地目标目录绝对路径'),
    subdirs: z.array(z.string()).max(1).optional().describe('可选，导出子目录 / Optional output subdirectory'),
    downloadTimeoutMs: z.number().int().min(15000).default(600000).describe('单个模型等待下载完成的最大毫秒数（默认 10 分钟）'),
  },
  wrapTool('export')
);

server.tool(
  'tripo_generate_and_export',
  '用四视图提交一次，等待本次任务成功后，按模型 ID 排序选取第一个候选并导出。Generate once, wait and export the first model in sorted ID order.',
  {
    front: z.string().describe('正视图 PNG 绝对路径'),
    left: z.string().describe('左视图 PNG 绝对路径'),
    right: z.string().describe('右视图 PNG 绝对路径'),
    back: z.string().describe('背视图 PNG 绝对路径'),
    smartMesh: z.boolean().default(false).describe('false = HD Model 高精度模式（H3.5 · 最高 500 万面）；true = 智能网格 Smart Mesh P2.0（默认 Quad 四边面 500~25,000，可选 Triangle 500~50,000）'),
    aiModel: z.string().optional().describe('AI 模型版本，如 "H3.5"、"H3.1"、"P2.0"（默认：HD 模式用 H3.5，Smart Mesh 用 P2.0）'),
    ultraMesh: z.boolean().optional().describe('是否启用 Ultra Mesh Quality（HD 模式默认 true）'),
    topology: z.enum(['Triangle', 'Quad']).optional().describe('网格拓扑：Quad（智能网格默认四边面）或 Triangle（三角面）'),
    polycount: z.number().int().optional().describe('最大面数上限（HD 模式默认 5000000；智能网格默认 25000）'),
    textureQuality: z.enum(['2K', '4K', '8K']).default('4K').describe('贴图分辨率（默认 4K，可选 8K）'),
    pbr: z.boolean().default(true).describe('是否启用 PBR（默认 true）'),
    removeLighting: z.boolean().default(false).describe('是否开启去光影（默认 false）'),
    count: z.literal(1).default(1).describe('每次只提交一次 / One submission per call'),
    outputDir: z.string().describe('保存导出 FBX 与贴图的根目录（例如 .../models/candidates）'),
    subdirs: z.array(z.string()).max(1).optional().describe('可选，导出子目录 / Optional output subdirectory'),
    timeoutMs: z.number().int().min(60000).default(600000).describe('生成等待超时毫秒数'),
  },
  wrapTool('generate_and_export')
);

server.tool(
  'tripo_upload_model',
  '将本地 FBX / GLB 模型上传至 Tripo 右侧 Assets 面板，并自动应用朝向角度（Y-up 烘焙 FBX 默认设置 X=0°, Y=90°, Z=0° 朝正前方）。',
  {
    filePath: z.string().describe('本地 .fbx 或 .glb 文件绝对路径'),
    rotateX: z.number().default(0).describe('上传朝向 X 角度（默认 0）'),
    rotateY: z.number().default(90).describe('上传朝向 Y 角度（默认 90）'),
    rotateZ: z.number().default(0).describe('上传朝向 Z 角度（默认 0）'),
  },
  wrapTool('upload_model')
);

server.tool(
  'tripo_segment',
  '上传 GLB（或指定已有 modelId）并在 Tripo Segmentation 工作区执行粗分割，等待完成后可选直接导出分割后的基准 FBX。',
  {
    filePath: z.string().optional().describe('可选：待上传分割的本地 .glb 文件绝对路径'),
    modelId: z.string().optional().describe('可选：已在 Tripo Assets 中的模型 UUID'),
    rotateY: z.number().default(90).describe('上传朝向 Y 角度（默认 90）'),
    outputDir: z.string().optional().describe('可选：若填写则自动将分割完成结果导出为 FBX 到该目录'),
  },
  wrapTool('segment')
);

server.tool(
  'tripo_retexture',
  '对部件 FBX（或指定 modelId）自动执行可选的 Smart UV 重展，并在 Tripo Texture 工作区上传正/背面参考 PNG 生成 4K PBR 纹理，等待完成后导出结果 FBX 及贴图。',
  {
    filePath: z.string().optional().describe('可选：待上传的本地部件 .fbx 文件绝对路径'),
    modelId: z.string().optional().describe('可选：已在 Tripo Assets 中的模型 UUID'),
    rotateY: z.number().default(90).describe('上传朝向 Y 角度（默认 90）'),
    smartUV: z.boolean().default(true).describe('是否先执行独立 Smart UV 重展开（8 万面以上高模请传 false）'),
    frontPng: z.string().optional().describe('正面参考图 PNG 绝对路径'),
    leftPng: z.string().optional().describe('左面参考图 PNG 绝对路径（可选，支持完整四视图上色）'),
    rightPng: z.string().optional().describe('右面参考图 PNG 绝对路径（可选，支持完整四视图上色）'),
    backPng: z.string().optional().describe('背面参考图 PNG 绝对路径'),
    textureQuality: z.enum(['2K', '4K', '8K']).default('4K').describe('贴图分辨率（默认 4K，可选 8K）'),
    pbr: z.boolean().default(true).describe('是否启用 PBR（默认 true）'),
    removeLighting: z.boolean().default(false).describe('是否启用去光影（默认 false）'),
    outputDir: z.string().optional().describe('可选：保存导出结果 FBX 及贴图的目录路径'),
  },
  wrapTool('retexture')
);

server.tool(
  'tripo_rig',
  '上传合并后的无发身体+头部 FBX（或指定 modelId），在 Tripo Rig 工作区强制选定 VRM 骨骼预设执行自动绑骨，等待完成后以 Blender 预设导出含骨骼 FBX。',
  {
    filePath: z.string().optional().describe('可选：待上传绑骨的本地 .fbx 文件绝对路径'),
    modelId: z.string().optional().describe('可选：已在 Tripo Assets 中的模型 UUID'),
    rotateY: z.number().default(90).describe('上传朝向 Y 角度（默认 90）'),
    skeletonPreset: z.string().default('VRM').describe('骨骼预设（MorphoGem 默认为 VRM）'),
    exportPreset: z.enum(['Blender', 'Mixamo', '3dsmax']).default('Blender').describe('FBX 导出预设（默认 Blender）'),
    outputDir: z.string().optional().describe('可选：保存绑骨后导出 FBX 的目录路径'),
  },
  wrapTool('rig')
);

process.on('SIGINT', async () => {
  await controller.disconnect();
  process.exit(0);
});
process.on('SIGTERM', async () => {
  await controller.disconnect();
  process.exit(0);
});

const transport = new StdioServerTransport();
await server.connect(transport);
