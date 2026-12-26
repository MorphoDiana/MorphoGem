// MorphoGem Standalone Zero-Dependency Live Website Mascot Embed Generator (pure ESM)
// Exports buildMascotEmbedHtml({ name, rig, layerDataUrls }) producing a single self-contained HTML+WebGL2
// page with a clean portfolio backdrop and a draggable/minimizable transparent `.morpho-mascot-widget`.

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeInlineJson(obj) {
  return JSON.stringify(obj)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function normalizeLayerDataUrls(input) {
  const out = {};
  if (!input) return out;
  if (input instanceof Map) {
    for (const [k, v] of input.entries()) {
      if (k && typeof v === 'string' && v.length > 0) out[String(k)] = v;
    }
    return out;
  }
  if (typeof input === 'object') {
    for (const [k, v] of Object.entries(input)) {
      if (k && typeof v === 'string' && v.length > 0) out[String(k)] = v;
    }
  }
  return out;
}

/**
 * Strip heavy/unused fields from rig so the embedded single-file HTML remains compact and clean.
 */
function buildCompactEmbedRig(rig, name) {
  return {
    version: rig?.version || '1.0',
    name: name || rig?.name || 'MorphoGem Mascot',
    canvas: {
      width: Number(rig?.canvas?.width) || 1024,
      height: Number(rig?.canvas?.height) || 1024,
    },
    bones: Array.isArray(rig?.bones) ? rig.bones : [],
    layers: (Array.isArray(rig?.layers) ? rig.layers : []).map(l => ({
      id: l.id,
      name: l.name || l.id,
      src: l.src,
      zIndex: Number.isFinite(l.zIndex) ? l.zIndex : 0,
      depth: Number.isFinite(l.depth) ? l.depth : 0,
      bbox: l.bbox,
      pivot: l.pivot,
      boneId: l.boneId,
      clipTo: l.clipTo || undefined,
      blendMode: l.blendMode || 'normal',
      meshGrid: Array.isArray(l.meshGrid) && l.meshGrid.length === 2 ? l.meshGrid : [8, 8],
      defaultVisible: l.defaultVisible !== false,
      defaultOpacity: Number.isFinite(l.defaultOpacity) ? l.defaultOpacity : 1,
      stanceGroup: l.stanceGroup || undefined,
      bindings: Array.isArray(l.bindings) ? l.bindings : [],
    })),
    parameters: Array.isArray(rig?.parameters) ? rig.parameters : [],
    physics: Array.isArray(rig?.physics) ? rig.physics : [],
    expressions: Array.isArray(rig?.expressions) ? rig.expressions : [],
    variantToggle: rig?.variantToggle || undefined,
  };
}

/**
 * Build a zero-dependency standalone HTML+WebGL2 page showcasing and embedding a live 2.5D mascot widget.
 * @param {object} options
 * @param {string} [options.name] Display name of the character
 * @param {object} options.rig Kinetic2D Rig v1.0 JSON object
 * @param {Map<string,string>|Record<string,string>} options.layerDataUrls Map/Record of layerId -> data URL
 * @returns {string} Complete self-contained HTML document
 */
export function buildMascotEmbedHtml({ name, rig, layerDataUrls } = {}) {
  const displayName = String(name || rig?.name || 'MorphoGem Mascot').trim() || 'MorphoGem Mascot';
  const safeTitle = escapeHtml(displayName);
  const compactRig = buildCompactEmbedRig(rig || {}, displayName);
  const dataUrlMap = normalizeLayerDataUrls(layerDataUrls);

  const layerCount = compactRig.layers.length;
  const exprCount = compactRig.expressions.length;
  const payloadJson = safeInlineJson({
    name: displayName,
    rig: compactRig,
    assets: dataUrlMap,
  });

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${safeTitle} — MorphoGem 2.5D Live Mascot Embed</title>
  <style>
    /* === Demo Host Page Backdrop (Remove when embedding widget into your own site) === */
    :root {
      color-scheme: dark;
      --bg-0: #070b14;
      --bg-1: #0f172a;
      --card: rgba(15, 23, 42, 0.76);
      --border: rgba(148, 163, 184, 0.18);
      --text: #f1f5f9;
      --muted: #94a3b8;
      --accent: #38bdf8;
      --accent-2: #818cf8;
    }
    * { box-sizing: border-box; }
    html, body {
      margin: 0;
      min-height: 100%;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
      background:
        radial-gradient(circle at 18% 18%, rgba(56, 189, 248, 0.14), transparent 44%),
        radial-gradient(circle at 82% 24%, rgba(129, 140, 248, 0.16), transparent 48%),
        linear-gradient(160deg, var(--bg-0) 0%, var(--bg-1) 100%);
      color: var(--text);
    }
    .demo-shell {
      max-width: 960px;
      margin: 0 auto;
      padding: 52px 24px 120px;
    }
    .demo-badge {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      padding: 5px 12px;
      border-radius: 999px;
      font-size: 12px;
      color: #bae6fd;
      background: rgba(14, 165, 233, 0.14);
      border: 1px solid rgba(56, 189, 248, 0.34);
    }
    .demo-hero h1 {
      margin: 16px 0 10px;
      font-size: clamp(28px, 4.4vw, 44px);
      line-height: 1.15;
      letter-spacing: -0.02em;
      background: linear-gradient(100deg, #f8fafc 20%, #7dd3fc 65%, #c4b5fd 100%);
      -webkit-background-clip: text;
      color: transparent;
    }
    .demo-hero p {
      margin: 0 0 26px;
      max-width: 640px;
      color: var(--muted);
      font-size: 15px;
      line-height: 1.7;
    }
    .demo-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(240px, 1fr));
      gap: 14px;
      margin-bottom: 24px;
    }
    .demo-card {
      padding: 18px 20px;
      border-radius: 14px;
      background: var(--card);
      border: 1px solid var(--border);
      backdrop-filter: blur(12px);
    }
    .demo-card h3 {
      margin: 0 0 6px;
      font-size: 15px;
      color: #e2e8f0;
    }
    .demo-card p {
      margin: 0;
      font-size: 13px;
      line-height: 1.65;
      color: var(--muted);
    }
    .demo-actions {
      display: flex;
      flex-wrap: wrap;
      gap: 10px;
      align-items: center;
    }
    .demo-btn {
      border: 1px solid rgba(56, 189, 248, 0.45);
      background: rgba(14, 165, 233, 0.18);
      color: #e0f2fe;
      font-size: 13px;
      font-weight: 600;
      padding: 9px 16px;
      border-radius: 9px;
      cursor: pointer;
      transition: background 0.16s, transform 0.16s;
    }
    .demo-btn:hover {
      background: rgba(14, 165, 233, 0.32);
      transform: translateY(-1px);
    }
    .demo-note {
      font-size: 12.5px;
      color: var(--muted);
    }
  </style>

  <!-- === COPY FROM HERE TO EMBED .morpho-mascot-widget INTO ANY WEBSITE === -->
  <style id="morpho-mascot-style">
    .morpho-mascot-widget {
      position: fixed;
      right: 20px;
      bottom: 12px;
      width: 280px;
      height: 310px;
      z-index: 99999;
      pointer-events: none;
      user-select: none;
      touch-action: none;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    }
    .morpho-mascot-widget.minimized {
      width: 54px;
      height: 54px;
    }
    .morpho-mascot-stage {
      position: relative;
      width: 100%;
      height: 100%;
      pointer-events: auto;
      cursor: grab;
      transition: transform 0.26s cubic-bezier(0.22, 1.4, 0.36, 1);
    }
    .morpho-mascot-stage:active {
      cursor: grabbing;
    }
    .morpho-mascot-stage.bouncing {
      transform: translateY(-14px) scale(1.045, 0.96);
    }
    .morpho-mascot-widget.minimized .morpho-mascot-stage {
      display: none;
    }
    .morpho-mascot-canvas {
      display: block;
      width: 100%;
      height: 100%;
      background: transparent;
      filter: drop-shadow(0 10px 22px rgba(2, 6, 23, 0.42));
    }
    .morpho-mascot-bubble {
      position: absolute;
      left: 50%;
      top: 4px;
      transform: translate(-50%, -85%) scale(0.92);
      max-width: 220px;
      padding: 6px 12px;
      border-radius: 999px;
      background: rgba(15, 23, 42, 0.9);
      border: 1px solid rgba(125, 211, 252, 0.48);
      color: #f0f9ff;
      font-size: 12px;
      font-weight: 500;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      opacity: 0;
      pointer-events: none;
      box-shadow: 0 10px 26px rgba(2, 6, 23, 0.45);
      transition: opacity 0.22s ease, transform 0.22s ease;
    }
    .morpho-mascot-bubble.show {
      opacity: 1;
      transform: translate(-50%, -105%) scale(1);
    }
    .morpho-mascot-controls {
      position: absolute;
      top: 6px;
      right: 6px;
      display: flex;
      gap: 4px;
      opacity: 0;
      transition: opacity 0.18s ease;
    }
    .morpho-mascot-widget:hover .morpho-mascot-controls,
    .morpho-mascot-widget:focus-within .morpho-mascot-controls {
      opacity: 1;
    }
    .morpho-mascot-ctrl {
      width: 24px;
      height: 24px;
      border-radius: 999px;
      border: 1px solid rgba(148, 163, 184, 0.34);
      background: rgba(15, 23, 42, 0.76);
      color: #e2e8f0;
      font-size: 12px;
      line-height: 1;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      cursor: pointer;
      backdrop-filter: blur(8px);
      transition: background 0.14s, color 0.14s;
    }
    .morpho-mascot-ctrl:hover {
      background: rgba(14, 165, 233, 0.52);
      color: #ffffff;
    }
    .morpho-mascot-restore {
      display: none;
      width: 50px;
      height: 50px;
      border-radius: 50%;
      border: 1px solid rgba(56, 189, 248, 0.56);
      background: radial-gradient(circle at 35% 30%, rgba(56, 189, 248, 0.38), rgba(15, 23, 42, 0.92));
      color: #f0f9ff;
      font-size: 22px;
      cursor: pointer;
      pointer-events: auto;
      align-items: center;
      justify-content: center;
      box-shadow: 0 10px 24px rgba(2, 6, 23, 0.5);
      backdrop-filter: blur(10px);
    }
    .morpho-mascot-widget.minimized .morpho-mascot-restore {
      display: inline-flex;
    }
  </style>
</head>
<body>
  <main class="demo-shell">
    <span class="demo-badge">✨ MorphoGem 2.5D · Zero-Dependency WebGL2 Mascot</span>
    <section class="demo-hero">
      <h1>${safeTitle}</h1>
      <p>
        这是一个单文件、零外部依赖的 2.5D 活体官网吉祥物演示页（包含 ${layerCount} 个动态变形网格图层与 ${exprCount} 个表情预设）。
        移动鼠标看右下角角色实时眼神/转头追随，点击角色可弹跳切换表情，按住拖动可自由停靠任意位置。
      </p>
    </section>

    <section class="demo-grid">
      <article class="demo-card">
        <h3>🖱️ 60fps 眼神与头部追随</h3>
        <p>内置精简版 WebGL2 椭球网格变形、阻尼弹簧发丝物理与自然呼吸眨眼，无需 PixiJS 或外部 CDN。</p>
      </article>
      <article class="demo-card">
        <h3>🎭 点击弹跳与表情互动</h3>
        <p>轻点透明挂件触发 Q 弹跳动、循环切换角色表情并弹出轻气泡提示；悬停右上角可一键最小化收纳。</p>
      </article>
      <article class="demo-card">
        <h3>🌐 一键嵌入个人官网 / 博客</h3>
        <p>直接双击本 HTML 即可离线运行，或点击下方按钮复制 <code>.morpho-mascot-widget</code> 片段粘贴进任意网页 <code>&lt;/body&gt;</code> 前。</p>
      </article>
    </section>

    <div class="demo-actions">
      <button type="button" class="demo-btn" id="copyEmbedSnippetBtn">📋 复制官网挂件嵌入代码</button>
      <span class="demo-note" id="copyStatusNote">透明贴合 · 无方框 · 零外部依赖</span>
    </div>
  </main>

  <!-- Live Floating Mascot Widget -->
  <div class="morpho-mascot-widget" id="morphoMascotWidget" aria-label="${safeTitle}">
    <div class="morpho-mascot-stage" id="morphoMascotStage" title="点击切换表情 · 按住拖动位置">
      <div class="morpho-mascot-bubble" id="morphoMascotBubble"></div>
      <canvas class="morpho-mascot-canvas" id="morphoMascotCanvas"></canvas>
      <div class="morpho-mascot-controls">
        <button type="button" class="morpho-mascot-ctrl" id="morphoMascotExprBtn" title="切换表情">🎭</button>
        <button type="button" class="morpho-mascot-ctrl" id="morphoMascotMinBtn" title="最小化">—</button>
      </div>
    </div>
    <button type="button" class="morpho-mascot-restore" id="morphoMascotRestoreBtn" title="展开 ${safeTitle}">✨</button>
  </div>

  <script id="morpho-mascot-runtime">
  (() => {
    const PAYLOAD = ${payloadJson};
    const DEG = Math.PI / 180;
    const IDENTITY = { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 };
    const CORE_HEAD_INC = /(^|_)(face_base|head_base|face|head)($|_)/i;
    const CORE_HEAD_EXC = /(hair|back|front|ahoge|ribbon|halo|wing|ear|blush|eye|brow|mouth|nose|shadow|glasses|hat|acc|neck)/i;
    const CORE_TORSO_INC = /(^|_)(torso|body_base|chest|upper_body|body)($|_)/i;
    const CORE_TORSO_EXC = /(hair|back|cape|cloak|tail|wing|skirt|leg|arm|hand|shadow|acc|neck)/i;
    const APPEND_EXC = /(hair_back|back_hair|ponytail|twintail|cape|cloak|tail|wing|ribbon|ahoge|scarf)/i;

    const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
    const ease = (t, mode) => {
      if (mode === 'smooth') return t * t * (3 - 2 * t);
      if (mode === 'easeIn') return t * t;
      if (mode === 'easeOut') return 1 - (1 - t) * (1 - t);
      if (mode === 'easeInOut') return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
      return t;
    };
    const evalBinding = (b, v) => {
      const i0 = b.inputRange?.[0] ?? 0, i1 = b.inputRange?.[1] ?? 1;
      const o0 = b.outputRange?.[0] ?? 0, o1 = b.outputRange?.[1] ?? 0;
      const t = i1 === i0 ? (v >= i1 ? 1 : 0) : clamp((v - i0) / (i1 - i0), 0, 1);
      return o0 + (o1 - o0) * ease(t, b.easing);
    };
    const mulM = (p, q) => ({
      a: p.a * q.a + p.c * q.b, b: p.b * q.a + p.d * q.b,
      c: p.a * q.c + p.c * q.d, d: p.b * q.c + p.d * q.d,
      tx: p.a * q.tx + p.c * q.ty + p.tx, ty: p.b * q.tx + p.d * q.ty + p.ty,
    });
    const pivotM = (pv, c) => {
      const px = pv?.x ?? 0, py = pv?.y ?? 0;
      const cos = Math.cos(c.rotation), sin = Math.sin(c.rotation);
      const ka = c.scaleX, kb = c.skewY * c.scaleX, kc = c.skewX * c.scaleY, kd = c.scaleY;
      const a = cos * ka - sin * kb, b = sin * ka + cos * kb;
      const cc = cos * kc - sin * kd, d = sin * kc + cos * kd;
      return { a, b, c: cc, d, tx: px + c.tx - (a * px + cc * py), ty: py + c.ty - (b * px + d * py) };
    };
    const evalChannels = (bindings, vals, defs, regH = 0) => {
      const c = { tx: 0, ty: 0, rotation: 0, scaleX: 1, scaleY: 1, skewX: 0, skewY: 0, opacity: null, yaw: null, pitch: null, breathe: null, sway: 0, squash: 1, arc: 0 };
      if (!Array.isArray(bindings)) return c;
      for (const b of bindings) {
        if (!b || !b.param || !b.property) continue;
        const ni = defs[b.param] ?? 0, rv = vals[b.param] ?? ni;
        const v = evalBinding(b, rv);
        const mag = Math.max(Math.abs(b.outputRange?.[0] ?? 0), Math.abs(b.outputRange?.[1] ?? 0));
        switch (b.property) {
          case 'tx': c.tx += v; break;
          case 'ty': c.ty += v; break;
          case 'rotation': c.rotation += mag <= 1.6 ? v : v * DEG; break;
          case 'scaleX':
          case 'scaleY': {
            const no = evalBinding(b, ni);
            const f = Math.abs(no) < 0.25 ? 1 + v : v;
            if (b.property === 'scaleX') c.scaleX *= f; else c.scaleY *= f;
            break;
          }
          case 'skewX': c.skewX += mag > 1 ? Math.tan(v * DEG) : v; break;
          case 'skewY': c.skewY += mag > 1 ? Math.tan(v * DEG) : v; break;
          case 'opacity': c.opacity = (c.opacity ?? 1) * clamp(v, 0, 1); break;
          case 'perspectiveX': c.yaw = (c.yaw ?? 0) + (mag > 1.5 ? v : v * 30) * DEG; break;
          case 'perspectiveY': c.pitch = (c.pitch ?? 0) + (mag > 1.5 ? v : v * 30) * DEG; break;
          case 'breatheExpand': c.breathe = (c.breathe ?? 0) + v; break;
          case 'swayBottom': c.sway += mag <= 1.5 ? v * regH : v; break;
          case 'squashY': {
            const isMul = evalBinding(b, ni) >= 0.5;
            c.squash *= Math.max(0.02, isMul ? v : 1 - v);
            break;
          }
          case 'arcBend': c.arc += mag <= 1.5 ? v * regH : v; break;
        }
      }
      return c;
    };
    const evalBones = (bones, vals, defs) => {
      const byId = new Map((bones || []).map(b => [b.id, b]));
      const out = new Map(), vis = new Set();
      const res = bone => {
        if (out.has(bone.id)) return out.get(bone.id);
        vis.add(bone.id);
        const ch = evalChannels(bone.bindings || [], vals, defs, 0);
        const loc = pivotM(bone.pivot || { x: 0, y: 0 }, ch);
        const par = bone.parentId ? byId.get(bone.parentId) : null;
        const world = par && !vis.has(par.id) ? mulM(res(par).world, loc) : loc;
        vis.delete(bone.id);
        const st = { world, channels: ch };
        out.set(bone.id, st);
        return st;
      };
      for (const b of bones || []) res(b);
      return out;
    };
    const unionBox = list => {
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (const l of list) {
        const b = l?.bbox; if (!b) continue;
        if (b.x < x0) x0 = b.x; if (b.y < y0) y0 = b.y;
        if (b.x + b.width > x1) x1 = b.x + b.width;
        if (b.y + b.height > y1) y1 = b.y + b.height;
      }
      return Number.isFinite(x0) ? { x: x0, y: y0, width: Math.max(1, x1 - x0), height: Math.max(1, y1 - y0) } : null;
    };
    const computeRegions = (layers, bones) => {
      const out = new Map(), byBone = new Map();
      for (const l of layers || []) {
        if (!l?.bbox || !l.boneId) continue;
        if (!byBone.has(l.boneId)) byBone.set(l.boneId, []);
        byBone.get(l.boneId).push(l);
      }
      for (const [bid, list] of byBone.entries()) {
        const explicit = (bones || []).find(b => b.id === bid)?.region;
        if (explicit && Number.isFinite(explicit.width)) { out.set(bid, explicit); continue; }
        let picked = null;
        if (/head/i.test(bid)) {
          const a = list.filter(l => CORE_HEAD_INC.test(l.id || '') && !CORE_HEAD_EXC.test(l.id || ''));
          if (a.length) picked = unionBox(a);
        } else if (/torso|body|chest/i.test(bid)) {
          const a = list.filter(l => CORE_TORSO_INC.test(l.id || '') && !CORE_TORSO_EXC.test(l.id || ''));
          if (a.length) picked = unionBox(a);
        }
        if (!picked) {
          const core = list.filter(l => !APPEND_EXC.test(l.id || ''));
          picked = unionBox(core.length ? core : list);
        }
        if (picked) out.set(bid, picked);
      }
      return out;
    };
    const buildGrid = (bbox, cols, rows) => {
      const cN = Math.max(1, Math.round(cols || 8)), rN = Math.max(1, Math.round(rows || 8));
      const rest = new Float32Array((cN + 1) * (rN + 1) * 2);
      const uvs = new Float32Array(rest.length);
      const idx = new Uint32Array(cN * rN * 6);
      let i = 0;
      for (let r = 0; r <= rN; r++) {
        const v = r / rN, py = bbox.y + v * bbox.height;
        for (let c = 0; c <= cN; c++) {
          const u = c / cN;
          uvs[i] = u; uvs[i + 1] = v;
          rest[i] = bbox.x + u * bbox.width; rest[i + 1] = py;
          i += 2;
        }
      }
      let k = 0;
      for (let r = 0; r < rN; r++) for (let c = 0; c < cN; c++) {
        const a = r * (cN + 1) + c, b = a + 1, d = a + cN + 1, e = d + 1;
        idx[k++] = a; idx[k++] = b; idx[k++] = d; idx[k++] = b; idx[k++] = e; idx[k++] = d;
      }
      return { rest, uvs, indices: idx };
    };
    const deformLayer = (layer, ch, bone, region, rest, out) => {
      const { x: bx, y: by, width: bw, height: bh } = layer.bbox;
      const bc = bone?.channels;
      const depth = Number(layer.depth) || 0;
      const squash = ch.squash * (bc?.squash ?? 1);
      const sway = ch.sway + (bc?.sway ?? 0);
      const arc = ch.arc + (bc?.arc ?? 0);
      const yaw = ch.yaw ?? bc?.yaw ?? 0;
      const pitch = ch.pitch ?? bc?.pitch ?? 0;
      const breathe = ch.breathe ?? bc?.breathe ?? 0;
      const loc = pivotM(layer.pivot || { x: bx + bw / 2, y: by + bh / 2 }, ch);
      const world = bone?.world ?? IDENTITY;
      const reg = region || layer.bbox;
      const rcx = reg.x + reg.width / 2, rcy = reg.y + reg.height * 0.53;
      const radX = Math.max(1, reg.width * 0.54), radY = Math.max(1, reg.height * 0.52), radZ = Math.max(1, radX * 0.90);
      const focal = Math.max(420, radX * 6.8);
      const isHead = /head/i.test(layer.boneId || '');
      const isDeepRear = depth < -0.15;
      const isFrontHair = isHead && depth > 0.1 && /hair_front|bangs/i.test(layer.id || '');
      const baseHemi = depth < -0.08 ? clamp(1 + (depth + 0.08) * 2.2, -0.25, 1) : 1;
      const useNose = isHead && depth >= -0.02 && depth <= 0.28;
      const sY = Math.sin(yaw), cY = Math.cos(yaw), sP = Math.sin(pitch), cP = Math.cos(pitch);
      const midY = by + bh / 2, chestX = bx + bw / 2, chestY = by + bh * 0.36;
      const invBw = bw > 0 ? 1 / bw : 0, invBh = bh > 0 ? 1 / bh : 0;

      for (let i = 0; i < rest.length; i += 2) {
        let x = rest[i], y = rest[i + 1];
        const u = bw > 0 ? (x - bx) * invBw : 0.5, v = bh > 0 ? (y - by) * invBh : 0.5;
        if (squash !== 1) y = midY + (y - midY) * squash;
        if (arc !== 0) { const e = (u - 0.5) * 2; y -= arc * (e * e - 1 / 3); }
        if (sway !== 0) { const w = v * v; x += sway * w; y -= Math.abs(sway) * w * 0.12; }
        if (breathe !== 0) {
          const nx = (x - chestX) / Math.max(1, bw * 0.55), ny = (y - chestY) / Math.max(1, bh * 0.55);
          const w = Math.max(0, 1 - nx * nx) * Math.max(0, 1 - ny * ny);
          x += (x - chestX) * breathe * w * 1.4;
          y += (y - chestY) * breathe * w * 0.6 - breathe * bh * 0.07 * w;
        }
        const lx0 = loc.a * x + loc.c * y + loc.tx, ly0 = loc.b * x + loc.d * y + loc.ty;
        let sx = lx0, sy = ly0;
        if (yaw !== 0 || pitch !== 0) {
          const px = lx0 - rcx, py = ly0 - rcy;
          const nx = clamp(px / radX, -1, 1), ny = clamp(py / radY, -1, 1);
          const r2 = Math.min(0.96, 0.78 * nx * nx + 0.52 * ny * ny);
          let zS = Math.sqrt(Math.max(0.04, 1 - r2));
          if (useNose) {
            const nyN = ny - 0.08;
            zS += 0.22 * Math.exp(-(nx * nx) / 0.065 - (nyN * nyN) / 0.11);
          }
          let eD = depth, eH = baseHemi;
          if (isDeepRear && isHead) {
            const t = clamp((v - 0.06) / 0.38, 0, 1), w = t * t * (3 - 2 * t);
            eD = depth * (0.14 + 0.86 * w); eH = 0.65 * (1 - w) + baseHemi * w;
          } else if (isFrontHair) {
            const t = clamp(v / 0.45, 0, 1), w = t * t * (3 - 2 * t);
            eD = depth * (0.55 + 0.45 * w);
          }
          const pz = radZ * (zS * eH + eD * 0.95);
          const y1 = py * cP - pz * sP, z1 = py * sP + pz * cP;
          const x2 = px * cY + z1 * sY, z2 = -px * sY + z1 * cY;
          const pS = clamp(focal / Math.max(focal * 0.45, focal - (z2 - pz)), 0.78, 1.24);
          sx = rcx + x2 * pS; sy = rcy + y1 * pS;
        }
        out[i] = world.a * sx + world.c * sy + world.tx;
        out[i + 1] = world.b * sx + world.d * sy + world.ty;
      }
    };

    // Compact damped-spring physics solver
    const physStates = new Map();
    const stepPhysics = (rules, dt, vals) => {
      const out = {};
      const cDt = Math.min(Math.max(dt, 0), 1 / 15);
      const steps = Math.max(1, Math.ceil(cDt / (1 / 120))), h = cDt / steps;
      for (const r of rules || []) {
        if (!r?.outputParam) continue;
        let target = 0;
        for (const inp of r.inputParams || []) target += (Number(vals[inp.param] ?? 0)) * (Number(inp.weight ?? 0));
        target *= Number.isFinite(r.scale) ? r.scale : 1;
        const key = r.id || r.outputParam;
        let st = physStates.get(key);
        if (!st) { st = { p: target, v: 0 }; physStates.set(key, st); }
        const k = Math.max(0.1, r.stiffness ?? 30), d = Math.max(0.05, r.damping ?? 4);
        for (let i = 0; i < steps; i++) {
          st.v += (k * (target - st.p) - d * st.v) * h;
          st.p += st.v * h;
        }
        out[r.outputParam] = (out[r.outputParam] ?? 0) + clamp(st.p, r.min ?? -1, r.max ?? 1);
      }
      return out;
    };

    // WebGL2 compact renderer
    const widget = document.getElementById('morphoMascotWidget');
    const stage = document.getElementById('morphoMascotStage');
    const canvas = document.getElementById('morphoMascotCanvas');
    const bubble = document.getElementById('morphoMascotBubble');
    const exprBtn = document.getElementById('morphoMascotExprBtn');
    const minBtn = document.getElementById('morphoMascotMinBtn');
    const restoreBtn = document.getElementById('morphoMascotRestoreBtn');
    if (!widget || !canvas) return;

    const gl = canvas.getContext('webgl2', { alpha: true, premultipliedAlpha: true, antialias: true });
    if (!gl) return;

    const VS = '#version 300 es\\nprecision highp float;layout(location=0) in vec2 aPos;layout(location=1) in vec2 aUV;uniform vec4 uView;out vec2 vUV;out vec2 vScr;void main(){vec2 ndc=vec2((aPos.x-uView.x)*uView.z,-(aPos.y-uView.y)*uView.w);vUV=aUV;vScr=ndc*0.5+0.5;gl_Position=vec4(ndc,0.0,1.0);}';
    const FS = '#version 300 es\\nprecision highp float;in vec2 vUV;in vec2 vScr;out vec4 oColor;uniform sampler2D uTex;uniform sampler2D uMask;uniform float uAlpha;uniform int uMode;uniform int uUseMask;void main(){vec4 c=texture(uTex,vUV);if(uMode==2){float a=c.a*uAlpha;oColor=vec4(a);return;}float m=uUseMask==1?texture(uMask,vScr).a:1.0;oColor=c*(uAlpha*m);}';
    const compile = (t, s) => { const sh = gl.createShader(t); gl.shaderSource(sh, s); gl.compileShader(sh); return sh; };
    const prog = gl.createProgram();
    gl.attachShader(prog, compile(gl.VERTEX_SHADER, VS));
    gl.attachShader(prog, compile(gl.FRAGMENT_SHADER, FS));
    gl.linkProgram(prog);
    const uView = gl.getUniformLocation(prog, 'uView');
    const uTex = gl.getUniformLocation(prog, 'uTex');
    const uMask = gl.getUniformLocation(prog, 'uMask');
    const uAlpha = gl.getUniformLocation(prog, 'uAlpha');
    const uMode = gl.getUniformLocation(prog, 'uMode');
    const uUseMask = gl.getUniformLocation(prog, 'uUseMask');

    const maskTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, maskTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 256, 256, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    const maskFbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, maskFbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, maskTex, 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    let maskW = 256, maskH = 256;

    const rig = PAYLOAD.rig;
    const cw = rig.canvas?.width || 1024, ch = rig.canvas?.height || 1024;
    const defaults = {};
    const paramDefs = new Map();
    for (const p of rig.parameters || []) {
      defaults[p.id] = Number.isFinite(p.default) ? p.default : 0;
      paramDefs.set(p.id, p);
    }
    const regions = computeRegions(rig.layers, rig.bones);

    const loadImg = url => new Promise(resolve => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => resolve(null);
      img.src = url;
    });

    const entries = [];
    const byId = new Map();
    const sorted = [...(rig.layers || [])].sort((a, b) => (a.zIndex ?? 0) - (b.zIndex ?? 0));

    Promise.all(sorted.map(async layer => {
      const url = PAYLOAD.assets[layer.id] || PAYLOAD.assets[layer.src];
      if (!url) return null;
      const img = await loadImg(url);
      if (!img) return null;
      const grid = buildGrid(layer.bbox, layer.meshGrid?.[0] || 8, layer.meshGrid?.[1] || 8);
      const pos = grid.rest.slice();
      const vao = gl.createVertexArray();
      gl.bindVertexArray(vao);
      const posBuf = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, posBuf);
      gl.bufferData(gl.ARRAY_BUFFER, pos, gl.DYNAMIC_DRAW);
      gl.enableVertexAttribArray(0);
      gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
      const uvBuf = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, uvBuf);
      gl.bufferData(gl.ARRAY_BUFFER, grid.uvs, gl.STATIC_DRAW);
      gl.enableVertexAttribArray(1);
      gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 0, 0);
      const idxBuf = gl.createBuffer();
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, idxBuf);
      gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, grid.indices, gl.STATIC_DRAW);
      gl.bindVertexArray(null);

      const tex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img);
      gl.generateMipmap(gl.TEXTURE_2D);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
      return { layer, rest: grid.rest, pos, vao, posBuf, indexCount: grid.indices.length, tex, alpha: 1, drawn: false };
    })).then(list => {
      for (const e of list) {
        if (!e || e.layer.defaultVisible === false) continue;
        entries.push(e);
        byId.set(e.layer.id, e);
      }
      startLoop();
    });

    // Interaction: mouse tracking, click bounce & expression cycle, bubble tips, drag & minimize
    let mx = 0, my = 0, smx = 0, smy = 0;
    let exprIdx = -1;
    const exprs = Array.isArray(rig.expressions) ? rig.expressions : [];
    const exprSmooth = {};
    let bubbleTimer = 0;
    const defaultTips = ['你好呀！✨', '点击我可以换表情哦~', '拖拽我到角落吧！', PAYLOAD.name + ' 待命中'];
    let tipIdx = 0;

    const showBubble = msg => {
      if (!bubble) return;
      bubble.textContent = msg;
      bubble.classList.add('show');
      clearTimeout(bubbleTimer);
      bubbleTimer = setTimeout(() => bubble.classList.remove('show'), 2200);
    };

    const triggerBounceAndExpr = () => {
      stage.classList.remove('bouncing');
      void stage.offsetWidth;
      stage.classList.add('bouncing');
      setTimeout(() => stage.classList.remove('bouncing'), 280);
      if (exprs.length) {
        exprIdx = (exprIdx + 1) % (exprs.length + 1);
        const ex = exprIdx < exprs.length ? exprs[exprIdx] : null;
        showBubble(ex ? ('🎭 ' + (ex.name || ex.id)) : '✨ 默认表情');
      } else {
        showBubble(defaultTips[tipIdx++ % defaultTips.length]);
      }
    };

    window.addEventListener('pointermove', ev => {
      const r = widget.getBoundingClientRect();
      const cx = r.left + r.width * 0.5, cy = r.top + r.height * 0.42;
      mx = clamp((ev.clientX - cx) / Math.max(260, window.innerWidth * 0.45), -1, 1);
      my = clamp(-(ev.clientY - cy) / Math.max(220, window.innerHeight * 0.45), -1, 1);
    }, { passive: true });

    let dragState = null;
    stage.addEventListener('pointerdown', ev => {
      if (ev.target.closest('.morpho-mascot-controls')) return;
      const r = widget.getBoundingClientRect();
      dragState = { id: ev.pointerId, sx: ev.clientX, sy: ev.clientY, left: r.left, top: r.top, moved: false };
      stage.setPointerCapture(ev.pointerId);
    });
    stage.addEventListener('pointermove', ev => {
      if (!dragState || ev.pointerId !== dragState.id) return;
      const dx = ev.clientX - dragState.sx, dy = ev.clientY - dragState.sy;
      if (!dragState.moved && Math.hypot(dx, dy) > 5) dragState.moved = true;
      if (dragState.moved) {
        const maxL = window.innerWidth - widget.offsetWidth;
        const maxT = window.innerHeight - widget.offsetHeight;
        widget.style.left = clamp(dragState.left + dx, 0, Math.max(0, maxL)) + 'px';
        widget.style.top = clamp(dragState.top + dy, 0, Math.max(0, maxT)) + 'px';
        widget.style.right = 'auto';
        widget.style.bottom = 'auto';
      }
    });
    const finishDrag = ev => {
      if (!dragState || ev.pointerId !== dragState.id) return;
      const wasClick = !dragState.moved;
      dragState = null;
      if (wasClick) triggerBounceAndExpr();
    };
    stage.addEventListener('pointerup', finishDrag);
    stage.addEventListener('pointercancel', finishDrag);
    exprBtn?.addEventListener('click', ev => { ev.stopPropagation(); triggerBounceAndExpr(); });
    minBtn?.addEventListener('click', ev => { ev.stopPropagation(); widget.classList.add('minimized'); });
    restoreBtn?.addEventListener('click', () => { widget.classList.remove('minimized'); showBubble('✨ 我回来啦！'); });

    let lastTs = 0, clock = 0, nextBlink = 2.4, blinkT = -1;

    function startLoop() {
      setTimeout(() => showBubble('✨ ' + PAYLOAD.name + ' 已上线！'), 600);
      const tick = now => {
        requestAnimationFrame(tick);
        if (widget.classList.contains('minimized')) { lastTs = now; return; }
        const dt = lastTs ? clamp((now - lastTs) / 1000, 0.001, 0.05) : 1 / 60;
        lastTs = now;
        clock += dt;

        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        const w = Math.max(2, Math.round(canvas.clientWidth * dpr));
        const h = Math.max(2, Math.round(canvas.clientHeight * dpr));
        if (canvas.width !== w || canvas.height !== h) {
          canvas.width = w; canvas.height = h;
        }
        if (maskW !== w || maskH !== h) {
          maskW = w; maskH = h;
          gl.bindTexture(gl.TEXTURE_2D, maskTex);
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
        }

        const k = 1 - Math.exp(-9 * dt);
        smx += (mx - smx) * k; smy += (my - smy) * k;

        const vals = { ...defaults };
        const setP = (id, v) => { const d = paramDefs.get(id); vals[id] = d ? clamp(v, d.min, d.max) : v; };
        setP('ParamAngleX', smx * 26);
        setP('ParamAngleY', smy * 19);
        setP('ParamAngleZ', smx * 6.5 + Math.sin(clock * 0.85) * 1.4);
        setP('ParamBodyAngleX', smx * 5.2);
        setP('ParamEyeBallX', smx * 0.85);
        setP('ParamEyeBallY', smy * 0.7);
        setP('ParamBreath', 0.5 + 0.5 * Math.sin(clock * 1.85));

        if (clock >= nextBlink && blinkT < 0) blinkT = 0;
        if (blinkT >= 0) {
          blinkT += dt;
          if (blinkT >= 0.15) { blinkT = -1; nextBlink = clock + 2.5 + Math.random() * 2.8; }
          else {
            const open = clamp(1 - Math.sin((blinkT / 0.15) * Math.PI), 0, 1);
            setP('ParamEyeLOpen', open); setP('ParamEyeROpen', open);
          }
        }

        const activeEx = exprIdx >= 0 && exprIdx < exprs.length ? exprs[exprIdx] : null;
        const exTarget = activeEx?.params || {};
        const eb = 1 - Math.exp(-11 * dt);
        const exKeys = new Set([...Object.keys(exprSmooth), ...Object.keys(exTarget)]);
        for (const ek of exKeys) {
          if (Object.prototype.hasOwnProperty.call(exTarget, ek)) {
            const cur = Object.prototype.hasOwnProperty.call(exprSmooth, ek) ? exprSmooth[ek] : (vals[ek] ?? 0);
            exprSmooth[ek] = cur + (exTarget[ek] - cur) * eb;
            setP(ek, exprSmooth[ek]);
          } else {
            const base = vals[ek] ?? 0;
            exprSmooth[ek] = exprSmooth[ek] + (base - exprSmooth[ek]) * eb;
            if (Math.abs(exprSmooth[ek] - base) < 0.005) delete exprSmooth[ek];
            else setP(ek, exprSmooth[ek]);
          }
        }

        const pOut = stepPhysics(rig.physics, dt, vals);
        for (const [pk, pv] of Object.entries(pOut)) setP(pk, pv);

        const bones = evalBones(rig.bones, vals, defaults);
        const stanceId = rig.variantToggle?.param || 'ParamStance';
        const stanceVal = Number(vals[stanceId] ?? defaults[stanceId] ?? 0);

        for (const e of entries) {
          const l = e.layer;
          const reg = regions.get(l.boneId) || l.bbox;
          const ch = evalChannels(l.bindings, vals, defaults, reg.height);
          let a = ch.opacity !== null ? ch.opacity : (l.defaultOpacity ?? 1);
          if (l.stanceGroup === 'relaxed') a *= clamp(1 - stanceVal, 0, 1);
          else if (l.stanceGroup === 'guard') a *= clamp(stanceVal, 0, 1);
          e.alpha = clamp(a, 0, 1);
          e.drawn = e.alpha > 0.002;
          if (!e.drawn) continue;
          deformLayer(l, ch, bones.get(l.boneId), reg, e.rest, e.pos);
          gl.bindBuffer(gl.ARRAY_BUFFER, e.posBuf);
          gl.bufferSubData(gl.ARRAY_BUFFER, 0, e.pos);
        }

        const aspect = w / Math.max(1, h), cAspect = cw / Math.max(1, ch);
        let halfW, halfH;
        if (aspect >= cAspect) { halfH = ch * 0.56; halfW = halfH * aspect; }
        else { halfW = cw * 0.56; halfH = halfW / aspect; }
        const view = [cw * 0.5, ch * 0.5, 1 / halfW, 1 / halfH];

        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        gl.viewport(0, 0, w, h);
        gl.clearColor(0, 0, 0, 0);
        gl.clear(gl.COLOR_BUFFER_BIT);

        let curMask = null;
        for (const e of entries) {
          if (!e.drawn) continue;
          const l = e.layer;
          let useM = 0;
          if (l.clipTo) {
            const mE = byId.get(l.clipTo);
            if (!mE || !mE.drawn) continue;
            useM = 1;
            if (curMask !== l.clipTo) {
              gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, null);
              gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, null);
              gl.bindFramebuffer(gl.FRAMEBUFFER, maskFbo);
              gl.viewport(0, 0, w, h);
              gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT);
              gl.useProgram(prog);
              gl.uniform4fv(uView, view); gl.uniform1i(uTex, 0); gl.uniform1i(uMode, 2); gl.uniform1i(uUseMask, 0); gl.uniform1f(uAlpha, mE.alpha);
              gl.disable(gl.BLEND);
              gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, mE.tex);
              gl.bindVertexArray(mE.vao); gl.drawElements(gl.TRIANGLES, mE.indexCount, gl.UNSIGNED_INT, 0);
              gl.bindVertexArray(null);
              gl.bindFramebuffer(gl.FRAMEBUFFER, null); gl.viewport(0, 0, w, h);
              curMask = l.clipTo;
            }
          }
          gl.useProgram(prog);
          gl.uniform4fv(uView, view); gl.uniform1i(uTex, 0); gl.uniform1i(uMask, 1);
          gl.uniform1i(uMode, 0); gl.uniform1i(uUseMask, useM); gl.uniform1f(uAlpha, e.alpha);
          gl.enable(gl.BLEND); gl.blendEquation(gl.FUNC_ADD);
          if (l.blendMode === 'multiply') gl.blendFuncSeparate(gl.DST_COLOR, gl.ONE_MINUS_SRC_ALPHA, gl.ZERO, gl.ONE);
          else if (l.blendMode === 'screen') gl.blendFuncSeparate(gl.ONE, gl.ONE_MINUS_SRC_COLOR, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
          else gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
          gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, e.tex);
          if (useM) { gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, maskTex); }
          gl.bindVertexArray(e.vao); gl.drawElements(gl.TRIANGLES, e.indexCount, gl.UNSIGNED_INT, 0);
          gl.bindVertexArray(null);
          if (useM) { gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, null); }
        }
      };
      requestAnimationFrame(tick);
    }
  })();
  </script>
  <!-- === END OF EMBEDDABLE WIDGET === -->

  <script>
    (() => {
      const btn = document.getElementById('copyEmbedSnippetBtn');
      const note = document.getElementById('copyStatusNote');
      if (!btn) return;
      btn.addEventListener('click', async () => {
        const styleEl = document.getElementById('morpho-mascot-style');
        const widgetEl = document.getElementById('morphoMascotWidget');
        const scriptEl = document.getElementById('morpho-mascot-runtime');
        const snippet = [
          '<!-- MorphoGem 2.5D Live Mascot Widget -->',
          styleEl ? styleEl.outerHTML : '',
          widgetEl ? widgetEl.outerHTML : '',
          scriptEl ? scriptEl.outerHTML : '',
        ].join('\\n');
        try {
          await navigator.clipboard.writeText(snippet);
          note.textContent = '✓ 已复制完整挂件代码，可直接粘贴进任意网站 </body> 之前！';
        } catch {
          note.textContent = '请查看本文件源码中 COPY FROM HERE 区间手动复制。';
        }
      });
    })();
  </script>
</body>
</html>
`;
}
