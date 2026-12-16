// MorphoGem Clean-Room Bilingual Helper (Simplified Chinese zh-CN & English en ONLY)

const STORAGE_KEY = 'morphogem.locale';
export const SUPPORTED_LOCALES = Object.freeze(['zh-CN', 'en']);

export function normalizeLocale(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (s.startsWith('en')) return 'en';
  return 'zh-CN';
}

let currentLocale = (() => {
  try {
    const saved = globalThis.localStorage?.getItem(STORAGE_KEY);
    if (saved) return normalizeLocale(saved);
    const nav = globalThis.navigator?.language || 'zh-CN';
    return normalizeLocale(nav);
  } catch {
    return 'zh-CN';
  }
})();

const listeners = new Set();

export function getLocale() {
  return currentLocale;
}

export function isEn() {
  return currentLocale === 'en';
}

export function setLocale(next) {
  const norm = normalizeLocale(next);
  if (norm === currentLocale) return currentLocale;
  currentLocale = norm;
  try {
    globalThis.localStorage?.setItem(STORAGE_KEY, currentLocale);
    if (globalThis.document?.documentElement) {
      globalThis.document.documentElement.lang = currentLocale;
    }
  } catch {
    // ignore in Node CLI context
  }
  for (const fn of listeners) {
    try { fn(currentLocale); } catch { /* ignore */ }
  }
  if (typeof globalThis.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
    globalThis.dispatchEvent(new CustomEvent('morphogem-locale-change', {detail: currentLocale}));
  }
  return currentLocale;
}

export function onLocaleChange(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function tr(zhText, enText, locale = currentLocale) {
  return normalizeLocale(locale) === 'en' ? enText : zhText;
}

export const LIVE2D_MORPHOLOGY_OPTIONS = Object.freeze([
  {id: 'humanoid', zh: '人形（标准二次元/立绘）', en: 'Humanoid (Anime / Full-Body)'},
  {id: 'chibi', zh: 'Q版 / 盲盒大头娃娃', en: 'Chibi / SD Doll'},
  {id: 'blob', zh: '团子 / 史莱姆 / 圆球吉祥物', en: 'Blob / Slime / Mascot'},
  {id: 'quadruped', zh: '四足动物 / 兽型宠', en: 'Quadruped / Beast'},
  {id: 'mecha', zh: '机甲 / 硬表面装甲体', en: 'Mecha / Armored Hard-Surface'},
  {id: 'floating', zh: '漂浮物 / 精灵 / 悬浮器物', en: 'Floating / Spirit / Object'},
]);

export function live2dMorphologyLabel(id, locale = currentLocale) {
  const hit = LIVE2D_MORPHOLOGY_OPTIONS.find(m => m.id === id);
  if (!hit) return String(id || 'humanoid');
  return tr(hit.zh, hit.en, locale);
}

export const LIVE2D_STUDIO_I18N = Object.freeze({
  flipX: { zh: '⇄ 左右换边', en: '⇄ Flip X' },
  flipXShort: { zh: '⇄ 换边', en: '⇄ Flip' },
  moreTools: { zh: '⚙ 选项', en: '⚙ More' },
  btnStickerPng: { zh: '🏷️ 表情贴纸 PNG', en: '🏷️ Sticker PNG' },
  btnMascotHtml: { zh: '🌐 官网挂件 HTML', en: '🌐 Mascot HTML' },
  btnExportVts: { zh: '🎮 导出 VTS (.moc3 / PSD2Live)', en: '🎮 Export VTS (.moc3 / PSD2Live)' },
  layerEditorTitle: { zh: '🎛️ 图层深度与枢轴微调', en: '🎛️ Layer Depth & Pivot Tweak' },
  layerEditorEmpty: { zh: '点击下方任意图层以实时调节深度、枢轴与层级', en: 'Select a layer below to tweak depth, pivot & zIndex live' },
  layerDepth: { zh: '景深 Depth', en: 'Depth' },
  layerPivotX: { zh: '枢轴 X', en: 'Pivot X' },
  layerPivotY: { zh: '枢轴 Y', en: 'Pivot Y' },
  layerZIndex: { zh: '层级 Z', en: 'Z-Index' },
  layerResetOne: { zh: '↺ 还原', en: '↺ Reset' },
  btnSaveRigTweaks: { zh: '💾 保存绑骨微调到项目', en: '💾 Save Rig Tweaks to Project' },
  explodedHint: { zh: '3D 亚克力胶片拆解 · 左键拖动旋转视角 · 双击复位', en: '3D Acrylic Cel-Sheets · Drag to Orbit · Double-click Reset' },
  seeThrough: { zh: '透刘海', en: 'See-Through' },
  seeThroughTitle: { zh: '切换刘海 / 前发半透明透视（WebGL2 深度分层）', en: 'Toggle semi-transparent see-through for bangs / front hair' },
  debugColor: { zh: 'Color', en: 'Color' },
  debugNormals: { zh: 'Normals', en: 'Normals' },
  debugDepth: { zh: 'Depth', en: 'Depth' },
  secRenderDebug: { zh: '渲染诊断', en: 'Render Debug' },
  pickTitle: { zh: '像素反查 · 命中图层', en: 'Pixel Pick · Hit Layers' },
  pickEmpty: { zh: '该位置没有命中任何可见图层（可先确认当前姿态与网格已渲染）', en: 'No visible layer hit at this point (make sure the current pose is rendered)' },
  pickClose: { zh: '关闭', en: 'Close' },
  layerSolo: { zh: '独显该层', en: 'Solo this layer' },
  layerOpacityTitle: { zh: '单层临时透明度（双击滑块复位 100%）', en: 'Temporary layer opacity (double-click slider to reset 100%)' },
  sliderResetHint: { zh: '双击滑块复位默认值', en: 'Double-click slider to reset to default' },
});
