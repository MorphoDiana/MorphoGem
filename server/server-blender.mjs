// MorphoGem Clean-Room System Settings, Blender Engine Locator & Optional GLB Viewport Proxy
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import crypto from 'node:crypto';
import nodeProcess from 'node:process';
import {AsyncLocalStorage} from 'node:async_hooks';
import {threadId as currentThreadId} from 'node:worker_threads';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {fileURLToPath} from 'node:url';

const execFileAsync = promisify(execFile);

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const PREVIEW_PROXY_MIN_BYTES = 1024;

export function sameOrigin(req) {
  const host = String(req.headers.host || '').toLowerCase();
  if (!host) return false;
  const isLocalHost = /^(127\.0\.0\.1|localhost)(:\d+)?$/.test(host);
  if (!isLocalHost) return false;
  const origin = req.headers.origin;
  if (origin) {
    try {
      const u = new URL(origin);
      if (u.host.toLowerCase() !== host) return false;
    } catch {
      return false;
    }
  }
  return true;
}

export function sha256Hex(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

const fileWriteLocks = new Map();
const activeFileWriteCounts = new Map();
const fileWriteCommitSeqs = new Map();
const heldFileWriteKeys = new AsyncLocalStorage();

function fileLockKey(destPath) {
  const abs = path.resolve(destPath);
  return process.platform === 'win32' ? abs.toLowerCase() : abs;
}

export function getActiveFileWriteCount(destPath) {
  return activeFileWriteCounts.get(fileLockKey(destPath)) || 0;
}

export function getFileWriteCommitSeq(destPath) {
  return fileWriteCommitSeqs.get(fileLockKey(destPath)) || 0;
}

function bumpFileWriteSeq(map, destPath) {
  const key = fileLockKey(destPath);
  const next = (map.get(key) || 0) + 1;
  map.set(key, next);
  return next;
}

const ACTIVE_LOCK_TOKENS_SYMBOL = Symbol.for('morphogem.activeFileLockTokens');
const ISSUED_LOCK_TOKENS_SYMBOL = Symbol.for('morphogem.issuedFileLockTokens');
const RELEASED_LOCK_TOKENS_SYMBOL = Symbol.for('morphogem.releasedFileLockTokens');
const THREAD_BEACON_SYMBOL = Symbol.for('morphogem.threadLockBeacons');
const ACTIVE_KERNEL_MUTEXES_SYMBOL = Symbol.for('morphogem.activeKernelTargetMutexes');
const GLOBAL_COMMIT_TOKENS_SYMBOL = Symbol.for('morphogem.fileCommitTokens');
const LOCK_V2_MARKER = 'mglk-v2';
const FLAT_TSTORE_SEAL_CONTENT = 'morphogem-flat-v3\n';
const BEACON_TOKEN_PREFIX = 'b450c0de';
const BEACON_V2_TOKEN_RE = /^b450c0de-([a-f0-9]{4})-0([a-f0-9]{3})-([a-f0-9]{4})-([a-f0-9]{4})([a-f0-9]{8})$/i;
const OWNER_TICKET_SUFFIX_RE = /^(prep|drop|acq|rel)-(\d{12})-(\d+)(?:_(\d+)(?:b([a-f0-9]{8}))?)?-([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})$/i;
const INLINE_SEQ_RE = /^seq-(\d{12})$/i;
const INLINE_SEAL_RE = /^seal-(\d{12})$/i;
const LEGACY_LOCK_OWNER_RE = /^mglk1-(\d+)-([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})$/i;
const COMMIT_STAMP_ENTRY_RE = /^mgcs1-(\d{12})-([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})$/i;
const ABANDONED_LOCK_ATIME_SEC = 978307261;
const INIT_LOCK_MTIME_BASE_SEC = 4100000000;
const INIT_LOCK_MAX_PID = 99999999;
const ABANDONED_LOCK_MTIME_SEC = 4250000000;

function encodeBeaconV2Token(tid, beaconId) {
  if (!Number.isInteger(tid) || tid < 0 || tid > 0x07ffffff || !beaconId || !/^[a-f0-9]{8}$/i.test(beaconId)) {
    return crypto.randomUUID();
  }
  const tid7Hex = tid.toString(16).padStart(7, '0').toLowerCase();
  const bHex = beaconId.toLowerCase();
  const randHex = crypto.randomBytes(4).toString('hex').toLowerCase();
  return `${BEACON_TOKEN_PREFIX}-${tid7Hex.slice(0, 4)}-0${tid7Hex.slice(4, 7)}-${bHex.slice(0, 4)}-${bHex.slice(4, 8)}${randHex}`;
}

function decodeBeaconV2Token(token) {
  const m = BEACON_V2_TOKEN_RE.exec(String(token || ''));
  if (!m) return null;
  const tid = parseInt(`${m[1]}${m[2]}`, 16);
  const beaconId = `${m[3]}${m[4]}`.toLowerCase();
  if (!Number.isInteger(tid) || tid < 0) return null;
  return {tid, beaconId};
}

function parseOwnerTicketSuffix(suffix) {
  const m = OWNER_TICKET_SUFFIX_RE.exec(suffix);
  if (!m) return null;
  const kind = m[1].toLowerCase();
  const seq = Number(m[2]);
  const pid = Number(m[3]);
  let tid = m[4] !== undefined ? Number(m[4]) : null;
  let beaconId = m[5] ? m[5].toLowerCase() : null;
  const token = m[6];
  if (!Number.isInteger(seq) || seq <= 0) return null;
  if (!Number.isInteger(pid) || (kind === 'rel' ? pid < 0 : pid <= 0)) return null;
  if (tid !== null && (!Number.isInteger(tid) || tid < 0)) return null;
  if (tid === null && !beaconId) {
    const embedded = decodeBeaconV2Token(token);
    if (embedded) {
      tid = embedded.tid;
      beaconId = embedded.beaconId;
    }
  }
  return {kind, seq, pid, tid, beaconId, token};
}

const WIN32_POSIX_SIM_BASE_ROOT = (() => {
  if (process.platform !== 'win32') return '/tmp';
  const candidate = nodeProcess.env?.LOCALAPPDATA || os.homedir() || os.tmpdir();
  try {
    return fsSync.realpathSync.native(candidate);
  } catch {
    return path.resolve(candidate);
  }
})();

function usePosixTcpCoordination() {
  if (nodeProcess.env?.MORPHOGEM_FORCE_POSIX_IPC === '1') return true;
  return process.platform !== 'win32' && process.platform !== 'linux';
}

function ensurePosixIpcCoordDirSync() {
  const baseRoot = process.platform === 'win32' ? WIN32_POSIX_SIM_BASE_ROOT : '/tmp';
  const uidTag = typeof nodeProcess.getuid === 'function' ? String(nodeProcess.getuid()) : '0';
  const coordDir = path.join(baseRoot, `.morphogem-ipc-v1-${uidTag}`);
  try {
    fsSync.mkdirSync(coordDir, {mode: 0o700});
  } catch (e) {
    if (e?.code !== 'EEXIST') throw e;
  }
  const st = fsSync.lstatSync(coordDir);
  if (!st || st.isSymbolicLink() || !st.isDirectory()) {
    const err = new Error(`Refusing untrusted IPC coordination path: ${coordDir}`);
    err.code = 'EEXIST';
    throw err;
  }
  if (typeof nodeProcess.getuid === 'function' && Number.isFinite(st.uid) && st.uid !== nodeProcess.getuid()) {
    const err = new Error(`Refusing foreign-owned IPC coordination directory: ${coordDir}`);
    err.code = 'EACCES';
    throw err;
  }
  if (process.platform !== 'win32' && (st.mode & 0o077) !== 0) {
    fsSync.chmodSync(coordDir, 0o700);
    const reSt = fsSync.lstatSync(coordDir);
    if (!reSt || reSt.isSymbolicLink() || !reSt.isDirectory() || (reSt.mode & 0o077) !== 0) {
      const err = new Error(`Refusing world-writable IPC coordination directory: ${coordDir}`);
      err.code = 'EACCES';
      throw err;
    }
  }
  return coordDir;
}

export function getPosixIpcSlotDirForTargetSync(targetPath) {
  const canonicalKey = resolveCanonicalEntryKeySync(targetPath);
  const targetHash = sha256Hex(Buffer.from(canonicalKey)).slice(0, 40);
  return path.join(ensurePosixIpcCoordDirSync(), `km-${targetHash}`);
}

export function safeUnlinkOwnedUnixSocketSync(addr, expectedSockStat, {statFn = fsSync.lstatSync, unlinkFn = fsSync.unlinkSync} = {}) {
  if (!addr || !expectedSockStat) return false;
  if (
    expectedSockStat.isSymbolicLink?.() ||
    typeof expectedSockStat.isSocket !== 'function' ||
    !expectedSockStat.isSocket() ||
    !(Number.isFinite(expectedSockStat.ino) && expectedSockStat.ino > 0)
  ) {
    return false;
  }
  try {
    const curSt = statFn(addr);
    if (
      !curSt ||
      curSt.isSymbolicLink?.() ||
      typeof curSt.isSocket !== 'function' ||
      !curSt.isSocket() ||
      !(Number.isFinite(curSt.ino) && curSt.ino > 0)
    ) {
      return false;
    }
    if (curSt.ino !== expectedSockStat.ino || curSt.dev !== expectedSockStat.dev) {
      return false;
    }
    if (
      Number.isFinite(expectedSockStat.uid) &&
      Number.isFinite(curSt.uid) &&
      curSt.uid !== expectedSockStat.uid
    ) {
      return false;
    }
    unlinkFn(addr);
    return true;
  } catch {
    return false;
  }
}

function safeRmdirOwnedEmptyGuardSync(guardPath, expectedGuardStat, {statFn = fsSync.lstatSync, rmdirFn = fsSync.rmdirSync} = {}) {
  if (!guardPath || !expectedGuardStat) return false;
  if (
    expectedGuardStat.isSymbolicLink?.() ||
    !expectedGuardStat.isDirectory?.() ||
    !(Number.isFinite(expectedGuardStat.ino) && expectedGuardStat.ino > 0)
  ) {
    return false;
  }
  try {
    const curSt = statFn(guardPath);
    if (
      !curSt ||
      curSt.isSymbolicLink?.() ||
      !curSt.isDirectory?.() ||
      !(Number.isFinite(curSt.ino) && curSt.ino > 0) ||
      curSt.ino !== expectedGuardStat.ino ||
      curSt.dev !== expectedGuardStat.dev
    ) {
      return false;
    }
    rmdirFn(guardPath);
    return true;
  } catch {
    return false;
  }
}

function threadBeaconAddress(pid, tid, beaconId) {
  if (!usePosixTcpCoordination()) {
    if (process.platform === 'win32') {
      return `\\\\.\\pipe\\morphogem-wt-v1-${pid}-${tid}-${beaconId}`;
    }
    if (process.platform === 'linux') {
      return `\0morphogem-wt-v1-${pid}-${tid}-${beaconId}`;
    }
  }
  const port = parseInt(String(beaconId || '').slice(0, 4), 16);
  return {host: '127.0.0.1', port};
}

function getActiveKernelMutexServers() {
  let set = nodeProcess[ACTIVE_KERNEL_MUTEXES_SYMBOL];
  if (!set) {
    set = new Set();
    nodeProcess[ACTIVE_KERNEL_MUTEXES_SYMBOL] = set;
  }
  return set;
}

function probePosixSocketRefused(addr) {
  return new Promise(resolve => {
    let settled = false;
    const finish = val => {
      if (!settled) {
        settled = true;
        resolve(val);
      }
    };
    try {
      const sock = net.connect(addr);
      const timer = setTimeout(() => {
        sock.destroy();
        finish(false);
      }, 80);
      sock.once('connect', () => {
        clearTimeout(timer);
        sock.destroy();
        finish(false);
      });
      sock.once('error', err => {
        clearTimeout(timer);
        sock.destroy();
        finish(err?.code === 'ECONNREFUSED');
      });
    } catch {
      finish(false);
    }
  });
}

const POSIX_RECLAIM_MARKER_RE = /^mgrec1-(\d+)-[a-f0-9]{12}$/i;

export async function reclaimDeadPosixSocketIfRefused(
  addr,
  reclaimGuardPath,
  {
    forcePosix = false,
    probeRefusedFn = probePosixSocketRefused,
    mkdirFn = fsSync.mkdirSync,
    readdirFn = fsSync.readdirSync,
    statFn = fsSync.lstatSync,
    unlinkFn = fsSync.unlinkSync,
    rmdirFn = fsSync.rmdirSync,
    isPidAliveFn = isProcessAlive,
  } = {}
) {
  if (!forcePosix && (process.platform === 'win32' || process.platform === 'linux')) return false;
  const statWithRetry = async target => {
    let lastErr = null;
    for (let i = 0; i < 4; i++) {
      try {
        return statFn(target);
      } catch (e) {
        lastErr = e;
        if (!isRetryableStatError(e) || i === 3) throw e;
        await new Promise(resolve => setTimeout(resolve, 4 * (i + 1)));
      }
    }
    throw lastErr;
  };

  let initialSockSt;
  try {
    initialSockSt = await statWithRetry(addr);
  } catch {
    return false;
  }
  if (
    !initialSockSt ||
    initialSockSt.isSymbolicLink?.() ||
    typeof initialSockSt.isSocket !== 'function' ||
    !initialSockSt.isSocket() ||
    !(Number.isFinite(initialSockSt.ino) && initialSockSt.ino > 0)
  ) {
    return false;
  }
  if (
    typeof nodeProcess.getuid === 'function' &&
    Number.isFinite(initialSockSt.uid) &&
    initialSockSt.uid !== nodeProcess.getuid()
  ) {
    return false;
  }
  if (!(await probeRefusedFn(addr))) return false;

  const tryReclaimOrphanedProtocolGuard = async () => {
    let existingGuardSt;
    try {
      existingGuardSt = await statWithRetry(reclaimGuardPath);
    } catch {
      return false;
    }
    if (
      !existingGuardSt ||
      existingGuardSt.isSymbolicLink?.() ||
      !existingGuardSt.isDirectory?.() ||
      !(Number.isFinite(existingGuardSt.ino) && existingGuardSt.ino > 0)
    ) {
      return false;
    }
    let children;
    try {
      children = readdirFn(reclaimGuardPath);
    } catch {
      return false;
    }
    // Preserve 100% protection for unrelated pre-existing directories (empty or containing user entries):
    // ONLY reclaim a guard carrying our exact single `mgrec1-<deadPid>-<nonce>` protocol marker!
    if (!Array.isArray(children) || children.length !== 1) return false;
    const m = POSIX_RECLAIM_MARKER_RE.exec(children[0]);
    if (!m) return false;
    const ownerPid = Number(m[1]);
    if (!Number.isInteger(ownerPid) || ownerPid <= 0 || isPidAliveFn(ownerPid)) return false;
    const childPath = path.join(reclaimGuardPath, children[0]);
    let childSt;
    try {
      childSt = await statWithRetry(childPath);
    } catch {
      return false;
    }
    if (!safeRmdirOwnedEmptyGuardSync(childPath, childSt, {statFn, rmdirFn})) return false;
    return safeRmdirOwnedEmptyGuardSync(reclaimGuardPath, existingGuardSt, {statFn, rmdirFn});
  };

  let createdGuard = false;
  for (let acquireTry = 0; acquireTry < 2; acquireTry++) {
    try {
      mkdirFn(reclaimGuardPath, {mode: 0o700});
      createdGuard = true;
      break;
    } catch (mkErr) {
      if (mkErr?.code === 'EEXIST' && acquireTry === 0 && await tryReclaimOrphanedProtocolGuard()) {
        continue;
      }
      return false;
    }
  }
  if (!createdGuard) return false;

  const markerName = `mgrec1-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
  const markerPath = path.join(reclaimGuardPath, markerName);
  let createdMarker = false;
  let guardStat = null;
  let markerStat = null;
  try {
    try {
      mkdirFn(markerPath, {mode: 0o700});
      createdMarker = true;
    } catch {
      // Failed to create child marker inside our newly created guard; unwind in finally!
      return false;
    }
    try {
      guardStat = await statWithRetry(reclaimGuardPath);
      markerStat = await statWithRetry(markerPath);
    } catch {
      return false;
    }
    if (
      !guardStat ||
      guardStat.isSymbolicLink?.() ||
      !guardStat.isDirectory?.() ||
      !(Number.isFinite(guardStat.ino) && guardStat.ino > 0) ||
      !markerStat ||
      markerStat.isSymbolicLink?.() ||
      !markerStat.isDirectory?.() ||
      !(Number.isFinite(markerStat.ino) && markerStat.ino > 0)
    ) {
      return false;
    }
    if (!(await probeRefusedFn(addr))) return false;
    return safeUnlinkOwnedUnixSocketSync(addr, initialSockSt, {statFn, unlinkFn});
  } finally {
    // Guaranteed cleanup even if post-`mkdirFn` `statFn` hit persistent `EIO` (Round 48 P2-04)!
    if (createdMarker) {
      if (markerStat) {
        safeRmdirOwnedEmptyGuardSync(markerPath, markerStat, {statFn, rmdirFn});
      } else {
        try { rmdirFn(markerPath); } catch {}
      }
    }
    if (createdGuard) {
      if (guardStat) {
        safeRmdirOwnedEmptyGuardSync(reclaimGuardPath, guardStat, {statFn, rmdirFn});
      } else {
        try { rmdirFn(reclaimGuardPath); } catch {}
      }
    }
  }
}

function handleDetachedBeaconRecovery(record) {
  try {
    const p = scheduleBeaconRecovery(record);
    p.catch(err => {
      record.lastError = err;
      record.state = 'closed';
    });
  } catch (err) {
    record.lastError = err;
    record.state = 'closed';
  }
}

function bindBeaconServerOnRecord(record) {
  return new Promise(resolve => {
    let settled = false;
    try {
      const srv = net.createServer(sock => {
        sock.on('error', () => {});
        if (record.isTcp && record.beaconId) {
          sock.end(`mgwt1:${process.pid}:${currentThreadId}:${record.beaconId}\n`);
        } else {
          sock.end();
        }
      });
      const onInitError = err => {
        if (settled) return;
        settled = true;
        srv.removeListener('listening', onListening);
        try { srv.close(); } catch {}
        resolve({srv: null, port: 0, error: err});
      };
      const onRuntimeError = err => {
        record.lastError = err;
        // NEVER call `srv.close()` on post-listen runtime errors (e.g. `EMFILE`, Round 46 NEW-P1-03)!
        if (srv.listening) return;
        if (record.srv === srv) {
          record.state = 'closed';
          handleDetachedBeaconRecovery(record);
        }
      };
      const onUnexpectedClose = () => {
        if (record.srv === srv) {
          record.state = 'closed';
          handleDetachedBeaconRecovery(record);
        }
      };
      function onListening() {
        if (settled) return;
        settled = true;
        srv.removeListener('error', onInitError);
        let boundPort = record.port || 0;
        if (record.isTcp) {
          const info = srv.address();
          boundPort = (typeof info === 'object' && info && Number.isInteger(info.port)) ? info.port : 0;
          if (boundPort <= 0 || boundPort > 65535) {
            try { srv.close(); } catch {}
            const portErr = new Error('Failed to resolve ephemeral loopback beacon port');
            portErr.code = 'EADDRNOTAVAIL';
            resolve({srv: null, port: 0, error: portErr});
            return;
          }
        }
        srv.on('error', onRuntimeError);
        srv.on('close', onUnexpectedClose);
        srv.unref();
        resolve({srv, port: boundPort, error: null});
      }
      srv.once('error', onInitError);
      srv.once('listening', onListening);
      srv.listen(record.addr);
    } catch (err) {
      if (!settled) {
        settled = true;
        resolve({srv: null, port: 0, error: err});
      }
    }
  });
}

export function scheduleBeaconRecovery(record, {setupHook = null} = {}) {
  if (record.recoveryPromise) return record.recoveryPromise;
  record.state = 'recovering';
  const p = (async () => {
    try {
      if (typeof setupHook === 'function') {
        await setupHook();
      }
      let lastErr = null;
      for (let i = 0; i < 6; i++) {
        if (record.srv?.listening === true) {
          record.state = 'listening';
          return {ok: true, error: null};
        }
        const {srv: nextSrv, error} = await bindBeaconServerOnRecord(record);
        if (nextSrv) {
          record.srv = nextSrv;
          record.state = 'listening';
          record.lastError = null;
          return {ok: true, error: null};
        }
        lastErr = error;
        record.lastError = error;
        if (i < 5) {
          await new Promise(resolve => {
            const t = setTimeout(() => {
              if (record.currentTimer === t) record.currentTimer = null;
              resolve();
            }, 6 * (i + 1));
            record.currentTimer = t;
            // Keep timer referenced whenever an active caller awaits recovery (Round 47 P2-02);
            // only unref genuinely background recovery timers!
            if ((record.activeWaiters || 0) > 0) {
              t.ref?.();
            } else {
              t.unref?.();
            }
          });
        }
      }
      record.state = 'closed';
      return {ok: false, error: lastErr};
    } catch (unexpectedErr) {
      // Convert any setup or unexpected recovery exception into a controlled failure (Round 48 P2-05)
      // so detached background recovery handlers NEVER trigger unhandled promise rejections!
      record.lastError = unexpectedErr;
      record.state = 'closed';
      return {ok: false, error: unexpectedErr};
    }
  })().finally(() => {
    record.currentTimer = null;
    if (record.recoveryPromise === p) {
      record.recoveryPromise = null;
    }
  });
  record.recoveryPromise = p;
  return p;
}

async function awaitThreadBeaconRecoveryForCaller(record) {
  record.activeWaiters = (record.activeWaiters || 0) + 1;
  record.currentTimer?.ref?.();
  try {
    return await scheduleBeaconRecovery(record);
  } finally {
    record.activeWaiters = Math.max(0, (record.activeWaiters || 1) - 1);
    if (record.activeWaiters === 0) {
      record.currentTimer?.unref?.();
    }
  }
}

async function startThreadBeaconOnce() {
  const isTcp = usePosixTcpCoordination();
  const nonceHex = isTcp
    ? crypto.randomBytes(2).toString('hex').toLowerCase()
    : crypto.randomBytes(4).toString('hex').toLowerCase();
  const initialAddr = isTcp
    ? {host: '127.0.0.1', port: 0, exclusive: true}
    : threadBeaconAddress(process.pid, currentThreadId, nonceHex);
  const record = {
    beaconId: isTcp ? '' : nonceHex,
    addr: initialAddr,
    isTcp,
    port: 0,
    srv: null,
    state: 'starting',
    recoveryPromise: null,
    activeWaiters: 0,
    currentTimer: null,
    lastError: null,
  };
  const {srv, port, error} = await bindBeaconServerOnRecord(record);
  if (!srv) {
    return {record: null, error};
  }
  if (isTcp) {
    const portHex = port.toString(16).padStart(4, '0').toLowerCase();
    record.port = port;
    record.beaconId = `${portHex}${nonceHex}`;
    record.addr = {host: '127.0.0.1', port, exclusive: true};
  }
  record.srv = srv;
  record.state = 'listening';
  return {record, error: null};
}

export async function ensureCurrentThreadBeacon({requireBeacon = currentThreadId !== 0} = {}) {
  let map = nodeProcess[THREAD_BEACON_SYMBOL];
  if (!map) {
    map = new Map();
    nodeProcess[THREAD_BEACON_SYMBOL] = map;
  }
  const existing = map.get(currentThreadId);
  if (existing) {
    let rec;
    try {
      rec = await existing;
    } catch (initErr) {
      // Propagate shared cold-start initialization failure while applying THIS caller's `requireBeacon`
      // requirement independently (`Round 49 P2-01` & `Round 48 P2-03`)!
      if (map.get(currentThreadId) === existing) {
        map.delete(currentThreadId);
      }
      if (requireBeacon) throw initErr;
      return null;
    }
    // Once a beacon record is established, NEVER delete it or mint a different `beaconId` when recovery
    // exhausts retries (Round 47 P2-01)!
    if (rec && typeof rec === 'object' && rec.beaconId) {
      if (rec.srv?.listening === true) return rec.beaconId;
      const recRes = await awaitThreadBeaconRecoveryForCaller(rec);
      if (recRes.ok && rec.srv?.listening === true) return rec.beaconId;
      if (requireBeacon) {
        throw recRes.error || rec.lastError || Object.assign(new Error('Failed to recover worker thread lock beacon'), {code: 'EMFILE'});
      }
      return null;
    }
    if (map.get(currentThreadId) === existing) {
      map.delete(currentThreadId);
    }
    return null;
  }
  let tracked = null;
  const initPromise = (async () => {
    let lastErr = null;
    for (let i = 0; i < 6; i++) {
      const {record, error} = await startThreadBeaconOnce();
      if (record) return record;
      lastErr = error;
      if (i < 5) {
        await new Promise(resolve => setTimeout(resolve, 6 * (i + 1)));
      }
    }
    // Always reject the shared cold-start promise on failure so every concurrent caller (`requireBeacon: true`
    // vs `requireBeacon: false`) applies its own failure policy independently (Round 49 P2-01)!
    throw lastErr || Object.assign(new Error('Failed to initialize worker thread lock beacon'), {code: 'EMFILE'});
  })();
  tracked = initPromise.then(
    rec => {
      if (!rec && map.get(currentThreadId) === tracked) {
        map.delete(currentThreadId);
      }
      return rec;
    },
    err => {
      if (map.get(currentThreadId) === tracked) {
        map.delete(currentThreadId);
      }
      throw err;
    }
  );
  map.set(currentThreadId, tracked);
  try {
    const resolvedRecord = await tracked;
    return resolvedRecord ? resolvedRecord.beaconId : null;
  } catch (initErr) {
    if (requireBeacon) throw initErr;
    return null;
  }
}

function normalizeMutexPathKey(p) {
  return (process.platform === 'win32' || process.platform === 'darwin') ? p.toLowerCase() : p;
}

const MAX_SYMLINK_TRAVERSAL_HOPS = 64;
const KERNEL_MUTEX_CONTENTION_HOOK_KEY = Symbol.for('morphogem.onKernelMutexContention');

function notifyKernelMutexContention(info) {
  const hook = globalThis[KERNEL_MUTEX_CONTENTION_HOOK_KEY];
  if (typeof hook === 'function') {
    try {
      hook(info);
    } catch { /* diagnostic hook must never disrupt locking */ }
  }
}

function getActivePathModule() {
  return (process.platform === 'win32' && path.sep === '\\') ? path : path.posix;
}

function splitPathSegmentsForPlatform(str) {
  const pMod = getActivePathModule();
  const sepRe = pMod === path.posix ? /\/+/ : /[\\/]+/;
  return str.split(sepRe).filter(Boolean);
}

function splitPathBaseAndSegmentsSync(baseDir, targetStr) {
  const pMod = getActivePathModule();
  const parsed = pMod.parse(targetStr);
  if (parsed.root) {
    const resolvedRoot = baseDir ? pMod.resolve(baseDir, parsed.root) : parsed.root;
    const relRemainder = targetStr.slice(parsed.root.length);
    return {
      base: resolvedRoot,
      segments: splitPathSegmentsForPlatform(relRemainder),
    };
  }
  return {
    base: baseDir,
    segments: splitPathSegmentsForPlatform(targetStr),
  };
}

function tryRealpathOrFallbackSync(candidate) {
  try {
    return fsSync.realpathSync.native(candidate);
  } catch (err) {
    if (err?.code === 'ENOENT') return candidate;
    throw err;
  }
}

function walkDirectoryComponentsSync(startDir, segments, state) {
  const pMod = getActivePathModule();
  let curDir = tryRealpathOrFallbackSync(startDir);
  for (const seg of segments) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      curDir = tryRealpathOrFallbackSync(pMod.dirname(curDir));
      continue;
    }
    const cand = pMod.join(curDir, seg);
    let st = null;
    try {
      st = fsSync.lstatSync(cand);
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err;
    }
    if (st && st.isSymbolicLink()) {
      state.hops++;
      if (state.hops > MAX_SYMLINK_TRAVERSAL_HOPS) {
        const loopErr = new Error(`Too many symbolic link levels resolving path: ${cand}`);
        loopErr.code = 'ELOOP';
        throw loopErr;
      }
      const rawTarget = fsSync.readlinkSync(cand);
      const next = splitPathBaseAndSegmentsSync(curDir, rawTarget);
      curDir = walkDirectoryComponentsSync(next.base, next.segments, state);
      continue;
    }
    curDir = tryRealpathOrFallbackSync(cand);
  }
  return curDir;
}

function resolveCanonicalParentDirSync(parentDir, state = {hops: 0}) {
  const pMod = getActivePathModule();
  const absParent = pMod.resolve(parentDir);
  const {base, segments} = splitPathBaseAndSegmentsSync('', absParent);
  return walkDirectoryComponentsSync(base, segments, state);
}

function resolveCanonicalEntryKeySync(targetPath) {
  const pMod = getActivePathModule();
  const abs = pMod.resolve(targetPath);
  const canonicalParent = resolveCanonicalParentDirSync(pMod.dirname(abs));
  return normalizeMutexPathKey(pMod.join(canonicalParent, pMod.basename(abs)));
}

export function resolveAuthoritativeTargetMutexKeysSync(targetPath) {
  const pMod = getActivePathModule();
  const absInitial = pMod.resolve(targetPath);
  const state = {hops: 0};
  const collected = new Set();
  let {base: curBase, segments} = splitPathBaseAndSegmentsSync('', absInitial);

  for (;;) {
    if (segments.length === 0) {
      const resolvedBase = walkDirectoryComponentsSync(curBase, [], state);
      collected.add(normalizeMutexPathKey(resolvedBase));
      break;
    }
    const parentSegments = segments.slice(0, -1);
    const leaf = segments[segments.length - 1];
    const parentDir = walkDirectoryComponentsSync(curBase, parentSegments, state);
    if (leaf === '.' || leaf === '..') {
      const dirResolved = walkDirectoryComponentsSync(parentDir, [leaf], state);
      collected.add(normalizeMutexPathKey(dirResolved));
      break;
    }
    const candidate = pMod.join(parentDir, leaf);
    collected.add(normalizeMutexPathKey(candidate));

    let st = null;
    try {
      st = fsSync.lstatSync(candidate);
    } catch (err) {
      if (err?.code === 'ENOENT') break;
      throw err;
    }
    if (!st || !st.isSymbolicLink()) {
      const realCand = tryRealpathOrFallbackSync(candidate);
      collected.add(normalizeMutexPathKey(realCand));
      break;
    }
    state.hops++;
    if (state.hops > MAX_SYMLINK_TRAVERSAL_HOPS) {
      const loopErr = new Error(`Too many symbolic link levels resolving target mutex keys: ${targetPath}`);
      loopErr.code = 'ELOOP';
      throw loopErr;
    }
    let rawTarget;
    try {
      rawTarget = fsSync.readlinkSync(candidate);
    } catch (rlErr) {
      if (rlErr?.code === 'ENOENT') break;
      throw rlErr;
    }
    const next = splitPathBaseAndSegmentsSync(parentDir, rawTarget);
    curBase = next.base;
    segments = next.segments;
  }
  return [...collected].sort();
}

function kernelTargetMutexAddress(targetHash) {
  if (process.platform === 'win32') {
    return `\\\\.\\pipe\\morphogem-kmutex-v1-${targetHash}`;
  }
  return `\0morphogem-kmutex-v1-${targetHash}`;
}

function tryBindKernelTargetMutexOnce(addr) {
  return new Promise(resolve => {
    let settled = false;
    try {
      const srv = net.createServer(sock => {
        sock.on('error', () => {});
        sock.end();
      });
      const onInitError = err => {
        if (settled) return;
        settled = true;
        srv.removeListener('listening', onListening);
        try { srv.close(); } catch {}
        resolve({srv: null, error: err});
      };
      function onListening() {
        if (settled) return;
        settled = true;
        srv.removeListener('error', onInitError);
        // Never close the authoritative kernel mutex server on runtime accept errors!
        srv.on('error', () => {});
        srv.unref();
        getActiveKernelMutexServers().add(srv);
        resolve({srv, error: null});
      }
      srv.once('error', onInitError);
      srv.once('listening', onListening);
      srv.listen(addr);
    } catch (err) {
      if (!settled) {
        settled = true;
        resolve({srv: null, error: err});
      }
    }
  });
}

const POSIX_KM_PREP_RE = /^prep-(\d{12})-(\d{1,5})-([a-f0-9]{16})$/i;
const POSIX_KM_WIN_RE = /^win-(\d{12})$/i;
const POSIX_KM_SEAL_RE = /^seal-(\d{12})$/i;
const POSIX_KM_DONE_RE = /^done-(\d{12})$/i;

function bindPosixTcpMutexHolderOnce(targetHash, nonce, holderState) {
  return new Promise(resolve => {
    let settled = false;
    try {
      const srv = net.createServer(sock => {
        sock.on('error', () => {});
        sock.end(`mgkm1:${targetHash}:${holderState.currentSeq}:${nonce}\n`);
      });
      const onInitError = err => {
        if (settled) return;
        settled = true;
        srv.removeListener('listening', onListening);
        try { srv.close(); } catch {}
        resolve({srv: null, port: 0, error: err});
      };
      function onListening() {
        if (settled) return;
        settled = true;
        srv.removeListener('error', onInitError);
        const info = srv.address();
        const port = (typeof info === 'object' && info && Number.isInteger(info.port)) ? info.port : 0;
        if (port <= 0 || port > 65535) {
          try { srv.close(); } catch {}
          const portErr = new Error('Failed to bind ephemeral loopback mutex port');
          portErr.code = 'EADDRNOTAVAIL';
          resolve({srv: null, port: 0, error: portErr});
          return;
        }
        srv.on('error', () => {});
        srv.unref();
        getActiveKernelMutexServers().add(srv);
        resolve({srv, port, error: null});
      }
      srv.once('error', onInitError);
      srv.once('listening', onListening);
      srv.listen({host: '127.0.0.1', port: 0, exclusive: true});
    } catch (err) {
      if (!settled) {
        settled = true;
        resolve({srv: null, port: 0, error: err});
      }
    }
  });
}

function probePosixTcpMutexHolderAlive(port) {
  return new Promise(resolve => {
    let settled = false;
    const finish = val => {
      if (!settled) {
        settled = true;
        resolve(val);
      }
    };
    try {
      const sock = net.connect({host: '127.0.0.1', port});
      const timer = setTimeout(() => {
        sock.destroy();
        finish(true);
      }, 120);
      // Strict `ECONNREFUSED`-only dead-holder invariant (`Round 49 P1-04`):
      // Any accepted TCP connection (even with truncated, malformed, or empty payload) proves a live
      // listener occupies `127.0.0.1:port` and MUST be treated as alive (`true`)!
      sock.once('connect', () => {
        clearTimeout(timer);
        sock.destroy();
        finish(true);
      });
      sock.once('error', err => {
        clearTimeout(timer);
        sock.destroy();
        if (err?.code === 'ECONNREFUSED') {
          finish(false);
        } else {
          finish(true);
        }
      });
    } catch {
      finish(true);
    }
  });
}

async function closePosixTcpHolderServer(srv) {
  getActiveKernelMutexServers().delete(srv);
  await new Promise(resolve => {
    if (!srv?.listening) return resolve();
    try {
      srv.close(() => resolve());
    } catch {
      resolve();
    }
  });
}

/**
 * macOS/BSD coordination primitive (`Round 48 P1-03-R`):
 * Uses an `AF_INET` loopback (`127.0.0.1`) ephemeral TCP server (`uv_tcp_t`) + `mkdirSync`/`rmdirSync`-only
 * empty leaf slot directories (`prep-*`, `win-*`, `seal-*`, `done-*`). Because `uv_tcp_close()` only calls
 * `close(fd)` (NEVER `uv__pipe_close()`'s `unlink(pipe_fname)`) and directory cleanup only uses inode-verified
 * `rmdirSync`, releasing or closing a mutex can NEVER unlink any replacement file, symlink, or socket!
 */
async function acquirePosixTcpTargetMutexKey(targetHash, baseName, effDeadline) {
  const coordDir = ensurePosixIpcCoordDirSync();
  const slotDir = path.join(coordDir, `km-${targetHash}`);
  try {
    fsSync.mkdirSync(slotDir, {mode: 0o700});
  } catch (e) {
    if (e?.code !== 'EEXIST') throw e;
  }
  const slotDirSt = fsSync.lstatSync(slotDir);
  if (!slotDirSt || slotDirSt.isSymbolicLink() || !slotDirSt.isDirectory()) {
    const err = new Error(`Refusing non-directory IPC slot container: ${slotDir}`);
    err.code = 'EEXIST';
    throw err;
  }

  let nonce = '';
  const holderState = {currentSeq: 0};
  let holderSrv = null;
  let holderPort = 0;
  const ensureHolderServerBound = async () => {
    if (holderSrv?.listening === true && holderPort > 0) return;
    nonce = crypto.randomBytes(8).toString('hex').toLowerCase();
    let bindErr = null;
    for (let i = 0; i < 6; i++) {
      const bound = await bindPosixTcpMutexHolderOnce(targetHash, nonce, holderState);
      if (bound.srv) {
        holderSrv = bound.srv;
        holderPort = bound.port;
        return;
      }
      bindErr = bound.error;
      if ((bindErr?.code !== 'EMFILE' && bindErr?.code !== 'ENFILE') || i === 5 || Date.now() >= effDeadline) {
        throw bindErr || Object.assign(new Error(`Failed to initialize POSIX loopback mutex: ${baseName}`), {code: 'EMFILE'});
      }
      await new Promise(resolve => setTimeout(resolve, Math.max(1, Math.min(6 * (i + 1), effDeadline - Date.now()))));
    }
  };
  await ensureHolderServerBound();

  let handoffServer = false;
  try {
    for (;;) {
      await ensureHolderServerBound();
      let names;
      try {
        names = fsSync.readdirSync(slotDir);
      } catch (rdErr) {
        if (!isRetryableStatError(rdErr) || Date.now() >= effDeadline) throw rdErr;
        await new Promise(resolve => setTimeout(resolve, Math.max(1, Math.min(6, effDeadline - Date.now()))));
        continue;
      }

      const slots = new Map();
      const getSlot = seq => {
        let s = slots.get(seq);
        if (!s) {
          s = {seq, preps: [], hasWin: false, hasSeal: false, hasDone: false, entries: []};
          slots.set(seq, s);
        }
        return s;
      };
      for (const name of names) {
        let m = POSIX_KM_PREP_RE.exec(name);
        if (m) {
          const seq = Number(m[1]);
          const port = Number(m[2]);
          if (seq > 0 && port >= 1 && port <= 65535) {
            const s = getSlot(seq);
            s.preps.push({name, port, nonce: m[3].toLowerCase()});
            s.entries.push(name);
          }
          continue;
        }
        m = POSIX_KM_WIN_RE.exec(name);
        if (m && Number(m[1]) > 0) {
          const s = getSlot(Number(m[1]));
          s.hasWin = true;
          s.entries.push(name);
          continue;
        }
        m = POSIX_KM_SEAL_RE.exec(name);
        if (m && Number(m[1]) > 0) {
          const s = getSlot(Number(m[1]));
          s.hasSeal = true;
          s.entries.push(name);
          continue;
        }
        m = POSIX_KM_DONE_RE.exec(name);
        if (m && Number(m[1]) > 0) {
          const s = getSlot(Number(m[1]));
          s.hasDone = true;
          s.entries.push(name);
        }
      }

      let maxSeq = 0;
      for (const s of slots.values()) {
        if (s.seq > maxSeq) maxSeq = s.seq;
      }

      let activeOrRaced = false;
      const orderedSlots = [...slots.values()].sort((a, b) => a.seq - b.seq);
      for (const s of orderedSlots) {
        // Never prune `win-*`, `seal-*`, or `done-*` sequence markers so sequence numbers stay permanently
        // occupied in the OS kernel even across transient/partial `readdirSync` snapshots!
        if (s.hasDone) {
          continue;
        }

        let anyPrepAlive = false;
        for (const pr of s.preps) {
          if (await probePosixTcpMutexHolderAlive(pr.port)) {
            anyPrepAlive = true;
            break;
          }
        }
        if (anyPrepAlive) {
          activeOrRaced = true;
          break;
        }

        const seq12 = String(s.seq).padStart(12, '0');
        const sealPath = path.join(slotDir, `seal-${seq12}`);
        const donePath = path.join(slotDir, `done-${seq12}`);
        if (!s.hasSeal) {
          try {
            fsSync.mkdirSync(sealPath, {mode: 0o700});
          } catch (sealErr) {
            if (sealErr?.code === 'EEXIST') {
              activeOrRaced = true;
              break;
            }
            throw sealErr;
          }
        } else {
          // Re-scan once after `seal` existed to ensure no late `prep` or `done` was missed:
          const fresh = fsSync.readdirSync(slotDir);
          let lateAlive = false;
          for (const fn of fresh) {
            const mp = POSIX_KM_PREP_RE.exec(fn);
            if (mp && Number(mp[1]) === s.seq) {
              const port = Number(mp[2]);
              if (port >= 1 && port <= 65535 && await probePosixTcpMutexHolderAlive(port)) {
                lateAlive = true;
                break;
              }
            }
          }
          if (lateAlive) {
            activeOrRaced = true;
            break;
          }
        }
        try {
          fsSync.mkdirSync(donePath, {mode: 0o700});
        } catch (doneErr) {
          if (doneErr?.code !== 'EEXIST') {
            activeOrRaced = true;
            break;
          }
        }
      }

      if (!activeOrRaced) {
        const nextSeq = maxSeq + 1;
        const nextSeq12 = String(nextSeq).padStart(12, '0');
        const prepName = `prep-${nextSeq12}-${holderPort}-${nonce}`;
        const prepPath = path.join(slotDir, prepName);
        const winPath = path.join(slotDir, `win-${nextSeq12}`);
        const sealPath = path.join(slotDir, `seal-${nextSeq12}`);
        const donePath = path.join(slotDir, `done-${nextSeq12}`);

        holderState.currentSeq = nextSeq;
        let prepCreated = false;
        let prepStat = null;
        let wonModal = false;
        let wonSlot = false;
        try {
          fsSync.mkdirSync(prepPath, {mode: 0o700});
          prepCreated = true;
          try {
            prepStat = fsSync.lstatSync(prepPath);
          } catch {
            prepStat = null;
          }
          fsSync.mkdirSync(winPath, {mode: 0o700});
          wonModal = true;
          fsSync.mkdirSync(sealPath, {mode: 0o700});
          // Post-claim Dekker store-load verification: re-read `slotDir` AFTER `win-*` and `seal-*` exist
          // to verify `done-${nextSeq12}` is absent AND zero other active slots (`seq !== nextSeq` without `done-*`)
          // were hidden by a stale/partial initial `readdirSync` snapshot!
          const verifyNames = fsSync.readdirSync(slotDir);
          const verifySlots = new Map();
          const getVerifySlot = seq => {
            let vs = verifySlots.get(seq);
            if (!vs) {
              vs = {seq, hasPrep: false, hasWin: false, hasSeal: false, hasDone: false};
              verifySlots.set(seq, vs);
            }
            return vs;
          };
          for (const vn of verifyNames) {
            let vm = POSIX_KM_PREP_RE.exec(vn);
            if (vm && Number(vm[1]) > 0) {
              getVerifySlot(Number(vm[1])).hasPrep = true;
              continue;
            }
            vm = POSIX_KM_WIN_RE.exec(vn);
            if (vm && Number(vm[1]) > 0) {
              getVerifySlot(Number(vm[1])).hasWin = true;
              continue;
            }
            vm = POSIX_KM_SEAL_RE.exec(vn);
            if (vm && Number(vm[1]) > 0) {
              getVerifySlot(Number(vm[1])).hasSeal = true;
              continue;
            }
            vm = POSIX_KM_DONE_RE.exec(vn);
            if (vm && Number(vm[1]) > 0) {
              getVerifySlot(Number(vm[1])).hasDone = true;
            }
          }
          const ourVerify = verifySlots.get(nextSeq);
          let hasOtherActiveSlot = false;
          for (const vs of verifySlots.values()) {
            if (vs.seq === nextSeq) continue;
            if ((vs.hasPrep || vs.hasWin || vs.hasSeal) && !vs.hasDone) {
              hasOtherActiveSlot = true;
              break;
            }
          }
          if (
            verifyNames.includes(prepName) &&
            ourVerify &&
            ourVerify.hasWin &&
            ourVerify.hasSeal &&
            !ourVerify.hasDone &&
            !hasOtherActiveSlot
          ) {
            wonSlot = true;
          }
        } catch (claimErr) {
          holderState.currentSeq = 0;
          if (claimErr?.code !== 'EEXIST' && !isRetryableStatError(claimErr)) {
            throw claimErr;
          }
        } finally {
          if (!wonSlot) {
            holderState.currentSeq = 0;
            if (wonModal) {
              try { fsSync.mkdirSync(donePath, {mode: 0o700}); } catch {}
            }
            let prepCleaned = !prepCreated;
            if (prepCreated) {
              if (prepStat) {
                prepCleaned = safeRmdirOwnedEmptyGuardSync(prepPath, prepStat);
              } else {
                try {
                  const st = fsSync.lstatSync(prepPath);
                  prepCleaned = safeRmdirOwnedEmptyGuardSync(prepPath, st);
                } catch (e) {
                  prepCleaned = e?.code === 'ENOENT';
                }
              }
            }
            // If a fault prevented removing our losing `prepPath` directory, close `holderSrv` immediately
            // so strict `ECONNREFUSED`-only probing sees the stranded `prepPath` port as closed (`Round 49 P1-04`)!
            if (!prepCleaned && holderSrv) {
              const staleSrv = holderSrv;
              holderSrv = null;
              holderPort = 0;
              await closePosixTcpHolderServer(staleSrv);
            }
          }
        }

        if (wonSlot) {
          let released = false;
          const releasePosixMutex = async () => {
            if (released) return;
            released = true;
            try {
              for (let rTry = 0; rTry < 4; rTry++) {
                try {
                  fsSync.mkdirSync(donePath, {mode: 0o700});
                  break;
                } catch (de) {
                  if (de?.code === 'EEXIST') break;
                  if (!isRetryableStatError(de) || rTry === 3) break;
                  await new Promise(resolve => setTimeout(resolve, 4 * (rTry + 1)));
                }
              }
              holderState.currentSeq = 0;
              if (prepStat) {
                safeRmdirOwnedEmptyGuardSync(prepPath, prepStat);
              }
            } finally {
              holderState.currentSeq = 0;
              await closePosixTcpHolderServer(holderSrv);
            }
          };
          handoffServer = true;
          if (Date.now() >= effDeadline) {
            await releasePosixMutex();
            const busyErr = new Error(`Timed out waiting for file lock: ${baseName}`);
            busyErr.code = 'EBUSY';
            throw busyErr;
          }
          return releasePosixMutex;
        }
      }

      notifyKernelMutexContention({targetHash, baseName, backend: 'posix-tcp'});
      if (Date.now() >= effDeadline) {
        const busyErr = new Error(`Timed out waiting for file lock: ${baseName}`);
        busyErr.code = 'EBUSY';
        throw busyErr;
      }
      const sleepMs = Math.max(1, Math.min(8, effDeadline - Date.now()));
      await new Promise(resolve => setTimeout(resolve, sleepMs));
      if (Date.now() >= effDeadline) {
        const busyErr = new Error(`Timed out waiting for file lock: ${baseName}`);
        busyErr.code = 'EBUSY';
        throw busyErr;
      }
    }
  } finally {
    if (!handoffServer) {
      holderState.currentSeq = 0;
      await closePosixTcpHolderServer(holderSrv);
    }
  }
}

async function acquireSingleKernelTargetMutexKey(canonicalKey, baseName, effDeadline) {
  const targetHash = sha256Hex(Buffer.from(canonicalKey)).slice(0, 40);
  if (usePosixTcpCoordination()) {
    return acquirePosixTcpTargetMutexKey(targetHash, baseName, effDeadline);
  }
  const addr = kernelTargetMutexAddress(targetHash);
  let emfileRetries = 0;
  for (;;) {
    const {srv, error} = await tryBindKernelTargetMutexOnce(addr);
    if (srv) {
      let released = false;
      const releaseSingleMutex = async () => {
        if (released) return;
        released = true;
        getActiveKernelMutexServers().delete(srv);
        await new Promise(resolve => {
          if (!srv.listening) return resolve();
          try {
            srv.close(() => resolve());
          } catch {
            resolve();
          }
        });
      };
      if (Date.now() >= effDeadline) {
        await releaseSingleMutex();
        const busyErr = new Error(`Timed out waiting for file lock: ${baseName}`);
        busyErr.code = 'EBUSY';
        throw busyErr;
      }
      return releaseSingleMutex;
    }
    if (error?.code === 'EADDRINUSE' || (process.platform === 'win32' && error?.code === 'EACCES')) {
      notifyKernelMutexContention({canonicalKey, targetHash, baseName, backend: 'kernel-pipe'});
      if (Date.now() >= effDeadline) {
        const busyErr = new Error(`Timed out waiting for file lock: ${baseName}`);
        busyErr.code = 'EBUSY';
        throw busyErr;
      }
      const sleepMs = Math.max(1, Math.min(8, effDeadline - Date.now()));
      await new Promise(resolve => setTimeout(resolve, sleepMs));
      if (Date.now() >= effDeadline) {
        const busyErr = new Error(`Timed out waiting for file lock: ${baseName}`);
        busyErr.code = 'EBUSY';
        throw busyErr;
      }
      continue;
    }
    if ((error?.code === 'EMFILE' || error?.code === 'ENFILE') && emfileRetries < 5) {
      emfileRetries++;
      if (Date.now() >= effDeadline) throw error;
      const backoffMs = Math.max(1, Math.min(6 * emfileRetries, effDeadline - Date.now()));
      await new Promise(resolve => setTimeout(resolve, backoffMs));
      continue;
    }
    throw error || Object.assign(new Error(`Failed to acquire kernel lock mutex: ${baseName}`), {code: 'EBUSY'});
  }
}

/**
 * Acquires authoritative OS kernel-enforced target mutex(es) (`FILE_FLAG_FIRST_PIPE_INSTANCE` named pipe on Windows,
 * abstract Unix domain socket on Linux, or `AF_INET` loopback TCP server + `rmdirSync`-only slot directories on macOS/BSD),
 * revalidating the complete authoritative key set post-acquisition to catch mid-wait symlink retargeting (Round 48 P1-01-R).
 *
 * Legacy migration boundary: All current MorphoGem writers coordinate through this authoritative kernel mutex in addition
 * to V1/V2 legacy bridge tickets and V3 flat workspace tickets. When upgrading across pre-kernel-mutex external executables,
 * drain or quiesce older unmodified writer processes before cutover so all active writers participate in the kernel mutex.
 */
async function acquireKernelTargetMutex(absPath, baseName, effDeadline) {
  for (;;) {
    const keys = resolveAuthoritativeTargetMutexKeysSync(absPath);
    const acquired = [];
    try {
      for (const k of keys) {
        acquired.push(await acquireSingleKernelTargetMutexKey(k, baseName, effDeadline));
      }
    } catch (err) {
      for (let i = acquired.length - 1; i >= 0; i--) {
        await acquired[i]().catch(ce => appendCleanupError(err, ce));
      }
      throw err;
    }
    // Revalidate complete authoritative key set AFTER acquiring `keys` (Round 48 P1-01-R):
    // if a symlink was retargeted while waiting, unwind in reverse order and retry within `effDeadline`!
    let postKeys = null;
    let postErr = null;
    try {
      postKeys = resolveAuthoritativeTargetMutexKeysSync(absPath);
    } catch (reErr) {
      postErr = reErr;
    }
    const keysUnchanged = Boolean(
      !postErr &&
      postKeys &&
      postKeys.length === keys.length &&
      postKeys.every((k, idx) => k === keys[idx])
    );
    if (!keysUnchanged) {
      for (let i = acquired.length - 1; i >= 0; i--) {
        await acquired[i]().catch(ce => {
          if (postErr) appendCleanupError(postErr, ce);
        });
      }
      if (postErr) throw postErr;
      if (Date.now() >= effDeadline) {
        const busyErr = new Error(`Timed out waiting for file lock: ${baseName}`);
        busyErr.code = 'EBUSY';
        throw busyErr;
      }
      continue;
    }
    return {
      acquiredMutexKeys: keys,
      releaseKernelMutex: async () => {
        let firstErr = null;
        for (let i = acquired.length - 1; i >= 0; i--) {
          try {
            await acquired[i]();
          } catch (e) {
            if (!firstErr) firstErr = e;
          }
        }
        if (firstErr) throw firstErr;
      },
    };
  }
}

function probeThreadBeaconAlive(pid, tid, beaconId) {
  return new Promise(resolve => {
    let settled = false;
    const finish = val => {
      if (!settled) {
        settled = true;
        resolve(val);
      }
    };
    try {
      const isTcp = usePosixTcpCoordination();
      const target = threadBeaconAddress(pid, tid, beaconId);
      if (isTcp && (!Number.isInteger(target.port) || target.port <= 0 || target.port > 65535)) {
        finish(true);
        return;
      }
      const sock = net.connect(target);
      const timer = setTimeout(() => {
        sock.destroy();
        finish(true);
      }, 150);
      // Strict `ECONNREFUSED`-only (and `ENOENT` on pipes) dead-holder invariant (`Round 49 P1-04`):
      sock.once('connect', () => {
        clearTimeout(timer);
        sock.destroy();
        finish(true);
      });
      sock.once('error', err => {
        clearTimeout(timer);
        sock.destroy();
        if (isTcp ? err?.code === 'ECONNREFUSED' : (err?.code === 'ENOENT' || err?.code === 'ECONNREFUSED')) {
          finish(false);
        } else {
          finish(true);
        }
      });
    } catch {
      finish(true);
    }
  });
}

function getGlobalActiveLockTokens() {
  if (!globalThis[ACTIVE_LOCK_TOKENS_SYMBOL]) {
    globalThis[ACTIVE_LOCK_TOKENS_SYMBOL] = new Set();
  }
  return globalThis[ACTIVE_LOCK_TOKENS_SYMBOL];
}

function getGlobalIssuedLockTokens() {
  if (!globalThis[ISSUED_LOCK_TOKENS_SYMBOL]) {
    globalThis[ISSUED_LOCK_TOKENS_SYMBOL] = new Set();
  }
  return globalThis[ISSUED_LOCK_TOKENS_SYMBOL];
}

function getGlobalReleasedLockTokens() {
  if (!globalThis[RELEASED_LOCK_TOKENS_SYMBOL]) {
    globalThis[RELEASED_LOCK_TOKENS_SYMBOL] = new Set();
  }
  return globalThis[RELEASED_LOCK_TOKENS_SYMBOL];
}

function getGlobalCommitTokens() {
  if (!globalThis[GLOBAL_COMMIT_TOKENS_SYMBOL]) {
    globalThis[GLOBAL_COMMIT_TOKENS_SYMBOL] = new Map();
  }
  return globalThis[GLOBAL_COMMIT_TOKENS_SYMBOL];
}

export function getFileCommitToken(destPath) {
  return getGlobalCommitTokens().get(fileLockKey(destPath)) || '';
}

const COMMIT_STAMP_SEAL_DIR = 'committed';

export async function readVerifiedCommitStamp(targetPath) {
  const abs = path.resolve(targetPath);
  const stampDir = path.join(path.dirname(abs), `.cstamp-${path.basename(abs)}.tok`);
  for (let attempt = 0; attempt < 4; attempt++) {
    let st;
    try {
      st = await fs.lstat(stampDir);
    } catch (e) {
      if (e?.code === 'ENOENT') return '';
      throw e;
    }
    if (st.isSymbolicLink() || !st.isDirectory()) {
      const err = new Error(`Refusing unrecognized file at commit stamp path: ${path.basename(stampDir)}`);
      err.code = 'EEXIST';
      throw err;
    }
    let names;
    try {
      names = await fs.readdir(stampDir);
    } catch (rdErr) {
      if (rdErr?.code === 'ENOENT') return '';
      if (rdErr?.code === 'ENOTDIR') {
        const err = new Error(`Refusing unrecognized file at commit stamp path: ${path.basename(stampDir)}`);
        err.code = 'EEXIST';
        throw err;
      }
      throw rdErr;
    }
    if (!names.length) return '';
    const parsedEntries = [];
    for (const name of names) {
      const m = COMMIT_STAMP_ENTRY_RE.exec(name);
      if (!m) {
        const err = new Error(`Refusing unrecognized directory contents at commit stamp path: ${path.basename(stampDir)}`);
        err.code = 'EEXIST';
        throw err;
      }
      let entrySt;
      try {
        entrySt = await fs.lstat(path.join(stampDir, name));
      } catch (entryErr) {
        if (entryErr?.code === 'ENOENT') continue;
        throw entryErr;
      }
      if (entrySt.isSymbolicLink() || !entrySt.isDirectory()) {
        const err = new Error(`Refusing non-directory entry at commit stamp path: ${path.basename(stampDir)}`);
        err.code = 'EEXIST';
        throw err;
      }
      parsedEntries.push({name, seq: Number(m[1]), token: m[2]});
    }
    if (parsedEntries.length) {
      parsedEntries.sort((a, b) => a.seq - b.seq || a.name.localeCompare(b.name));
      // Return only the latest SEALED (`committed`) entry (`Round 56 P2-01`), skipping any unsealed
      // prepared entry left behind by an aborted write whose rollback could not verify directory ownership!
      for (let idx = parsedEntries.length - 1; idx >= 0; idx--) {
        const item = parsedEntries[idx];
        const sealPath = path.join(stampDir, item.name, COMMIT_STAMP_SEAL_DIR);
        let sealSt = null;
        try {
          sealSt = await fs.lstat(sealPath);
        } catch (sealErr) {
          if (sealErr?.code === 'ENOENT') continue;
          throw sealErr;
        }
        if (sealSt.isSymbolicLink() || !sealSt.isDirectory()) {
          const err = new Error(`Refusing non-directory seal at commit stamp path: ${path.basename(stampDir)}`);
          err.code = 'EEXIST';
          throw err;
        }
        return item.token;
      }
      return '';
    }
  }
  return '';
}

const isCommitStampFile = p => /^\.cstamp-.*\.tok$/i.test(path.basename(p));

async function writeVerifiedCommitStamp(abs, commitToken, {onPrepared = null, sealImmediately = false} = {}) {
  const dir = path.dirname(abs);
  const stampDir = path.join(dir, `.cstamp-${path.basename(abs)}.tok`);
  // Pure `fs.mkdir` + `fs.rmdir` two-phase atomic publish (`mgcs1-<seq>-<token>` -> `mgcs1-<seq>-<token>/committed`):
  // ZERO `fs.rename` and ZERO `fs.unlink`, and prepared entries NEVER become authoritative until sealed (`Round 56 P2-01`).
  return withFileWriteLock(stampDir, async () => {
    let createdStampDir = false;
    let stampDirStat = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      let st = null;
      try {
        st = await fs.lstat(stampDir);
      } catch (e) {
        if (e?.code !== 'ENOENT') throw e;
      }
      if (!st) {
        try {
          await fs.mkdir(stampDir);
          let createdSt = null;
          try {
            createdSt = await fs.lstat(stampDir);
          } catch (statErr) {
            if (statErr?.code === 'ENOENT') continue;
            throw statErr;
          }
          if (!createdSt || createdSt.isSymbolicLink() || !createdSt.isDirectory()) {
            const err = new Error(`Refusing unrecognized file at commit stamp path: ${path.basename(stampDir)}`);
            err.code = 'EEXIST';
            throw err;
          }
          createdStampDir = true;
          stampDirStat = createdSt;
          if (typeof onPrepared === 'function') {
            onPrepared({
              stampDir,
              stampDirStat,
              entryName: '',
              entryPath: '',
              entryStat: null,
              entryStatError: null,
              createdStampDir: true,
              sealed: false,
            });
          }
          break;
        } catch (mkErr) {
          if (mkErr?.code !== 'EEXIST') throw mkErr;
          let reSt = null;
          try {
            reSt = await fs.lstat(stampDir);
          } catch (reErr) {
            if (reErr?.code === 'ENOENT') continue;
            throw reErr;
          }
          if (reSt.isSymbolicLink() || !reSt.isDirectory()) {
            const err = new Error(`Refusing unrecognized file at commit stamp path: ${path.basename(stampDir)}`);
            err.code = 'EEXIST';
            throw err;
          }
          stampDirStat = reSt;
          break;
        }
      }
      if (st.isSymbolicLink() || !st.isDirectory()) {
        const err = new Error(`Refusing unrecognized file at commit stamp path: ${path.basename(stampDir)}`);
        err.code = 'EEXIST';
        throw err;
      }
      stampDirStat = st;
      break;
    }

    let names;
    try {
      names = await fs.readdir(stampDir);
    } catch (rdErr) {
      if (rdErr?.code === 'ENOTDIR' || rdErr?.code === 'ENOENT') {
        const err = new Error(`Refusing unrecognized file at commit stamp path: ${path.basename(stampDir)}`);
        err.code = 'EEXIST';
        throw err;
      }
      throw rdErr;
    }
    let maxSeq = 0;
    const existingEntries = [];
    for (const name of names) {
      const m = COMMIT_STAMP_ENTRY_RE.exec(name);
      if (!m) {
        const err = new Error(`Refusing unrecognized directory contents at commit stamp path: ${path.basename(stampDir)}`);
        err.code = 'EEXIST';
        throw err;
      }
      let entrySt;
      try {
        entrySt = await fs.lstat(path.join(stampDir, name));
      } catch (entryErr) {
        if (entryErr?.code === 'ENOENT') continue;
        throw entryErr;
      }
      if (entrySt.isSymbolicLink() || !entrySt.isDirectory()) {
        const err = new Error(`Refusing non-directory entry at commit stamp path: ${path.basename(stampDir)}`);
        err.code = 'EEXIST';
        throw err;
      }
      const seq = Number(m[1]);
      if (seq > maxSeq) maxSeq = seq;
      existingEntries.push({name, seq, token: m[2]});
    }
    let priorCommitToken = '';
    if (existingEntries.length > 0) {
      existingEntries.sort((a, b) => a.seq - b.seq || a.name.localeCompare(b.name));
      for (let idx = existingEntries.length - 1; idx >= 0; idx--) {
        const item = existingEntries[idx];
        const sealPath = path.join(stampDir, item.name, COMMIT_STAMP_SEAL_DIR);
        let sealSt = null;
        try {
          sealSt = await fs.lstat(sealPath);
        } catch (sealErr) {
          if (sealErr?.code === 'ENOENT') continue;
          throw sealErr;
        }
        if (sealSt.isSymbolicLink() || !sealSt.isDirectory()) {
          const err = new Error(`Refusing non-directory seal at commit stamp path: ${path.basename(stampDir)}`);
          err.code = 'EEXIST';
          throw err;
        }
        priorCommitToken = item.token;
        break;
      }
    }
    const nextSeq = String(maxSeq + 1).padStart(12, '0');
    const entryName = `mgcs1-${nextSeq}-${commitToken}`;
    const newEntryPath = path.join(stampDir, entryName);
    try {
      await fs.mkdir(newEntryPath);
    } catch (mkEntryErr) {
      if (mkEntryErr?.code === 'ENOTDIR' || mkEntryErr?.code === 'ENOENT') {
        const err = new Error(`Refusing unrecognized file at commit stamp path: ${path.basename(stampDir)}`);
        err.code = 'EEXIST';
        throw err;
      }
      throw mkEntryErr;
    }
    let entryStat = null;
    let entryStatError = null;
    try {
      entryStat = await fs.lstat(newEntryPath);
      if (!entryStat || entryStat.isSymbolicLink() || !entryStat.isDirectory()) {
        const err = new Error(`Refusing non-directory entry at commit stamp path: ${path.basename(stampDir)}`);
        err.code = 'EEXIST';
        entryStat = null;
        entryStatError = err;
      }
    } catch (statEntryErr) {
      entryStatError = statEntryErr;
    }
    const prepared = {
      stampDir,
      stampDirStat,
      entryName,
      entryPath: newEntryPath,
      entryStat,
      entryStatError,
      createdStampDir,
      priorCommitToken,
      sealed: false,
    };
    if (typeof onPrepared === 'function') {
      onPrepared(prepared);
    }
    if (sealImmediately) {
      if (entryStatError) throw entryStatError;
      await fs.mkdir(path.join(newEntryPath, COMMIT_STAMP_SEAL_DIR));
      prepared.sealed = true;
    }
    return prepared;
  });
}

function matchesVerifiedDirectoryIdentity(expectedSt, actualSt) {
  if (!expectedSt || !actualSt || actualSt.isSymbolicLink() || !actualSt.isDirectory()) return false;
  if (!(Number.isFinite(expectedSt.ino) && expectedSt.ino > 0)) return false;
  if (!(Number.isFinite(actualSt.ino) && actualSt.ino > 0)) return false;
  if (actualSt.ino !== expectedSt.ino) return false;
  if (Number.isFinite(expectedSt.dev) && Number.isFinite(actualSt.dev) && actualSt.dev !== expectedSt.dev) {
    return false;
  }
  return true;
}

async function sealPreparedCommitStamp(preparedStamp) {
  if (!preparedStamp?.stampDir || !preparedStamp?.entryPath) return;
  if (preparedStamp.entryStatError) throw preparedStamp.entryStatError;
  await withFileWriteLock(preparedStamp.stampDir, async () => {
    const curDirSt = await fs.lstat(preparedStamp.stampDir);
    if (curDirSt.isSymbolicLink() || !curDirSt.isDirectory()) {
      const err = new Error(`Refusing unrecognized file at commit stamp path: ${path.basename(preparedStamp.stampDir)}`);
      err.code = 'EEXIST';
      throw err;
    }
    if (Number.isFinite(preparedStamp.stampDirStat?.ino) && preparedStamp.stampDirStat.ino > 0 &&
        !matchesVerifiedDirectoryIdentity(preparedStamp.stampDirStat, curDirSt)) {
      const err = new Error(`Commit stamp directory changed before commit seal: ${path.basename(preparedStamp.stampDir)}`);
      err.code = 'EBUSY';
      throw err;
    }
    const curEntrySt = await fs.lstat(preparedStamp.entryPath);
    if (curEntrySt.isSymbolicLink() || !curEntrySt.isDirectory()) {
      const err = new Error(`Refusing non-directory entry at commit stamp path: ${path.basename(preparedStamp.stampDir)}`);
      err.code = 'EEXIST';
      throw err;
    }
    if (Number.isFinite(preparedStamp.entryStat?.ino) && preparedStamp.entryStat.ino > 0 &&
        !matchesVerifiedDirectoryIdentity(preparedStamp.entryStat, curEntrySt)) {
      const err = new Error(`Commit stamp entry changed before commit seal: ${path.basename(preparedStamp.stampDir)}`);
      err.code = 'EBUSY';
      throw err;
    }
    await fs.mkdir(path.join(preparedStamp.entryPath, COMMIT_STAMP_SEAL_DIR));
    preparedStamp.sealed = true;
  });
}

async function rollbackPreparedCommitStamp(preparedStamp) {
  if (!preparedStamp?.stampDir) return;
  if (!preparedStamp.entryName && !preparedStamp.createdStampDir) return;
  await withFileWriteLock(preparedStamp.stampDir, async () => {
    if (preparedStamp.entryStatError) {
      throw preparedStamp.entryStatError;
    }
    let curDirSt;
    try {
      curDirSt = await fs.lstat(preparedStamp.stampDir);
    } catch (e) {
      if (e?.code === 'ENOENT') return;
      throw e;
    }
    // Validate parent directory ownership FIRST before removing any stamp entry or directory (`Round 55 P2-01` & `Round 56 P2-01`)!
    // Whenever reliable directory inode identity cannot be established or no longer matches, preserve conservatively
    // AND throw an explicit rollback error so incomplete cleanup is reported in `cleanupErrors`!
    if (!matchesVerifiedDirectoryIdentity(preparedStamp.stampDirStat, curDirSt)) {
      const ownErr = new Error(
        `Cannot verify reliable directory ownership to roll back prepared commit stamp: ${path.basename(preparedStamp.stampDir)}`
      );
      ownErr.code = 'EPERM';
      throw ownErr;
    }

    let names;
    try {
      names = await fs.readdir(preparedStamp.stampDir);
    } catch (e) {
      if (e?.code === 'ENOENT') return;
      throw e;
    }
    const parsedEntries = [];
    for (const name of names) {
      const m = COMMIT_STAMP_ENTRY_RE.exec(name);
      if (!m) {
        const contentsErr = new Error(
          `Refused commit-stamp rollback due to unrecognized directory contents: ${path.basename(preparedStamp.stampDir)}`
        );
        contentsErr.code = 'EPERM';
        throw contentsErr;
      }
      parsedEntries.push({name, seq: Number(m[1])});
    }
    if (preparedStamp.entryName && preparedStamp.entryPath && parsedEntries.length > 0) {
      parsedEntries.sort((a, b) => a.seq - b.seq || a.name.localeCompare(b.name));
      if (parsedEntries.at(-1).name !== preparedStamp.entryName) return;
      let entrySt = null;
      try {
        entrySt = await fs.lstat(preparedStamp.entryPath);
      } catch (entryStatErr) {
        if (entryStatErr?.code !== 'ENOENT') throw entryStatErr;
      }
      if (entrySt) {
        if (!matchesVerifiedDirectoryIdentity(preparedStamp.entryStat, entrySt)) {
          const entryOwnErr = new Error(
            `Cannot verify prepared commit-stamp entry ownership for rollback: ${path.basename(preparedStamp.stampDir)}`
          );
          entryOwnErr.code = 'EPERM';
          throw entryOwnErr;
        }
        try {
          await fs.rmdir(path.join(preparedStamp.entryPath, COMMIT_STAMP_SEAL_DIR));
        } catch (sealRmErr) {
          if (sealRmErr?.code !== 'ENOENT') throw sealRmErr;
        }
        try {
          await fs.rmdir(preparedStamp.entryPath);
        } catch (rmErr) {
          if (rmErr?.code !== 'ENOENT') throw rmErr;
        }
      }
    }
    if (preparedStamp.createdStampDir === true) {
      let postDirSt;
      try {
        postDirSt = await fs.lstat(preparedStamp.stampDir);
      } catch (e) {
        if (e?.code === 'ENOENT') return;
        throw e;
      }
      if (!matchesVerifiedDirectoryIdentity(preparedStamp.stampDirStat, postDirSt)) {
        const postOwnErr = new Error(
          `Cannot verify created commit-stamp directory ownership after entry removal: ${path.basename(preparedStamp.stampDir)}`
        );
        postOwnErr.code = 'EPERM';
        throw postOwnErr;
      }
      try {
        const rem = await fs.readdir(preparedStamp.stampDir);
        if (rem.length === 0) {
          await fs.rmdir(preparedStamp.stampDir);
        }
      } catch (dirErr) {
        if (dirErr?.code !== 'ENOENT' && dirErr?.code !== 'ENOTEMPTY') throw dirErr;
      }
    }
  });
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e?.code === 'EPERM';
  }
}

async function isLockHolderAlive(parsed, activeTokens) {
  if (!parsed || !Number.isInteger(parsed.pid) || parsed.pid <= 0) return false;
  if (parsed.pid !== process.pid) {
    if (!isProcessAlive(parsed.pid)) return false;
    // Foreign OS process is alive: if the ticket carries a kernel pipe thread beacon (`beaconId`),
    // probe it so an independent Node process ALSO reclaims tickets orphaned by `Worker.terminate()`
    // inside a still-running foreign host process (Round 44 P2-01)!
    if (parsed.tid !== null && parsed.tid !== undefined && parsed.beaconId) {
      return await probeThreadBeaconAlive(parsed.pid, parsed.tid, parsed.beaconId);
    }
    return true;
  }
  if (activeTokens.has(parsed.token)) return true;
  // ONLY treat a same-PID token missing from `activeTokens` as released when THIS exact JS context
  // (`globalThis`) actually issued that token (Round 43 P1-01).
  if (getGlobalIssuedLockTokens().has(parsed.token)) return false;
  // Token was issued by another execution context / worker thread in `process.pid`:
  if (parsed.tid !== null && parsed.tid !== undefined && parsed.tid !== currentThreadId && parsed.beaconId) {
    return await probeThreadBeaconAlive(parsed.pid, parsed.tid, parsed.beaconId);
  }
  return true;
}

function defaultLockTimeoutMs() {
  const raw = Number(process.env.MORPHOGEM_FILE_LOCK_TIMEOUT_MS);
  if (Number.isFinite(raw) && raw >= 20 && raw <= 120000) return Math.floor(raw);
  return 15000;
}

function appendCleanupError(targetErr, cleanupErr) {
  if (!targetErr || typeof targetErr !== 'object' || !cleanupErr) return;
  const prev = Array.isArray(targetErr.cleanupErrors) ? targetErr.cleanupErrors : [];
  targetErr.cleanupErrors = [...prev, cleanupErr];
}

function isRetryableLockIoError(err) {
  return (err?.code === 'EBUSY' || err?.code === 'EPERM' || err?.code === 'EACCES') && err?.ownershipRefused !== true;
}

function hasReliableDirInode(st) {
  return Boolean(st && !st.isSymbolicLink() && st.isDirectory() && Number.isFinite(st.ino) && st.ino > 0);
}

function lockTagForBaseName(baseName) {
  const norm = process.platform === 'win32' ? String(baseName).toLowerCase() : String(baseName);
  return sha256Hex(Buffer.from(norm)).slice(0, 16);
}

export async function resolveLockTicketPrefix(targetPath) {
  const abs = path.resolve(targetPath);
  const dir = path.dirname(abs);
  const baseName = path.basename(abs);
  const baseTag = lockTagForBaseName(baseName);
  const prefix = `.mglk-${baseTag}-`;
  const bootDir = path.join(dir, `.lock-boot-${baseTag}.lck`);
  const lockDir = path.join(dir, `.lock-${baseName}.lck`);
  const legacyTstoreDir = path.join(dir, `.mglk-tstore-${baseName}.lck`);
  const reclaimDir = path.join(dir, `.reclaim-${baseName}.lck`);
  return {
    abs,
    dir,
    baseName,
    baseTag,
    targetTag: baseTag,
    shardDir: dir,
    prefix,
    bootDir,
    lockDir,
    legacyTstoreDir,
    reclaimDir,
    ledgerRoot: dir,
  };
}

function isRetryableStatError(err) {
  return (
    err?.code === 'EIO' ||
    err?.code === 'EBUSY' ||
    err?.code === 'EPERM' ||
    err?.code === 'EACCES' ||
    err?.code === 'EMFILE' ||
    err?.code === 'ENFILE' ||
    err?.code === 'EAGAIN'
  );
}

function matchesExpectedDirIdentity(expectedStat, curSt) {
  if (!curSt || curSt.isSymbolicLink() || !curSt.isDirectory()) return false;
  if (!expectedStat) return true;
  if (hasReliableDirInode(expectedStat) && hasReliableDirInode(curSt)) {
    return (
      expectedStat.ino === curSt.ino &&
      expectedStat.dev === curSt.dev &&
      expectedStat.birthtimeMs === curSt.birthtimeMs
    );
  }
  // Weak directory inode (`ino === 0`, P2-04): still reject positively established `dev` or `birthtimeMs` mismatches!
  if (
    Number.isFinite(expectedStat.dev) &&
    expectedStat.dev > 0 &&
    Number.isFinite(curSt.dev) &&
    curSt.dev > 0 &&
    expectedStat.dev !== curSt.dev
  ) {
    return false;
  }
  if (
    Number.isFinite(expectedStat.birthtimeMs) &&
    expectedStat.birthtimeMs > 0 &&
    Number.isFinite(curSt.birthtimeMs) &&
    curSt.birthtimeMs > 0 &&
    Math.abs(expectedStat.birthtimeMs - curSt.birthtimeMs) > 1
  ) {
    return false;
  }
  return true;
}

function checkOwnedDirContinuitySync(targetDir, expectedStat) {
  let curSt;
  try {
    curSt = fsSync.lstatSync(targetDir);
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
      return {owned: false, confirmedMismatch: true, error: null, stat: null};
    }
    return {owned: false, confirmedMismatch: false, error: err, stat: null};
  }
  if (!curSt || curSt.isSymbolicLink() || !curSt.isDirectory()) {
    return {owned: false, confirmedMismatch: true, error: null, stat: curSt || null};
  }
  const match = matchesExpectedDirIdentity(expectedStat, curSt);
  return {owned: match, confirmedMismatch: !match, error: null, stat: curSt};
}

async function checkOwnedDirContinuityOnce(targetDir, expectedStat) {
  let curSt;
  try {
    curSt = await fs.lstat(targetDir);
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
      return {owned: false, confirmedMismatch: true, error: null};
    }
    return {owned: false, confirmedMismatch: false, error: err};
  }
  if (!curSt || curSt.isSymbolicLink() || !curSt.isDirectory()) {
    return {owned: false, confirmedMismatch: true, error: null};
  }
  const match = matchesExpectedDirIdentity(expectedStat, curSt);
  return {owned: match, confirmedMismatch: !match, error: null};
}

async function inspectOwnedAcqContinuity(acqDir, expectedAcqStat, {attempts = 6, baseDelayMs = 6} = {}) {
  let lastRes = {owned: false, confirmedMismatch: false, error: null};
  for (let i = 0; i < attempts; i++) {
    lastRes = await checkOwnedDirContinuityOnce(acqDir, expectedAcqStat);
    if (lastRes.owned || lastRes.confirmedMismatch) return lastRes;
    if (!isRetryableStatError(lastRes.error) || i === attempts - 1) return lastRes;
    await new Promise(resolve => setTimeout(resolve, baseDelayMs * (i + 1)));
  }
  return lastRes;
}

async function verifyOwnedAcqContinuity(acqDir, expectedAcqStat) {
  const res = await inspectOwnedAcqContinuity(acqDir, expectedAcqStat);
  return res.owned;
}

async function inspectBridgeContainerOnce(
  containerDir,
  expectedStat,
  {allowUnreadableReaddirIfInodeMatches = false} = {}
) {
  if (!expectedStat) return {valid: true, confirmedReplaced: false, error: null};
  const ownRes = await checkOwnedDirContinuityOnce(containerDir, expectedStat);
  if (ownRes.confirmedMismatch) {
    return {valid: false, confirmedReplaced: true, error: null};
  }
  if (!ownRes.owned) {
    return {valid: false, confirmedReplaced: false, error: ownRes.error};
  }
  let names;
  try {
    names = await fs.readdir(containerDir);
  } catch (rdErr) {
    if (rdErr?.code === 'ENOENT' || rdErr?.code === 'ENOTDIR') {
      return {valid: false, confirmedReplaced: true, error: null};
    }
    if (allowUnreadableReaddirIfInodeMatches) {
      return {valid: true, confirmedReplaced: false, error: null};
    }
    return {valid: false, confirmedReplaced: false, error: rdErr};
  }
  if (names.length === 0) {
    return {valid: false, confirmedReplaced: true, error: null};
  }
  return {valid: true, confirmedReplaced: false, error: null};
}

async function inspectBridgeContainer(containerDir, expectedStat, {attempts = 6, baseDelayMs = 6} = {}) {
  if (!expectedStat) return {valid: true, confirmedReplaced: false, error: null};
  let lastRes = {valid: false, confirmedReplaced: false, error: null};
  for (let i = 0; i < attempts; i++) {
    lastRes = await inspectBridgeContainerOnce(containerDir, expectedStat);
    if (lastRes.valid || lastRes.confirmedReplaced) return lastRes;
    if (!isRetryableStatError(lastRes.error) || i === attempts - 1) return lastRes;
    await new Promise(resolve => setTimeout(resolve, baseDelayMs * (i + 1)));
  }
  return lastRes;
}

async function verifyNonEmptyBridgeContainer(containerDir, expectedStat) {
  const res = await inspectBridgeContainer(containerDir, expectedStat);
  return res.valid;
}

async function mkdirWithRetry(
  dirPath,
  {attempts = 6, baseDelayMs = 6, verifyOwnedAcq = null, verifyContainer = null} = {}
) {
  let lastErr = null;
  for (let i = 0; i < attempts; i++) {
    if (verifyContainer?.expectedStat) {
      // Revalidate container identity on EVERY retry attempt — including persistent-`readdir`-`EIO`
      // release fallbacks! — so an `EBUSY` retry NEVER populates a replacement empty directory (Round 45 P2-02)!
      const cRes = await inspectBridgeContainerOnce(verifyContainer.containerDir, verifyContainer.expectedStat, {
        allowUnreadableReaddirIfInodeMatches: Boolean(verifyContainer.allowUnreadableReaddirIfInodeMatches),
      });
      if (cRes.confirmedReplaced) {
        const repErr = new Error(`Refusing write into replaced or emptied ticket container: ${path.basename(verifyContainer.containerDir)}`);
        repErr.code = 'EEXIST';
        repErr.ownershipRefused = true;
        repErr.bridgeContainerReplaced = true;
        throw repErr;
      }
      if (!cRes.valid) {
        if (isRetryableStatError(cRes.error) && i < attempts - 1) {
          lastErr = cRes.error;
          await new Promise(resolve => setTimeout(resolve, baseDelayMs * (i + 1)));
          continue;
        }
        if (verifyContainer.allowReleaseFallback) {
          try {
            await mkdirWithRetry(dirPath, {
              attempts,
              baseDelayMs,
              verifyOwnedAcq,
              verifyContainer: {
                ...verifyContainer,
                allowReleaseFallback: false,
                allowUnreadableReaddirIfInodeMatches: true,
              },
            });
          } catch (fbErr) {
            if (fbErr?.ownershipRefused) cRes.error.ownershipRefused = true;
            if (fbErr?.bridgeContainerReplaced) cRes.error.bridgeContainerReplaced = true;
            appendCleanupError(cRes.error, fbErr);
          }
        }
        throw cRes.error;
      }
    }
    if (verifyOwnedAcq) {
      const ownRes = await checkOwnedDirContinuityOnce(verifyOwnedAcq.acqDir, verifyOwnedAcq.acqStat);
      if (ownRes.confirmedMismatch) {
        const repErr = new Error(`Refusing to release replaced or missing ticket lease: ${path.basename(verifyOwnedAcq.acqDir)}`);
        repErr.code = 'EEXIST';
        repErr.ownershipRefused = true;
        throw repErr;
      }
      if (!ownRes.owned) {
        if (isRetryableStatError(ownRes.error) && i < attempts - 1) {
          lastErr = ownRes.error;
          await new Promise(resolve => setTimeout(resolve, baseDelayMs * (i + 1)));
          continue;
        }
        try {
          await mkdirWithRetry(dirPath, {
            attempts,
            baseDelayMs,
            verifyOwnedAcq: null,
            verifyContainer: verifyContainer
              ? {
                  ...verifyContainer,
                  allowReleaseFallback: false,
                  allowUnreadableReaddirIfInodeMatches: Boolean(verifyContainer.allowUnreadableReaddirIfInodeMatches),
                }
              : null,
          });
        } catch (fallbackMkErr) {
          if (fallbackMkErr?.ownershipRefused) ownRes.error.ownershipRefused = true;
          if (fallbackMkErr?.bridgeContainerReplaced) ownRes.error.bridgeContainerReplaced = true;
          appendCleanupError(ownRes.error, fallbackMkErr);
        }
        throw ownRes.error;
      }
    }
    try {
      await fs.mkdir(dirPath);
      return;
    } catch (err) {
      if (err?.code === 'EEXIST') return;
      if (!isRetryableLockIoError(err) || i === attempts - 1) {
        throw err;
      }
      lastErr = err;
      await new Promise(resolve => setTimeout(resolve, baseDelayMs * (i + 1)));
    }
  }
  if (lastErr) throw lastErr;
}

function decodeInitLockPid(st) {
  if (!st) return 0;
  const sec = Math.floor(Number(st.mtimeMs) / 1000);
  const pid = sec - INIT_LOCK_MTIME_BASE_SEC;
  return (pid >= 1 && pid <= INIT_LOCK_MAX_PID) ? pid : 0;
}

function hasAbandonedUtimesSentinel(st) {
  if (!st) return false;
  return Math.floor(Number(st.mtimeMs) / 1000) === ABANDONED_LOCK_MTIME_SEC;
}

async function hasStuckLegacyReclaimGuard(reclaimDir) {
  let st;
  try {
    st = await fs.lstat(reclaimDir);
  } catch (e) {
    if (e?.code === 'ENOENT') return false;
    return true;
  }
  if (st.isSymbolicLink() || !st.isDirectory()) return true;
  let names;
  try {
    names = await fs.readdir(reclaimDir);
  } catch {
    return true;
  }
  return names.some(n => LEGACY_LOCK_OWNER_RE.test(n));
}

async function ensureFlatLockBootstrapped(bootDir) {
  try {
    await fs.mkdir(bootDir);
  } catch (e) {
    if (e?.code !== 'EEXIST') throw e;
  }
  const st = await fs.lstat(bootDir);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    const err = new Error(`Refusing unrecognized file at lock bootstrap path: ${path.basename(bootDir)}`);
    err.code = 'EEXIST';
    throw err;
  }
}

async function hasFlatLockBootstrapOrTickets(bootDir, shardDir, prefix) {
  const bootSt = await fs.lstat(bootDir).catch(() => null);
  if (bootSt) {
    if (bootSt.isSymbolicLink() || !bootSt.isDirectory()) {
      const err = new Error(`Refusing unrecognized file at lock bootstrap path: ${path.basename(bootDir)}`);
      err.code = 'EEXIST';
      throw err;
    }
    return true;
  }
  const names = await fs.readdir(shardDir).catch(() => []);
  return names.some(n => n.startsWith(prefix));
}

async function isTicketReleased(t, releasedTokens, activeTokens) {
  if (t.acq) {
    const hasOwnerRel = t.rels.some(r => (
      r.pid === t.acq.pid &&
      (r.tid ?? null) === (t.acq.tid ?? null) &&
      r.token === t.acq.token
    ));
    if (
      hasOwnerRel ||
      hasAbandonedUtimesSentinel(t.acq.st) ||
      releasedTokens.has(t.acq.token)
    ) {
      return true;
    }
    return !(await isLockHolderAlive(t.acq, activeTokens));
  }
  return Boolean(
    t.rels.length > 0 ||
    (t.sealSt && hasAbandonedUtimesSentinel(t.sealSt)) ||
    (t.seqSt && hasAbandonedUtimesSentinel(t.seqSt))
  );
}

async function isTicketMapActive(tickets, activeTokens) {
  const releasedTokens = getGlobalReleasedLockTokens();
  for (const t of tickets.values()) {
    if (!t.seqSt && !t.sealSt && !t.acq && t.rels.length === 0) continue;
    if (await isTicketReleased(t, releasedTokens, activeTokens)) continue;
    if (t.acq) return true;
    let anyPrepAlive = false;
    for (const p of t.preps.values()) {
      if (t.drops.has(p.token) || hasAbandonedUtimesSentinel(p.st) || releasedTokens.has(p.token)) continue;
      if (await isLockHolderAlive(p, activeTokens)) {
        anyPrepAlive = true;
        break;
      }
    }
    if (anyPrepAlive) return true;
    if (t.preps.size === 0 && t.seqSt) {
      const legacyPid = decodeInitLockPid(t.seqSt);
      if (legacyPid > 0 && isProcessAlive(legacyPid)) return true;
    }
  }
  return false;
}

async function parseInlineV2ContainerEntries(containerDir, names, {allowLegacyV1 = false} = {}) {
  let hasInlineV2Marker = false;
  const legacyOwners = [];
  const inlineTickets = new Map();
  const getInlineTicket = seq => {
    let t = inlineTickets.get(seq);
    if (!t) {
      t = {seq, preps: new Map(), drops: new Set(), seqSt: null, sealSt: null, acq: null, rels: []};
      inlineTickets.set(seq, t);
    }
    return t;
  };

  for (const name of names) {
    let entrySt;
    try {
      entrySt = await fs.lstat(path.join(containerDir, name));
    } catch (entryErr) {
      if (entryErr?.code === 'ENOENT') continue;
      throw entryErr;
    }
    if (entrySt.isSymbolicLink() || !entrySt.isDirectory()) {
      const err = new Error(`Refusing non-regular lock path: ${path.basename(containerDir)}`);
      err.code = 'EISDIR';
      throw err;
    }
    if (name === LOCK_V2_MARKER) {
      hasInlineV2Marker = true;
      continue;
    }
    if (allowLegacyV1) {
      const mLeg = LEGACY_LOCK_OWNER_RE.exec(name);
      if (mLeg) {
        const pid = Number(mLeg[1]);
        if (!Number.isInteger(pid) || pid <= 0 || legacyOwners.length > 0) {
          const err = new Error(`Refusing non-regular lock path: ${path.basename(containerDir)}`);
          err.code = 'EISDIR';
          throw err;
        }
        legacyOwners.push({pid, tid: null, token: mLeg[2]});
        continue;
      }
    }
    const parsedOwner = parseOwnerTicketSuffix(name);
    if (parsedOwner) {
      if (parsedOwner.kind === 'prep') {
        getInlineTicket(parsedOwner.seq).preps.set(parsedOwner.token, {
          pid: parsedOwner.pid,
          tid: parsedOwner.tid,
          beaconId: parsedOwner.beaconId,
          token: parsedOwner.token,
          st: entrySt,
        });
        continue;
      }
      if (parsedOwner.kind === 'drop') {
        getInlineTicket(parsedOwner.seq).drops.add(parsedOwner.token);
        continue;
      }
      if (parsedOwner.kind === 'acq') {
        const t = getInlineTicket(parsedOwner.seq);
        if (t.acq) {
          const err = new Error(`Refusing non-regular lock path: ${path.basename(containerDir)}`);
          err.code = 'EISDIR';
          throw err;
        }
        t.acq = {
          pid: parsedOwner.pid,
          tid: parsedOwner.tid,
          beaconId: parsedOwner.beaconId,
          token: parsedOwner.token,
          st: entrySt,
        };
        continue;
      }
      if (parsedOwner.kind === 'rel') {
        getInlineTicket(parsedOwner.seq).rels.push({
          pid: parsedOwner.pid,
          tid: parsedOwner.tid,
          token: parsedOwner.token,
        });
        continue;
      }
    }
    const mSeq = INLINE_SEQ_RE.exec(name);
    if (mSeq && Number(mSeq[1]) > 0) {
      getInlineTicket(Number(mSeq[1])).seqSt = entrySt;
      continue;
    }
    const mSeal = INLINE_SEAL_RE.exec(name);
    if (mSeal && Number(mSeal[1]) > 0) {
      getInlineTicket(Number(mSeal[1])).sealSt = entrySt;
      continue;
    }
    const err = new Error(`Refusing non-regular lock path: ${path.basename(containerDir)}`);
    err.code = 'EISDIR';
    throw err;
  }

  return {hasInlineV2Marker, legacyOwners, inlineTickets};
}

async function hasValidBootDirectory(bootDir) {
  const bootSt = await fs.lstat(bootDir).catch(() => null);
  return Boolean(bootSt && !bootSt.isSymbolicLink() && bootSt.isDirectory());
}

async function inspectLegacyRound40TstoreDir(legacyTstoreDir, bootDir, activeTokens) {
  let st;
  try {
    st = await fs.lstat(legacyTstoreDir);
  } catch (e) {
    if (e?.code === 'ENOENT') {
      return {exists: false, sealedFlat: false, uninitializedEmpty: false, active: false, st: null};
    }
    throw e;
  }
  if (st.isSymbolicLink()) {
    const err = new Error(`Refusing unrecognized file at ticket store path: ${path.basename(legacyTstoreDir)}`);
    err.code = 'EEXIST';
    throw err;
  }
  if (st.isFile()) {
    // 0-byte exclusive seal file alongside a verified `bootDir` requires ZERO `fs.readFile` syscalls
    // and recovers cleanly from interrupted `ENOSPC` seal creation (Round 45 P1-01 & P2-03)!
    if (st.size === 0 && await hasValidBootDirectory(bootDir)) {
      return {exists: false, sealedFlat: true, uninitializedEmpty: false, active: false, st};
    }
    let content = '';
    try {
      content = await fs.readFile(legacyTstoreDir, 'utf8');
    } catch (rfErr) {
      if (rfErr?.code === 'ENOENT') {
        return {exists: false, sealedFlat: false, uninitializedEmpty: false, active: false, st: null};
      }
      throw rfErr;
    }
    if (content === FLAT_TSTORE_SEAL_CONTENT || (content === '' && await hasValidBootDirectory(bootDir))) {
      return {exists: false, sealedFlat: true, uninitializedEmpty: false, active: false, st};
    }
    const err = new Error(`Refusing unrecognized file at ticket store path: ${path.basename(legacyTstoreDir)}`);
    err.code = 'EEXIST';
    throw err;
  }
  if (!st.isDirectory()) {
    const err = new Error(`Refusing unrecognized file at ticket store path: ${path.basename(legacyTstoreDir)}`);
    err.code = 'EEXIST';
    throw err;
  }
  let names;
  try {
    names = await fs.readdir(legacyTstoreDir);
  } catch (rdErr) {
    if (rdErr?.code === 'ENOENT') {
      return {exists: false, sealedFlat: false, uninitializedEmpty: false, active: false, st: null};
    }
    if (rdErr?.code === 'ENOTDIR') {
      const err = new Error(`Refusing unrecognized file at ticket store path: ${path.basename(legacyTstoreDir)}`);
      err.code = 'EEXIST';
      throw err;
    }
    throw rdErr;
  }
  if (names.length === 0) {
    return {exists: true, sealedFlat: false, uninitializedEmpty: true, active: false, st};
  }
  const {inlineTickets} = await parseInlineV2ContainerEntries(legacyTstoreDir, names, {allowLegacyV1: false});
  const active = inlineTickets.size > 0 && await isTicketMapActive(inlineTickets, activeTokens);
  return {exists: true, sealedFlat: false, uninitializedEmpty: false, active, st};
}

async function ensureLegacyTstoreSealedOrInspect(legacyTstoreDir, bootDir, activeTokens) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const cur = await inspectLegacyRound40TstoreDir(legacyTstoreDir, bootDir, activeTokens);
    if (cur.sealedFlat || cur.exists) return cur;
    try {
      // 0-byte kernel-atomic `O_CREAT | O_EXCL` seal (`flag: 'wx'`) allocates no content blocks and
      // remains recoverable via `bootDir` even if interrupted immediately after creation (Round 45 P2-03)!
      await fs.writeFile(legacyTstoreDir, '', {flag: 'wx'});
      const sealSt = await fs.lstat(legacyTstoreDir).catch(() => null);
      if (sealSt && !sealSt.isSymbolicLink() && sealSt.isFile()) {
        return {exists: false, sealedFlat: true, uninitializedEmpty: false, active: false, st: sealSt};
      }
    } catch (wxErr) {
      if (
        wxErr?.code === 'EEXIST' ||
        wxErr?.code === 'EISDIR' ||
        wxErr?.code === 'EPERM' ||
        wxErr?.code === 'EACCES'
      ) {
        const recheck = await inspectLegacyRound40TstoreDir(legacyTstoreDir, bootDir, activeTokens);
        if (recheck.sealedFlat || recheck.exists) return recheck;
        continue;
      }
      throw wxErr;
    }
  }
  return inspectLegacyRound40TstoreDir(legacyTstoreDir, bootDir, activeTokens);
}

async function inspectOuterLockProbeDir(lockDir, bootDir, legacyTstoreDir, reclaimDir, dir, prefix, activeTokens) {
  let st;
  try {
    st = await fs.lstat(lockDir);
  } catch (e) {
    if (e?.code === 'ENOENT') return {vanished: true, bridgeStores: []};
    throw e;
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    const err = new Error(`Refusing unrecognized file at lock path: ${path.basename(lockDir)}`);
    err.code = 'EEXIST';
    throw err;
  }
  let names;
  try {
    names = await fs.readdir(lockDir);
  } catch (rdErr) {
    if (rdErr?.code === 'ENOENT') return {vanished: true, bridgeStores: []};
    if (rdErr?.code === 'ENOTDIR') {
      const err = new Error(`Refusing unrecognized file at lock path: ${path.basename(lockDir)}`);
      err.code = 'EEXIST';
      throw err;
    }
    throw rdErr;
  }

  // Also check any sibling Round-40 `.mglk-tstore-<base>.lck` container directory (Round 41 P2-03 & Round 42 P1-03)!
  const tstore = await inspectLegacyRound40TstoreDir(legacyTstoreDir, bootDir, activeTokens);
  if (tstore.exists && tstore.active) {
    return {ok: true, legacyActive: true, unknownEmpty: false, st, bridgeStores: []};
  }
  if (tstore.exists && tstore.uninitializedEmpty) {
    return {ok: false, legacyActive: true, unknownEmpty: true, st: tstore.st, bridgeStores: []};
  }
  const bridgeStores = [];

  if (names.length === 0) {
    if (tstore.exists) bridgeStores.push({dirPath: legacyTstoreDir, expectedStat: tstore.st});
    if (await hasFlatLockBootstrapOrTickets(bootDir, dir, prefix)) {
      return {ok: true, legacyActive: false, unknownEmpty: false, hadLegacyV1OwnerAtProbe: false, st, bridgeStores};
    }
    if (tstore.exists) {
      await ensureFlatLockBootstrapped(bootDir);
      return {ok: true, legacyActive: false, unknownEmpty: false, hadLegacyV1OwnerAtProbe: false, st, bridgeStores};
    }
    return {ok: false, legacyActive: true, unknownEmpty: true, hadLegacyV1OwnerAtProbe: false, st, bridgeStores: []};
  }

  // Recognize single legacy `mglk1-<pid>-<token>` AND Round-39 inline V2 ticket directories inside `.lock-<base>.lck`!
  const {hasInlineV2Marker, legacyOwners, inlineTickets} = await parseInlineV2ContainerEntries(lockDir, names, {
    allowLegacyV1: true,
  });

  if (legacyOwners.length === 1) {
    const leg = legacyOwners[0];
    if (await isLockHolderAlive(leg, activeTokens)) {
      return {ok: true, legacyActive: true, unknownEmpty: false, hadLegacyV1OwnerAtProbe: true, st, bridgeStores: []};
    }
    if (!hasInlineV2Marker && inlineTickets.size === 0 && !tstore.exists &&
        !(await hasFlatLockBootstrapOrTickets(bootDir, dir, prefix))) {
      if (await hasStuckLegacyReclaimGuard(reclaimDir)) {
        return {ok: true, legacyActive: true, unknownEmpty: false, hadLegacyV1OwnerAtProbe: true, st, bridgeStores: []};
      }
    }
  }

  if (inlineTickets.size > 0 && await isTicketMapActive(inlineTickets, activeTokens)) {
    return {ok: true, legacyActive: true, unknownEmpty: false, hadLegacyV1OwnerAtProbe: legacyOwners.length === 1, st, bridgeStores: []};
  }

  if (hasInlineV2Marker || inlineTickets.size > 0) {
    bridgeStores.push({dirPath: lockDir, expectedStat: st});
  }
  if (tstore.exists) {
    bridgeStores.push({dirPath: legacyTstoreDir, expectedStat: tstore.st});
  }

  await ensureFlatLockBootstrapped(bootDir);
  return {
    ok: true,
    legacyActive: false,
    unknownEmpty: false,
    hadLegacyV1OwnerAtProbe: legacyOwners.length === 1,
    st,
    bridgeStores,
  };
}

async function inspectFlatTicketsInDir(
  shardDir,
  prefix,
  activeTokens,
  {expectedContainerStat = null, allowLegacyV1 = false} = {}
) {
  if (expectedContainerStat && !(await verifyNonEmptyBridgeContainer(shardDir, expectedContainerStat))) {
    return {maxSeq: 0, active: false, containerReplaced: true};
  }
  let names;
  try {
    names = await fs.readdir(shardDir);
  } catch (rdErr) {
    if (rdErr?.code === 'ENOENT') return {maxSeq: 0, active: false};
    throw rdErr;
  }

  const tickets = new Map();
  const legacyV1Owners = [];
  const getTicket = seq => {
    let t = tickets.get(seq);
    if (!t) {
      t = {seq, preps: new Map(), drops: new Set(), seqSt: null, sealSt: null, acq: null, rels: []};
      tickets.set(seq, t);
    }
    return t;
  };

  for (const name of names) {
    if (!name.startsWith(prefix)) continue;
    const suffix = name.slice(prefix.length);
    let entrySt;
    try {
      entrySt = await fs.lstat(path.join(shardDir, name));
    } catch (entryErr) {
      if (entryErr?.code === 'ENOENT') continue;
      throw entryErr;
    }
    if (entrySt.isSymbolicLink() || !entrySt.isDirectory()) {
      const err = new Error(`Refusing non-regular lock ticket path: ${name}`);
      err.code = 'EISDIR';
      throw err;
    }
    if (prefix === '' && suffix === LOCK_V2_MARKER) {
      continue;
    }
    if (allowLegacyV1 && prefix === '') {
      const mLeg = LEGACY_LOCK_OWNER_RE.exec(suffix);
      if (mLeg) {
        const pid = Number(mLeg[1]);
        if (!Number.isInteger(pid) || pid <= 0 || legacyV1Owners.length > 0) {
          const err = new Error(`Refusing non-regular lock ticket path: ${name}`);
          err.code = 'EISDIR';
          throw err;
        }
        legacyV1Owners.push({pid, tid: null, token: mLeg[2]});
        continue;
      }
    }
    const parsedOwner = parseOwnerTicketSuffix(suffix);
    if (parsedOwner) {
      if (parsedOwner.kind === 'prep') {
        getTicket(parsedOwner.seq).preps.set(parsedOwner.token, {
          pid: parsedOwner.pid,
          tid: parsedOwner.tid,
          beaconId: parsedOwner.beaconId,
          token: parsedOwner.token,
          st: entrySt,
        });
        continue;
      }
      if (parsedOwner.kind === 'drop') {
        getTicket(parsedOwner.seq).drops.add(parsedOwner.token);
        continue;
      }
      if (parsedOwner.kind === 'acq') {
        const t = getTicket(parsedOwner.seq);
        if (t.acq) {
          const err = new Error(`Refusing duplicate ticket acquisition entry: ${name}`);
          err.code = 'EISDIR';
          throw err;
        }
        t.acq = {
          pid: parsedOwner.pid,
          tid: parsedOwner.tid,
          beaconId: parsedOwner.beaconId,
          token: parsedOwner.token,
          st: entrySt,
        };
        continue;
      }
      if (parsedOwner.kind === 'rel') {
        getTicket(parsedOwner.seq).rels.push({
          pid: parsedOwner.pid,
          tid: parsedOwner.tid,
          token: parsedOwner.token,
        });
        continue;
      }
    }
    const mSeq = INLINE_SEQ_RE.exec(suffix);
    if (mSeq && Number(mSeq[1]) > 0) {
      getTicket(Number(mSeq[1])).seqSt = entrySt;
      continue;
    }
    const mSeal = INLINE_SEAL_RE.exec(suffix);
    if (mSeal && Number(mSeal[1]) > 0) {
      getTicket(Number(mSeal[1])).sealSt = entrySt;
      continue;
    }
    const err = new Error(`Refusing unrecognized lock ticket entry: ${name}`);
    err.code = 'EISDIR';
    throw err;
  }

  if (legacyV1Owners.length === 1 && await isLockHolderAlive(legacyV1Owners[0], activeTokens)) {
    return {maxSeq: 0, active: true};
  }

  let maxSeq = 0;
  for (const t of tickets.values()) {
    if (t.seqSt || t.sealSt || t.acq || t.rels.length > 0) {
      if (t.seq > maxSeq) maxSeq = t.seq;
    }
  }

  const releasedTokens = getGlobalReleasedLockTokens();
  let active = false;

  for (const t of tickets.values()) {
    if (!t.seqSt && !t.sealSt && !t.acq && t.rels.length === 0) continue;
    if (await isTicketReleased(t, releasedTokens, activeTokens)) continue;

    if (t.acq) {
      active = true;
      break;
    }

    // Check whether ANY non-withdrawn `prep-<seq12>-*` process is still alive (P1-01 & Round 40 P2-01)!
    let anyCandidateAlive = false;
    for (const p of t.preps.values()) {
      if (t.drops.has(p.token) || hasAbandonedUtimesSentinel(p.st) || releasedTokens.has(p.token)) {
        continue;
      }
      if (await isLockHolderAlive(p, activeTokens)) {
        anyCandidateAlive = true;
        break;
      }
    }
    if (!anyCandidateAlive && t.preps.size === 0 && t.seqSt) {
      const legacySeqPid = decodeInitLockPid(t.seqSt);
      if (legacySeqPid > 0 && isProcessAlive(legacySeqPid)) {
        anyCandidateAlive = true;
      }
    }

    if (anyCandidateAlive) {
      active = true;
      break;
    }

    if (expectedContainerStat && !(await verifyNonEmptyBridgeContainer(shardDir, expectedContainerStat))) {
      return {maxSeq: 0, active: false, containerReplaced: true};
    }

    // All non-withdrawn candidates for `t.seq` are confirmed dead/terminated!
    // Atomically seal `t.seq` via kernel-exclusive `.mglk-<tag>-seal-<seq12>` before advancing to `maxSeq + 1`.
    const seq12 = String(t.seq).padStart(12, '0');
    const sealDir = path.join(shardDir, `${prefix}seal-${seq12}`);
    let createdSealSt = null;
    if (!t.sealSt) {
      try {
        await fs.mkdir(sealDir);
        createdSealSt = await fs.lstat(sealDir).catch(() => null);
      } catch (sealErr) {
        if (sealErr?.code === 'EEXIST') {
          active = true;
          break;
        }
        throw sealErr;
      }
    } else {
      const freshNames = await fs.readdir(shardDir).catch(() => null);
      if (!freshNames) {
        active = true;
        break;
      }
      const freshDrops = new Set();
      for (const fn of freshNames) {
        if (!fn.startsWith(prefix)) continue;
        const parsedDrop = parseOwnerTicketSuffix(fn.slice(prefix.length));
        if (parsedDrop?.kind === 'drop' && parsedDrop.seq === t.seq) freshDrops.add(parsedDrop.token);
      }
      let stillLiveOrAcquired = false;
      for (const fn of freshNames) {
        if (!fn.startsWith(prefix)) continue;
        const parsedEntry = parseOwnerTicketSuffix(fn.slice(prefix.length));
        if (!parsedEntry || parsedEntry.seq !== t.seq) continue;
        if (parsedEntry.kind === 'acq') {
          stillLiveOrAcquired = true;
          break;
        }
        if (parsedEntry.kind === 'prep' && !freshDrops.has(parsedEntry.token) && !releasedTokens.has(parsedEntry.token)) {
          const pSt = await fs.lstat(path.join(shardDir, fn)).catch(() => null);
          if (!hasAbandonedUtimesSentinel(pSt) && await isLockHolderAlive(parsedEntry, activeTokens)) {
            stillLiveOrAcquired = true;
            break;
          }
        }
      }
      if (stillLiveOrAcquired) {
        active = true;
        break;
      }
    }

    if (expectedContainerStat && !(await verifyNonEmptyBridgeContainer(shardDir, expectedContainerStat))) {
      return {maxSeq: 0, active: false, containerReplaced: true};
    }

    // Refuse sequence advancement unless abandonment is durably published on disk (Round 42 P1-01),
    // and revalidate `verifyContainer` on EVERY retry attempt so an `EBUSY` retry never populates a
    // replaced empty legacy directory (Round 44 P2-03)!
    const abortRelPath = path.join(shardDir, `${prefix}rel-${seq12}-0-${crypto.randomUUID()}`);
    const containerGuard = expectedContainerStat
      ? {containerDir: shardDir, expectedStat: expectedContainerStat, allowReleaseFallback: false}
      : null;
    let durableAbandonment = false;
    try {
      await mkdirWithRetry(abortRelPath, {attempts: 3, baseDelayMs: 4, verifyContainer: containerGuard});
      durableAbandonment = true;
    } catch (abErr) {
      if (abErr?.bridgeContainerReplaced) {
        return {maxSeq: 0, active: false, containerReplaced: true};
      }
      if (createdSealSt && (!expectedContainerStat || await verifyNonEmptyBridgeContainer(shardDir, expectedContainerStat)) &&
          await verifyOwnedAcqContinuity(sealDir, createdSealSt)) {
        try {
          await fs.utimes(sealDir, ABANDONED_LOCK_ATIME_SEC, ABANDONED_LOCK_MTIME_SEC);
          durableAbandonment = true;
        } catch {
          durableAbandonment = false;
        }
      }
    }
    if (!durableAbandonment) {
      active = true;
      break;
    }
    // Dekker store-load check: if an `acq-<seq12>-*` lease appeared concurrently before `rel-<seq12>-0-*`, respect it!
    const afterAbortNames = await fs.readdir(shardDir).catch(() => null);
    if (!afterAbortNames || afterAbortNames.some(fn => {
      if (!fn.startsWith(prefix)) return false;
      const parsedAfter = parseOwnerTicketSuffix(fn.slice(prefix.length));
      return Boolean(parsedAfter?.kind === 'acq' && parsedAfter.seq === t.seq);
    })) {
      active = true;
      break;
    }
  }

  return {maxSeq, active};
}

async function tryClaimTicket(dir, prefix, nextSeq, pid, tid, token, {expectedContainerStat = null} = {}) {
  const seq12 = String(nextSeq).padStart(12, '0');
  const beaconId = (tid !== null && tid !== undefined) ? await ensureCurrentThreadBeacon() : null;
  const ownerTag = tid !== null && tid !== undefined
    ? `${pid}_${tid}${beaconId ? `b${beaconId}` : ''}`
    : `${pid}`;
  const prepDir = path.join(dir, `${prefix}prep-${seq12}-${ownerTag}-${token}`);
  const dropDir = path.join(dir, `${prefix}drop-${seq12}-${ownerTag}-${token}`);
  const seqDir = path.join(dir, `${prefix}seq-${seq12}`);
  const sealDir = path.join(dir, `${prefix}seal-${seq12}`);
  const acqDir = path.join(dir, `${prefix}acq-${seq12}-${ownerTag}-${token}`);
  const relDir = path.join(dir, `${prefix}rel-${seq12}-${ownerTag}-${token}`);
  const abortRelDir = path.join(dir, `${prefix}rel-${seq12}-0-${token}`);

  let prepCreated = false;
  let prepStat = null;
  let ticketAcquired = false;

  const containerGuardStrict = expectedContainerStat
    ? {containerDir: dir, expectedStat: expectedContainerStat, allowReleaseFallback: false}
    : null;
  const containerGuardRelease = expectedContainerStat
    ? {containerDir: dir, expectedStat: expectedContainerStat, allowReleaseFallback: true}
    : null;

  const isContainerStillOwned = async () => verifyNonEmptyBridgeContainer(dir, expectedContainerStat);
  const assertContainerStillOwned = async () => {
    const res = await inspectBridgeContainer(dir, expectedContainerStat);
    if (res.valid) return;
    if (res.confirmedReplaced) {
      const repErr = new Error(`Bridge ticket container replaced or emptied: ${path.basename(dir)}`);
      repErr.code = 'EEXIST';
      repErr.bridgeContainerReplaced = true;
      throw repErr;
    }
    throw res.error || Object.assign(new Error(`Bridge ticket container unreadable: ${path.basename(dir)}`), {code: 'EIO'});
  };

  const withdrawPrep = async () => {
    getGlobalReleasedLockTokens().add(token);
    if (!(await isContainerStillOwned())) return;
    try {
      await mkdirWithRetry(dropDir, {attempts: 4, baseDelayMs: 4, verifyContainer: containerGuardStrict});
    } catch {
      if ((await isContainerStillOwned()) && prepStat && await verifyOwnedAcqContinuity(prepDir, prepStat)) {
        await fs.utimes(prepDir, ABANDONED_LOCK_ATIME_SEC, ABANDONED_LOCK_MTIME_SEC).catch(() => {});
      }
    }
  };

  const releaseUnpublishedOrFailedAcq = async acqStat => {
    getGlobalReleasedLockTokens().add(token);
    const validAcqSt = Boolean(acqStat && !acqStat.isSymbolicLink() && acqStat.isDirectory());
    try {
      await mkdirWithRetry(relDir, {
        attempts: 4,
        baseDelayMs: 4,
        verifyOwnedAcq: validAcqSt ? {acqDir, acqStat} : null,
        verifyContainer: containerGuardRelease,
      });
    } catch (relFallbackErr) {
      if (relFallbackErr?.ownershipRefused !== true && (await isContainerStillOwned()) &&
          validAcqSt && await verifyOwnedAcqContinuity(acqDir, acqStat)) {
        await fs.utimes(acqDir, ABANDONED_LOCK_ATIME_SEC, ABANDONED_LOCK_MTIME_SEC).catch(() => {});
      }
    }
  };

  try {
    // Step 0: Pre-publish `(pid, token)` as a flat leaf directory BEFORE `seq-<nextSeq12>` exists.
    await assertContainerStillOwned();
    await fs.mkdir(prepDir);
    prepCreated = true;
    prepStat = await fs.lstat(prepDir).catch(() => null);

    // Step 1: Kernel-atomic single-winner claim on `seq-<nextSeq12>` (`EEXIST` if any peer won `nextSeq`).
    let seqStat = null;
    try {
      await assertContainerStillOwned();
      await fs.mkdir(seqDir);
      seqStat = await fs.lstat(seqDir).catch(() => null);
    } catch (seqErr) {
      if (seqErr?.code === 'EEXIST' && !seqErr.bridgeContainerReplaced) return null;
      throw seqErr;
    }

    // Step 2: Kernel-atomic decision gate `seal-<nextSeq12>` (mutually exclusive with dead-ticket abandonment!).
    let sealStat = null;
    try {
      await assertContainerStillOwned();
      await fs.mkdir(sealDir);
      sealStat = await fs.lstat(sealDir).catch(() => null);
    } catch (sealErr) {
      if (sealErr?.code === 'EEXIST' && !sealErr.bridgeContainerReplaced) return null;
      if (!sealErr?.bridgeContainerReplaced && await isContainerStillOwned()) {
        try {
          await fs.mkdir(abortRelDir);
        } catch {
          if (seqStat && await verifyOwnedAcqContinuity(seqDir, seqStat)) {
            await fs.utimes(seqDir, ABANDONED_LOCK_ATIME_SEC, ABANDONED_LOCK_MTIME_SEC).catch(() => {});
          }
        }
      }
      throw sealErr;
    }

    // Step 3: Publish owner lease `acq-<nextSeq12>-<pid>-<token>` as an empty flat leaf directory.
    // Track `acqCreated` separately from `acqStat` so `lstat` failure (`EIO`) still publishes an owner-matching
    // `rel-<seq12>-<pid>-<token>` instead of stranding `acqDir` behind an ignored PID-0 abort marker (Round 41 P2-01)!
    let acqCreated = false;
    let acqStat = null;
    try {
      await assertContainerStillOwned();
      await fs.mkdir(acqDir);
      acqCreated = true;
      acqStat = await fs.lstat(acqDir);
      if (!acqStat || acqStat.isSymbolicLink() || !acqStat.isDirectory()) {
        const stErr = new Error(`Invalid acquisition lease entry: ${path.basename(acqDir)}`);
        stErr.code = 'EEXIST';
        throw stErr;
      }
    } catch (acqErr) {
      if (acqCreated) {
        await releaseUnpublishedOrFailedAcq(acqStat);
      } else if (!acqErr?.bridgeContainerReplaced && await isContainerStillOwned()) {
        try {
          await fs.mkdir(abortRelDir);
        } catch {
          if (sealStat && await verifyOwnedAcqContinuity(sealDir, sealStat)) {
            await fs.utimes(sealDir, ABANDONED_LOCK_ATIME_SEC, ABANDONED_LOCK_MTIME_SEC).catch(() => {});
          }
          if (seqStat && await verifyOwnedAcqContinuity(seqDir, seqStat)) {
            await fs.utimes(seqDir, ABANDONED_LOCK_ATIME_SEC, ABANDONED_LOCK_MTIME_SEC).catch(() => {});
          }
        }
      }
      throw acqErr;
    }

    // Dekker store-load fence: MUST FAIL CLOSED if `fs.readdir(dir)` fails (Round 41 P1-02)!
    let postAcqNames;
    try {
      postAcqNames = await fs.readdir(dir);
    } catch (postScanErr) {
      await releaseUnpublishedOrFailedAcq(acqStat);
      throw postScanErr;
    }
    const sawConcurrentAbort = postAcqNames.some(fn => {
      if (!fn.startsWith(prefix)) return false;
      const parsedPost = parseOwnerTicketSuffix(fn.slice(prefix.length));
      return Boolean(parsedPost?.kind === 'rel' && parsedPost.seq === nextSeq && parsedPost.pid === 0);
    });
    if (sawConcurrentAbort) {
      await releaseUnpublishedOrFailedAcq(acqStat);
      return null;
    }

    ticketAcquired = true;
    const releaseFn = async () => {
      try {
        await mkdirWithRetry(relDir, {
          verifyOwnedAcq: {acqDir, acqStat},
          verifyContainer: containerGuardRelease,
        });
      } catch (relErr) {
        getGlobalReleasedLockTokens().add(token);
        // NEVER touch `sealDir` on release fallback, and NEVER modify anything when ownership verification
        // refused release (`relErr.ownershipRefused === true`), preventing cross-store lease invalidation (Round 40 P1-01)!
        if (relErr?.ownershipRefused !== true && (await isContainerStillOwned()) &&
            await verifyOwnedAcqContinuity(acqDir, acqStat)) {
          await fs.utimes(acqDir, ABANDONED_LOCK_ATIME_SEC, ABANDONED_LOCK_MTIME_SEC).catch(() => {});
        }
        throw relErr;
      } finally {
        getGlobalReleasedLockTokens().add(token);
      }
    };
    return {
      release: releaseFn,
      seq: nextSeq,
      acqDir,
      acqStat,
      dirPath: dir,
      expectedContainerStat,
    };
  } finally {
    if (!ticketAcquired && prepCreated) {
      // Persist candidate-specific withdrawal (`drop-*`) whenever `prepDir` creation succeeded, even if
      // `fs.lstat(prepDir)` subsequently threw a transient I/O error (`prepStat === null`, Round 41 P2-02)!
      await withdrawPrep();
    }
  }
}

async function claimRegisteredTicket(
  storeDir,
  storePrefix,
  nextSeq,
  tidForFormat,
  activeTokens,
  issuedTokens,
  {expectedContainerStat = null} = {}
) {
  // Embed `(currentThreadId, beaconId)` inside pure-V2 UUID tokens (`b450c0de-...`) when `tidForFormat === null`
  // so legacy V2 bridge tickets ALSO recover immediately upon `Worker.terminate()` (Round 44 P2-01)!
  const beaconId = await ensureCurrentThreadBeacon();
  const attemptToken = (tidForFormat === null && beaconId)
    ? encodeBeaconV2Token(currentThreadId, beaconId)
    : crypto.randomUUID();
  issuedTokens.add(attemptToken);
  activeTokens.add(attemptToken);
  let claimed = null;
  try {
    claimed = await tryClaimTicket(
      storeDir,
      storePrefix,
      nextSeq,
      process.pid,
      tidForFormat,
      attemptToken,
      {expectedContainerStat}
    );
  } catch (claimErr) {
    activeTokens.delete(attemptToken);
    if (claimErr?.bridgeContainerReplaced) return null;
    throw claimErr;
  }
  if (!claimed) {
    activeTokens.delete(attemptToken);
    return null;
  }
  return {
    ...claimed,
    release: async () => {
      try {
        await claimed.release();
      } finally {
        activeTokens.delete(attemptToken);
      }
    },
  };
}

async function releaseTicketStackReverse(releases) {
  let firstErr = null;
  for (let i = releases.length - 1; i >= 0; i--) {
    try {
      await releases[i]();
    } catch (err) {
      if (!firstErr) firstErr = err;
    }
  }
  if (firstErr) throw firstErr;
}

function parseInlineV2ContainerEntriesSync(containerDir, names, {allowLegacyV1 = false} = {}) {
  let hasInlineV2Marker = false;
  const legacyOwners = [];
  const inlineTickets = new Map();
  const getInlineTicket = seq => {
    let t = inlineTickets.get(seq);
    if (!t) {
      t = {seq, preps: new Map(), drops: new Set(), seqSt: null, sealSt: null, acq: null, rels: []};
      inlineTickets.set(seq, t);
    }
    return t;
  };
  for (const name of names) {
    let entrySt;
    try {
      entrySt = fsSync.lstatSync(path.join(containerDir, name));
    } catch (entryErr) {
      if (entryErr?.code === 'ENOENT') continue;
      throw entryErr;
    }
    if (entrySt.isSymbolicLink() || !entrySt.isDirectory()) {
      const err = new Error(`Refusing non-regular lock path: ${path.basename(containerDir)}`);
      err.code = 'EISDIR';
      throw err;
    }
    if (name === LOCK_V2_MARKER) {
      hasInlineV2Marker = true;
      continue;
    }
    if (allowLegacyV1) {
      const mLeg = LEGACY_LOCK_OWNER_RE.exec(name);
      if (mLeg) {
        const pid = Number(mLeg[1]);
        if (!Number.isInteger(pid) || pid <= 0 || legacyOwners.length > 0) {
          const err = new Error(`Refusing non-regular lock path: ${path.basename(containerDir)}`);
          err.code = 'EISDIR';
          throw err;
        }
        legacyOwners.push({pid, tid: null, token: mLeg[2]});
        continue;
      }
    }
    const parsedOwner = parseOwnerTicketSuffix(name);
    if (parsedOwner) {
      if (parsedOwner.kind === 'prep') {
        getInlineTicket(parsedOwner.seq).preps.set(parsedOwner.token, {
          pid: parsedOwner.pid,
          tid: parsedOwner.tid,
          beaconId: parsedOwner.beaconId,
          token: parsedOwner.token,
          st: entrySt,
        });
        continue;
      }
      if (parsedOwner.kind === 'drop') {
        getInlineTicket(parsedOwner.seq).drops.add(parsedOwner.token);
        continue;
      }
      if (parsedOwner.kind === 'acq') {
        const t = getInlineTicket(parsedOwner.seq);
        if (t.acq) {
          const err = new Error(`Refusing non-regular lock path: ${path.basename(containerDir)}`);
          err.code = 'EISDIR';
          throw err;
        }
        t.acq = {
          pid: parsedOwner.pid,
          tid: parsedOwner.tid,
          beaconId: parsedOwner.beaconId,
          token: parsedOwner.token,
          st: entrySt,
        };
        continue;
      }
      if (parsedOwner.kind === 'rel') {
        getInlineTicket(parsedOwner.seq).rels.push({
          pid: parsedOwner.pid,
          tid: parsedOwner.tid,
          token: parsedOwner.token,
        });
        continue;
      }
    }
    const mSeq = INLINE_SEQ_RE.exec(name);
    if (mSeq && Number(mSeq[1]) > 0) {
      getInlineTicket(Number(mSeq[1])).seqSt = entrySt;
      continue;
    }
    const mSeal = INLINE_SEAL_RE.exec(name);
    if (mSeal && Number(mSeal[1]) > 0) {
      getInlineTicket(Number(mSeal[1])).sealSt = entrySt;
      continue;
    }
    const err = new Error(`Refusing non-regular lock path: ${path.basename(containerDir)}`);
    err.code = 'EISDIR';
    throw err;
  }
  return {hasInlineV2Marker, legacyOwners, inlineTickets};
}

function verifyAdmissionSync(admission, activeTokens) {
  if (!admission || Date.now() >= admission.deadline) {
    return {ok: false, retry: true, error: null};
  }
  const {
    absPath,
    acquiredMutexKeys,
    dir,
    prefix,
    flatClaim,
    acquiredBridges,
    lockDir,
    lockDirStat,
    hadLegacyV1OwnerAtProbe,
    legacyTstoreDir,
    sealStat,
    bootDir,
  } = admission;

  // 0. Authoritative kernel mutex key-set continuity (Round 48 P1-01-R: catches symlink retargeting before callback entry!)
  let currentMutexKeys;
  try {
    currentMutexKeys = resolveAuthoritativeTargetMutexKeysSync(absPath);
  } catch (e) {
    return {ok: false, retry: isRetryableStatError(e), error: e};
  }
  if (
    !Array.isArray(acquiredMutexKeys) ||
    currentMutexKeys.length !== acquiredMutexKeys.length ||
    currentMutexKeys.some((k, idx) => k !== acquiredMutexKeys[idx])
  ) {
    return {ok: false, retry: true, error: null};
  }

  // 1. Bootstrap directory continuity
  let curBootSt;
  try {
    curBootSt = fsSync.lstatSync(bootDir);
  } catch (e) {
    if (e?.code === 'ENOENT') return {ok: false, retry: true, error: null};
    return {ok: false, retry: isRetryableStatError(e), error: e};
  }
  if (!curBootSt || curBootSt.isSymbolicLink() || !curBootSt.isDirectory()) {
    const err = new Error(`Refusing unrecognized file at lock bootstrap path: ${path.basename(bootDir)}`);
    err.code = 'EEXIST';
    return {ok: false, retry: false, error: err};
  }

  // 2. Flat ticket lease continuity & zero concurrent abort/release markers
  const flatOwn = checkOwnedDirContinuitySync(flatClaim.acqDir, flatClaim.acqStat);
  if (flatOwn.confirmedMismatch) return {ok: false, retry: true, error: null};
  if (!flatOwn.owned) return {ok: false, retry: isRetryableStatError(flatOwn.error), error: flatOwn.error};
  let shardNames;
  try {
    shardNames = fsSync.readdirSync(dir);
  } catch (e) {
    if (e?.code === 'ENOENT') return {ok: false, retry: true, error: null};
    return {ok: false, retry: isRetryableStatError(e), error: e};
  }
  const flatAcqBase = path.basename(flatClaim.acqDir);
  if (!shardNames.includes(flatAcqBase)) {
    return {ok: false, retry: true, error: null};
  }
  for (const fn of shardNames) {
    if (!fn.startsWith(prefix)) continue;
    const parsed = parseOwnerTicketSuffix(fn.slice(prefix.length));
    if (parsed && parsed.seq === flatClaim.seq && parsed.kind === 'rel') {
      return {ok: false, retry: true, error: null};
    }
    if (parsed && parsed.seq > flatClaim.seq) {
      return {ok: false, retry: true, error: null};
    }
  }

  // 3. Bridged legacy V2 containers & bridge leases
  const bridgedPaths = new Set();
  for (const bClaim of acquiredBridges) {
    bridgedPaths.add(bClaim.dirPath);
    const contOwn = checkOwnedDirContinuitySync(bClaim.dirPath, bClaim.expectedContainerStat);
    if (contOwn.confirmedMismatch) return {ok: false, retry: true, error: null};
    if (!contOwn.owned) return {ok: false, retry: isRetryableStatError(contOwn.error), error: contOwn.error};

    const acqOwn = checkOwnedDirContinuitySync(bClaim.acqDir, bClaim.acqStat);
    if (acqOwn.confirmedMismatch) return {ok: false, retry: true, error: null};
    if (!acqOwn.owned) return {ok: false, retry: isRetryableStatError(acqOwn.error), error: acqOwn.error};

    let bNames;
    try {
      bNames = fsSync.readdirSync(bClaim.dirPath);
    } catch (e) {
      if (e?.code === 'ENOENT' || e?.code === 'ENOTDIR') return {ok: false, retry: true, error: null};
      return {ok: false, retry: isRetryableStatError(e), error: e};
    }
    if (bNames.length === 0 || !bNames.includes(path.basename(bClaim.acqDir))) {
      return {ok: false, retry: true, error: null};
    }
    let parsedBridge;
    try {
      parsedBridge = parseInlineV2ContainerEntriesSync(bClaim.dirPath, bNames, {
        allowLegacyV1: bClaim.dirPath === lockDir,
      });
    } catch (e) {
      return {ok: false, retry: isRetryableStatError(e), error: e};
    }
    // Reject newly introduced or live V1 `mglk1-<pid>-<token>` ownership inside bridged inline V2 containers (Round 47 P1-02)!
    if (parsedBridge.legacyOwners.length > 0) {
      if (bClaim.dirPath !== lockDir || !hadLegacyV1OwnerAtProbe) {
        return {ok: false, retry: true, error: null};
      }
      const leg = parsedBridge.legacyOwners[0];
      const legAlive = leg.pid === process.pid
        ? (activeTokens.has(leg.token) || !getGlobalIssuedLockTokens().has(leg.token))
        : isProcessAlive(leg.pid);
      if (legAlive) {
        return {ok: false, retry: true, error: null};
      }
    }
    const ourBridgeTicket = parsedBridge.inlineTickets.get(bClaim.seq);
    if (!ourBridgeTicket || !ourBridgeTicket.acq || ourBridgeTicket.rels.length > 0) {
      return {ok: false, retry: true, error: null};
    }
    for (const otherSeq of parsedBridge.inlineTickets.keys()) {
      if (otherSeq > bClaim.seq) {
        return {ok: false, retry: true, error: null};
      }
    }
  }

  // 4. Unbridged sibling `.mglk-tstore-<base>.lck` seal continuity
  if (!bridgedPaths.has(legacyTstoreDir)) {
    let curSealSt;
    try {
      curSealSt = fsSync.lstatSync(legacyTstoreDir);
    } catch (e) {
      if (e?.code === 'ENOENT') return {ok: false, retry: true, error: null};
      return {ok: false, retry: isRetryableStatError(e), error: e};
    }
    if (!curSealSt || curSealSt.isSymbolicLink()) {
      const err = new Error(`Refusing unrecognized file at ticket store path: ${path.basename(legacyTstoreDir)}`);
      err.code = 'EEXIST';
      return {ok: false, retry: false, error: err};
    }
    if (curSealSt.isDirectory()) {
      return {ok: false, retry: true, error: null};
    }
    if (!curSealSt.isFile()) {
      const err = new Error(`Refusing unrecognized file at ticket store path: ${path.basename(legacyTstoreDir)}`);
      err.code = 'EEXIST';
      return {ok: false, retry: false, error: err};
    }
    if (
      sealStat &&
      Number.isFinite(sealStat.ino) &&
      sealStat.ino > 0 &&
      Number.isFinite(curSealSt.ino) &&
      curSealSt.ino > 0 &&
      (sealStat.ino !== curSealSt.ino || sealStat.dev !== curSealSt.dev)
    ) {
      return {ok: false, retry: true, error: null};
    }
    if (curSealSt.size > 0) {
      let sealTxt = '';
      try {
        sealTxt = fsSync.readFileSync(legacyTstoreDir, 'utf8');
      } catch (e) {
        if (e?.code === 'ENOENT') return {ok: false, retry: true, error: null};
        return {ok: false, retry: isRetryableStatError(e), error: e};
      }
      if (sealTxt !== FLAT_TSTORE_SEAL_CONTENT && sealTxt !== '') {
        const err = new Error(`Refusing unrecognized file at ticket store path: ${path.basename(legacyTstoreDir)}`);
        err.code = 'EEXIST';
        return {ok: false, retry: false, error: err};
      }
    }
  }

  // 5. Unbridged `.lock-<base>.lck` directory identity & empty/no-inline-V2 continuity
  if (!bridgedPaths.has(lockDir)) {
    const lockOwn = checkOwnedDirContinuitySync(lockDir, lockDirStat);
    if (lockOwn.confirmedMismatch) {
      if (lockOwn.stat && (lockOwn.stat.isSymbolicLink() || !lockOwn.stat.isDirectory())) {
        const err = new Error(`Refusing unrecognized file at lock path: ${path.basename(lockDir)}`);
        err.code = 'EEXIST';
        return {ok: false, retry: false, error: err};
      }
      return {ok: false, retry: true, error: null};
    }
    if (!lockOwn.owned) {
      return {ok: false, retry: isRetryableStatError(lockOwn.error), error: lockOwn.error};
    }
    let lockNames;
    try {
      lockNames = fsSync.readdirSync(lockDir);
    } catch (e) {
      if (e?.code === 'ENOENT') return {ok: false, retry: true, error: null};
      if (e?.code === 'ENOTDIR') {
        const err = new Error(`Refusing unrecognized file at lock path: ${path.basename(lockDir)}`);
        err.code = 'EEXIST';
        return {ok: false, retry: false, error: err};
      }
      return {ok: false, retry: isRetryableStatError(e), error: e};
    }
    if (lockNames.length > 0) {
      let parsedLock;
      try {
        parsedLock = parseInlineV2ContainerEntriesSync(lockDir, lockNames, {allowLegacyV1: true});
      } catch (e) {
        return {ok: false, retry: isRetryableStatError(e), error: e};
      }
      if (parsedLock.hasInlineV2Marker || parsedLock.inlineTickets.size > 0) {
        return {ok: false, retry: true, error: null};
      }
      if (parsedLock.legacyOwners.length === 1) {
        if (!hadLegacyV1OwnerAtProbe) {
          return {ok: false, retry: true, error: null};
        }
        const leg = parsedLock.legacyOwners[0];
        const legAlive = leg.pid === process.pid
          ? (activeTokens.has(leg.token) || !getGlobalIssuedLockTokens().has(leg.token))
          : isProcessAlive(leg.pid);
        if (legAlive) {
          return {ok: false, retry: true, error: null};
        }
      }
    }
  }

  // 6. Final authoritative kernel mutex key-set & deadline check (`Round 49 P1-02`:
  //    MUST run as the VERY LAST synchronous operation before returning `{ok: true}` so any external
  //    retargeting during Steps 1..5 is caught immediately before callback entry!)
  let finalMutexKeys;
  try {
    finalMutexKeys = resolveAuthoritativeTargetMutexKeysSync(absPath);
  } catch (e) {
    return {ok: false, retry: isRetryableStatError(e), error: e};
  }
  if (
    finalMutexKeys.length !== acquiredMutexKeys.length ||
    finalMutexKeys.some((k, idx) => k !== acquiredMutexKeys[idx])
  ) {
    return {ok: false, retry: true, error: null};
  }

  if (Date.now() >= admission.deadline) {
    return {ok: false, retry: true, error: null};
  }
  return {ok: true, retry: false, error: null};
}

async function acquireCrossProcessFileLock(absPath, {deadline} = {}) {
  const {dir, baseName, prefix, bootDir, lockDir, legacyTstoreDir, reclaimDir} = await resolveLockTicketPrefix(absPath);
  const activeTokens = getGlobalActiveLockTokens();
  const issuedTokens = getGlobalIssuedLockTokens();
  const effDeadline = deadline !== undefined ? deadline : (Date.now() + defaultLockTimeoutMs());
  const throwTimeout = (cleanupErr = null) => {
    const busyErr = new Error(`Timed out waiting for file lock: ${baseName}`);
    busyErr.code = 'EBUSY';
    if (cleanupErr) appendCleanupError(busyErr, cleanupErr);
    throw busyErr;
  };
  let mkdirTried = false;
  let emptyObservedSinceMs = null;
  let emptyObservedId = '';
  for (;;) {
    let preExistingLockPath = true;
    try {
      await fs.lstat(lockDir);
    } catch (preErr) {
      if (preErr?.code === 'ENOENT') {
        preExistingLockPath = false;
      } else {
        throw preErr;
      }
    }

    if (!preExistingLockPath) {
      // Before creating `bootDir`, reject any pre-existing unrecognized regular file or symlink at `legacyTstoreDir`!
      await inspectLegacyRound40TstoreDir(legacyTstoreDir, bootDir, activeTokens);
      try {
        await ensureFlatLockBootstrapped(bootDir);
      } catch (bootErr) {
        if (bootErr?.code === 'ENOENT' && !mkdirTried) {
          mkdirTried = true;
          await fs.mkdir(dir, {recursive: true});
          if (Date.now() >= effDeadline) throwTimeout();
          continue;
        }
        throw bootErr;
      }
    }

    let createdFreshProbe = false;
    try {
      await fs.mkdir(lockDir);
      createdFreshProbe = true;
    } catch (mkErr) {
      if (mkErr?.code === 'ENOENT' && !mkdirTried) {
        mkdirTried = true;
        await fs.mkdir(dir, {recursive: true});
        if (Date.now() >= effDeadline) throwTimeout();
        continue;
      }
      if (mkErr?.code !== 'EEXIST') {
        throw mkErr;
      }
    }

    // Establish thread beacon first (preserving retry semantics for `EMFILE` beacon tests), then acquire the
    // authoritative OS kernel pipe/socket mutex (`FILE_FLAG_FIRST_PIPE_INSTANCE` / `AF_UNIX`) immediately after
    // `.lock-<base>.lck` touch so external `fs.mkdir(lockDir)` hooks never self-deadlock, while keeping the
    // kernel mutex continuously held across probing, bridging, flat ticket claim, synchronous admission, callback, and release!
    await ensureCurrentThreadBeacon();
    const {acquiredMutexKeys, releaseKernelMutex} = await acquireKernelTargetMutex(absPath, baseName, effDeadline);
    let handoffKernelMutex = false;
    try {
      let lockDirStat = null;
      let probe = {
        ok: true,
        legacyActive: false,
        unknownEmpty: false,
        vanished: false,
        hadLegacyV1OwnerAtProbe: false,
        bridgeStores: [],
      };
      if (createdFreshProbe) {
        try {
          lockDirStat = await fs.lstat(lockDir);
        } catch (stErr) {
          if (stErr?.code === 'ENOENT') {
            emptyObservedSinceMs = null;
            emptyObservedId = '';
            if (Date.now() >= effDeadline) throwTimeout();
            continue;
          }
          throw stErr;
        }
        if (!lockDirStat || lockDirStat.isSymbolicLink() || !lockDirStat.isDirectory()) {
          const err = new Error(`Refusing unrecognized file at lock path: ${path.basename(lockDir)}`);
          err.code = 'EEXIST';
          throw err;
        }
        if (preExistingLockPath) {
          await inspectLegacyRound40TstoreDir(legacyTstoreDir, bootDir, activeTokens);
          await ensureFlatLockBootstrapped(bootDir);
        }
        const tstore = await inspectLegacyRound40TstoreDir(legacyTstoreDir, bootDir, activeTokens);
        if (tstore.exists && tstore.active) {
          probe = {ok: true, legacyActive: true, unknownEmpty: false, vanished: false, hadLegacyV1OwnerAtProbe: false, bridgeStores: []};
        } else if (tstore.exists && tstore.uninitializedEmpty) {
          probe = {ok: false, legacyActive: true, unknownEmpty: true, vanished: false, hadLegacyV1OwnerAtProbe: false, st: tstore.st, bridgeStores: []};
        } else if (tstore.exists) {
          probe = {
            ok: true,
            legacyActive: false,
            unknownEmpty: false,
            vanished: false,
            hadLegacyV1OwnerAtProbe: false,
            bridgeStores: [{dirPath: legacyTstoreDir, expectedStat: tstore.st}],
          };
        }
      } else {
        try {
          probe = await inspectOuterLockProbeDir(lockDir, bootDir, legacyTstoreDir, reclaimDir, dir, prefix, activeTokens);
          lockDirStat = probe.st || null;
        } catch (probeErr) {
          if (probeErr?.code === 'ENOENT') {
            emptyObservedSinceMs = null;
            emptyObservedId = '';
            if (Date.now() >= effDeadline) throwTimeout();
            continue;
          }
          throw probeErr;
        }
      }

      if (probe.vanished) {
        emptyObservedSinceMs = null;
        emptyObservedId = '';
        if (Date.now() >= effDeadline) throwTimeout();
        continue;
      }

      if (probe.unknownEmpty) {
        const curEmptyId = `${probe.st.dev}:${probe.st.ino}:${probe.st.birthtimeMs}`;
        const monoNow = performance.now();
        if (emptyObservedSinceMs === null || emptyObservedId !== curEmptyId) {
          emptyObservedSinceMs = monoNow;
          emptyObservedId = curEmptyId;
        } else if (monoNow - emptyObservedSinceMs >= 2000) {
          const emptyErr = new Error(`Refusing non-regular lock path: ${path.basename(lockDir)}`);
          emptyErr.code = 'EISDIR';
          throw emptyErr;
        }
      } else if (!probe.legacyActive) {
        // Atomically seal `.mglk-tstore-<base>.lck` via exclusive 0-byte `flag: 'wx'` regular file BEFORE ticket
        // acquisition whenever no Round-40 directory pre-existed (Round 44 P1-01 & Round 45 P2-03)!
        const sealedOrTstore = await ensureLegacyTstoreSealedOrInspect(legacyTstoreDir, bootDir, activeTokens);
        if (sealedOrTstore.exists && sealedOrTstore.active) {
          emptyObservedSinceMs = null;
          emptyObservedId = '';
          await releaseKernelMutex();
          handoffKernelMutex = true;
          if (Date.now() >= effDeadline) throwTimeout();
          const sleepBusy = Math.max(1, Math.min(8, effDeadline - Date.now()));
          await new Promise(resolve => setTimeout(resolve, sleepBusy));
          continue;
        }
        if (sealedOrTstore.exists && sealedOrTstore.uninitializedEmpty) {
          const curTstoreId = `tstore:${sealedOrTstore.st.dev}:${sealedOrTstore.st.ino}:${sealedOrTstore.st.birthtimeMs}`;
          const monoNow = performance.now();
          if (emptyObservedSinceMs === null || emptyObservedId !== curTstoreId) {
            emptyObservedSinceMs = monoNow;
            emptyObservedId = curTstoreId;
          } else if (monoNow - emptyObservedSinceMs >= 2000) {
            const emptyErr = new Error(`Refusing non-regular lock path: ${path.basename(legacyTstoreDir)}`);
            emptyErr.code = 'EISDIR';
            throw emptyErr;
          }
          await releaseKernelMutex();
          handoffKernelMutex = true;
          if (Date.now() >= effDeadline) throwTimeout();
          await new Promise(resolve => setTimeout(resolve, Math.max(1, Math.min(8, effDeadline - Date.now()))));
          continue;
        }
        emptyObservedSinceMs = null;
        emptyObservedId = '';

        const bridgeStores = [...(Array.isArray(probe.bridgeStores) ? probe.bridgeStores : [])];
        if (sealedOrTstore.exists && !bridgeStores.some(bs => bs.dirPath === legacyTstoreDir)) {
          bridgeStores.push({dirPath: legacyTstoreDir, expectedStat: sealedOrTstore.st});
        }

        const flatInfo = await inspectFlatTicketsInDir(dir, prefix, activeTokens);
        if (!flatInfo.active) {
          let bridgeBusyOrReplaced = false;
          const bridgePlans = [];
          for (const bs of bridgeStores) {
            const bInfo = await inspectFlatTicketsInDir(bs.dirPath, '', activeTokens, {
              expectedContainerStat: bs.expectedStat,
              allowLegacyV1: bs.dirPath === lockDir,
            });
            if (bInfo.containerReplaced || bInfo.active) {
              bridgeBusyOrReplaced = true;
              break;
            }
            bridgePlans.push({
              dirPath: bs.dirPath,
              expectedStat: bs.expectedStat,
              nextSeq: bInfo.maxSeq + 1,
            });
          }
          if (!bridgeBusyOrReplaced) {
            const acquiredReleases = [];
            const acquiredBridges = [];
            let claimLost = false;
            let flatClaim = null;
            try {
              for (const plan of bridgePlans) {
                const bClaim = await claimRegisteredTicket(
                  plan.dirPath,
                  '',
                  plan.nextSeq,
                  null,
                  activeTokens,
                  issuedTokens,
                  {expectedContainerStat: plan.expectedStat}
                );
                if (!bClaim) {
                  claimLost = true;
                  break;
                }
                acquiredReleases.push(bClaim.release);
                acquiredBridges.push(bClaim);
              }
              if (!claimLost) {
                flatClaim = await claimRegisteredTicket(
                  dir,
                  prefix,
                  flatInfo.maxSeq + 1,
                  currentThreadId,
                  activeTokens,
                  issuedTokens
                );
                if (!flatClaim) {
                  claimLost = true;
                } else {
                  acquiredReleases.push(flatClaim.release);
                }
              }
              // Asynchronous post-acquisition observation round (preserving Round-44 & Round-45 async `fs` hooks),
              // followed by `verifyAdmissionSync()` immediately adjacent to `fn` invocation with zero async boundary!
              if (!claimLost && flatClaim) {
                const bridgedPaths = new Set(acquiredBridges.map(b => b.dirPath));
                const [flatOk, bridgesOk, tstoreOk, lockOk] = await Promise.all([
                  verifyOwnedAcqContinuity(flatClaim.acqDir, flatClaim.acqStat),
                  (async () => {
                    for (const bClaim of acquiredBridges) {
                      const cCheck = await inspectBridgeContainer(bClaim.dirPath, bClaim.expectedContainerStat);
                      if (!cCheck.valid) return false;
                      if (!(await verifyOwnedAcqContinuity(bClaim.acqDir, bClaim.acqStat))) return false;
                      if (bClaim.dirPath === lockDir) {
                        const bNames = await fs.readdir(lockDir).catch(() => null);
                        if (!bNames) return false;
                        const postBr = await parseInlineV2ContainerEntries(lockDir, bNames, {allowLegacyV1: true});
                        if (postBr.legacyOwners.length > 0) {
                          if (!probe.hadLegacyV1OwnerAtProbe) return false;
                          if (await isLockHolderAlive(postBr.legacyOwners[0], activeTokens)) return false;
                        }
                      }
                    }
                    return true;
                  })(),
                  (async () => {
                    if (bridgedPaths.has(legacyTstoreDir)) return true;
                    const postTstore = await inspectLegacyRound40TstoreDir(legacyTstoreDir, bootDir, activeTokens);
                    if (!postTstore.sealedFlat || postTstore.exists) return false;
                    if (
                      sealedOrTstore.st &&
                      postTstore.st &&
                      Number.isFinite(sealedOrTstore.st.ino) &&
                      sealedOrTstore.st.ino > 0 &&
                      Number.isFinite(postTstore.st.ino) &&
                      postTstore.st.ino > 0 &&
                      (sealedOrTstore.st.ino !== postTstore.st.ino || sealedOrTstore.st.dev !== postTstore.st.dev)
                    ) {
                      return false;
                    }
                    return true;
                  })(),
                  (async () => {
                    if (bridgedPaths.has(lockDir)) return true;
                    const postLockNames = await fs.readdir(lockDir).catch(e => (e?.code === 'ENOENT' ? null : null));
                    if (postLockNames === null) return false;
                    if (postLockNames.length === 0) return true;
                    const postLock = await parseInlineV2ContainerEntries(lockDir, postLockNames, {allowLegacyV1: true});
                    if (postLock.hasInlineV2Marker || postLock.inlineTickets.size > 0) return false;
                    if (postLock.legacyOwners.length === 1 && await isLockHolderAlive(postLock.legacyOwners[0], activeTokens)) {
                      return false;
                    }
                    return true;
                  })(),
                ]);
                if (!(flatOk && bridgesOk && tstoreOk && lockOk)) {
                  claimLost = true;
                }
              }
            } catch (claimErr) {
              await releaseTicketStackReverse(acquiredReleases).catch(re => appendCleanupError(claimErr, re));
              throw claimErr;
            }

            if (claimLost || !flatClaim) {
              await releaseTicketStackReverse(acquiredReleases).catch(() => {});
              await releaseKernelMutex();
              handoffKernelMutex = true;
              if (Date.now() >= effDeadline) throwTimeout();
              const retrySleep = Math.max(1, Math.min(8, effDeadline - Date.now()));
              await new Promise(resolve => setTimeout(resolve, retrySleep));
              if (Date.now() >= effDeadline) throwTimeout();
              continue;
            }

            const releaseFn = async () => {
              let ticketRelErr = null;
              try {
                await releaseTicketStackReverse(acquiredReleases);
              } catch (te) {
                ticketRelErr = te;
              } finally {
                try {
                  await releaseKernelMutex();
                } catch (ke) {
                  if (ticketRelErr) appendCleanupError(ticketRelErr, ke);
                  else ticketRelErr = ke;
                }
              }
              if (ticketRelErr) throw ticketRelErr;
            };
            handoffKernelMutex = true;
            if (Date.now() >= effDeadline) {
              let relErr = null;
              try {
                await releaseFn();
              } catch (ce) {
                relErr = ce;
              }
              throwTimeout(relErr);
            }
            return {
              release: releaseFn,
              admission: {
                absPath,
                acquiredMutexKeys,
                dir,
                prefix,
                flatClaim,
                acquiredBridges,
                lockDir,
                lockDirStat,
                hadLegacyV1OwnerAtProbe: Boolean(probe.hadLegacyV1OwnerAtProbe),
                legacyTstoreDir,
                sealStat: sealedOrTstore.st || null,
                bootDir,
                deadline: effDeadline,
              },
            };
          }
        }
      } else {
        emptyObservedSinceMs = null;
        emptyObservedId = '';
      }
    } finally {
      if (!handoffKernelMutex) {
        await releaseKernelMutex();
      }
    }

    if (Date.now() >= effDeadline) throwTimeout();
    const sleepMs = Math.max(1, Math.min(8, effDeadline - Date.now()));
    await new Promise(resolve => setTimeout(resolve, sleepMs));
    if (Date.now() >= effDeadline) throwTimeout();
  }
}

function isTargetCoveredByLeaseSync(absPath, existingLease) {
  if (!existingLease || existingLease.active !== true || !Array.isArray(existingLease.acquiredMutexKeys)) {
    return false;
  }
  const requiredKeys = resolveAuthoritativeTargetMutexKeysSync(absPath);
  const heldSet = new Set(existingLease.acquiredMutexKeys);
  return requiredKeys.length > 0 && requiredKeys.every(k => heldSet.has(k));
}

function trackLeaseInFlightOperation(leaseObj, runOp) {
  if (!leaseObj || !(leaseObj.inFlight instanceof Set)) {
    return runOp();
  }
  // Invoke `runOp()` synchronously with ZERO microtask boundary so no queued microtask
  // can retarget a symlink between `isTargetCoveredByLeaseSync` and callback entry (`Round 51 P1-01`)!
  const rawResult = runOp();
  if (rawResult && typeof rawResult.then === 'function') {
    const tracked = Promise.resolve(rawResult);
    leaseObj.inFlight.add(tracked);
    const cleanup = () => { leaseObj.inFlight.delete(tracked); };
    tracked.then(cleanup, cleanup);
    return tracked;
  }
  return rawResult;
}

export function hasFileCommitLock() {
  return [...(heldFileWriteKeys.getStore()?.values() || [])].some(lease=>lease.active && lease.commitLevel);
}

export async function withFileWriteLock(destPath, fn, {timeoutMs, coordinationOnly = false} = {}) {
  const abs = path.resolve(destPath);
  const key = fileLockKey(abs);
  const held = heldFileWriteKeys.getStore();
  const existingLease = held?.get(key);
  if (existingLease?.active === true) {
    if (existingLease.closing === true) {
      const closingErr = new Error(`File lock lease expired before nested operation started: ${path.basename(abs)}`);
      closingErr.code = 'EBUSY';
      closingErr.leaseExpiredBeforeCommit = true;
      throw closingErr;
    }
    // Revalidate authoritative target mutex ownership on every reentrant admission (`Round 49 P1-03`):
    // if `destPath` (or an ancestor symlink) was retargeted outside the outer lease's acquired mutex set,
    // refuse reentrant bypass with a controlled error!
    if (isTargetCoveredByLeaseSync(abs, existingLease)) {
      return trackLeaseInFlightOperation(existingLease, fn);
    }
    const retargetErr = new Error(`Target ownership changed during active file lock lease: ${path.basename(abs)}`);
    retargetErr.code = 'EBUSY';
    retargetErr.retargetedDuringLease = true;
    throw retargetErr;
  }
  const effTimeoutMs = timeoutMs !== undefined ? timeoutMs : defaultLockTimeoutMs();
  const deadline = Date.now() + effTimeoutMs;
  const prev = fileWriteLocks.get(key) || Promise.resolve();
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const tail = prev.then(() => gate, () => gate);
  fileWriteLocks.set(key, tail);

  let waitTimer = null;
  const prevTimedOut = await Promise.race([
    prev.then(() => false, () => false),
    new Promise(resolve => {
      waitTimer = setTimeout(() => resolve(true), Math.max(0, deadline - Date.now()));
    }),
  ]);
  if (waitTimer !== null) clearTimeout(waitTimer);
  if (prevTimedOut || Date.now() >= deadline) {
    release();
    if (fileWriteLocks.get(key) === tail) fileWriteLocks.delete(key);
    const busyErr = new Error(`Timed out waiting for file lock: ${path.basename(abs)}`);
    busyErr.code = 'EBUSY';
    throw busyErr;
  }

  let releaseFsLock = null;
  let primaryErr = null;
  let fnCompleted = false;
  let fnResult;
  const isInternalStampLock = isCommitStampFile(abs);
  const activeTokens = getGlobalActiveLockTokens();
  const lease = {active: true, commitLevel: !coordinationOnly, closing: false, absPath: abs, acquiredMutexKeys: null, inFlight: new Set()};
  const nextHeld = new Map(held || []);
  nextHeld.set(key, lease);
  try {
    for (;;) {
      const acquired = await acquireCrossProcessFileLock(abs, {deadline});
      releaseFsLock = acquired.release;
      lease.acquiredMutexKeys = acquired.admission.acquiredMutexKeys;
      const admission = verifyAdmissionSync(acquired.admission, activeTokens);
      if (!admission.ok) {
        const releaseAttempt = releaseFsLock;
        releaseFsLock = null;
        let relAttemptErr = null;
        try {
          await releaseAttempt();
        } catch (ce) {
          relAttemptErr = ce;
        }
        if (!admission.retry) {
          const fatalErr = admission.error || Object.assign(new Error(`Lock admission failed: ${path.basename(abs)}`), {code: 'EEXIST'});
          if (relAttemptErr) appendCleanupError(fatalErr, relAttemptErr);
          throw fatalErr;
        }
        if (Date.now() >= deadline) {
          const busyErr = new Error(`Timed out waiting for file lock: ${path.basename(abs)}`);
          busyErr.code = 'EBUSY';
          if (relAttemptErr && !relAttemptErr.ownershipRefused && !relAttemptErr.bridgeContainerReplaced) {
            appendCleanupError(busyErr, relAttemptErr);
          }
          throw busyErr;
        }
        if (relAttemptErr && !relAttemptErr.ownershipRefused && !relAttemptErr.bridgeContainerReplaced) {
          throw relAttemptErr;
        }
        const sleepMs = Math.max(1, Math.min(8, deadline - Date.now()));
        await new Promise(resolve => setTimeout(resolve, sleepMs));
        if (Date.now() >= deadline) {
          const busyErr = new Error(`Timed out waiting for file lock: ${path.basename(abs)}`);
          busyErr.code = 'EBUSY';
          throw busyErr;
        }
        continue;
      }

      // Synchronous callback invocation immediately adjacent to `verifyAdmissionSync()` with ZERO async boundary!
      const pendingResult = heldFileWriteKeys.run(nextHeld, fn);
      fnResult = await pendingResult;
      fnCompleted = true;
      return fnResult;
    }
  } catch (err) {
    // Strip any nested helper lock's post-commit markers on target file writes when `fn` threw
    // before completing, EXCEPT when the error explicitly records that THIS locked target `abs` itself
    // was already replaced on disk (`committedPath` matches `key`, `Round 58 P1-01`)!
    const sameCommittedTarget = Boolean(
      err && typeof err === 'object' && typeof err.committedPath === 'string' &&
      fileLockKey(err.committedPath) === key
    );
    if (!coordinationOnly && !sameCommittedTarget && err && typeof err === 'object') {
      delete err.lockReleaseFailedAfterCommit;
      delete err.postRenameStampFailed;
      delete err.committed;
      delete err.committedResult;
      delete err.committedPath;
    }
    primaryErr = err;
    throw err;
  } finally {
    // Stop admitting new reentrant shortcuts AND drain any already-admitted nested operations BEFORE
    // invalidating the lease or releasing the cross-process lock (`Round 50 P1-01`)!
    lease.closing = true;
    while (lease.inFlight.size > 0) {
      await Promise.allSettled([...lease.inFlight]);
    }
    lease.active = false;
    try {
      if (releaseFsLock) await releaseFsLock();
    } catch (cleanupErr) {
      if (primaryErr) {
        appendCleanupError(primaryErr, cleanupErr);
      } else {
        if (fnCompleted && !isInternalStampLock && !coordinationOnly && cleanupErr && typeof cleanupErr === 'object') {
          cleanupErr.lockReleaseFailedAfterCommit = true;
          cleanupErr.committed = true;
          cleanupErr.committedPath = abs;
          cleanupErr.committedResult = fnResult;
        }
        throw cleanupErr;
      }
    } finally {
      release();
      if (fileWriteLocks.get(key) === tail) fileWriteLocks.delete(key);
    }
  }
}

export async function atomicWriteUnlocked(destPath, dataBuffer, {isRollbackRestore = false, verifyBeforeRename = null} = {}) {
  const abs = path.resolve(destPath);
  const key = fileLockKey(abs);
  const callerLease = heldFileWriteKeys.getStore()?.get(key) || null;
  const assertCallerLeaseValidSync = () => {
    if (!callerLease) return;
    if (callerLease.active !== true || callerLease.closing === true) {
      const expErr = new Error(`File lock lease expired before atomic commit: ${path.basename(abs)}`);
      expErr.code = 'EBUSY';
      expErr.leaseExpiredBeforeCommit = true;
      throw expErr;
    }
    if (Array.isArray(callerLease.acquiredMutexKeys) && !isTargetCoveredByLeaseSync(abs, callerLease)) {
      const changedErr = new Error(`Target ownership changed before atomic commit: ${path.basename(abs)}`);
      changedErr.code = 'EBUSY';
      changedErr.retargetedDuringLease = true;
      throw changedErr;
    }
  };
  assertCallerLeaseValidSync();

  const runWriteBody = async () => {
    if (!isRollbackRestore) {
      activeFileWriteCounts.set(key, (activeFileWriteCounts.get(key) || 0) + 1);
    }
    const dir = path.dirname(abs);
    const tmp = path.join(dir, `.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
    let stampedPre = false;
    let preparedStamp = null;
    let renameCompleted = false;
    const isPlainVerdictObject = obj => {
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
      const proto = Object.getPrototypeOf(obj);
      return proto === Object.prototype || proto === null;
    };
    const evalVerifyVerdict = raw => {
      if (typeof raw === 'boolean') return raw;
      if (!isPlainVerdictObject(raw) || !Object.hasOwn(raw, 'ok')) return false;
      if (typeof raw.ok !== 'boolean' || raw.ok !== true) return false;
      if ('finalSyncCheck' in raw) {
        if (!Object.hasOwn(raw, 'finalSyncCheck')) return false;
        if (raw.finalSyncCheck !== undefined) {
          if (typeof raw.finalSyncCheck !== 'function') return false;
          return raw.finalSyncCheck() === true;
        }
      }
      return true;
    };
    try {
      if (verifyBeforeRename !== null && verifyBeforeRename !== undefined && typeof verifyBeforeRename !== 'function') {
        throw new TypeError('verifyBeforeRename must be a function when provided');
      }
      await fs.mkdir(dir, {recursive: true});
      await fs.writeFile(tmp, dataBuffer);
      assertCallerLeaseValidSync();
      const skipCommitStamp = isCommitStampFile(abs);
      const expectedWrittenByteLen = Buffer.isBuffer(dataBuffer)
        ? dataBuffer.length
        : Buffer.byteLength(String(dataBuffer ?? ''), 'utf8');
      const tmpSt = await fs.lstat(tmp);
      let tmpBigIno = null;
      if (Number.isFinite(tmpSt?.ino) && tmpSt.ino > Number.MAX_SAFE_INTEGER) {
        const tmpBigSt = await fs.lstat(tmp, {bigint: true});
        if (typeof tmpBigSt?.ino === 'bigint' && tmpBigSt.ino > 0n) {
          tmpBigIno = tmpBigSt.ino;
        }
      }
      let preAbsSt = null;
      try {
        preAbsSt = await fs.lstat(abs);
      } catch (pe) {
        if (pe?.code !== 'ENOENT') throw pe;
      }
      const commitToken = crypto.randomUUID();
      const isWeakPre = !skipCommitStamp && (
        !(Number.isFinite(tmpSt.ino) && tmpSt.ino > 0) ||
        (preAbsSt !== null && !(Number.isFinite(preAbsSt.ino) && preAbsSt.ino > 0))
      );
      if (isWeakPre) {
        if (verifyBeforeRename !== null && verifyBeforeRename !== undefined) {
          const preVr = verifyBeforeRename({phase: 'pre_stamp', preparedCommitToken: ''});
          const preOk = (preVr && typeof preVr.then === 'function')
            ? evalVerifyVerdict(await preVr)
            : evalVerifyVerdict(preVr);
          if (!preOk) {
            await fs.rm(tmp, {force: true}).catch(() => {});
            return {
              committed: false,
              commitSeq: getFileWriteCommitSeq(abs),
            };
          }
        }
        assertCallerLeaseValidSync();
        preparedStamp = await writeVerifiedCommitStamp(abs, commitToken, {
          onPrepared(meta) {
            preparedStamp = meta;
            stampedPre = true;
          },
        });
        stampedPre = true;
      }
      // Invoke `verifyBeforeRename` directly with ZERO `async` wrapper (`Round 52 P1-01` & `Round 53 P1-01`/`P2-01` & `Round 54 P2-01`..`P2-03`):
      // require plain-object prototype + own properties (`Object.hasOwn(raw, 'ok')`), run `finalSyncCheck()` synchronously
      // right before `fs.rename`, and roll back `preparedStamp` on BOTH negative verdicts and thrown pre-commit/release errors!
      if (verifyBeforeRename !== null && verifyBeforeRename !== undefined) {
        const finalVr = verifyBeforeRename({
          phase: 'pre_rename',
          preparedCommitToken: stampedPre ? commitToken : '',
        });
        const finalOk = (finalVr && typeof finalVr.then === 'function')
          ? evalVerifyVerdict(await finalVr)
          : evalVerifyVerdict(finalVr);
        if (!finalOk) {
          let stampRbErr = null;
          if (stampedPre && preparedStamp) {
            try {
              await rollbackPreparedCommitStamp(preparedStamp);
            } catch (rbErr) {
              stampRbErr = rbErr;
            }
            stampedPre = false;
            preparedStamp = null;
          }
          await fs.rm(tmp, {force: true}).catch(() => {});
          return {
            committed: false,
            commitSeq: getFileWriteCommitSeq(abs),
            ...(stampRbErr ? {cleanupErrors: [stampRbErr]} : {}),
          };
        }
      }
      // Reject any expired or retargeted lease immediately before `fs.rename` with ZERO async boundary after
      // `verifyBeforeRename` / `finalSyncCheck()`, and seal the prepared stamp ONLY AFTER `fs.rename` succeeds
      // so failed renames can NEVER publish an authoritative commit token (`Round 57 P1-03` & `P2-01`)!
      assertCallerLeaseValidSync();
      if (stampedPre && preparedStamp?.entryStatError) {
        throw preparedStamp.entryStatError;
      }
      await fs.rename(tmp, abs);
      renameCompleted = true;
      // Advance `commitSeq` and invalidate stale in-memory token ownership immediately once `fs.rename`
      // has replaced `abs` (`Round 58 P1-01`), before post-rename `lstat` or stamp sealing!
      const commitSeq = bumpFileWriteSeq(fileWriteCommitSeqs, abs);
      getGlobalCommitTokens().delete(key);
      let st = null;
      let statError = null;
      try {
        st = await fs.lstat(abs);
      } catch (se) {
        statError = se;
      }
      // Verify post-rename inode continuity on reliable-inode filesystems (`Round 61 P1-04`):
      // include exact 64-bit `BigInt` NTFS MFT FileIndex comparison when `ino > Number.MAX_SAFE_INTEGER`
      // so adjacent Windows NTFS MFT records never collide under IEEE-754 53-bit `Number` rounding!
      const tmpHadReliableInode = Number.isFinite(tmpSt?.ino) && tmpSt.ino > 0;
      const absHasReliableInode = Number.isFinite(st?.ino) && st.ino > 0;
      const vanishedAfterRename = Boolean(statError?.code === 'ENOENT');
      let bigInodeMismatch = false;
      let unverifiableBigInode = false;
      let bigInodeError = null;
      if (tmpHadReliableInode && absHasReliableInode && st.ino === tmpSt.ino && tmpBigIno !== null) {
        try {
          const absBigSt = await fs.lstat(abs, {bigint: true});
          if (typeof absBigSt?.ino === 'bigint' && absBigSt.ino > 0n) {
            if (absBigSt.ino !== tmpBigIno) {
              bigInodeMismatch = true;
            }
          } else {
            unverifiableBigInode = true;
          }
        } catch (be) {
          bigInodeError = be;
          if (be?.code === 'ENOENT') {
            bigInodeMismatch = true;
          } else {
            unverifiableBigInode = true;
          }
        }
      }
      const postRenameReplacedExternally = Boolean(
        vanishedAfterRename ||
        unverifiableBigInode ||
        (tmpHadReliableInode &&
          absHasReliableInode && (
            st.ino !== tmpSt.ino ||
            bigInodeMismatch ||
            st.size !== expectedWrittenByteLen ||
            (Number.isFinite(tmpSt.dev) && tmpSt.dev > 0 && Number.isFinite(st.dev) && st.dev > 0 && st.dev !== tmpSt.dev)
          ))
      );
      if (postRenameReplacedExternally) {
        const lostErr = bigInodeError || statError ||
          new Error(`Target ${path.basename(abs)} was replaced externally immediately after rename`);
        if (lostErr && typeof lostErr === 'object') {
          if (!lostErr.code) lostErr.code = 'EBUSY';
          lostErr.ownershipLostAfterRename = true;
          if (unverifiableBigInode) lostErr.postRenameIdentityUnverified = true;
        }
        st = null;
        statError = lostErr;
      }
      const statSummary = st ? {
        dev: st.dev, ino: st.ino, size: st.size,
        mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, birthtimeMs: st.birthtimeMs,
      } : null;
      const resolvePostRenameStampFailure = async (stampErr, candidatePrepared) => {
        const priorDiskCommitToken = typeof candidatePrepared?.priorCommitToken === 'string'
          ? candidatePrepared.priorCommitToken
          : '';
        let sealCommitted = Boolean(candidatePrepared?.sealed === true);
        if (!sealCommitted) {
          const diskCheck = await readVerifiedCommitStamp(abs).catch(() => '');
          if (diskCheck === commitToken) sealCommitted = true;
        }
        if (sealCommitted) {
          if (!postRenameReplacedExternally) {
            getGlobalCommitTokens().set(key, commitToken);
          }
          if (stampErr && typeof stampErr === 'object') {
            stampErr.committed = true;
            stampErr.postRenameStampFailed = true;
            stampErr.committedPath = abs;
            stampErr.committedResult = {
              committed: true,
              ownershipLostAfterRename: postRenameReplacedExternally,
              stampCommitted: true,
              commitSeq,
              commitToken: postRenameReplacedExternally ? '' : commitToken,
              priorDiskCommitToken,
              stat: statSummary,
              statError,
            };
          }
          return stampErr;
        }
        const preserveErr = new Error(`Cannot verify reliable inode identity to roll back ${path.basename(abs)}`);
        preserveErr.code = 'EPERM';
        if (stampErr && typeof stampErr === 'object') {
          const prev = Array.isArray(stampErr.cleanupErrors) ? stampErr.cleanupErrors : [];
          stampErr.cleanupErrors = [...prev, preserveErr];
          stampErr.committed = true;
          stampErr.postRenameStampFailed = true;
          stampErr.committedPath = abs;
          stampErr.committedResult = {
            committed: true,
            ownershipLostAfterRename: postRenameReplacedExternally,
            stampCommitted: false,
            commitSeq,
            commitToken: '',
            priorDiskCommitToken,
            stat: statSummary,
            statError,
          };
        }
        return stampErr;
      };
      if (stampedPre && preparedStamp) {
        try {
          await sealPreparedCommitStamp(preparedStamp);
        } catch (postSealErr) {
          throw await resolvePostRenameStampFailure(postSealErr, preparedStamp);
        }
      } else if (!stampedPre && !skipCommitStamp && st && !(Number.isFinite(st.ino) && st.ino > 0)) {
        let postStampPrepared = null;
        try {
          await writeVerifiedCommitStamp(abs, commitToken, {
            sealImmediately: true,
            onPrepared(meta) {
              postStampPrepared = meta;
            },
          });
        } catch (postStampErr) {
          throw await resolvePostRenameStampFailure(postStampErr, postStampPrepared);
        }
      }
      if (postRenameReplacedExternally) {
        return {
          committed: true,
          ownershipLostAfterRename: true,
          ...(unverifiableBigInode ? {postRenameIdentityUnverified: true} : {}),
          stampCommitted: Boolean(stampedPre && preparedStamp?.sealed),
          commitSeq,
          commitToken: '',
          stat: null,
          statError,
        };
      }
      if (tmpHadReliableInode && !isWeakPre && !st) {
        return {
          committed: true,
          stampCommitted: Boolean(stampedPre && preparedStamp?.sealed),
          commitSeq,
          commitToken: '',
          stat: null,
          statError,
        };
      }
      getGlobalCommitTokens().set(key, commitToken);
      return {
        committed: true,
        stampCommitted: true,
        commitSeq,
        commitToken,
        stat: statSummary,
        statError,
      };
    } catch (err) {
      if (!renameCompleted && err && typeof err === 'object') {
        delete err.committed;
        delete err.committedResult;
        delete err.committedPath;
        delete err.lockReleaseFailedAfterCommit;
        delete err.postRenameStampFailed;
      }
      if (stampedPre && !renameCompleted && preparedStamp) {
        try {
          await rollbackPreparedCommitStamp(preparedStamp);
        } catch (rbErr) {
          appendCleanupError(err, rbErr);
        }
      }
      await fs.rm(tmp, {force: true}).catch(() => {});
      throw err;
    } finally {
      if (!isRollbackRestore) {
        const rem = (activeFileWriteCounts.get(key) || 1) - 1;
        if (rem <= 0) activeFileWriteCounts.delete(key);
        else activeFileWriteCounts.set(key, rem);
      }
    }
  };

  if (callerLease && callerLease.active === true) {
    return trackLeaseInFlightOperation(callerLease, runWriteBody);
  }
  return runWriteBody();
}

export async function atomicWriteWithToken(destPath, dataBuffer) {
  if (/\.mgem$/i.test(destPath)) {
    const {fileState,replaceArchive,withProjectTransaction}=await import('./server-project-tx.mjs');
    const base=fileState(destPath);
    return withProjectTransaction({projectDir:path.dirname(path.resolve(destPath))},
      tx=>replaceArchive(tx,destPath,dataBuffer,base));
  }
  return withFileWriteLock(destPath, () => atomicWriteUnlocked(destPath, dataBuffer));
}

export async function atomicWrite(destPath, dataBuffer) {
  await atomicWriteWithToken(destPath, dataBuffer);
}

export function resolveSettingsFilePath() {
  if (process.env.MORPHOGEM_SETTINGS_FILE) {
    return path.resolve(process.env.MORPHOGEM_SETTINGS_FILE);
  }
  if (process.env.MORPHOGEM_USERDATA_DIR) {
    return path.join(path.resolve(process.env.MORPHOGEM_USERDATA_DIR), 'desktop-settings.json');
  }
  return path.join(root, 'local', 'system-settings.json');
}

export async function readSystemSettings() {
  try {
    return JSON.parse(await fs.readFile(resolveSettingsFilePath(), 'utf8')) || {};
  } catch {
    return {};
  }
}

let settingsWrites = Promise.resolve();
export function writeSystemSettings(patch) {
  const target = resolveSettingsFilePath();
  // Desktop library preferences and HTTP engine settings share one document.
  // Serialize the read/merge as well as the atomic replacement.
  const save = settingsWrites.then(async () => {
    const raw = await fs.readFile(target, 'utf8').catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return '{}';
    });
    const merged = {...JSON.parse(raw), ...patch};
    await atomicWrite(target, Buffer.from(JSON.stringify(merged, null, 2), 'utf8'));
    return merged;
  });
  settingsWrites = save.catch(() => {});
  return save;
}

export async function validateBlenderExecutable(rawPath) {
  if (!rawPath || typeof rawPath !== 'string') return null;
  let cleaned = rawPath.trim().replace(/^"+|"+$/g, '');
  if (!cleaned) return null;
  try {
    const st = await fs.stat(cleaned);
    if (st.isDirectory()) {
      const exeInside = path.join(cleaned, process.platform === 'win32' ? 'blender.exe' : 'blender');
      const stExe = await fs.stat(exeInside);
      if (stExe.isFile()) return path.resolve(exeInside);
      return null;
    }
    if (!st.isFile()) return null;
    const base = path.basename(cleaned).toLowerCase();
    if (process.platform === 'win32' ? base === 'blender.exe' : /^blender(\.app)?$/.test(base)) {
      return path.resolve(cleaned);
    }
    return null;
  } catch {
    return null;
  }
}

export async function findBlender() {
  if (process.env.BLENDER) {
    const envValid = await validateBlenderExecutable(process.env.BLENDER);
    if (envValid) return envValid;
  }
  const settings = await readSystemSettings();
  if (settings.blenderPath) {
    const cfgValid = await validateBlenderExecutable(settings.blenderPath);
    if (cfgValid) return cfgValid;
  }
  const toolsDir = process.env.MORPHOGEM_TOOLS_DIR || path.join(path.resolve(root, '..'), 'tools');
  const portable = path.join(toolsDir, 'blender', process.platform === 'win32' ? 'blender.exe' : 'blender');
  const portValid = await validateBlenderExecutable(portable);
  if (portValid) return portValid;
  return null;
}

// Windows TEMP can contain an 8.3 alias (e.g. ADMINI~1). Resolve only the
// system root before mkdtemp so checks on directories and files stay strict.
export function productionTempRoot() {
  return fsSync.realpathSync.native(os.tmpdir());
}

const visionManifest='3548a3fedba4f13de15c51a4946fac76b831ae551cd93a6c261fa78c0bdb3060';
const visionRoot=path.resolve(root,path.basename(root)==='app-core'?'../vision':'resources/vision');
const incompatible='VISION_RUNTIME_INCOMPATIBLE';
const visionAssert=(condition,code=incompatible)=>{ if(!condition) throw Object.assign(Error(code),{code}); };
const launchers=new WeakSet();
export const isVisionLauncher=d=>launchers.has(d);
export async function findBundledPython(blender) {
  blender??=await findBlender();
  visionAssert(blender,'BLENDER_REQUIRED');
  const base=path.dirname(await fs.realpath(blender));
  const matches=[];
  for(const d of await fs.readdir(base,{withFileTypes:true})) {
    if(!d.isDirectory() || !/^\d+\.\d+$/.test(d.name)) continue;
    const file=path.join(base,d.name,'python','bin',process.platform==='win32'?'python.exe':'python3');
    if((await fs.lstat(file).catch(()=>null))?.isFile() && path.relative(file,await fs.realpath(file))==='') matches.push(file);
  }
  visionAssert(matches.length===1);
  return matches[0];
}

export async function verifyVisionPack(abi,base=visionRoot) {
  try {
    visionAssert(abi==='cp313-win_amd64');
    const pack=path.resolve(base,abi);
    const raw=await fs.readFile(path.join(pack,'manifest.json'));
    visionAssert(sha256Hex(raw)===visionManifest);
    const m=JSON.parse(raw);
    visionAssert(m.abi===abi && m.platform==='win32' && m.arch==='AMD64' &&
      m.packages.pillow.version==='11.2.1' && m.packages.numpy.version==='2.2.6' &&
      m.packages.opencv_python_headless.version==='4.11.0.86' && Object.keys(m.files).length===m.fileCount);
    const site=path.join(pack,'site-packages');
    visionAssert(path.relative(site,await fs.realpath(site))==='');
    const files=[];
    async function walk(dir) {
      for(const d of await fs.readdir(dir,{withFileTypes:true})) {
        const file=path.join(dir,d.name);
        if(d.isDirectory()) await walk(file);
        else {
          const key=path.relative(pack,file).replaceAll('\\','/');
          visionAssert(d.isFile() && Object.hasOwn(m.files,key));
          files.push([file,m.files[key]]);
        }
      }
    }
    await walk(site);
    visionAssert(files.length===m.fileCount);
    for(let i=0;i<files.length;i+=16) await Promise.all(files.slice(i,i+16).map(async ([file,hash])=>{
      visionAssert((await fs.lstat(file)).nlink===1 && sha256Hex(await fs.readFile(file))===hash);
    }));
    return site;
  } catch {visionAssert(false);}
}

const abiTest=String.raw`import sys,sysconfig,struct
assert sys.implementation.name=='cpython' and sys.platform=='win32' and struct.calcsize('P')==8
assert not sysconfig.get_config_var('Py_GIL_DISABLED')
print('cp%d%d-%s'%(*sys.version_info[:2],sysconfig.get_platform().replace('-','_')))`;
const launcherSource=String.raw`
import os,sys
assert sys.flags.isolated and sys.flags.no_site and sys.dont_write_bytecode
assert sys.version_info[:2]==(3,13)
sys.path[:]=[p for p in sys.path if os.path.isabs(p) and os.path.normcase(p)!=os.path.normcase(os.getcwd())]
sys.path.insert(0,site_root)
_dll_dirs=[os.add_dll_directory(os.path.join(site_root,d)) for d in ('numpy.libs','cv2','PIL')]
import numpy,cv2,PIL
for module in (numpy,cv2,PIL):
    assert os.path.commonpath([site_root,os.path.realpath(module.__file__)])==site_root
`;
async function loadLauncher(blenderPath,progress) {
  const python=await findBundledPython(blenderPath);
  const env=Object.fromEntries(['SystemRoot','WINDIR','SystemDrive'].map(k=>[k,process.env[k]]));
  const {stdout}=await execFileAsync(python,['-I','-S','-B','-c',abiTest],
    {env,cwd:path.dirname(python),windowsHide:true,timeout:6000});
  const abi=progress.pythonAbi=stdout.trim();
  const site=await verifyVisionPack(abi);
  const bootstrap='site_root='+JSON.stringify(site)+'\n'+launcherSource;
  const hashes=await Promise.all([blenderPath,python,path.join(path.dirname(python),'python313.dll'),
    path.join(root,'atomic_blender_mcp','agent_coloring_complete.py'),path.join(root,'atomic_blender_mcp','agent_coloring.py'),
    path.join(root,'scripts','align_views.py'),path.join(root,'server','server-sandbox.mjs'),path.join(root,'atomic_blender_mcp','lookdev_pipeline.py')
    ].map(async file=>{
      const hash=crypto.createHash('sha256');
      for await(const chunk of fsSync.createReadStream(file)) hash.update(chunk);
      return hash.digest('hex');
    }));
  const fingerprint=sha256Hex(JSON.stringify([blenderPath,python,abi,visionManifest,bootstrap,hashes]));
  const descriptor=Object.freeze({blenderPath,python,abi,site,bootstrap,fingerprint,pythonHash:hashes[1],completionHash:hashes[3]});
  launchers.add(descriptor);
  return descriptor;
}

let cached;
export async function findVisionLauncher() {
  const blender=await findBlender();
  visionAssert(blender,'BLENDER_REQUIRED');
  try {return await loadLauncher(blender,{});}
  catch {visionAssert(false);}
}
// Kept for legacy, path-only clients. Production uses the opaque launcher below.
export async function findVisionPython() {return (await findVisionLauncher()).python;}
// These graph tools need their original __file__ for app-local imports. Pin
// their sources at startup, just like the fixed pipelines in server-sandbox.
const graphVisionScripts = new Map([
  ['prepare_guides', 'scripts/prepare_guides.py'],
  ['score_stage_cli', 'atomic_blender_mcp/score_stage_cli.py'],
].map(([id, relative]) => {
  const file = path.join(root, relative);
  return [id, {file, hash: fsSync.existsSync(file) && sha256Hex(fsSync.readFileSync(file))}];
}));

export async function runVisionScript(id,args,options={}) {
  const launcher=await findVisionLauncher();
  const {runPrivateVision, runTrustedPipeline}=await import('./server-sandbox.mjs');
  const script = graphVisionScripts.get(id);
  if (script) {
    const {fileState} = await import('./server-project-tx.mjs');
    const source = fileState(script.file);
    visionAssert(script.hash && source.hash === script.hash);
    visionAssert(Array.isArray(args) && args.every(arg => typeof arg === 'string'));
    // The trusted runner adds the wrapper directory to sys.path. Remove it
    // before loading the locked vision pack, then execute the verified bytes.
    const wrapper = [
      'sys.path.pop(0)',
      launcher.bootstrap,
      `__file__ = sys.argv[0] = ${JSON.stringify(script.file)}`,
      `exec(compile(${JSON.stringify(source.bytes.toString('utf8'))}, __file__, 'exec'))`,
    ].join('\n');
    const tmp = await fs.mkdtemp(path.join(productionTempRoot(), 'mg-graph-vision-'));
    try {
      const scriptPath = path.join(tmp, 'graph.py');
      await fs.writeFile(scriptPath, wrapper, {flag: 'wx'});
      return await runTrustedPipeline({python: launcher.python, scriptPath, args,
        expectedSha256: sha256Hex(wrapper), timeoutMs: options.timeoutMs ?? 90000, signal: options.signal});
    } finally {
      await fs.rm(tmp, {recursive: true, force: true, maxRetries: 3});
    }
  }
  return runPrivateVision(launcher,id,args,options);
}
export async function productionHealth({refresh=false}={}) {
  const blenderPath=await findBlender();
  const result={ok:true,blenderFound:!!blenderPath,blenderPath:blenderPath||null,pythonAbi:null,visionPackOk:false,
    samplePassed:false,isolationLevel:'unavailable',productionReady:false,missingItems:[]};
  let code=blenderPath?incompatible:'BLENDER_REQUIRED';
  try {
    visionAssert(blenderPath,code);
    const d=await loadLauncher(blenderPath,result);
    result.visionPackOk=true;
    const {visionSample}=await import('./server-sandbox.mjs');
    if(!refresh && cached?.key===d.fingerprint) return structuredClone(cached.result);
    const status=await visionSample(d,()=>{result.samplePassed=true;code='SANDBOX_UNAVAILABLE';});
    Object.assign(result,status,{productionReady:true});
    cached={key:d.fingerprint,result:structuredClone(result)};
    return result;
  } catch(e) {
    cached=null;
    if(e.code==='SANDBOX_UNAVAILABLE') code=e.code;
    result.code=code;
    result.missingItems.push(code);
    return result;
  }
}

export async function scanSystemBlenderCandidates() {
  const found = [];
  const seen = new Set();
  const addIfValid = async p => {
    const v = await validateBlenderExecutable(p);
    if (v && !seen.has(v.toLowerCase())) {
      seen.add(v.toLowerCase());
      found.push(v);
    }
  };

  if (process.platform === 'win32') {
    const roots = [
      process.env.ProgramFiles,
      process.env['ProgramFiles(x86)'],
      'C:\\Program Files',
      'D:\\Program Files',
      'E:\\Program Files',
    ].filter(Boolean);

    for (const r of roots) {
      const bf = path.join(r, 'Blender Foundation');
      try {
        const dirs = await fs.readdir(bf, {withFileTypes: true});
        const sorted = dirs
          .filter(d => d.isDirectory() && /^Blender/i.test(d.name))
          .sort((a, b) => b.name.localeCompare(a.name, undefined, {numeric: true}));
        for (const d of sorted) {
          await addIfValid(path.join(bf, d.name, 'blender.exe'));
        }
      } catch {
        // ignore missing dir
      }
      await addIfValid(path.join(r, 'Steam', 'steamapps', 'common', 'Blender', 'blender.exe'));
    }
  } else if (process.platform === 'darwin') {
    await addIfValid('/Applications/Blender.app/Contents/MacOS/Blender');
  } else {
    await addIfValid('/usr/bin/blender');
    await addIfValid('/snap/bin/blender');
  }
  return found;
}

function previewCacheDir() {
  if (process.env.MORPHOGEM_USERDATA_DIR) {
    return path.join(path.resolve(process.env.MORPHOGEM_USERDATA_DIR), 'preview-glb-cache');
  }
  return path.join(root, 'local', 'preview-glb-cache');
}

export function getPreviewGlbPath(sha256) {
  if (!/^[0-9a-f]{64}$/i.test(String(sha256 || ''))) return null;
  return path.join(previewCacheDir(), `${sha256.toLowerCase()}.glb`);
}

export function computePreviewCacheKey(sha256, resources = []) {
  const base = String(sha256 || '').toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(base)) return null;
  const parts = [];
  for (const r of resources || []) {
    if (!r?.name) continue;
    const safeName = path.basename(String(r.name));
    let resHash = '';
    if (typeof r.sha256 === 'string' && /^[0-9a-f]{64}$/i.test(r.sha256)) {
      resHash = r.sha256.toLowerCase();
    } else if (r.data != null) {
      const buf = Buffer.isBuffer(r.data) ? r.data : Buffer.from(r.data);
      resHash = sha256Hex(buf);
    }
    if (resHash) parts.push(`${safeName}:${resHash}`);
  }
  if (!parts.length) return base;
  parts.sort();
  return sha256Hex(Buffer.from(`${base}|${parts.join('|')}`, 'utf8'));
}

export async function generatePreviewGlbFromBuffer(sha256, fbxBytes, resources = []) {
  const cacheKey = computePreviewCacheKey(sha256, resources);
  const outGlb = getPreviewGlbPath(cacheKey);
  if (!outGlb) return null;
  try {
    const st = await fs.stat(outGlb);
    if (st.isFile() && st.size > 128) return outGlb;
  } catch {
    // generate fresh
  }

  const blender = await findBlender();
  if (!blender) return null;

  const tmp = await fs.mkdtemp(path.join(productionTempRoot(), 'mgem-prev-'));
  try {
    const stagedFbx = path.join(tmp, 'part.fbx');
    const fbmDir = path.join(tmp, 'part.fbm');
    await fs.mkdir(fbmDir, {recursive: true});
    await fs.writeFile(stagedFbx, fbxBytes);
    for (const r of resources) {
      if (!r?.name || !r?.data) continue;
      const safe = path.basename(r.name);
      await fs.writeFile(path.join(tmp, safe), r.data);
      await fs.writeFile(path.join(fbmDir, safe), r.data);
    }
    const tmpOut = path.join(tmp, 'preview.glb');
    const pyFile = path.join(tmp, 'make_glb.py');
    const pyCode = [
      'import bpy, sys',
      'fbx_in, glb_out = sys.argv[sys.argv.index("--") + 1:]',
      'bpy.ops.object.select_all(action="SELECT")',
      'bpy.ops.object.delete(use_global=False)',
      'bpy.ops.import_scene.fbx(filepath=fbx_in, use_image_search=True, use_anim=False)',
      'meshes = [o for o in bpy.data.objects if o.type == "MESH"]',
      'if not meshes: raise RuntimeError("No mesh in FBX")',
      'bpy.ops.object.select_all(action="DESELECT")',
      'for m in meshes: m.select_set(True)',
      'bpy.context.view_layer.objects.active = meshes[0]',
      'bpy.ops.export_scene.gltf(filepath=glb_out, export_format="GLB", use_selection=True, export_apply=True, export_animations=False)',
    ].join('\n');
    await fs.writeFile(pyFile, pyCode, 'utf8');

    const {runTrustedPipeline}=await import('./server-sandbox.mjs');
    await runTrustedPipeline({blender,python:await findBundledPython(),scriptPath:pyFile,
      expectedSha256:sha256Hex(Buffer.from(pyCode)),args:[stagedFbx,tmpOut]});

    const glbBuf = await fs.readFile(tmpOut);
    await atomicWrite(outGlb, glbBuf);
    return outGlb;
  } finally {
    await fs.rm(tmp, {recursive: true, force: true}).catch(() => {});
  }
}
