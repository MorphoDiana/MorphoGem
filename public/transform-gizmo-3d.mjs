// Unity Scene-Style World-Space 3D Transform Gizmo for Three.js (MIT, zero extra deps)
// Supports World-Space Translate (W: X/Y/Z axes + XY/XZ/YZ planes), Rotate (E: X/Y/Z rings + screen ring),
// and Scale (R: X/Y/Z axis cubes + center uniform cube) in both Perspective and Orthographic cameras.
import * as THREE from 'three';

const COL_X = 0xef4444; // World X (Red)
const COL_Y = 0x22c55e; // World Y / Height (Green)
const COL_Z = 0x3b82f6; // World Z / Depth (Blue)
const COL_CENTER = 0xf8fafc; // Uniform / Screen ring (White)
const COL_HOVER = 0xfacc15; // Hover / Active highlight (Yellow)

const AXIS_VEC = {
  x: new THREE.Vector3(1, 0, 0),
  y: new THREE.Vector3(0, 1, 0),
  z: new THREE.Vector3(0, 0, 1),
};

function makeMat(color, opacity = 1, side = THREE.FrontSide) {
  return new THREE.MeshBasicMaterial({
    color,
    transparent: opacity < 1,
    opacity,
    depthTest: false,
    depthWrite: false,
    side,
    toneMapped: false,
  });
}

function makeLineMat(color, opacity = 1) {
  return new THREE.LineBasicMaterial({
    color,
    transparent: opacity < 1,
    opacity,
    depthTest: false,
    depthWrite: false,
    toneMapped: false,
  });
}

function tagHandle(obj, handleId, baseColor, baseOpacity = 1) {
  obj.userData.gizmoHandle = handleId;
  obj.userData.baseColor = baseColor;
  obj.userData.baseOpacity = baseOpacity;
  obj.renderOrder = 999;
  obj.traverse(ch => {
    ch.userData.gizmoHandle = handleId;
    ch.userData.baseColor = baseColor;
    ch.userData.baseOpacity = baseOpacity;
    ch.renderOrder = 999;
  });
  return obj;
}

function buildTranslateGroup() {
  const g = new THREE.Group();
  const len = 1.0;
  const shaftR = 0.022;
  const pickR = 0.085;
  const coneR = 0.075;
  const coneH = 0.22;

  const addAxis = (axisKey, color, quat) => {
    const sub = new THREE.Group();
    sub.quaternion.copy(quat);

    const shaft = new THREE.Mesh(
      new THREE.CylinderGeometry(shaftR, shaftR, len - coneH, 12),
      makeMat(color)
    );
    shaft.position.y = (len - coneH) * 0.5;
    sub.add(shaft);

    const cone = new THREE.Mesh(
      new THREE.ConeGeometry(coneR, coneH, 16),
      makeMat(color)
    );
    cone.position.y = len - coneH * 0.5;
    sub.add(cone);

    // Invisible generous hit cylinder for effortless grabbing
    const hit = new THREE.Mesh(
      new THREE.CylinderGeometry(pickR, pickR, len + 0.08, 8),
      makeMat(color, 0)
    );
    hit.position.y = len * 0.5;
    hit.userData.isHitProxy = true;
    sub.add(hit);

    tagHandle(sub, `translate:${axisKey}`, color, 1);
    g.add(sub);
  };

  addAxis('x', COL_X, new THREE.Quaternion().setFromUnitVectors(AXIS_VEC.y, AXIS_VEC.x));
  addAxis('y', COL_Y, new THREE.Quaternion());
  addAxis('z', COL_Z, new THREE.Quaternion().setFromUnitVectors(AXIS_VEC.y, AXIS_VEC.z));

  // Unity-style translucent world plane drag squares
  const planeSize = 0.27;
  const planeOff = 0.27;
  const addPlane = (handleId, color, pos, rot) => {
    const sub = new THREE.Group();
    const fill = new THREE.Mesh(
      new THREE.PlaneGeometry(planeSize, planeSize),
      makeMat(color, 0.26, THREE.DoubleSide)
    );
    const borderGeo = new THREE.EdgesGeometry(new THREE.PlaneGeometry(planeSize, planeSize));
    const border = new THREE.LineSegments(borderGeo, makeLineMat(color, 0.92));
    sub.add(fill, border);
    sub.position.set(pos[0], pos[1], pos[2]);
    sub.rotation.set(rot[0], rot[1], rot[2]);
    tagHandle(sub, handleId, color, 0.26);
    border.userData.baseOpacity = 0.92;
    g.add(sub);
  };

  addPlane('translate:xy', COL_Z, [planeOff, planeOff, 0], [0, 0, 0]);
  addPlane('translate:xz', COL_Y, [planeOff, 0, planeOff], [-Math.PI / 2, 0, 0]);
  addPlane('translate:yz', COL_X, [0, planeOff, planeOff], [0, Math.PI / 2, 0]);

  // Center dot
  const center = new THREE.Mesh(new THREE.SphereGeometry(0.055, 14, 12), makeMat(COL_CENTER, 0.9));
  center.renderOrder = 1000;
  g.add(center);

  return g;
}

function buildRotateGroup() {
  const g = new THREE.Group();
  const radius = 0.95;
  const tubeR = 0.022;
  const pickTubeR = 0.09;

  const addRing = (axisKey, color, rot) => {
    const sub = new THREE.Group();
    sub.rotation.set(rot[0], rot[1], rot[2]);
    const vis = new THREE.Mesh(
      new THREE.TorusGeometry(radius, tubeR, 10, 64),
      makeMat(color, 0.92)
    );
    const hit = new THREE.Mesh(
      new THREE.TorusGeometry(radius, pickTubeR, 8, 36),
      makeMat(color, 0)
    );
    hit.userData.isHitProxy = true;
    sub.add(vis, hit);
    tagHandle(sub, `rotate:${axisKey}`, color, 0.92);
    g.add(sub);
  };

  // Torus lies in XY plane (normal = Z) by default
  addRing('z', COL_Z, [0, 0, 0]);
  addRing('x', COL_X, [0, Math.PI / 2, 0]);
  addRing('y', COL_Y, [Math.PI / 2, 0, 0]);

  return g;
}

function buildScaleGroup() {
  const g = new THREE.Group();
  const len = 0.92;
  const shaftR = 0.02;
  const pickR = 0.085;
  const cubeS = 0.145;

  const addAxis = (axisKey, color, quat) => {
    const sub = new THREE.Group();
    sub.quaternion.copy(quat);

    const shaft = new THREE.Mesh(
      new THREE.CylinderGeometry(shaftR, shaftR, len - cubeS * 0.5, 12),
      makeMat(color)
    );
    shaft.position.y = (len - cubeS * 0.5) * 0.5;
    sub.add(shaft);

    const tip = new THREE.Mesh(
      new THREE.BoxGeometry(cubeS, cubeS, cubeS),
      makeMat(color)
    );
    tip.position.y = len;
    sub.add(tip);

    const hit = new THREE.Mesh(
      new THREE.CylinderGeometry(pickR, pickR, len + cubeS * 0.6, 8),
      makeMat(color, 0)
    );
    hit.position.y = (len + cubeS * 0.3) * 0.5;
    hit.userData.isHitProxy = true;
    sub.add(hit);

    tagHandle(sub, `scale:${axisKey}`, color, 1);
    g.add(sub);
  };

  addAxis('x', COL_X, new THREE.Quaternion().setFromUnitVectors(AXIS_VEC.y, AXIS_VEC.x));
  addAxis('y', COL_Y, new THREE.Quaternion());
  addAxis('z', COL_Z, new THREE.Quaternion().setFromUnitVectors(AXIS_VEC.y, AXIS_VEC.z));

  // Center white cube for uniform scaling (Unity Scene style!)
  const centerSub = new THREE.Group();
  const centerCube = new THREE.Mesh(
    new THREE.BoxGeometry(0.19, 0.19, 0.19),
    makeMat(COL_CENTER, 0.92)
  );
  const centerHit = new THREE.Mesh(
    new THREE.BoxGeometry(0.28, 0.28, 0.28),
    makeMat(COL_CENTER, 0)
  );
  centerHit.userData.isHitProxy = true;
  centerSub.add(centerCube, centerHit);
  tagHandle(centerSub, 'scale:xyz', COL_CENTER, 0.92);
  g.add(centerSub);

  return g;
}

/**
 * Normalizes a placement's scale field (legacy scalar number or [sx, sy, sz] vec3)
 * into a safe positive 3-tuple in Blender Z-up space.
 */
export function normalizePlacementScale(scale) {
  const clampS = v => (Number.isFinite(v) ? Math.max(0.02, Math.min(20, v)) : 1);
  if (Array.isArray(scale) && scale.length >= 3) {
    return [clampS(Number(scale[0])), clampS(Number(scale[1])), clampS(Number(scale[2]))];
  }
  const s = clampS(Number(scale));
  return [s, s, s];
}

/**
 * Pure math helper: computes a ray-axis closest parameter t along line (origin + t * axisDir).
 * Exported for deterministic unit testing without WebGL.
 */
export function projectRayOntoAxis(rayOrigin, rayDir, axisOrigin, axisDir) {
  const w0 = rayOrigin.clone().sub(axisOrigin);
  const a = rayDir.dot(rayDir);
  const b = rayDir.dot(axisDir);
  const c = axisDir.dot(axisDir);
  const d = rayDir.dot(w0);
  const e = axisDir.dot(w0);
  const denom = a * c - b * b;
  if (Math.abs(denom) < 1e-7) return null;
  return (a * e - b * d) / denom;
}

/**
 * Converts a Three.js Y-up world translation delta (dx, dy, dz) to Blender Z-up delta (bx, by, bz).
 * Since v_three = (bx, bz, -by), inverse is (tx, -tz, ty).
 */
export function threeDeltaToBlenderDelta(dx, dy, dz) {
  return [dx, -dz, dy];
}

/**
 * Converts a Blender Z-up position [bx, by, bz] to Three.js Y-up position Vector3(bx, bz, -by).
 */
export function blenderPosToThreeVec(pos = [0, 0, 0]) {
  return new THREE.Vector3(pos[0] || 0, pos[2] || 0, -(pos[1] || 0));
}

/**
 * Applies a world-space incremental rotation (angleRad around Three.js world axis)
 * to a Blender XYZ Euler rotation [rxDeg, ryDeg, rzDeg], returning updated Blender degrees.
 */
export function applyWorldAxisRotationToBlenderEuler(blenderRotDeg, threeAxisVec, angleRad) {
  // B_TO_T maps Blender (x, y, z) -> Three (x, z, -y)
  const B_TO_T = new THREE.Matrix4().set(
    1, 0, 0, 0,
    0, 0, 1, 0,
    0, -1, 0, 0,
    0, 0, 0, 1
  );
  const T_TO_B = B_TO_T.clone().invert();
  const [rx, ry, rz] = blenderRotDeg || [0, 0, 0];
  const mRotB = new THREE.Matrix4().makeRotationFromEuler(
    new THREE.Euler(
      THREE.MathUtils.degToRad(rx),
      THREE.MathUtils.degToRad(ry),
      THREE.MathUtils.degToRad(rz),
      'XYZ'
    )
  );
  const mRotThree = B_TO_T.clone().multiply(mRotB).multiply(T_TO_B);
  const mDeltaThree = new THREE.Matrix4().makeRotationAxis(threeAxisVec.clone().normalize(), angleRad);
  const mNextThree = mDeltaThree.multiply(mRotThree);
  const mNextB = T_TO_B.clone().multiply(mNextThree).multiply(B_TO_T);
  const eNext = new THREE.Euler().setFromRotationMatrix(mNextB, 'XYZ');
  const normDeg = rad => {
    let d = THREE.MathUtils.radToDeg(rad);
    while (d > 180) d -= 360;
    while (d < -180) d += 360;
    return Number(d.toFixed(2));
  };
  return [normDeg(eNext.x), normDeg(eNext.y), normDeg(eNext.z)];
}

/**
 * Applies a Three.js scale multiplier on a given handle ('x' | 'y' | 'z' | 'xyz')
 * to a Blender Z-up scale [sx, sy, sz] (where Three X=Blender X, Three Y=Blender Z, Three Z=Blender Y).
 */
export function applyScaleHandleFactor(startScaleVec3, axisKey, factor, uniformLock = false) {
  const clampS = v => Number(Math.max(0.02, Math.min(20, v)).toFixed(4));
  const [bx, by, bz] = normalizePlacementScale(startScaleVec3);
  const f = Math.max(0.05, Math.min(20, factor));
  if (uniformLock || axisKey === 'xyz') {
    return [clampS(bx * f), clampS(by * f), clampS(bz * f)];
  }
  if (axisKey === 'x') return [clampS(bx * f), by, bz];
  if (axisKey === 'y') return [bx, by, clampS(bz * f)]; // Three Y == Blender Z (height)
  if (axisKey === 'z') return [bx, clampS(by * f), bz]; // Three Z == Blender -Y (depth)
  return [bx, by, bz];
}

export class WorldTransformGizmo {
  constructor({scene, domElement, getCamera, orbitControls, onTransformLive, onTransformCommit, onTransformCancel, onModeChange}) {
    this.scene = scene;
    this.domElement = domElement;
    this.getCamera = getCamera;
    this.orbitControls = orbitControls;
    this.onTransformLive = onTransformLive;
    this.onTransformCommit = onTransformCommit;
    this.onTransformCancel = onTransformCancel;
    this.onModeChange = onModeChange;

    this.mode = 'translate'; // 'translate' | 'rotate' | 'scale'
    this.uniformScaleLock = false;
    this.enabled = true;
    this.attached = false;
    this.pivotWorld = new THREE.Vector3();
    this.hoveredHandle = null;
    this.dragState = null;

    this.root = new THREE.Group();
    this.root.visible = false;
    this.root.renderOrder = 999;

    this.groups = {
      translate: buildTranslateGroup(),
      rotate: buildRotateGroup(),
      scale: buildScaleGroup(),
    };
    this.root.add(this.groups.translate, this.groups.rotate, this.groups.scale);
    this.scene.add(this.root);

    this._raycaster = new THREE.Raycaster();
    this._ndc = new THREE.Vector2();
    this._plane = new THREE.Plane();
    this._hitPt = new THREE.Vector3();

    this.setMode('translate', {silent: true});

    this._onPointerMove = this._handlePointerMove.bind(this);
    this._onPointerUp = this._handlePointerUp.bind(this);
    this._onKeyDown = this._handleKeyDown.bind(this);

    domElement.addEventListener('pointermove', this._onPointerMove);
    window.addEventListener('pointerup', this._onPointerUp);
    window.addEventListener('keydown', this._onKeyDown);
  }

  get isDragging() {
    return Boolean(this.dragState);
  }

  setMode(mode, {silent = false} = {}) {
    const next = ['translate', 'rotate', 'scale'].includes(mode) ? mode : 'translate';
    this.mode = next;
    this.groups.translate.visible = next === 'translate';
    this.groups.rotate.visible = next === 'rotate';
    this.groups.scale.visible = next === 'scale';
    this._setHover(null);
    if (!silent) this.onModeChange?.(next);
  }

  setUniformScaleLock(locked) {
    this.uniformScaleLock = Boolean(locked);
  }

  attach(worldCenterVec3, placementSnapshot) {
    if (!worldCenterVec3) {
      this.detach();
      return;
    }
    this.attached = true;
    this.pivotWorld.copy(worldCenterVec3);
    this.currentPlacement = placementSnapshot;
    this.root.position.copy(this.pivotWorld);
    this.root.visible = this.enabled;
    this.updateScale();
  }

  detach() {
    this.attached = false;
    this.currentPlacement = null;
    this.root.visible = false;
    this._setHover(null);
  }

  updateScale() {
    if (!this.root.visible) return;
    const cam = this.getCamera();
    if (!cam) return;
    let factor = 0.35;
    if (cam.isPerspectiveCamera) {
      const dist = cam.position.distanceTo(this.root.position);
      const vFovRad = THREE.MathUtils.degToRad(cam.fov);
      const visibleH = 2 * Math.tan(vFovRad * 0.5) * Math.max(0.15, dist);
      factor = visibleH * 0.15;
    } else if (cam.isOrthographicCamera) {
      const visibleH = Math.abs(cam.top - cam.bottom) / Math.max(0.05, cam.zoom || 1);
      factor = visibleH * 0.14;
    }
    const clamped = Math.max(0.05, Math.min(4.0, factor));
    this.root.scale.setScalar(clamped);
  }

  _activeGroup() {
    return this.groups[this.mode];
  }

  _updateNdc(ev) {
    const rect = this.domElement.getBoundingClientRect();
    if (rect.width < 2 || rect.height < 2) return false;
    this._ndc.x = ((ev.clientX - rect.left) / rect.width) * 2 - 1;
    this._ndc.y = -((ev.clientY - rect.top) / rect.height) * 2 + 1;
    return true;
  }

  _pickHandle(ev) {
    if (!this.root.visible || !this.attached) return null;
    const cam = this.getCamera();
    if (!cam || !this._updateNdc(ev)) return null;
    this.updateScale();
    this.root.updateMatrixWorld(true);
    this._raycaster.setFromCamera(this._ndc, cam);
    const hits = this._raycaster.intersectObjects(this._activeGroup().children, true);
    for (const h of hits) {
      const id = h.object?.userData?.gizmoHandle;
      if (id) return {handle: id, point: h.point.clone(), distance: h.distance};
    }
    return null;
  }

  _setHover(handleId) {
    if (this.hoveredHandle === handleId) return;
    this.hoveredHandle = handleId;
    const active = this._activeGroup();
    if (!active) return;
    active.traverse(obj => {
      if (!obj.material || obj.userData.isHitProxy) return;
      const own = obj.userData.gizmoHandle;
      if (!own) return;
      const isHot = own === handleId;
      obj.material.color.setHex(isHot ? COL_HOVER : (obj.userData.baseColor ?? COL_CENTER));
      if ('opacity' in obj.material) {
        const baseOp = obj.userData.baseOpacity ?? 1;
        obj.material.opacity = isHot ? Math.min(1, baseOp + 0.35) : baseOp;
      }
    });
    if (!this.dragState) {
      this.domElement.style.cursor = handleId ? 'grab' : '';
    }
  }

  /**
   * Call from viewport's pointerdown BEFORE part-picking / orbit handling.
   * Returns true if the gizmo captured the pointer event.
   */
  handlePointerDown(ev, placementSnapshot) {
    if (ev.button !== 0 || !this.root.visible || !this.attached || !placementSnapshot) return false;
    const hit = this._pickHandle(ev);
    if (!hit) return false;

    const cam = this.getCamera();
    this._raycaster.setFromCamera(this._ndc, cam);
    const [kind, axisKey] = hit.handle.split(':');
    const pivot = this.root.position.clone();
    const startPlacement = {
      position: [...(placementSnapshot.position || [0, 0, 0])],
      rotation: [...(placementSnapshot.rotation || [0, 0, 0])],
      scale: normalizePlacementScale(placementSnapshot.scale),
    };

    const drag = {
      pointerId: ev.pointerId,
      handle: hit.handle,
      kind,
      axisKey,
      pivot,
      startClientX: ev.clientX,
      startClientY: ev.clientY,
      startPlacement,
      startAxisT: 0,
      startPlanePoint: null,
      startAngle: 0,
      planeNormal: null,
      gizmoScale: this.root.scale.x || 0.3,
    };

    if (kind === 'translate' || kind === 'scale') {
      if (axisKey.length === 1) {
        const t = projectRayOntoAxis(this._raycaster.ray.origin, this._raycaster.ray.direction, pivot, AXIS_VEC[axisKey]);
        drag.startAxisT = t ?? 0;
      } else if (kind === 'translate') {
        const normalKey = axisKey === 'xy' ? 'z' : axisKey === 'xz' ? 'y' : 'x';
        drag.planeNormal = AXIS_VEC[normalKey].clone();
        this._plane.setFromNormalAndCoplanarPoint(drag.planeNormal, pivot);
        if (this._raycaster.ray.intersectPlane(this._plane, this._hitPt)) {
          drag.startPlanePoint = this._hitPt.clone();
        }
      }
    } else if (kind === 'rotate') {
      drag.planeNormal = AXIS_VEC[axisKey].clone();
      this._plane.setFromNormalAndCoplanarPoint(drag.planeNormal, pivot);
      const camDir = new THREE.Vector3();
      cam.getWorldDirection(camDir);
      // If looking nearly edge-on to the rotation ring, fall back to screen-space drag
      drag.edgeOn = Math.abs(camDir.dot(drag.planeNormal)) < 0.14;
      if (!drag.edgeOn && this._raycaster.ray.intersectPlane(this._plane, this._hitPt)) {
        const v = this._hitPt.clone().sub(pivot);
        drag.startVec = v.lengthSq() > 1e-6 ? v.normalize() : null;
      }
    }

    this.dragState = drag;
    this._setHover(hit.handle);
    if (this.orbitControls) this.orbitControls.enabled = false;
    this.domElement.style.cursor = 'grabbing';
    try { this.domElement.setPointerCapture?.(ev.pointerId); } catch {}
    ev.stopPropagation();
    return true;
  }

  _handlePointerMove(ev) {
    if (!this.dragState) {
      if (this.root.visible && this.attached) {
        const hit = this._pickHandle(ev);
        this._setHover(hit?.handle || null);
      }
      return;
    }

    const drag = this.dragState;
    const cam = this.getCamera();
    if (!cam || !this._updateNdc(ev)) return;
    this._raycaster.setFromCamera(this._ndc, cam);
    const snap = ev.shiftKey;

    const next = {
      position: [...drag.startPlacement.position],
      rotation: [...drag.startPlacement.rotation],
      scale: [...drag.startPlacement.scale],
    };

    if (drag.kind === 'translate') {
      let deltaThree = new THREE.Vector3();
      if (drag.axisKey.length === 1) {
        const t = projectRayOntoAxis(this._raycaster.ray.origin, this._raycaster.ray.direction, drag.pivot, AXIS_VEC[drag.axisKey]);
        if (t !== null) {
          let dt = t - drag.startAxisT;
          if (snap) dt = Math.round(dt / 0.01) * 0.01; // 1 cm snap
          deltaThree.copy(AXIS_VEC[drag.axisKey]).multiplyScalar(dt);
        }
      } else if (drag.planeNormal && drag.startPlanePoint) {
        this._plane.setFromNormalAndCoplanarPoint(drag.planeNormal, drag.pivot);
        if (this._raycaster.ray.intersectPlane(this._plane, this._hitPt)) {
          deltaThree.copy(this._hitPt).sub(drag.startPlanePoint);
          if (snap) {
            deltaThree.x = Math.round(deltaThree.x / 0.01) * 0.01;
            deltaThree.y = Math.round(deltaThree.y / 0.01) * 0.01;
            deltaThree.z = Math.round(deltaThree.z / 0.01) * 0.01;
          }
        }
      }
      const [dbx, dby, dbz] = threeDeltaToBlenderDelta(deltaThree.x, deltaThree.y, deltaThree.z);
      next.position = [
        Number((drag.startPlacement.position[0] + dbx).toFixed(4)),
        Number((drag.startPlacement.position[1] + dby).toFixed(4)),
        Number((drag.startPlacement.position[2] + dbz).toFixed(4)),
      ];
      this.root.position.copy(drag.pivot).add(deltaThree);
    } else if (drag.kind === 'rotate') {
      let angleRad = 0;
      if (!drag.edgeOn && drag.startVec && drag.planeNormal) {
        this._plane.setFromNormalAndCoplanarPoint(drag.planeNormal, drag.pivot);
        if (this._raycaster.ray.intersectPlane(this._plane, this._hitPt)) {
          const curVec = this._hitPt.clone().sub(drag.pivot);
          if (curVec.lengthSq() > 1e-6) {
            curVec.normalize();
            const cross = drag.startVec.clone().cross(curVec);
            const sinA = cross.dot(drag.planeNormal);
            const cosA = drag.startVec.dot(curVec);
            angleRad = Math.atan2(sinA, cosA);
          }
        }
      } else {
        angleRad = ((ev.clientX - drag.startClientX) - (ev.clientY - drag.startClientY)) * 0.012;
      }
      if (snap) {
        const deg = Math.round(THREE.MathUtils.radToDeg(angleRad) / 5) * 5;
        angleRad = THREE.MathUtils.degToRad(deg);
      }
      next.rotation = applyWorldAxisRotationToBlenderEuler(
        drag.startPlacement.rotation,
        AXIS_VEC[drag.axisKey],
        angleRad
      );
    } else if (drag.kind === 'scale') {
      let factor = 1;
      if (drag.axisKey === 'xyz') {
        const pxDelta = (ev.clientX - drag.startClientX) - (ev.clientY - drag.startClientY);
        factor = Math.exp(pxDelta * 0.0065);
      } else {
        const t = projectRayOntoAxis(this._raycaster.ray.origin, this._raycaster.ray.direction, drag.pivot, AXIS_VEC[drag.axisKey]);
        if (t !== null) {
          const normDelta = (t - drag.startAxisT) / Math.max(0.08, drag.gizmoScale);
          factor = Math.max(0.05, 1 + normDelta);
        }
      }
      if (snap) factor = Math.max(0.05, Math.round(factor / 0.05) * 0.05);
      next.scale = applyScaleHandleFactor(drag.startPlacement.scale, drag.axisKey, factor, this.uniformScaleLock);
    }

    this.onTransformLive?.(next);
  }

  _handlePointerUp(ev) {
    if (!this.dragState) return;
    const pointerId = this.dragState.pointerId;
    this.dragState = null;
    if (this.orbitControls) this.orbitControls.enabled = true;
    this.domElement.style.cursor = this.hoveredHandle ? 'grab' : '';
    try { this.domElement.releasePointerCapture?.(pointerId); } catch {}
    this.onTransformCommit?.();
  }

  _handleKeyDown(ev) {
    if (!this.root.visible && !this.dragState) return;
    const tag = (ev.target?.tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'textarea' || tag === 'select' || ev.target?.isContentEditable) return;
    if (ev.ctrlKey || ev.metaKey || ev.altKey) return;

    if (ev.key === 'Escape' && this.dragState) {
      const start = this.dragState.startPlacement;
      const pointerId = this.dragState.pointerId;
      this.dragState = null;
      if (this.orbitControls) this.orbitControls.enabled = true;
      this.domElement.style.cursor = '';
      try { this.domElement.releasePointerCapture?.(pointerId); } catch {}
      this.onTransformCancel?.(start);
      return;
    }

    const k = ev.key.toLowerCase();
    if (k === 'w') this.setMode('translate');
    else if (k === 'e') this.setMode('rotate');
    else if (k === 'r') this.setMode('scale');
  }

  dispose() {
    this.domElement.removeEventListener('pointermove', this._onPointerMove);
    window.removeEventListener('pointerup', this._onPointerUp);
    window.removeEventListener('keydown', this._onKeyDown);
    this.scene.remove(this.root);
  }
}
