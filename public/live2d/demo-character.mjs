// MorphoGem Procedural 2.5D Anime Mascot Demo Rig ("Lumi · 灵蝶看板娘")
// Pure Canvas2D procedural art generator — requires zero external PNG files so users can test
// 60fps mouse tracking, offline MediaPipe face tracking, lipsync, expressions, wireframe/exploded
// inspection, 2.5D normal lighting, cast shadows, and Animated WebP export immediately!

import { auditRigDocument } from './rig-evaluator.mjs';

const CW = 1024;
const CH = 1024;

function makeLayerCanvas(bbox, drawFn) {
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(2, Math.round(bbox.width));
  canvas.height = Math.max(2, Math.round(bbox.height));
  const ctx = canvas.getContext('2d');
  ctx.save();
  ctx.translate(-bbox.x, -bbox.y);
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  drawFn(ctx);
  ctx.restore();
  return canvas;
}

/** Generate a smooth canvas-aligned 2.5D hemisphere/cylinder normal map & specular mask for Lumi */
function createProceduralLightingMaps() {
  const normalCanvas = document.createElement('canvas');
  normalCanvas.width = 512;
  normalCanvas.height = 512;
  const nCtx = normalCanvas.getContext('2d');
  const nImg = nCtx.createImageData(512, 512);
  const nd = nImg.data;

  const specCanvas = document.createElement('canvas');
  specCanvas.width = 512;
  specCanvas.height = 512;
  const sCtx = specCanvas.getContext('2d');
  const sImg = sCtx.createImageData(512, 512);
  const sd = sImg.data;

  // Approximate 2.5D primitives in 512x512 space (half of 1024x1024)
  const headCx = 256, headCy = 205, headRx = 115, headRy = 122;
  const bodyCx = 256, bodyCy = 395, bodyRx = 135, bodyRy = 140;

  for (let y = 0; y < 512; y++) {
    for (let x = 0; x < 512; x++) {
      let nx = 0;
      let ny = 0;
      let nz = 1;
      let specR = 45;
      let rimB = 180;

      const hx = (x - headCx) / headRx;
      const hy = (y - headCy) / headRy;
      const hr2 = hx * hx + hy * hy;

      const bx = (x - bodyCx) / bodyRx;
      const by = (y - bodyCy) / bodyRy;
      const br2 = bx * bx + by * by;

      if (hr2 < 1.25) {
        const k = Math.min(0.95, hr2 / 1.25);
        nx = hx * 0.85;
        ny = -hy * 0.82;
        nz = Math.sqrt(Math.max(0.08, 1 - k * 0.88));
        // Hair halo specular band on upper head
        if (y < 195 && y > 118) {
          specR = 220;
        } else {
          specR = 75;
        }
        rimB = 220;
      } else if (br2 < 1.15) {
        nx = Math.max(-0.92, Math.min(0.92, bx * 0.88));
        ny = -Math.max(-0.5, Math.min(0.5, by * 0.35));
        nz = Math.sqrt(Math.max(0.12, 1 - nx * nx - ny * ny));
        specR = 110;
        rimB = 190;
      } else {
        // Gentle spherical backdrop fallback for flowing back hair
        const gx = (x - 256) / 220;
        const gy = (y - 260) / 240;
        nx = Math.max(-0.85, Math.min(0.85, gx * 0.65));
        ny = -Math.max(-0.7, Math.min(0.7, gy * 0.45));
        nz = Math.sqrt(Math.max(0.15, 1 - nx * nx - ny * ny));
        specR = 95;
        rimB = 175;
      }

      const invLen = 1 / Math.hypot(nx, ny, nz);
      nx *= invLen;
      ny *= invLen;
      nz *= invLen;

      const idx = (y * 512 + x) * 4;
      nd[idx] = Math.round((nx * 0.5 + 0.5) * 255);
      nd[idx + 1] = Math.round((ny * 0.5 + 0.5) * 255);
      nd[idx + 2] = Math.round((nz * 0.5 + 0.5) * 255);
      nd[idx + 3] = 255;

      sd[idx] = specR;
      sd[idx + 1] = 0;
      sd[idx + 2] = rimB;
      sd[idx + 3] = 255;
    }
  }

  nCtx.putImageData(nImg, 0, 0);
  sCtx.putImageData(sImg, 0, 0);
  return { normalMapImage: normalCanvas, specularMaskImage: specCanvas };
}

function drawEyeWhite(ctx, cx, cy, side) {
  ctx.save();
  ctx.beginPath();
  ctx.moveTo(cx - 52, cy + 8);
  ctx.bezierCurveTo(cx - 46, cy - 42, cx + 46, cy - 42, cx + 52, cy + 8);
  ctx.bezierCurveTo(cx + 42, cy + 40, cx - 42, cy + 40, cx - 52, cy + 8);
  ctx.closePath();

  const grad = ctx.createLinearGradient(cx, cy - 36, cx, cy + 36);
  grad.addColorStop(0, '#dfe7fb');
  grad.addColorStop(0.28, '#ffffff');
  grad.addColorStop(1, '#f8fafc');
  ctx.fillStyle = grad;
  ctx.fill();

  // Soft lower eyelid rim
  ctx.strokeStyle = 'rgba(92, 61, 86, 0.32)';
  ctx.lineWidth = 3;
  ctx.beginPath();
  ctx.moveTo(cx - 38, cy + 28);
  ctx.quadraticCurveTo(cx, cy + 37, cx + 38, cy + 28);
  ctx.stroke();
  ctx.restore();
  void side;
}

function drawIris(ctx, cx, cy) {
  ctx.save();
  // Outer iris aura
  const rX = 33;
  const rY = 39;
  ctx.beginPath();
  ctx.ellipse(cx, cy + 2, rX, rY, 0, 0, Math.PI * 2);
  const baseGrad = ctx.createLinearGradient(cx, cy - rY, cx, cy + rY);
  baseGrad.addColorStop(0, '#1e1b4b');
  baseGrad.addColorStop(0.32, '#2563eb');
  baseGrad.addColorStop(0.68, '#38bdf8');
  baseGrad.addColorStop(1, '#a5f3fc');
  ctx.fillStyle = baseGrad;
  ctx.fill();

  // Deep upper shadow arc inside iris
  ctx.save();
  ctx.clip();
  ctx.fillStyle = 'rgba(15, 23, 62, 0.45)';
  ctx.fillRect(cx - rX - 4, cy - rY - 4, (rX + 4) * 2, 26);

  // Lower luminous pink-cyan crescent
  const cresGrad = ctx.createRadialGradient(cx, cy + 22, 4, cx, cy + 22, 28);
  cresGrad.addColorStop(0, 'rgba(249, 168, 212, 0.92)');
  cresGrad.addColorStop(0.6, 'rgba(125, 211, 252, 0.55)');
  cresGrad.addColorStop(1, 'rgba(125, 211, 252, 0)');
  ctx.fillStyle = cresGrad;
  ctx.beginPath();
  ctx.ellipse(cx, cy + 20, 26, 17, 0, 0, Math.PI * 2);
  ctx.fill();

  // Dark gem pupil
  ctx.beginPath();
  ctx.ellipse(cx, cy + 3, 13, 17, 0, 0, Math.PI * 2);
  ctx.fillStyle = '#0f172a';
  ctx.fill();

  // Inner gem ring
  ctx.strokeStyle = 'rgba(224, 242, 254, 0.65)';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.ellipse(cx, cy + 3, 21, 26, 0, 0, Math.PI * 2);
  ctx.stroke();
  ctx.restore();

  // Crisp iris outline
  ctx.strokeStyle = '#1e1b4b';
  ctx.lineWidth = 3.2;
  ctx.beginPath();
  ctx.ellipse(cx, cy + 2, rX, rY, 0, 0, Math.PI * 2);
  ctx.stroke();

  // Primary anime sparkle highlights
  ctx.fillStyle = '#ffffff';
  ctx.beginPath();
  ctx.ellipse(cx - 14, cy - 14, 11, 9, -0.35, 0, Math.PI * 2);
  ctx.fill();

  ctx.beginPath();
  ctx.arc(cx + 15, cy + 14, 5.2, 0, Math.PI * 2);
  ctx.fill();

  // Tiny 4-point star glint
  ctx.fillStyle = 'rgba(255, 255, 255, 0.92)';
  ctx.beginPath();
  const sx = cx + 12, sy = cy - 12;
  ctx.moveTo(sx, sy - 7);
  ctx.quadraticCurveTo(sx + 1.5, sy - 1.5, sx + 7, sy);
  ctx.quadraticCurveTo(sx + 1.5, sy + 1.5, sx, sy + 7);
  ctx.quadraticCurveTo(sx - 1.5, sy + 1.5, sx - 7, sy);
  ctx.quadraticCurveTo(sx - 1.5, sy - 1.5, sx, sy - 7);
  ctx.fill();
  ctx.restore();
}

function drawEyelash(ctx, cx, cy, isLeft) {
  ctx.save();
  const dir = isLeft ? -1 : 1; // character's left eye is on viewer's right (or vice versa)
  // Upper dark bold anime lash
  ctx.beginPath();
  ctx.moveTo(cx - 56, cy + 4);
  ctx.bezierCurveTo(cx - 42, cy - 44, cx + 42, cy - 44, cx + 56, cy + 4);
  ctx.bezierCurveTo(cx + 38, cy - 26, cx - 38, cy - 26, cx - 56, cy + 4);
  ctx.closePath();
  ctx.fillStyle = '#251d42';
  ctx.fill();

  // Cute outer wing flick
  ctx.strokeStyle = '#251d42';
  ctx.lineWidth = 6;
  ctx.beginPath();
  ctx.moveTo(cx + dir * 48, cy - 6);
  ctx.quadraticCurveTo(cx + dir * 60, cy - 14, cx + dir * 65, cy - 22);
  ctx.stroke();

  // Double eyelid crease
  ctx.strokeStyle = 'rgba(92, 61, 86, 0.55)';
  ctx.lineWidth = 2.6;
  ctx.beginPath();
  ctx.moveTo(cx - 34, cy - 36);
  ctx.quadraticCurveTo(cx, cy - 48, cx + 34, cy - 36);
  ctx.stroke();
  ctx.restore();
}

function drawClosedEye(ctx, cx, cy, isLeft) {
  ctx.save();
  const dir = isLeft ? -1 : 1;
  ctx.strokeStyle = '#251d42';
  ctx.lineWidth = 7.5;
  ctx.beginPath();
  ctx.moveTo(cx - 48, cy + 10);
  ctx.quadraticCurveTo(cx, cy - 24, cx + 48, cy + 10);
  ctx.stroke();

  // Small happy lash flick
  ctx.lineWidth = 5;
  ctx.beginPath();
  ctx.moveTo(cx + dir * 44, cy + 6);
  ctx.lineTo(cx + dir * 56, cy - 4);
  ctx.stroke();
  ctx.restore();
}

function drawBrow(ctx, cx, cy, isLeft) {
  ctx.save();
  const dir = isLeft ? -1 : 1;
  ctx.strokeStyle = '#4c3f7a';
  ctx.lineWidth = 6.5;
  ctx.beginPath();
  ctx.moveTo(cx - dir * 36, cy + 4);
  ctx.quadraticCurveTo(cx, cy - 10, cx + dir * 40, cy + 2);
  ctx.stroke();
  ctx.restore();
}

/**
 * Generate the complete procedural Lumi demo rig bundle ready for WebGL2Live2DRenderer.loadRig().
 */
export function buildDemoCharacterBundle() {
  const layerDefs = [
    {
      id: 'hair_back',
      cubismId: 'PartHairBack',
      name: '后发 (Back Hair)',
      group: 'Hair',
      src: 'layers/hair_back.png',
      zIndex: 10,
      depth: -0.65,
      bbox: { x: 185, y: 120, width: 654, height: 740 },
      pivot: { x: 512, y: 245 },
      boneId: 'head',
      meshGrid: [12, 16],
      defaultVisible: true,
      bindings: [
        { param: 'ParamHairBack', property: 'swayBottom', inputRange: [-1, 1], outputRange: [-46, 46], easing: 'smooth' },
        { param: 'ParamHairBack', property: 'rotation', inputRange: [-1, 1], outputRange: [-4.5, 4.5], easing: 'smooth' },
        { param: 'ParamAngleX', property: 'tx', inputRange: [-30, 30], outputRange: [18, -18], easing: 'linear' },
      ],
      draw(ctx) {
        // Long voluminous twin-layered flowing silver-violet back hair
        const grad = ctx.createLinearGradient(512, 140, 512, 845);
        grad.addColorStop(0, '#c7d2fe');
        grad.addColorStop(0.35, '#818cf8');
        grad.addColorStop(0.75, '#6366f1');
        grad.addColorStop(1, '#c084fc');

        ctx.beginPath();
        ctx.moveTo(315, 220);
        ctx.bezierCurveTo(220, 340, 195, 580, 238, 795);
        ctx.quadraticCurveTo(290, 745, 326, 835);
        ctx.quadraticCurveTo(420, 770, 512, 838);
        ctx.quadraticCurveTo(604, 770, 698, 835);
        ctx.quadraticCurveTo(734, 745, 786, 795);
        ctx.bezierCurveTo(829, 580, 804, 340, 709, 220);
        ctx.bezierCurveTo(635, 130, 389, 130, 315, 220);
        ctx.closePath();
        ctx.fillStyle = grad;
        ctx.fill();

        // Deep indigo inner shadow behind neck/shoulders
        const inner = ctx.createRadialGradient(512, 540, 40, 512, 560, 250);
        inner.addColorStop(0, 'rgba(30, 27, 75, 0.56)');
        inner.addColorStop(1, 'rgba(30, 27, 75, 0)');
        ctx.fillStyle = inner;
        ctx.fill();

        // Soft glowing blue-pink tips
        const tipGrad = ctx.createLinearGradient(512, 680, 512, 840);
        tipGrad.addColorStop(0, 'rgba(56, 189, 248, 0)');
        tipGrad.addColorStop(1, 'rgba(165, 243, 252, 0.42)');
        ctx.fillStyle = tipGrad;
        ctx.fill();

        // Crisp anime ink outline
        ctx.strokeStyle = '#2e2554';
        ctx.lineWidth = 6.5;
        ctx.stroke();

        // Hair strand shading streaks
        ctx.strokeStyle = 'rgba(49, 46, 129, 0.28)';
        ctx.lineWidth = 5;
        for (const sx of [295, 365, 659, 729]) {
          ctx.beginPath();
          ctx.moveTo(sx, 400);
          ctx.quadraticCurveTo(sx + (sx < 512 ? -18 : 18), 610, sx + (sx < 512 ? -8 : 8), 770);
          ctx.stroke();
        }
      },
    },
    {
      id: 'body',
      cubismId: 'PartBody',
      name: '身体与服饰 (Body & Dress)',
      group: 'Body',
      src: 'layers/body.png',
      zIndex: 20,
      depth: -0.22,
      bbox: { x: 268, y: 472, width: 488, height: 508 },
      pivot: { x: 512, y: 760 },
      boneId: 'body',
      meshGrid: [12, 12],
      defaultVisible: true,
      bindings: [
        { param: 'ParamBreath', property: 'breatheExpand', inputRange: [0, 1], outputRange: [0, 0.045], easing: 'smooth' },
        { param: 'ParamBreath', property: 'ty', inputRange: [0, 1], outputRange: [0, -7], easing: 'smooth' },
      ],
      draw(ctx) {
        // Neck extended well up behind chin (y=486) so even steep +30deg head pitch never shows a gap
        const neckGrad = ctx.createLinearGradient(512, 486, 512, 645);
        neckGrad.addColorStop(0, '#f3c8bc');
        neckGrad.addColorStop(0.42, '#f8d8ce');
        neckGrad.addColorStop(1, '#fff1ea');
        ctx.beginPath();
        ctx.moveTo(466, 486);
        ctx.lineTo(558, 486);
        ctx.lineTo(568, 636);
        ctx.lineTo(456, 636);
        ctx.closePath();
        ctx.fillStyle = neckGrad;
        ctx.fill();
        ctx.strokeStyle = '#5c3d46';
        ctx.lineWidth = 5;
        ctx.stroke();

        // Shoulders & starry navy capelet dress
        const dressGrad = ctx.createLinearGradient(512, 610, 512, 970);
        dressGrad.addColorStop(0, '#1e293b');
        dressGrad.addColorStop(0.55, '#1e3a5f');
        dressGrad.addColorStop(1, '#172554');
        ctx.beginPath();
        ctx.moveTo(450, 616);
        ctx.bezierCurveTo(365, 628, 316, 682, 290, 968);
        ctx.lineTo(734, 968);
        ctx.bezierCurveTo(708, 682, 659, 628, 574, 616);
        ctx.quadraticCurveTo(512, 654, 450, 616);
        ctx.closePath();
        ctx.fillStyle = dressGrad;
        ctx.fill();
        ctx.strokeStyle = '#0f172a';
        ctx.lineWidth = 6.5;
        ctx.stroke();

        // Crisp white sailor collar
        ctx.beginPath();
        ctx.moveTo(448, 616);
        ctx.lineTo(356, 690);
        ctx.lineTo(476, 756);
        ctx.lineTo(512, 722);
        ctx.lineTo(548, 756);
        ctx.lineTo(668, 690);
        ctx.lineTo(576, 616);
        ctx.quadraticCurveTo(512, 672, 448, 616);
        ctx.closePath();
        const collarGrad = ctx.createLinearGradient(512, 618, 512, 756);
        collarGrad.addColorStop(0, '#ffffff');
        collarGrad.addColorStop(1, '#dbeafe');
        ctx.fillStyle = collarGrad;
        ctx.fill();
        ctx.strokeStyle = '#334155';
        ctx.lineWidth = 5;
        ctx.stroke();

        // Gold trim on collar
        ctx.strokeStyle = '#fbbf24';
        ctx.lineWidth = 4;
        ctx.beginPath();
        ctx.moveTo(374, 688);
        ctx.lineTo(474, 742);
        ctx.moveTo(650, 688);
        ctx.lineTo(550, 742);
        ctx.stroke();

        // Glowing cyan-violet chest ribbon
        const ribGrad = ctx.createLinearGradient(440, 700, 584, 830);
        ribGrad.addColorStop(0, '#38bdf8');
        ribGrad.addColorStop(0.5, '#818cf8');
        ribGrad.addColorStop(1, '#c084fc');
        ctx.fillStyle = ribGrad;
        ctx.strokeStyle = '#2e2554';
        ctx.lineWidth = 4.8;

        // Left & right ribbon tails
        ctx.beginPath();
        ctx.moveTo(504, 742);
        ctx.lineTo(462, 855);
        ctx.lineTo(494, 838);
        ctx.lineTo(510, 752);
        ctx.closePath();
        ctx.fill();
        ctx.stroke();

        ctx.beginPath();
        ctx.moveTo(520, 742);
        ctx.lineTo(562, 855);
        ctx.lineTo(530, 838);
        ctx.lineTo(514, 752);
        ctx.closePath();
        ctx.fill();
        ctx.stroke();

        // Left & right bow loops
        for (const s of [-1, 1]) {
          ctx.beginPath();
          ctx.moveTo(512, 728);
          ctx.bezierCurveTo(512 + s * 62, 692, 512 + s * 86, 764, 512 + s * 14, 752);
          ctx.closePath();
          ctx.fill();
          ctx.stroke();
        }

        // Center gem brooch
        ctx.beginPath();
        ctx.arc(512, 736, 15, 0, Math.PI * 2);
        const gemGrad = ctx.createRadialGradient(508, 731, 2, 512, 736, 15);
        gemGrad.addColorStop(0, '#fff7ed');
        gemGrad.addColorStop(0.5, '#38bdf8');
        gemGrad.addColorStop(1, '#1d4ed8');
        ctx.fillStyle = gemGrad;
        ctx.fill();
        ctx.strokeStyle = '#fbbf24';
        ctx.lineWidth = 4;
        ctx.stroke();
      },
    },
    {
      id: 'neck_shadow',
      cubismId: 'PartNeckShadow',
      name: '颈部投影 (Neck Shadow)',
      group: 'Body',
      src: 'layers/neck_shadow.png',
      zIndex: 25,
      depth: -0.14,
      bbox: { x: 454, y: 540, width: 116, height: 64 },
      pivot: { x: 512, y: 560 },
      boneId: 'body',
      meshGrid: [4, 4],
      defaultVisible: true,
      blendMode: 'multiply',
      bindings: [
        { param: 'ParamAngleX', property: 'tx', inputRange: [-30, 30], outputRange: [-12, 12], easing: 'linear' },
        { param: 'ParamAngleY', property: 'ty', inputRange: [-30, 30], outputRange: [10, -8], easing: 'linear' },
      ],
      draw(ctx) {
        const g = ctx.createLinearGradient(512, 545, 512, 600);
        g.addColorStop(0, 'rgba(180, 120, 130, 0.55)');
        g.addColorStop(1, 'rgba(180, 120, 130, 0)');
        ctx.fillStyle = g;
        ctx.beginPath();
        ctx.ellipse(512, 562, 48, 28, 0, 0, Math.PI * 2);
        ctx.fill();
      },
    },
    {
      id: 'ear_l',
      cubismId: 'PartEarL',
      name: '左耳 (Left Ear)',
      group: 'Head',
      src: 'layers/ear_l.png',
      zIndex: 30,
      depth: -0.22,
      bbox: { x: 278, y: 392, width: 66, height: 98 },
      pivot: { x: 334, y: 440 },
      boneId: 'head',
      meshGrid: [4, 6],
      defaultVisible: true,
      bindings: [],
      draw(ctx) {
        ctx.beginPath();
        ctx.ellipse(314, 438, 24, 38, -0.18, 0, Math.PI * 2);
        ctx.fillStyle = '#fde6dc';
        ctx.fill();
        ctx.strokeStyle = '#5c3d46';
        ctx.lineWidth = 4.8;
        ctx.stroke();

        // Inner ear contour
        ctx.strokeStyle = 'rgba(190, 122, 125, 0.5)';
        ctx.lineWidth = 3.5;
        ctx.beginPath();
        ctx.arc(316, 440, 12, 0.6, 3.8);
        ctx.stroke();

        // Cyan star stud earring
        ctx.fillStyle = '#38bdf8';
        ctx.beginPath();
        ctx.arc(310, 474, 7, 0, Math.PI * 2);
        ctx.fill();
        ctx.strokeStyle = '#fbbf24';
        ctx.lineWidth = 2.4;
        ctx.stroke();
      },
    },
    {
      id: 'ear_r',
      cubismId: 'PartEarR',
      name: '右耳 (Right Ear)',
      group: 'Head',
      src: 'layers/ear_r.png',
      zIndex: 31,
      depth: -0.22,
      bbox: { x: 680, y: 392, width: 66, height: 98 },
      pivot: { x: 690, y: 440 },
      boneId: 'head',
      meshGrid: [4, 6],
      defaultVisible: true,
      bindings: [],
      draw(ctx) {
        ctx.beginPath();
        ctx.ellipse(710, 438, 24, 38, 0.18, 0, Math.PI * 2);
        ctx.fillStyle = '#fde6dc';
        ctx.fill();
        ctx.strokeStyle = '#5c3d46';
        ctx.lineWidth = 4.8;
        ctx.stroke();

        ctx.strokeStyle = 'rgba(190, 122, 125, 0.5)';
        ctx.lineWidth = 3.5;
        ctx.beginPath();
        ctx.arc(708, 440, 12, -0.6, 2.5);
        ctx.stroke();

        ctx.fillStyle = '#38bdf8';
        ctx.beginPath();
        ctx.arc(714, 474, 7, 0, Math.PI * 2);
        ctx.fill();
        ctx.strokeStyle = '#fbbf24';
        ctx.lineWidth = 2.4;
        ctx.stroke();
      },
    },
    {
      id: 'face_base',
      cubismId: 'PartFace',
      name: '脸型底色 (Face Base)',
      group: 'Head',
      src: 'layers/face_base.png',
      zIndex: 40,
      depth: 0.02,
      bbox: { x: 314, y: 205, width: 396, height: 382 },
      pivot: { x: 512, y: 410 },
      boneId: 'head',
      meshGrid: [14, 14],
      defaultVisible: true,
      bindings: [],
      draw(ctx) {
        const traceFaceContour = () => {
          ctx.beginPath();
          ctx.moveTo(334, 375);
          ctx.bezierCurveTo(332, 242, 412, 214, 512, 214);
          ctx.bezierCurveTo(612, 214, 692, 242, 690, 375);
          ctx.bezierCurveTo(688, 474, 636, 540, 546, 568);
          ctx.quadraticCurveTo(512, 578, 478, 568);
          ctx.bezierCurveTo(388, 540, 336, 474, 334, 375);
          ctx.closePath();
        };

        traceFaceContour();
        const skin = ctx.createRadialGradient(512, 390, 28, 512, 405, 220);
        skin.addColorStop(0, '#fff7f2');
        skin.addColorStop(0.75, '#ffece2');
        skin.addColorStop(1, '#f8d6c9');
        ctx.fillStyle = skin;
        ctx.fill();

        // Soft cheek warmth clipped cleanly inside the face contour
        ctx.save();
        traceFaceContour();
        ctx.clip();
        for (const cx of [404, 620]) {
          const cg = ctx.createRadialGradient(cx, 456, 4, cx, 456, 44);
          cg.addColorStop(0, 'rgba(251, 146, 160, 0.25)');
          cg.addColorStop(1, 'rgba(251, 146, 160, 0)');
          ctx.fillStyle = cg;
          ctx.beginPath();
          ctx.ellipse(cx, 456, 44, 24, 0, 0, Math.PI * 2);
          ctx.fill();
        }
        ctx.restore();

        // Crisp face outline stroke (on the actual face contour, not the blush oval!)
        traceFaceContour();
        ctx.strokeStyle = '#5c3d46';
        ctx.lineWidth = 5.4;
        ctx.stroke();
      },
    },
    {
      id: 'blush',
      cubismId: 'PartCheekBlush',
      name: '害羞腮红 (Cheek Blush)',
      group: 'Face',
      src: 'layers/blush.png',
      zIndex: 45,
      depth: 0.16,
      bbox: { x: 356, y: 424, width: 312, height: 68 },
      pivot: { x: 512, y: 458 },
      boneId: 'head',
      meshGrid: [8, 4],
      defaultVisible: true,
      defaultOpacity: 0.25,
      bindings: [
        { param: 'ParamCheek', property: 'opacity', inputRange: [0, 1], outputRange: [0.15, 0.96], easing: 'smooth' },
      ],
      draw(ctx) {
        for (const cx of [406, 618]) {
          const g = ctx.createRadialGradient(cx, 458, 4, cx, 458, 48);
          g.addColorStop(0, 'rgba(244, 114, 152, 0.72)');
          g.addColorStop(1, 'rgba(244, 114, 152, 0)');
          ctx.fillStyle = g;
          ctx.beginPath();
          ctx.ellipse(cx, 458, 48, 25, 0, 0, Math.PI * 2);
          ctx.fill();

          // Cute anime blush diagonal ticks
          ctx.strokeStyle = 'rgba(225, 29, 72, 0.35)';
          ctx.lineWidth = 2.8;
          for (const dx of [-16, -2, 12]) {
            ctx.beginPath();
            ctx.moveTo(cx + dx, 466);
            ctx.lineTo(cx + dx + 8, 450);
            ctx.stroke();
          }
        }
      },
    },
    {
      id: 'eye_white_l',
      cubismId: 'PartEyeWhiteL',
      name: '左眼白遮罩 (Left Eye Sclera)',
      group: 'Eyes',
      src: 'layers/eye_white_l.png',
      zIndex: 50,
      depth: 0.24,
      bbox: { x: 366, y: 350, width: 120, height: 96 },
      pivot: { x: 426, y: 398 },
      boneId: 'head',
      meshGrid: [8, 8],
      defaultVisible: true,
      bindings: [
        { param: 'ParamEyeLOpen', property: 'squashY', inputRange: [0, 1], outputRange: [0.05, 1.0], easing: 'smooth' },
        { param: 'ParamEyeLOpen', property: 'opacity', inputRange: [0.05, 0.22], outputRange: [0, 1], easing: 'linear' },
      ],
      draw(ctx) {
        drawEyeWhite(ctx, 426, 398, 'L');
      },
    },
    {
      id: 'eye_white_r',
      cubismId: 'PartEyeWhiteR',
      name: '右眼白遮罩 (Right Eye Sclera)',
      group: 'Eyes',
      src: 'layers/eye_white_r.png',
      zIndex: 51,
      depth: 0.24,
      bbox: { x: 538, y: 350, width: 120, height: 96 },
      pivot: { x: 598, y: 398 },
      boneId: 'head',
      meshGrid: [8, 8],
      defaultVisible: true,
      bindings: [
        { param: 'ParamEyeROpen', property: 'squashY', inputRange: [0, 1], outputRange: [0.05, 1.0], easing: 'smooth' },
        { param: 'ParamEyeROpen', property: 'opacity', inputRange: [0.05, 0.22], outputRange: [0, 1], easing: 'linear' },
      ],
      draw(ctx) {
        drawEyeWhite(ctx, 598, 398, 'R');
      },
    },
    {
      id: 'iris_l',
      cubismId: 'PartIrisL',
      name: '左眼瞳孔 (Left Iris · Clipped)',
      group: 'Eyes',
      src: 'layers/iris_l.png',
      zIndex: 54,
      depth: 0.27,
      bbox: { x: 382, y: 352, width: 88, height: 94 },
      pivot: { x: 426, y: 398 },
      boneId: 'head',
      clipTo: 'eye_white_l',
      meshGrid: [6, 6],
      defaultVisible: true,
      bindings: [
        { param: 'ParamEyeBallX', property: 'tx', inputRange: [-1, 1], outputRange: [-16, 16], easing: 'linear' },
        { param: 'ParamEyeBallY', property: 'ty', inputRange: [-1, 1], outputRange: [12, -12], easing: 'linear' },
        { param: 'ParamEyeLOpen', property: 'scaleY', inputRange: [0, 1], outputRange: [0.65, 1.0], easing: 'smooth' },
        { param: 'ParamEyeLOpen', property: 'opacity', inputRange: [0.08, 0.24], outputRange: [0, 1], easing: 'linear' },
      ],
      draw(ctx) {
        drawIris(ctx, 426, 398);
      },
    },
    {
      id: 'iris_r',
      cubismId: 'PartIrisR',
      name: '右眼瞳孔 (Right Iris · Clipped)',
      group: 'Eyes',
      src: 'layers/iris_r.png',
      zIndex: 55,
      depth: 0.27,
      bbox: { x: 554, y: 352, width: 88, height: 94 },
      pivot: { x: 598, y: 398 },
      boneId: 'head',
      clipTo: 'eye_white_r',
      meshGrid: [6, 6],
      defaultVisible: true,
      bindings: [
        { param: 'ParamEyeBallX', property: 'tx', inputRange: [-1, 1], outputRange: [-16, 16], easing: 'linear' },
        { param: 'ParamEyeBallY', property: 'ty', inputRange: [-1, 1], outputRange: [12, -12], easing: 'linear' },
        { param: 'ParamEyeROpen', property: 'scaleY', inputRange: [0, 1], outputRange: [0.65, 1.0], easing: 'smooth' },
        { param: 'ParamEyeROpen', property: 'opacity', inputRange: [0.08, 0.24], outputRange: [0, 1], easing: 'linear' },
      ],
      draw(ctx) {
        drawIris(ctx, 598, 398);
      },
    },
    {
      id: 'eyelash_l',
      cubismId: 'PartEyelashL',
      name: '左上睫毛 (Left Eyelash)',
      group: 'Eyes',
      src: 'layers/eyelash_l.png',
      zIndex: 58,
      depth: 0.30,
      bbox: { x: 352, y: 338, width: 146, height: 84 },
      pivot: { x: 426, y: 398 },
      boneId: 'head',
      meshGrid: [8, 4],
      defaultVisible: true,
      bindings: [
        { param: 'ParamEyeLOpen', property: 'ty', inputRange: [0, 1], outputRange: [26, 0], easing: 'smooth' },
        { param: 'ParamEyeLOpen', property: 'scaleY', inputRange: [0, 1], outputRange: [0.35, 1.0], easing: 'smooth' },
        { param: 'ParamEyeLOpen', property: 'opacity', inputRange: [0.12, 0.32], outputRange: [0, 1], easing: 'linear' },
      ],
      draw(ctx) {
        drawEyelash(ctx, 426, 398, true);
      },
    },
    {
      id: 'eyelash_r',
      cubismId: 'PartEyelashR',
      name: '右上睫毛 (Right Eyelash)',
      group: 'Eyes',
      src: 'layers/eyelash_r.png',
      zIndex: 59,
      depth: 0.30,
      bbox: { x: 526, y: 338, width: 146, height: 84 },
      pivot: { x: 598, y: 398 },
      boneId: 'head',
      meshGrid: [8, 4],
      defaultVisible: true,
      bindings: [
        { param: 'ParamEyeROpen', property: 'ty', inputRange: [0, 1], outputRange: [26, 0], easing: 'smooth' },
        { param: 'ParamEyeROpen', property: 'scaleY', inputRange: [0, 1], outputRange: [0.35, 1.0], easing: 'smooth' },
        { param: 'ParamEyeROpen', property: 'opacity', inputRange: [0.12, 0.32], outputRange: [0, 1], easing: 'linear' },
      ],
      draw(ctx) {
        drawEyelash(ctx, 598, 398, false);
      },
    },
    {
      id: 'eye_closed_l',
      cubismId: 'PartEyeClosedL',
      name: '左闭眼弯弧 (Left Closed Eye)',
      group: 'Eyes',
      src: 'layers/eye_closed_l.png',
      zIndex: 60,
      depth: 0.31,
      bbox: { x: 360, y: 372, width: 132, height: 52 },
      pivot: { x: 426, y: 400 },
      boneId: 'head',
      meshGrid: [6, 4],
      defaultVisible: true,
      defaultOpacity: 0,
      bindings: [
        { param: 'ParamEyeLOpen', property: 'opacity', inputRange: [0.05, 0.30], outputRange: [1, 0], easing: 'smooth' },
      ],
      draw(ctx) {
        drawClosedEye(ctx, 426, 400, true);
      },
    },
    {
      id: 'eye_closed_r',
      cubismId: 'PartEyeClosedR',
      name: '右闭眼弯弧 (Right Closed Eye)',
      group: 'Eyes',
      src: 'layers/eye_closed_r.png',
      zIndex: 61,
      depth: 0.31,
      bbox: { x: 532, y: 372, width: 132, height: 52 },
      pivot: { x: 598, y: 400 },
      boneId: 'head',
      meshGrid: [6, 4],
      defaultVisible: true,
      defaultOpacity: 0,
      bindings: [
        { param: 'ParamEyeROpen', property: 'opacity', inputRange: [0.05, 0.30], outputRange: [1, 0], easing: 'smooth' },
      ],
      draw(ctx) {
        drawClosedEye(ctx, 598, 400, false);
      },
    },
    {
      id: 'nose',
      cubismId: 'PartNose',
      name: '鼻尖 (Nose)',
      group: 'Face',
      src: 'layers/nose.png',
      zIndex: 64,
      depth: 0.42,
      bbox: { x: 498, y: 432, width: 28, height: 28 },
      pivot: { x: 512, y: 446 },
      boneId: 'head',
      meshGrid: [2, 2],
      defaultVisible: true,
      bindings: [],
      draw(ctx) {
        ctx.fillStyle = 'rgba(180, 118, 120, 0.52)';
        ctx.beginPath();
        ctx.ellipse(512, 448, 4.5, 6.2, 0.15, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = 'rgba(255, 255, 255, 0.85)';
        ctx.beginPath();
        ctx.arc(510, 444, 2.2, 0, Math.PI * 2);
        ctx.fill();
      },
    },
    {
      id: 'mouth',
      cubismId: 'PartMouth',
      name: '嘴巴口型 (Mouth)',
      group: 'Mouth',
      src: 'layers/mouth.png',
      zIndex: 66,
      depth: 0.34,
      bbox: { x: 462, y: 472, width: 100, height: 74 },
      pivot: { x: 512, y: 500 },
      boneId: 'head',
      meshGrid: [10, 8],
      defaultVisible: true,
      bindings: [
        { param: 'ParamMouthOpenY', property: 'scaleY', inputRange: [0, 1], outputRange: [0.26, 1.25], easing: 'smooth' },
        { param: 'ParamMouthOpenY', property: 'ty', inputRange: [0, 1], outputRange: [-4, 10], easing: 'smooth' },
        { param: 'ParamMouthForm', property: 'arcBend', inputRange: [-1, 1], outputRange: [-14, 16], easing: 'smooth' },
        { param: 'ParamMouthForm', property: 'scaleX', inputRange: [-1, 1], outputRange: [0.84, 1.18], easing: 'smooth' },
        { param: 'ParamMouthVowelE', property: 'scaleX', inputRange: [0, 1], outputRange: [1.0, 1.28], easing: 'smooth' },
        { param: 'ParamMouthVowelO', property: 'scaleX', inputRange: [0, 1], outputRange: [1.0, 0.62], easing: 'smooth' },
        { param: 'ParamMouthVowelO', property: 'scaleY', inputRange: [0, 1], outputRange: [1.0, 1.18], easing: 'smooth' },
      ],
      draw(ctx) {
        // Open anime mouth shape (at neutral scaleY=0.26 it reads as a cute smiling mouth line!)
        ctx.beginPath();
        ctx.moveTo(476, 495);
        ctx.quadraticCurveTo(512, 487, 548, 495);
        ctx.bezierCurveTo(546, 534, 478, 534, 476, 495);
        ctx.closePath();

        const mouthGrad = ctx.createLinearGradient(512, 490, 512, 534);
        mouthGrad.addColorStop(0, '#881337');
        mouthGrad.addColorStop(0.55, '#be185d');
        mouthGrad.addColorStop(1, '#fb7185');
        ctx.fillStyle = mouthGrad;
        ctx.fill();

        // Cute tongue glow
        ctx.save();
        ctx.clip();
        ctx.fillStyle = '#fda4af';
        ctx.beginPath();
        ctx.ellipse(512, 528, 26, 15, 0, 0, Math.PI * 2);
        ctx.fill();
        // Upper white teeth edge
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(482, 488, 60, 8);
        ctx.restore();

        // Crisp lip line
        ctx.strokeStyle = '#6b2737';
        ctx.lineWidth = 4.4;
        ctx.beginPath();
        ctx.moveTo(474, 495);
        ctx.quadraticCurveTo(512, 489, 550, 495);
        ctx.stroke();
      },
    },
    {
      id: 'brow_l',
      cubismId: 'PartBrowL',
      name: '左眉 (Left Brow)',
      group: 'Brows',
      src: 'layers/brow_l.png',
      zIndex: 70,
      depth: 0.35,
      bbox: { x: 374, y: 314, width: 102, height: 42 },
      pivot: { x: 426, y: 336 },
      boneId: 'head',
      meshGrid: [6, 2],
      defaultVisible: true,
      bindings: [
        { param: 'ParamBrowLY', property: 'ty', inputRange: [-1, 1], outputRange: [15, -18], easing: 'smooth' },
        { param: 'ParamBrowLY', property: 'rotation', inputRange: [-1, 1], outputRange: [9, -8], easing: 'smooth' },
      ],
      draw(ctx) {
        drawBrow(ctx, 426, 336, true);
      },
    },
    {
      id: 'brow_r',
      cubismId: 'PartBrowR',
      name: '右眉 (Right Brow)',
      group: 'Brows',
      src: 'layers/brow_r.png',
      zIndex: 71,
      depth: 0.35,
      bbox: { x: 548, y: 314, width: 102, height: 42 },
      pivot: { x: 598, y: 336 },
      boneId: 'head',
      meshGrid: [6, 2],
      defaultVisible: true,
      bindings: [
        { param: 'ParamBrowRY', property: 'ty', inputRange: [-1, 1], outputRange: [15, -18], easing: 'smooth' },
        { param: 'ParamBrowRY', property: 'rotation', inputRange: [-1, 1], outputRange: [-9, 8], easing: 'smooth' },
      ],
      draw(ctx) {
        drawBrow(ctx, 598, 336, false);
      },
    },
    {
      id: 'hair_side_l',
      cubismId: 'PartHairSideL',
      name: '左鬓发 (Left Side Locks)',
      group: 'Hair',
      src: 'layers/hair_side_l.png',
      zIndex: 76,
      depth: 0.38,
      bbox: { x: 256, y: 206, width: 138, height: 468 },
      pivot: { x: 344, y: 245 },
      boneId: 'head',
      meshGrid: [8, 14],
      defaultVisible: true,
      bindings: [
        { param: 'ParamHairSide', property: 'swayBottom', inputRange: [-1, 1], outputRange: [-38, 38], easing: 'smooth' },
        { param: 'ParamHairSide', property: 'rotation', inputRange: [-1, 1], outputRange: [-6, 6], easing: 'smooth' },
      ],
      draw(ctx) {
        const g = ctx.createLinearGradient(320, 220, 320, 660);
        g.addColorStop(0, '#dbeafe');
        g.addColorStop(0.45, '#93c5fd');
        g.addColorStop(1, '#818cf8');
        ctx.beginPath();
        ctx.moveTo(368, 228);
        ctx.bezierCurveTo(300, 280, 266, 440, 294, 654);
        ctx.quadraticCurveTo(334, 588, 354, 622);
        ctx.bezierCurveTo(348, 490, 350, 380, 382, 268);
        ctx.closePath();
        ctx.fillStyle = g;
        ctx.fill();
        ctx.strokeStyle = '#2e2554';
        ctx.lineWidth = 5.5;
        ctx.stroke();
      },
    },
    {
      id: 'hair_side_r',
      cubismId: 'PartHairSideR',
      name: '右鬓发 (Right Side Locks)',
      group: 'Hair',
      src: 'layers/hair_side_r.png',
      zIndex: 77,
      depth: 0.38,
      bbox: { x: 630, y: 206, width: 138, height: 468 },
      pivot: { x: 680, y: 245 },
      boneId: 'head',
      meshGrid: [8, 14],
      defaultVisible: true,
      bindings: [
        { param: 'ParamHairSide', property: 'swayBottom', inputRange: [-1, 1], outputRange: [-38, 38], easing: 'smooth' },
        { param: 'ParamHairSide', property: 'rotation', inputRange: [-1, 1], outputRange: [-6, 6], easing: 'smooth' },
      ],
      draw(ctx) {
        const g = ctx.createLinearGradient(704, 220, 704, 660);
        g.addColorStop(0, '#dbeafe');
        g.addColorStop(0.45, '#93c5fd');
        g.addColorStop(1, '#818cf8');
        ctx.beginPath();
        ctx.moveTo(656, 228);
        ctx.bezierCurveTo(724, 280, 758, 440, 730, 654);
        ctx.quadraticCurveTo(690, 588, 670, 622);
        ctx.bezierCurveTo(676, 490, 674, 380, 642, 268);
        ctx.closePath();
        ctx.fillStyle = g;
        ctx.fill();
        ctx.strokeStyle = '#2e2554';
        ctx.lineWidth = 5.5;
        ctx.stroke();
      },
    },
    {
      id: 'hair_front',
      cubismId: 'PartHairFront',
      name: '前发刘海 (Front Bangs)',
      group: 'Hair',
      src: 'layers/hair_front.png',
      zIndex: 82,
      depth: 0.48,
      bbox: { x: 280, y: 112, width: 464, height: 300 },
      pivot: { x: 512, y: 155 },
      boneId: 'head',
      meshGrid: [14, 10],
      defaultVisible: true,
      bindings: [
        { param: 'ParamHairFront', property: 'swayBottom', inputRange: [-1, 1], outputRange: [-28, 28], easing: 'smooth' },
        { param: 'ParamHairFront', property: 'rotation', inputRange: [-1, 1], outputRange: [-3.5, 3.5], easing: 'smooth' },
      ],
      draw(ctx) {
        const g = ctx.createLinearGradient(512, 125, 512, 398);
        g.addColorStop(0, '#eff6ff');
        g.addColorStop(0.35, '#bfdbfe');
        g.addColorStop(0.75, '#818cf8');
        g.addColorStop(1, '#6366f1');

        ctx.beginPath();
        ctx.moveTo(298, 344);
        ctx.bezierCurveTo(300, 178, 396, 126, 512, 126);
        ctx.bezierCurveTo(628, 126, 724, 178, 726, 344);
        // Sculpted airy anime bangs
        ctx.quadraticCurveTo(690, 315, 668, 382);
        ctx.quadraticCurveTo(632, 310, 608, 372);
        ctx.quadraticCurveTo(576, 300, 548, 378);
        ctx.quadraticCurveTo(526, 326, 512, 392);
        ctx.quadraticCurveTo(498, 326, 476, 378);
        ctx.quadraticCurveTo(448, 300, 416, 372);
        ctx.quadraticCurveTo(392, 310, 356, 382);
        ctx.quadraticCurveTo(334, 315, 298, 344);
        ctx.closePath();
        ctx.fillStyle = g;
        ctx.fill();

        // Luminous anime angel-ring highlight across crown
        ctx.save();
        ctx.clip();
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.78)';
        ctx.lineWidth = 18;
        ctx.beginPath();
        ctx.arc(512, 370, 168, Math.PI * 1.18, Math.PI * 1.82);
        ctx.stroke();

        // Subtle dark crown parting crease
        ctx.strokeStyle = 'rgba(46, 37, 84, 0.32)';
        ctx.lineWidth = 4;
        ctx.beginPath();
        ctx.moveTo(512, 128);
        ctx.lineTo(512, 185);
        ctx.stroke();
        ctx.restore();

        // Cute ahoge (cowlick)
        ctx.beginPath();
        ctx.moveTo(506, 132);
        ctx.bezierCurveTo(486, 86, 558, 78, 578, 122);
        ctx.bezierCurveTo(548, 108, 526, 118, 520, 134);
        ctx.closePath();
        ctx.fillStyle = '#c7d2fe';
        ctx.fill();
        ctx.strokeStyle = '#2e2554';
        ctx.lineWidth = 5;
        ctx.stroke();

        // Main bangs outline
        ctx.beginPath();
        ctx.moveTo(298, 344);
        ctx.bezierCurveTo(300, 178, 396, 126, 512, 126);
        ctx.bezierCurveTo(628, 126, 724, 178, 726, 344);
        ctx.quadraticCurveTo(690, 315, 668, 382);
        ctx.quadraticCurveTo(632, 310, 608, 372);
        ctx.quadraticCurveTo(576, 300, 548, 378);
        ctx.quadraticCurveTo(526, 326, 512, 392);
        ctx.quadraticCurveTo(498, 326, 476, 378);
        ctx.quadraticCurveTo(448, 300, 416, 372);
        ctx.quadraticCurveTo(392, 310, 356, 382);
        ctx.quadraticCurveTo(334, 315, 298, 344);
        ctx.closePath();
        ctx.strokeStyle = '#2e2554';
        ctx.lineWidth = 6;
        ctx.stroke();
      },
    },
    {
      id: 'ribbon_accessory',
      cubismId: 'PartButterflyRibbon',
      name: '灵蝶发饰 (Butterfly Ribbon)',
      group: 'Accessory',
      src: 'layers/ribbon_accessory.png',
      zIndex: 90,
      depth: 0.55,
      bbox: { x: 560, y: 92, width: 176, height: 146 },
      pivot: { x: 642, y: 176 },
      boneId: 'head',
      meshGrid: [8, 8],
      defaultVisible: true,
      bindings: [
        { param: 'ParamAccessory', property: 'rotation', inputRange: [-1, 1], outputRange: [-14, 14], easing: 'smooth' },
        { param: 'ParamAccessory', property: 'ty', inputRange: [-1, 1], outputRange: [-10, 10], easing: 'smooth' },
        { param: 'ParamAccessoryShow', property: 'opacity', inputRange: [0, 1], outputRange: [0, 1], easing: 'linear' },
      ],
      draw(ctx) {
        ctx.save();
        ctx.translate(646, 168);
        ctx.rotate(0.28);

        // Translucent luminous cyan-violet butterfly wing ribbon
        const wingGrad = ctx.createLinearGradient(-72, -52, 72, 52);
        wingGrad.addColorStop(0, 'rgba(56, 189, 248, 0.92)');
        wingGrad.addColorStop(0.5, 'rgba(129, 140, 248, 0.92)');
        wingGrad.addColorStop(1, 'rgba(232, 121, 249, 0.92)');

        for (const s of [-1, 1]) {
          // Upper butterfly wing
          ctx.beginPath();
          ctx.moveTo(0, 0);
          ctx.bezierCurveTo(s * 24, -64, s * 86, -48, s * 66, 2);
          ctx.bezierCurveTo(s * 46, 18, s * 16, 14, 0, 0);
          ctx.closePath();
          ctx.fillStyle = wingGrad;
          ctx.fill();
          ctx.strokeStyle = '#312e81';
          ctx.lineWidth = 4.5;
          ctx.stroke();

          // Lower wing lobe
          ctx.beginPath();
          ctx.moveTo(0, 4);
          ctx.bezierCurveTo(s * 54, 8, s * 56, 52, s * 14, 42);
          ctx.bezierCurveTo(s * 6, 36, s * 4, 18, 0, 4);
          ctx.closePath();
          ctx.fillStyle = 'rgba(165, 243, 252, 0.85)';
          ctx.fill();
          ctx.stroke();

          // Inner glowing star vein
          ctx.fillStyle = 'rgba(255, 255, 255, 0.85)';
          ctx.beginPath();
          ctx.arc(s * 38, -16, 6, 0, Math.PI * 2);
          ctx.fill();
        }

        // Golden crystal center knot
        ctx.beginPath();
        ctx.arc(0, 2, 11, 0, Math.PI * 2);
        ctx.fillStyle = '#fde68a';
        ctx.fill();
        ctx.strokeStyle = '#b45309';
        ctx.lineWidth = 3.5;
        ctx.stroke();
        ctx.restore();
      },
    },
  ];

  const layerImages = new Map();
  const layers = layerDefs.map(def => {
    const { draw, ...meta } = def;
    layerImages.set(meta.id, makeLayerCanvas(meta.bbox, draw));
    return meta;
  });

  const rig = {
    version: '1.0',
    characterId: 'demo_lumi_morphogem',
    name: 'Lumi · 灵蝶看板娘',
    subtitle: 'Built-in Procedural 2.5D Live2D Demo Rig',
    canvas: { width: CW, height: CH },
    parameterGroups: ['Head', 'Eyes', 'Brows', 'Mouth', 'Body', 'Physics', 'Extras'],
    bones: [
      {
        id: 'root',
        name: 'Root',
        parentId: null,
        pivot: { x: 512, y: 920 },
        bindings: [],
      },
      {
        id: 'body',
        name: 'Body',
        parentId: 'root',
        pivot: { x: 512, y: 840 },
        bindings: [
          { param: 'ParamBodyAngleX', property: 'rotation', inputRange: [-10, 10], outputRange: [-4.5, 4.5], easing: 'smooth' },
          { param: 'ParamBodyAngleX', property: 'tx', inputRange: [-10, 10], outputRange: [-18, 18], easing: 'smooth' },
          { param: 'ParamAngleX', property: 'perspectiveX', inputRange: [-30, 30], outputRange: [-0.28, 0.28], easing: 'linear' },
        ],
      },
      {
        id: 'head',
        name: 'Head',
        parentId: 'body',
        pivot: { x: 512, y: 558 },
        bindings: [
          { param: 'ParamAngleX', property: 'perspectiveX', inputRange: [-30, 30], outputRange: [-1.0, 1.0], easing: 'linear' },
          { param: 'ParamAngleY', property: 'perspectiveY', inputRange: [-30, 30], outputRange: [-0.85, 0.85], easing: 'linear' },
          { param: 'ParamAngleZ', property: 'rotation', inputRange: [-30, 30], outputRange: [-16, 16], easing: 'linear' },
          { param: 'ParamAngleX', property: 'tx', inputRange: [-30, 30], outputRange: [-22, 22], easing: 'linear' },
          { param: 'ParamAngleY', property: 'ty', inputRange: [-30, 30], outputRange: [16, -16], easing: 'linear' },
        ],
      },
    ],
    layers,
    castShadows: [
      {
        id: 'bangs_on_face',
        cast: ['hair_front'],
        on: ['face_base'],
        after: 'blush',
        dx: 2,
        dy: 16,
        yaw: 0.45,
        pitch: 0.5,
        color: [0.80, 0.72, 0.84],
        opacity: 0.45,
      },
    ],
    parameters: [
      { id: 'ParamAngleX', name: '头部左右 (Angle X)', group: 'Head', min: -30, max: 30, default: 0, step: 0.5 },
      { id: 'ParamAngleY', name: '头部上下 (Angle Y)', group: 'Head', min: -30, max: 30, default: 0, step: 0.5 },
      { id: 'ParamAngleZ', name: '头部歪斜 (Angle Z)', group: 'Head', min: -30, max: 30, default: 0, step: 0.5 },
      { id: 'ParamEyeLOpen', name: '左眼开合 (Eye L)', group: 'Eyes', min: 0, max: 1, default: 1, step: 0.01 },
      { id: 'ParamEyeROpen', name: '右眼开合 (Eye R)', group: 'Eyes', min: 0, max: 1, default: 1, step: 0.01 },
      { id: 'ParamEyeBallX', name: '眼球左右 (Gaze X)', group: 'Eyes', min: -1, max: 1, default: 0, step: 0.02 },
      { id: 'ParamEyeBallY', name: '眼球上下 (Gaze Y)', group: 'Eyes', min: -1, max: 1, default: 0, step: 0.02 },
      { id: 'ParamBrowLY', name: '左眉高低 (Brow L)', group: 'Brows', min: -1, max: 1, default: 0, step: 0.02 },
      { id: 'ParamBrowRY', name: '右眉高低 (Brow R)', group: 'Brows', min: -1, max: 1, default: 0, step: 0.02 },
      { id: 'ParamMouthOpenY', name: '张嘴幅度 (Mouth Open)', group: 'Mouth', min: 0, max: 1, default: 0, step: 0.01 },
      { id: 'ParamMouthForm', name: '嘴角微笑 (Mouth Form)', group: 'Mouth', min: -1, max: 1, default: 0.25, step: 0.02 },
      { id: 'ParamMouthVowelE', name: '元音 E/I 展唇', group: 'Mouth', min: 0, max: 1, default: 0, step: 0.02 },
      { id: 'ParamMouthVowelO', name: '元音 O/U 圆唇', group: 'Mouth', min: 0, max: 1, default: 0, step: 0.02 },
      { id: 'ParamBodyAngleX', name: '身体摇摆 (Body X)', group: 'Body', min: -10, max: 10, default: 0, step: 0.2 },
      { id: 'ParamBreath', name: '呼吸起伏 (Breath)', group: 'Body', min: 0, max: 1, default: 0.3, step: 0.01 },
      { id: 'ParamHairFront', name: '前发物理 (Hair Front)', group: 'Physics', min: -1, max: 1, default: 0, step: 0.02 },
      { id: 'ParamHairSide', name: '鬓发物理 (Hair Side)', group: 'Physics', min: -1, max: 1, default: 0, step: 0.02 },
      { id: 'ParamHairBack', name: '后发物理 (Hair Back)', group: 'Physics', min: -1, max: 1, default: 0, step: 0.02 },
      { id: 'ParamAccessory', name: '发饰物理 (Ribbon)', group: 'Physics', min: -1, max: 1, default: 0, step: 0.02 },
      { id: 'ParamCheek', name: '腮红浓度 (Blush)', group: 'Extras', min: 0, max: 1, default: 0.2, step: 0.02 },
      { id: 'ParamAccessoryShow', name: '头饰显隐 (Ribbon Vis)', group: 'Extras', min: 0, max: 1, default: 1, step: 1 },
    ],
    physics: [
      {
        id: 'hair_front_spring',
        name: '前发惯性弹簧',
        inputParams: [
          { param: 'ParamAngleX', weight: -0.028 },
          { param: 'ParamAngleZ', weight: -0.022 },
        ],
        outputParam: 'ParamHairFront',
        stiffness: 42,
        damping: 5.5,
        scale: 1.0,
        min: -1,
        max: 1,
      },
      {
        id: 'hair_side_spring',
        name: '鬓发惯性弹簧',
        inputParams: [
          { param: 'ParamAngleX', weight: -0.032 },
          { param: 'ParamAngleZ', weight: -0.030 },
          { param: 'ParamBodyAngleX', weight: -0.04 },
        ],
        outputParam: 'ParamHairSide',
        stiffness: 30,
        damping: 4.2,
        scale: 1.0,
        min: -1,
        max: 1,
      },
      {
        id: 'hair_back_spring',
        name: '长后发惯性弹簧',
        inputParams: [
          { param: 'ParamAngleX', weight: -0.035 },
          { param: 'ParamAngleZ', weight: -0.025 },
          { param: 'ParamBodyAngleX', weight: -0.06 },
        ],
        outputParam: 'ParamHairBack',
        stiffness: 20,
        damping: 3.1,
        scale: 1.0,
        min: -1,
        max: 1,
      },
      {
        id: 'ribbon_spring',
        name: '灵蝶发饰弹跳',
        inputParams: [
          { param: 'ParamAngleY', weight: 0.026 },
          { param: 'ParamAngleZ', weight: -0.035 },
          { param: 'ParamBreath', weight: 0.35 },
        ],
        outputParam: 'ParamAccessory',
        stiffness: 52,
        damping: 4.0,
        scale: 1.0,
        min: -1,
        max: 1,
      },
    ],
    expressions: [
      {
        id: 'neutral',
        name: '默认元气',
        hotkey: '1',
        params: { ParamMouthForm: 0.3, ParamCheek: 0.2, ParamBrowLY: 0.05, ParamBrowRY: 0.05 },
      },
      {
        id: 'happy',
        name: '开心眯眼',
        hotkey: '2',
        params: {
          ParamEyeLOpen: 0,
          ParamEyeROpen: 0,
          ParamMouthForm: 0.95,
          ParamMouthOpenY: 0.35,
          ParamCheek: 0.85,
          ParamBrowLY: 0.45,
          ParamBrowRY: 0.45,
        },
      },
      {
        id: 'wink',
        name: '元气眨眼',
        hotkey: '3',
        params: {
          ParamEyeLOpen: 0,
          ParamEyeROpen: 1,
          ParamMouthForm: 0.8,
          ParamMouthOpenY: 0.22,
          ParamCheek: 0.65,
          ParamBrowLY: 0.2,
          ParamBrowRY: 0.4,
        },
      },
      {
        id: 'shy',
        name: '害羞微醺',
        hotkey: '4',
        params: {
          ParamEyeLOpen: 0.78,
          ParamEyeROpen: 0.78,
          ParamMouthForm: -0.25,
          ParamMouthOpenY: 0.14,
          ParamCheek: 1.0,
          ParamBrowLY: -0.45,
          ParamBrowRY: -0.45,
        },
      },
    ],
    motions: [
      {
        id: 'idle_gentle',
        name: '柔和待机',
        duration: 4.2,
        loop: true,
        category: 'idle',
        keyframes: [
          { time: 0.0, params: { ParamAngleX: -4, ParamAngleY: 2, ParamAngleZ: -2, ParamBodyAngleX: -1.5 } },
          { time: 1.4, params: { ParamAngleX: 5, ParamAngleY: -2, ParamAngleZ: 3, ParamBodyAngleX: 2.0 }, easing: 'easeInOut' },
          { time: 2.8, params: { ParamAngleX: 2, ParamAngleY: 4, ParamAngleZ: 1, ParamBodyAngleX: 0.5 }, easing: 'easeInOut' },
          { time: 4.2, params: { ParamAngleX: -4, ParamAngleY: 2, ParamAngleZ: -2, ParamBodyAngleX: -1.5 }, easing: 'easeInOut' },
        ],
      },
      {
        id: 'cheer_nod',
        name: '元气点头',
        duration: 2.4,
        loop: true,
        category: 'reaction',
        keyframes: [
          { time: 0.0, params: { ParamAngleX: 0, ParamAngleY: 4, ParamAngleZ: -6, ParamBodyAngleX: -3, ParamMouthForm: 0.85, ParamMouthOpenY: 0.45 } },
          { time: 0.6, params: { ParamAngleX: 12, ParamAngleY: -10, ParamAngleZ: 7, ParamBodyAngleX: 4, ParamMouthForm: 0.95, ParamMouthOpenY: 0.65 }, easing: 'easeInOut' },
          { time: 1.2, params: { ParamAngleX: -12, ParamAngleY: 8, ParamAngleZ: -8, ParamBodyAngleX: -4, ParamMouthForm: 0.85, ParamMouthOpenY: 0.35 }, easing: 'easeInOut' },
          { time: 1.8, params: { ParamAngleX: 6, ParamAngleY: -8, ParamAngleZ: 5, ParamBodyAngleX: 2.5, ParamMouthForm: 0.9, ParamMouthOpenY: 0.55 }, easing: 'easeInOut' },
          { time: 2.4, params: { ParamAngleX: 0, ParamAngleY: 4, ParamAngleZ: -6, ParamBodyAngleX: -3, ParamMouthForm: 0.85, ParamMouthOpenY: 0.45 }, easing: 'easeInOut' },
        ],
      },
    ],
    variantToggle: {
      label: '头顶灵蝶发饰',
      param: 'ParamAccessoryShow',
      options: [
        { id: 'show', label: '佩戴灵蝶', value: 1 },
        { id: 'hide', label: '隐藏发饰', value: 0 },
      ],
    },
    lighting: {
      normalMap: 'procedural://normalMap',
      specularMask: 'procedural://specularMask',
    },
  };

  const { normalMapImage, specularMaskImage } = createProceduralLightingMaps();
  const audit = auditRigDocument(rig);

  return {
    rig,
    layerImages,
    normalMapImage,
    specularMaskImage,
    audit,
    isDemo: true,
    sourceLabel: 'Built-in Demo (Lumi)',
  };
}
