import path from 'node:path';
import fs from 'node:fs/promises';

const sleep = ms => new Promise(r => setTimeout(r, ms));
const TRIPO_BASE = 'https://studio.tripo3d.ai/workspace';

/**
 * Post-processing workflows on an existing or newly uploaded Tripo modelId:
 * - Coarse Segmentation (/workspace/segmentation/<modelId>)
 * - Smart UV + 4K Retexture (/workspace/smart-uv/<modelId> -> /workspace/texture/<modelId>)
 * - VRM Auto-Rigging (/workspace/rigging/<modelId>)
 */
export async function runSegmentation(controller, {filePath,modelId:activeId} = {}) {
  if (!activeId || filePath) throw Error('Expected selected modelId');

  const page = await controller.getTripoPage({ navigateIfNeeded: false });
  await page.goto(`${TRIPO_BASE}/segmentation/${activeId}`, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await sleep(3000);
  await controller.assertNotBlocked(page);

  return controller.withUiShield(page, '提交自动分割 (Segmentation)', async (ui) => {
    // Switch to Auto -> Simple (coarse 3-6 parts) segmentation using real mouse clicks (Radix ToggleGroup)
    const autoRect = await page.evaluate(() => {
      const leftBtns = [...document.querySelectorAll('button')].filter(b => b.offsetParent !== null && b.getBoundingClientRect().x >= 60 && b.getBoundingClientRect().x < 400);
      const autoBtn = leftBtns.find(b => (b.innerText || '').replace(/\s+/g, ' ').trim() === 'Auto');
      if (!autoBtn || autoBtn.getAttribute('aria-pressed') === 'true') return null;
      const r = autoBtn.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    });
    if (autoRect) {
      await ui.click(autoRect.x, autoRect.y);
      await sleep(600);
    }
    const simpleRect = await page.evaluate(() => {
      const leftBtns = [...document.querySelectorAll('button')].filter(b => b.offsetParent !== null && b.getBoundingClientRect().x >= 60 && b.getBoundingClientRect().x < 400);
      const simpleBtn = leftBtns.find(b => /simple/i.test((b.innerText || '').replace(/\s+/g, ' ').trim()));
      if (!simpleBtn || simpleBtn.getAttribute('aria-pressed') === 'true') return null;
      const r = simpleBtn.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    });
    if (simpleRect) {
      await ui.click(simpleRect.x, simpleRect.y);
      await sleep(500);
    }

    // Click primary action button in left Segmentation panel (Start Segmenting / Segment / Generate)
    return controller.submitOnce(page,async () => {
      const clicked = await page.evaluate(() => {
        const btn = [...document.querySelectorAll('button')].find(b => {
          const r = b.getBoundingClientRect();
          const t = (b.innerText || '').replace(/\s+/g, ' ').trim();
          return r.x < 360 && r.y > window.innerHeight * 0.65 && !b.disabled && /segment|generate|start|confirm/i.test(t);
        });
        if (!btn) return false;
        btn.click();
        return true;
      });
      if (!clicked) throw new Error('未能在 Segmentation 面板找到可点击的分割执行按钮，请检查页面加载状态。');
    });
  });
}

export async function saveSegmentation(controller,modelId,sourceModelId) {
  const page = await controller.getTripoPage({navigateIfNeeded:false});
  const url = new URL(page.url());
  const current = url.origin + url.pathname.replace(/\/$/,'');
  if (![modelId,sourceModelId].some(id => current === TRIPO_BASE + '/segmentation/' + id)) throw Error('OUTCOME_UNKNOWN');
  await controller.assertNotBlocked(page);

  // Click Save if present and enabled on the segmentation page so segmented parts are committed
  const saved = await page.evaluate(() => {
    const saveBtn = [...document.querySelectorAll('button')].find(b => {
      if (b.offsetParent === null || b.disabled) return false;
      const t = (b.innerText || '').replace(/\s+/g, ' ').trim();
      return t === 'Save' && !b.closest('[role="dialog"]');
    });
    if (saveBtn) { saveBtn.click(); return true; }
    return false;
  });
  if (saved) await sleep(2000);

  return saved;
}

export async function runSmartUvOnly(controller, {
  modelId,filePath,
}={}) {
  if (!modelId || filePath) throw Error('Expected selected modelId');
  const activeId=modelId;
  const page = await controller.getTripoPage({ navigateIfNeeded: false });
  await page.goto(`${TRIPO_BASE}/smart-uv/${activeId}`, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await sleep(2500);
  await controller.assertNotBlocked(page);

  return controller.submitOnce(page,async ()=>{
    const deadline=Date.now()+15000;
    while (Date.now()<deadline) {
      const clickedUv = await page.evaluate(() => {
      const btn = [...document.querySelectorAll('button')].find(b => {
        if (b.offsetParent === null || b.disabled) return false;
        const r = b.getBoundingClientRect();
        const t = (b.innerText || '').replace(/\s+/g, ' ').trim();
        return r.x < 500 && r.y > window.innerHeight * 0.58 && !/cancel|取消/i.test(t) && /unwrap|smart\s*uv|generate|start|展开|智能\s*uv|生成|开始/i.test(t);
      });
      if (!btn) return false;
      btn.click();
      return true;
    });
      if (clickedUv) return;
      await sleep(500);
    }
    throw Error('Smart UV unavailable');
  });
}

export async function runRetexture(controller, {
  filePath,
  modelId,
  frontPng,
  leftPng,
  rightPng,
  backPng,
  textureQuality = '4K',
  pbr = true,
  removeLighting = false,
} = {}) {
  const activeId=modelId;
  if (!activeId || filePath) throw Error('Expected selected modelId');
  for (const imgP of [frontPng, leftPng, rightPng, backPng].filter(Boolean)) {
    await fs.access(path.resolve(imgP));
  }

  const page = await controller.getTripoPage({ navigateIfNeeded: false });

  // Step B: 4K/8K Texture generation with Multi-View (Front/Left/Right/Back) reference PNGs
  await page.goto(`${TRIPO_BASE}/texture/${activeId}`, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await sleep(3200);
  await controller.assertNotBlocked(page);

  await controller.withUiShield(page, '配置重展开 UV 后的多视图上色参数', async (ui) => {
    const hasAnyView = Boolean(frontPng || leftPng || rightPng || backPng);
    const wantMultiView = Boolean(leftPng || rightPng || (frontPng && backPng));

    if (hasAnyView) {
      const requiredCount = wantMultiView ? 2 : 1;
      let imgInputs = [];

      for (let attempt = 1; attempt <= 3; attempt++) {
        const modeRect = await page.evaluate((wantMulti) => {
          for (const el of document.querySelectorAll('*')) {
            if (el.scrollTop > 0 && el.scrollHeight > el.clientHeight + 10) {
              const r = el.getBoundingClientRect();
              if (r.x < 420 && r.width > 120) el.scrollTop = 0;
            }
          }
          const leftButtons = [...document.querySelectorAll('button, [role="tab"], [role="radio"]')].filter(b => {
            const r = b.getBoundingClientRect();
            const cs = window.getComputedStyle(b);
            return r.width > 18 && r.width < 110 && r.height > 16 && r.height < 60 &&
              r.x > 30 && r.x < 420 && r.y > 60 && r.y < 340 &&
              cs.visibility !== 'hidden' && cs.display !== 'none';
          });
          const iconBtn = leftButtons.find(b => {
            const sig = `${b.innerHTML || ''} ${b.getAttribute('aria-label') || ''} ${b.getAttribute('title') || ''} ${b.innerText || ''}`;
            return wantMulti
              ? /i-tripo:multi-view|multi-view|multiview|i-tripo:geometry|多视图|四视图/i.test(sig)
              : /i-tripo:add-image|add-image|single-image|单图/i.test(sig);
          }) || leftButtons[wantMulti ? 1 : 0];
          if (!iconBtn) return null;
          iconBtn.scrollIntoView({ block: 'nearest' });
          const r = iconBtn.getBoundingClientRect();
          return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
        }, wantMultiView);

        if (modeRect) {
          await ui.click(modeRect.x, modeRect.y);
          await sleep(550);
        }

        // Clear any previously uploaded images in left Texture panel
        await page.evaluate(() => {
          const trashBtns = [...document.querySelectorAll('button')].filter(b => {
            const r = b.getBoundingClientRect();
            return r.x > 30 && r.x < 400 && r.y > 140 && r.y < 580 && /trash|delete/i.test(b.innerHTML);
          });
          trashBtns.forEach(b => b.click());
        });

        for (let poll = 0; poll < 5; poll++) {
          await sleep(380);
          const inputs = await page.$$('input[type="file"]');
          imgInputs = [];
          for (const h of inputs) {
            const info = await h.evaluate(el => {
              const acc = (el.getAttribute('accept') || '').toLowerCase();
              if (/fbx|glb|obj|stl/i.test(acc)) return null;
              let box = el;
              while (box && box !== document.body) {
                const br = box.getBoundingClientRect();
                if (br.width > 16 && br.height > 16) break;
                box = box.parentElement;
              }
              const r = (box || el.parentElement || el).getBoundingClientRect();
              if (r.width <= 0 || r.height <= 0 || r.x < 20 || r.x >= 440) return null;
              return { x: r.x, y: r.y };
            }).catch(() => null);
            if (info) imgInputs.push({ handle: h, x: info.x, y: info.y });
          }
          if (imgInputs.length >= (wantMultiView ? 4 : requiredCount)) break;
        }
        if (imgInputs.length >= requiredCount) break;
      }

      imgInputs.sort((a, b) => (Math.abs(a.y - b.y) > 20 ? a.y - b.y : a.x - b.x));

      if (imgInputs.length >= 4) {
        const slots = [frontPng, leftPng, rightPng, backPng];
        for (let i = 0; i < 4; i++) {
          if (slots[i]) {
            await imgInputs[i].handle.uploadFile(path.resolve(slots[i]));
            await sleep(450);
          }
        }
        await sleep(1600);
      } else if (imgInputs.length >= 2) {
        if (frontPng) {
          await imgInputs[0].handle.uploadFile(path.resolve(frontPng));
          await sleep(800);
        }
        const secondImg = backPng || rightPng || leftPng;
        if (secondImg) {
          await imgInputs[1].handle.uploadFile(path.resolve(secondImg));
          await sleep(1600);
        }
      } else if (imgInputs.length === 1 && frontPng) {
        await imgInputs[0].handle.uploadFile(path.resolve(frontPng));
        await sleep(1200);
      }
    }

    // Configure 4K / 8K / PBR / Remove Lighting switches & ToggleGroup buttons on Texture panel
    const texQRect = await page.evaluate(({ q, wantPbr, wantDelight }) => {
      const wantUpper = String(q || '4K').trim().toUpperCase();
      const setSw = (patterns, val) => {
        const el = [...document.querySelectorAll('*')].find(n => {
          if (n.children.length > 0 || n.getBoundingClientRect().x >= 380) return false;
          const txt = (n.textContent || '').trim();
          return patterns.some(rx => rx.test(txt));
        });
        if (!el) return;
        let row = el.parentElement;
        while (row && !row.querySelector('[role="switch"]') && row.tagName !== 'MAIN') row = row.parentElement;
        const sw = row?.querySelector('[role="switch"]');
        if (sw && !sw.disabled && (sw.getAttribute('aria-checked') === 'true' || sw.dataset.state === 'checked') !== val) sw.click();
      };
      setSw([/^PBR$/i], Boolean(wantPbr));
      setSw([/^Remove Lighting$/i, /^去光影$/], Boolean(wantDelight));
      setSw([/^8K Texture$/i, /^8K\s*(贴图|纹理)$/i], wantUpper === '8K');
      const findQBtn = target => [...document.querySelectorAll('button')].find(
        b => b.offsetParent !== null && b.getBoundingClientRect().x < 380 && (b.innerText || '').trim().toUpperCase() === target
      );
      const qBtn = findQBtn(wantUpper) || (wantUpper === '8K' ? findQBtn('4K') : null);
      if (!qBtn || qBtn.getAttribute('aria-pressed') === 'true' || qBtn.dataset?.state === 'on') return null;
      qBtn.scrollIntoView({ block: 'nearest' });
      const r = qBtn.getBoundingClientRect();
      return r.width > 0 && r.height > 0 ? { x: r.x + r.width / 2, y: r.y + r.height / 2 } : null;
    }, { q: textureQuality, wantPbr: pbr, wantDelight: removeLighting });
    if (texQRect) {
      await ui.click(texQRect.x, texQRect.y);
    }
    await sleep(500);
  });

  return controller.submitOnce(page,async ()=>{
      const clickedTex = await page.evaluate(() => {
        const btn = [...document.querySelectorAll('button')].find(b => {
          if (b.offsetParent === null || b.disabled) return false;
          const r = b.getBoundingClientRect();
          const t = (b.innerText || '').replace(/\s+/g, ' ').trim();
          return r.x < 400 && r.y > window.innerHeight * 0.62 && !/cancel|取消/i.test(t) && /generate|texture|retexture|生成|上色|贴图|纹理/i.test(t);
        });
        if (!btn) return false;
        btn.click();
        return true;
      });
      if (!clickedTex) throw new Error('未能在 Texture 面板找到可点击的生成按钮。');
  });
}

export async function runRigging(controller, {filePath,modelId:activeId,skeletonPreset='VRM'} = {}) {
  if (!activeId || filePath) throw Error('Expected selected modelId');

  const page = await controller.getTripoPage({ navigateIfNeeded: false });
  await page.goto(`${TRIPO_BASE}/rigging/${activeId}`, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await sleep(3000);
  await controller.assertNotBlocked(page);

  // Explicitly select VRM skeleton preset per tripo-agent-workflow rule (Radix combobox needs real mouse click)!
  return controller.withUiShield(page, `配置 ${skeletonPreset} 自动绑骨`, async (ui) => {
    const presetInfo = await page.evaluate((wantPreset) => {
      const directBtn = [...document.querySelectorAll('button, [role="radio"], [role="option"]')].find(
        el => el.offsetParent !== null && el.getBoundingClientRect().x < 380 && (el.innerText || '').trim().toUpperCase() === wantPreset.toUpperCase()
      );
      if (directBtn) {
        const r = directBtn.getBoundingClientRect();
        return { kind: 'direct', x: r.x + r.width / 2, y: r.y + r.height / 2 };
      }
      const combos = [...document.querySelectorAll('[role="combobox"], button')].filter(
        el => el.offsetParent !== null && el.getBoundingClientRect().x < 380 && /preset|skeleton|humanoid|mixamo|vrm/i.test(el.innerText || '')
      );
      if (combos.some(c => (c.innerText || '').toUpperCase().includes(wantPreset.toUpperCase()))) {
        return { kind: 'already_selected' };
      }
      const combo = combos.find(c => c.getAttribute('role') === 'combobox') || combos[0];
      if (!combo) return { kind: 'missing' };
      const r = combo.getBoundingClientRect();
      return { kind: 'combo', x: r.x + r.width / 2, y: r.y + r.height / 2 };
    }, skeletonPreset);

    if (presetInfo.kind === 'direct') {
      await ui.click(presetInfo.x, presetInfo.y);
    } else if (presetInfo.kind === 'combo') {
      await ui.click(presetInfo.x, presetInfo.y);
      await sleep(500);
      const optRect = await page.evaluate((wantPreset) => {
        const want = String(wantPreset).trim().toUpperCase();
        const opts = [...document.querySelectorAll('[role="option"], [data-radix-collection-item]')].filter(el => {
          const r = el.getBoundingClientRect();
          const cs = window.getComputedStyle(el);
          if (r.width <= 0 || r.height <= 0 || cs.visibility === 'hidden' || cs.display === 'none' || cs.pointerEvents === 'none') return false;
          if (el.disabled || el.getAttribute('aria-disabled') === 'true' || el.hasAttribute('data-disabled')) return false;
          if (el.closest('[aria-disabled="true"], [data-disabled]')) return false;
          return !el.querySelector('[role="option"], [data-radix-collection-item]');
        });
        const opt = opts.find(o => (o.innerText || '').trim().split(/\s+/)[0].toUpperCase() === want)
          || opts.find(o => (o.innerText || '').toUpperCase().includes(want));
        if (!opt) return null;
        opt.scrollIntoView({ block: 'nearest' });
        const r = opt.getBoundingClientRect();
        return r.width > 0 && r.height > 0 ? { x: r.x + r.width / 2, y: r.y + r.height / 2 } : null;
      }, skeletonPreset);
      if (!optRect) {
        await ui.press('Escape');
        throw new Error(`未能在 Tripo Rig 面板找到骨骼预设 "${skeletonPreset}"，已按安全规范中止绑骨。`);
      }
      await ui.click(optRect.x, optRect.y);
      await sleep(250);
      const stillOpen = await page.evaluate(() =>
        [...document.querySelectorAll('[role="listbox"]')].some(el => {
          if (el.getAttribute('data-state') === 'closed') return false;
          const r = el.getBoundingClientRect();
          const cs = window.getComputedStyle(el);
          return r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none';
        })
      ).catch(() => false);
      if (stillOpen) await ui.press('Escape').catch(() => {});
    } else if (presetInfo.kind === 'missing') {
      throw new Error(`未能确认 Tripo Rig 面板中的骨骼预设 "${skeletonPreset}"，已按安全规范中止绑骨。`);
    }

    await sleep(500);
    return controller.submitOnce(page,async ()=>{
      const clickedRig = await page.evaluate(() => {
        const btn = [...document.querySelectorAll('button')].find(b => {
          const r = b.getBoundingClientRect();
          const t = (b.innerText || '').trim();
          return r.x < 360 && r.y > window.innerHeight * 0.65 && !b.disabled && /auto-rig|rig|generate|start/i.test(t);
        });
        if (!btn) return false;
        btn.click();
        return true;
      });
      if (!clickedRig) throw new Error('未能在 Rig 面板找到可点击的绑骨执行按钮。');
    });
  });
}
