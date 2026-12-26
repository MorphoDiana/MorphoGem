// MorphoGem Clean-Room Project Persistence & Granular Node-Locked AI Session Engine
import {recoverProjectPublication} from './server-master-controller.mjs';
import {withProjectTransaction,fileState,replaceArchive,assertProjectWritable} from './server-project-tx.mjs';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {setImmediate as yieldToIO} from 'node:timers/promises';
import {crc32} from 'node:zlib';
import {fileURLToPath} from 'node:url';
import {sameOrigin, atomicWrite, sha256Hex} from './server-blender.mjs';
import {unpackProject, validateProject, unzip, zipStoreBytes} from '../public/mgem-project.mjs';
import {unzipSync} from '../public/vendor/fflate.module.js';
import {readZipEntryFromFile} from './server-zip-directory.mjs';
import {computeLockedNodesForViews, buildNodeGraphViewsPrompt} from '../public/node-graph-prompts.mjs';
import {normalizeLocale} from '../public/i18n.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const textDec = new TextDecoder();

// For archives already in memory, only inflate the manifest.
function readProjectManifestFast(rawBuffer) {
  const u8 = rawBuffer instanceof Uint8Array
    ? rawBuffer
    : new Uint8Array(rawBuffer.buffer, rawBuffer.byteOffset, rawBuffer.byteLength);
  const extracted = unzipSync(u8, {
    filter(file) {
      return file.name === 'project.json';
    },
  });
  if (!extracted['project.json']) {
    throw Error('Invalid .mgem archive: missing project.json.');
  }
  return parseManifest(extracted['project.json']);
}

function parseManifest(bytes) {
  const project = JSON.parse(textDec.decode(bytes));
  if (!project || typeof project.id !== 'string' || !project.id.trim()) {
    throw Error('Invalid project manifest.');
  }
  return project;
}

export async function readProjectManifestFromFile(file) {
  // Avoid loading meshes just to show the project picker or resolve a project ID.
  // Preserve compatibility with larger manifests and less common ZIP layouts.
  const bytes = await readZipEntryFromFile(file, 'project.json', 8 * 1024 * 1024);
  return bytes ? parseManifest(bytes) : readProjectManifestFast(await fs.readFile(file));
}

async function sha256BufferAsync(buf) {
  // These buffers are private disk reads. Yield between chunks so a large
  // archive neither stalls desktop IPC nor needs a second full-size WebCrypto copy.
  const hash = crypto.createHash('sha256');
  const chunk = 1024 * 1024;
  for (let i = 0; i < buf.length; i += chunk) {
    if (i) await yieldToIO();
    hash.update(buf.subarray(i, i + chunk));
  }
  return hash.digest('hex');
}

function projectReadConflict() {
  return Object.assign(Error('Project changed during read'), {statusCode: 409, code: 'DISK_UPDATED_EXTERNALLY'});
}

async function readArchiveSnapshot(file, {validate = false} = {}) {
  const dir = path.dirname(file);
  assertProjectWritable(dir);
  const before = await fs.stat(file);
  const bytes = await fs.readFile(file);
  const [archive, sha256] = await Promise.all([validate ? unpackProject(bytes) : null, sha256BufferAsync(bytes)]);
  const stat = await fs.stat(file);
  assertProjectWritable(dir);
  // A writer can replace the file while we yield. Never remember the new
  // timestamp together with old bytes, or the watcher could miss the edit.
  if (bytes.length !== stat.size ||
      ['dev', 'ino', 'size', 'mtimeMs', 'ctimeMs', 'birthtimeMs'].some(key => before[key] !== stat[key])) {
    throw projectReadConflict();
  }
  return {bytes, sha256, stat, project: archive?.project};
}

function sanitizeFolderStem(name) {
  const cleaned = String(name || 'character')
    .replace(/[\\/:*?"<>|\x00-\x1f]+/g, '_')
    .replace(/\s+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 48);
  return cleaned || 'character';
}

async function readBodyBuffer(req, maxBytes = 1536 * 1024 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) throw Error('Payload exceeds maximum allowed size.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export function createSessionManager(options = {}) {
  const configuredDir = path.resolve(
    options.directory || process.env.MORPHOGEM_PROJECTS_ROOT || path.join(root, 'Projects')
  );
  const stateFile = path.resolve(
    options.stateFile ||
      process.env.MORPHOGEM_SESSION_FILE ||
      (process.env.MORPHOGEM_USERDATA_DIR
        ? path.join(path.resolve(process.env.MORPHOGEM_USERDATA_DIR), 'session.json')
        : path.join(root, 'local', 'session.json'))
  );

  fsSync.mkdirSync(configuredDir, {recursive: true});
  // A configured library can itself be a junction. Pin its real target for
  // every transaction, but accept the original alias in a saved session.
  const projectsDir = fsSync.realpathSync.native(configuredDir);
  fsSync.mkdirSync(path.dirname(stateFile), {recursive: true});

  function folderUnavailable() {
    return Object.assign(Error('工程目录不可用，请检查连接 / Project folder unavailable. Check the drive connection.'), {
      statusCode: 503, code: 'PROJECT_FOLDER_UNAVAILABLE',
    });
  }

  function missingArchive(file) {
    if (fsSync.existsSync(file)) return false;
    // A disconnected drive is not a deleted archive. Keep the session and
    // task locks until the library is reachable again.
    try {
      fsSync.accessSync(projectsDir, fsSync.constants.R_OK);
      if (fsSync.statSync(projectsDir).isDirectory()) return true;
    } catch { /* The library itself is offline. */ }
    throw folderUnavailable();
  }

  // Session files can outlive a folder override. Accept only the same direct
  // children the recent picker enumerates, never a sibling, nested library,
  // junction, symlink or hard-linked archive.
  function projectArchive(file) {
    if (typeof file !== 'string' || !path.isAbsolute(file)) return null;
    const dir = path.dirname(path.resolve(file)), parent = path.dirname(dir);
    if (!path.basename(dir) || path.relative(file, path.join(dir, 'project.mgem')) ||
        (path.relative(projectsDir, parent) && path.relative(configuredDir, parent))) return null;
    try {
      const folder = path.join(projectsDir, path.basename(dir));
      if (!fsSync.lstatSync(folder).isDirectory() || path.relative(folder, fsSync.realpathSync.native(folder))) return null;
      const archive = path.join(folder, 'project.mgem');
      const stat = fsSync.lstatSync(archive);
      return stat.isFile() && stat.nlink === 1 ? {file: archive, stat} : null;
    } catch {
      return null;
    }
  }

  let state = {
    version: 2,
    active: null, // { id, name, path, directory, sha256, updatedAt }
    request: null, // { id, projectId, status, locale, targetNodeIds, lockedNodeIds, progress, error, createdAt, updatedAt, completedSha256 }
  };

  let lastKnownMtimeMs = 0;
  let lastKnownSize = -1;
  const sseClients = new Set();
  let watchedDir = '';
  let dirWatcher = null;
  let watchDebounceTimer = null;
  let closed = false;

  function broadcastSessionEvent(reason = 'update') {
    if (!sseClients.size) return;
    const payload = `data: ${JSON.stringify({
      ok: true,
      reason,
      active: state.active,
      request: state.request,
    })}\n\n`;
    for (const client of [...sseClients]) {
      try {
        client.write(payload);
      } catch {
        sseClients.delete(client);
      }
    }
  }

  function closeWatcher() {
    if (watchDebounceTimer) {
      clearTimeout(watchDebounceTimer);
      watchDebounceTimer = null;
    }
    if (dirWatcher) {
      try { dirWatcher.close(); } catch {}
      dirWatcher = null;
    }
    watchedDir = '';
  }

  function ensureActiveDirectoryWatcher() {
    if (closed || !state.active?.path) {
      closeWatcher();
      return;
    }
    const dir = path.dirname(state.active.path);
    if (dir === watchedDir && dirWatcher) return;
    closeWatcher();
    try {
      dirWatcher = fsSync.watch(dir, {persistent: false}, (_eventType, filename) => {
        if (filename && String(filename).includes('.tmp-')) return;
        if (watchDebounceTimer) clearTimeout(watchDebounceTimer);
        watchDebounceTimer = setTimeout(() => {
          watchDebounceTimer = null;
          void syncActiveFromDiskIfChanged({broadcast:true}).catch(()=>{});
        }, 90);
        watchDebounceTimer.unref?.();
      });
      dirWatcher.on?.('error', () => {
        closeWatcher();
      });
      watchedDir = dir;
    } catch {
      watchedDir = '';
      dirWatcher = null;
    }
  }

  async function refreshActiveDiskStat(filePath) {
    try {
      const st = await fs.stat(filePath);
      if (st.isFile()) {
        lastKnownMtimeMs = st.mtimeMs;
        lastKnownSize = st.size;
      }
    } catch {
      // ignore
    }
  }

  async function syncActiveFromDiskIfChanged({broadcast = false,recover=false,force=false} = {}) {
    const observed = state.active;
    if (!observed?.path || switchingProject || closed || options.isChangingDirectory?.()) return false;
    const recovered=recover && await recoverProjectPublication(observed.path,observed.id);
    let st;
    try {
      st = await fs.stat(observed.path);
    } catch {
      return false;
    }
    if (!st.isFile() || state.active !== observed || switchingProject) return false;
    ensureActiveDirectoryWatcher();
    if (!force && !recovered && st.mtimeMs === lastKnownMtimeMs && st.size === lastKnownSize) return false;

    let diskBytes;
    try {
      assertProjectWritable(path.dirname(observed.path));
      diskBytes = await fs.readFile(observed.path);
      assertProjectWritable(path.dirname(observed.path));
    } catch {
      return false;
    }
    let manifest;
    try {
      manifest = readProjectManifestFast(diskBytes);
    } catch {
      // Transient partial write — keep lastKnownMtimeMs unchanged so next check retries cleanly.
      return false;
    }
    const newSha = await sha256BufferAsync(diskBytes);
    if (state.active !== observed || switchingProject || closed || options.isChangingDirectory?.() || manifest.id !== observed.id) return false;
    lastKnownMtimeMs = st.mtimeMs;
    lastKnownSize = st.size;
    if (newSha === state.active.sha256) return false;

    state.active = {
      ...state.active,
      id: manifest.id || state.active.id,
      name: manifest.name || state.active.name,
      sha256: newSha,
      updatedAt: new Date().toISOString(),
    };
    await persistState();
    if (broadcast) broadcastSessionEvent('disk-changed');
    return true;
  }

  try {
    let raw;
    try { raw = fsSync.readFileSync(stateFile, 'utf8'); }
    catch (error) {
      // Before per-library files, an environment override also used session.json.
      // Only migrate a matching path and never write back to that shared file.
      if (error.code !== 'ENOENT' || !options.legacyStateFile) throw error;
      raw = fsSync.readFileSync(options.legacyStateFile, 'utf8');
    }
    const loaded = JSON.parse(raw);
    const archive = projectArchive(loaded?.active?.path);
    if (archive && loaded.active.id) {
      const {file, stat} = archive;
      state = {
        version: 2,
        active: {...loaded.active, path: file, directory: path.dirname(file)},
        request: loaded.request?.projectId === loaded.active.id ? loaded.request : null,
      };
      lastKnownMtimeMs = stat.mtimeMs;
      lastKnownSize = stat.size;
      ensureActiveDirectoryWatcher();
    }
  } catch {
    // start clean
  }

  let pendingWrites = 0;
  async function persistState() {
    pendingWrites++;
    try { await atomicWrite(stateFile, Buffer.from(JSON.stringify(state, null, 2), 'utf8')); }
    finally { pendingWrites--; }
  }

  async function resolveProjectFileForSave(project) {
    if (state.active?.id === project.id && state.active.path) {
      if (!projectArchive(state.active.path)) throw projectReadConflict();
      return state.active.path;
    }
    const shortId = String(project.id).replace(/[^a-zA-Z0-9]/g, '').slice(0, 8) || 'proj';
    const entries = await fs.readdir(projectsDir, {withFileTypes: true});
    for (const entry of entries) {
      if (!entry.isDirectory() || !entry.name.endsWith(`_${shortId}`)) continue;
      const file = path.join(projectsDir, entry.name, 'project.mgem');
      try {
        const stat = await fs.lstat(file);
        if (!stat.isFile() || stat.nlink !== 1) continue;
        if ((await readProjectManifestFromFile(file)).id === project.id) return file;
      } catch {
        // An unreadable or incomplete project must not be overwritten either.
      }
    }
    const stem = sanitizeFolderStem(project.name);
    for (let index = 0; ; index++) {
      const folder = path.join(projectsDir, `${stem}${index ? `-${index}` : ''}_${shortId}`);
      try {
        await fs.mkdir(folder);
        return path.join(folder, 'project.mgem');
      } catch (err) {
        if (err.code !== 'EEXIST') throw err;
      }
    }
  }

  // Reserve before any asynchronous I/O. agy checks the same reservation on startup.
  let switchingProject = false;
  function assertProjectStable() {
    if (switchingProject || options.isChangingDirectory?.()) throw Object.assign(Error('Project switch in progress / 正在切换工程'), {statusCode: 409});
  }

  async function withProjectSwitch(action, allowSameProjectSave = false) {
    assertProjectStable();
    if (!allowSameProjectSave && options.isAgyRunning?.()) {
      throw Object.assign(Error('Stop the running agy task before switching projects / 请先停止正在运行的 agy 任务再切换工程'), {statusCode: 409});
    }
    switchingProject = true;
    try {
      return await action();
    } finally {
      switchingProject = false;
    }
  }

  async function saveArchiveBytes(rawBuffer, {validateFull = false, clearRequest = false,baseSha} = {}) {
    const observed=state.active;
    const project = validateFull ? (await unpackProject(rawBuffer)).project : readProjectManifestFast(rawBuffer);
    assertProjectStable();
    const save = () => persistArchive(rawBuffer, project, clearRequest,observed,baseSha);
    return withProjectSwitch(save, !clearRequest && state.active?.id === project.id);
  }

  async function persistArchive(rawBuffer, project, clearRequest,observed,baseSha) {
    const destFile = await resolveProjectFileForSave(project);
    const projFolder = path.dirname(destFile);
    if (clearRequest && observed?.path && observed.path!==destFile)
      await recoverProjectPublication(observed.path,observed.id);
    const recovered=await recoverProjectPublication(destFile,project.id);
    const base=fileState(destFile);
    // Reopening the pre-crash bytes must never undo a recovered publication.
    if (recovered) {
      if (!clearRequest) throw Object.assign(Error('Project recovered'),{statusCode:409,code:'DISK_UPDATED_EXTERNALLY'});
      rawBuffer=base.bytes;
      ({project}=await unpackProject(rawBuffer));
    }
    // Only the original identity and digest are needed while the write is staged.
    delete base.bytes;
    const expected=baseSha || (!recovered && observed?.path===destFile ? observed.sha256 : null);
    const valid=()=>{
      if (observed!==state.active || (expected && expected!==base.hash))
        throw Object.assign(Error('Project changed during save'),{statusCode:409,code:'DISK_UPDATED_EXTERNALLY'});
    };
    return withProjectTransaction({projectDir:projFolder,others:observed?.directory?[observed.directory]:[]},async tx=>{
    valid();
    await fs.mkdir(path.join(projFolder, 'work'), {recursive: true});
    await fs.mkdir(path.join(projFolder, 'images'), {recursive: true});
    await fs.mkdir(path.join(projFolder, 'exports'), {recursive: true});
    let digest=base.hash;
    if (!recovered) {
      ({archiveSha256:digest}=await replaceArchive(tx,destFile,rawBuffer,base,valid));
    } else if (fileState(destFile).hash!==base.hash) throw Object.assign(Error('Project changed'),{statusCode:409});
    await refreshActiveDiskStat(destFile);
    if (clearRequest || state.request?.projectId !== project.id) state.request = null;
    state.active = {
      id: project.id,
      name: project.name,
      path: destFile,
      directory: projFolder,
      sha256: digest,
      updatedAt: new Date().toISOString(),
    };
    await persistState();
    ensureActiveDirectoryWatcher();
    return {project, active: state.active};
    });
  }

  async function listRecentProjects() {
    const items = [];
    try {
      const dirs = await fs.readdir(projectsDir, {withFileTypes: true});
      for (const ent of dirs) {
        if (!ent.isDirectory()) continue;
        const mgemPath = path.join(projectsDir, ent.name, 'project.mgem');
        try {
          const st = await fs.lstat(mgemPath);
          if (!st.isFile() || st.nlink !== 1) continue;
          const project = await readProjectManifestFromFile(mgemPath);
          const nodes = project.nodeGraph?.nodes || [];
          const meshCount = nodes.filter(
            n =>
              (n.type === 'tripo_mesh' || n.type === 'tripo_retexture' || n.type === 'blender_model') &&
              Array.isArray(n.data?.candidates) &&
              n.data.candidates.length > 0
          ).length;
          items.push({
            id: project.id,
            name: project.name,
            folderName: ent.name,
            path: mgemPath,
            sizeBytes: st.size,
            updatedAt: project.updatedAt || st.mtime.toISOString(),
            mtimeMs: st.mtimeMs,
            nodeCount: nodes.length,
            meshCount,
          });
        } catch {
          // skip invalid folder
        }
      }
    } catch {
      throw folderUnavailable();
    }
    items.sort((a, b) => b.mtimeMs - a.mtimeMs);
    return items.slice(0, 50);
  }

  async function handleSessionRequest(req, res, pathname) {
    if (pathname !== '/api/session' && !pathname.startsWith('/api/session/')) return false;

    const sendJson = (code, payload) => {
      res.writeHead(code, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(JSON.stringify(payload));
    };

    const staleRequest = id => {
      if (!id || state.request?.id === id) return false;
      sendJson(409, {error: 'This AI request is no longer active.'});
      return true;
    };

    if (!sameOrigin(req)) {
      sendJson(403, {error: 'Localhost access only'});
      return true;
    }

    try {
      // 1. Poll current session & active project status
      if (pathname === '/api/session' && req.method === 'GET') {
        if (state.active?.path && missingArchive(state.active.path)) {
          state.active = null;
          state.request = null;
          lastKnownMtimeMs = 0;
          lastKnownSize = -1;
          closeWatcher();
          await persistState();
        } else {
          await syncActiveFromDiskIfChanged({broadcast:false,recover:true});
        }
        sendJson(200, {
          ok: true,
          directory: projectsDir,
          active: state.active,
          request: state.request,
        });
        return true;
      }

      // 1b. Real-time Server-Sent Events stream for instant Agent write-back & lock refresh
      if (pathname === '/api/session/events' && req.method === 'GET') {
        await syncActiveFromDiskIfChanged({broadcast:false,recover:true});
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          'Connection': 'keep-alive',
        });
        res.write(`data: ${JSON.stringify({
          ok: true,
          reason: 'init',
          active: state.active,
          request: state.request,
        })}\n\n`);
        sseClients.add(res);
        const pingTimer = setInterval(() => {
          try {
            res.write(': ping\n\n');
          } catch {
            clearInterval(pingTimer);
            sseClients.delete(res);
          }
        }, 25000);
        pingTimer.unref?.();
        req.on('close', () => {
          clearInterval(pingTimer);
          sseClients.delete(res);
        });
        return true;
      }

      // 2. Read binary bytes of the active .mgem project
      if (pathname === '/api/session/file' && req.method === 'GET') {
        const observed = state.active;
        if (!observed?.path || missingArchive(observed.path)) {
          sendJson(404, {error: 'No active saved project'});
          return true;
        }
        const initialSha = observed.sha256;
        await recoverProjectPublication(observed.path,observed.id);
        const {bytes, sha256: fileSha, stat} = await readArchiveSnapshot(observed.path);
        // A switch or another reader may finish while hashing. Never write an
        // old digest into a different project or overwrite a newer revision.
        if (state.active?.path !== observed.path ||
            (state.active.sha256 !== initialSha && state.active.sha256 !== fileSha)) {
          throw projectReadConflict();
        }
        if (state.active.sha256 !== fileSha) {
          state.active = {...state.active, sha256: fileSha, updatedAt: new Date().toISOString()};
          lastKnownMtimeMs = stat.mtimeMs;
          lastKnownSize = stat.size;
          await persistState();
          if (state.active?.path !== observed.path || state.active.sha256 !== fileSha) throw projectReadConflict();
        }
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Content-Length': bytes.length,
          'X-Project-Sha256': fileSha,
          'Cache-Control': 'no-store',
        });
        res.end(bytes);
        return true;
      }

      // 3. Save current frontend project to disk (`Projects/<Name>_<id8>/project.mgem`)
      if (pathname === '/api/session/save' && (req.method === 'PUT' || req.method === 'POST')) {
        const raw = await readBodyBuffer(req);
        await syncActiveFromDiskIfChanged({broadcast: false});
        const baseSha = String(req.headers['x-base-sha256'] || '').trim().toLowerCase();
        if (baseSha && state.active?.sha256) {
          const incomingManifest = readProjectManifestFast(raw);
          if (state.active.id !== incomingManifest.id) {
            sendJson(409, {error: 'Project changed during save / 保存期间工程已切换'});
            return true;
          }
          if (state.active.sha256.toLowerCase() !== baseSha) {
            sendJson(409, {
              error: 'Active project on disk was updated externally by AI Agent.',
              code: 'DISK_UPDATED_EXTERNALLY',
              active: state.active,
              request: state.request,
            });
            return true;
          }
        }
        const {active} = await saveArchiveBytes(raw,{baseSha});
        sendJson(200, {ok: true, active, request: state.request});
        return true;
      }

      // 3b. Fast manifest-only update (`project.json` ~4 KB) when binary documents are unchanged — zero UI-thread zipSync!
      if (pathname === '/api/session/save-manifest' && req.method === 'PATCH') {
        const rawJson = await readBodyBuffer(req, 8 * 1024 * 1024);
        await syncActiveFromDiskIfChanged({broadcast: false});
        const snapshot = state.active;
        const incoming = JSON.parse(rawJson.toString('utf8'));
        incoming.format = 'morphogem-project';
        incoming.version = 2;
        incoming.updatedAt = new Date().toISOString();
        validateProject(incoming);
        if (!state.active?.path || state.active.id !== incoming.id || missingArchive(state.active.path)) {
          sendJson(409, {error: 'Active project mismatch; full archive save required.'});
          return true;
        }
        const baseSha = String(req.headers['x-base-sha256'] || '').trim().toLowerCase();
        if (baseSha && state.active.sha256 && state.active.sha256.toLowerCase() !== baseSha) {
          sendJson(409, {
            error: 'Active project on disk was updated externally by AI Agent.',
            code: 'DISK_UPDATED_EXTERNALLY',
            active: state.active,
            request: state.request,
          });
          return true;
        }
        const diskBytes = await fs.readFile(state.active.path);
        const entries = await unzip(diskBytes);
        const keepPaths = new Set();
        for (const doc of incoming.documents || []) {
          if (!entries[doc.path]) {
            sendJson(409, {error: `Missing binary document on disk (${doc.path}); full archive save required.`});
            return true;
          }
          keepPaths.add(doc.path);
        }
        const nextEntries = {};
        for (const [k, v] of Object.entries(entries)) {
          if (k === 'project.json') continue;
          if (!k.startsWith('documents/node-graph/') || keepPaths.has(k)) {
            nextEntries[k] = v;
          }
        }
        nextEntries['project.json'] = Buffer.from(JSON.stringify(incoming, null, 2), 'utf8');
        const packed = zipStoreBytes(nextEntries, crc32);
        const updatedArchive = Buffer.from(packed.buffer, packed.byteOffset, packed.byteLength);
        await syncActiveFromDiskIfChanged({broadcast: false});
        if (state.active !== snapshot) {
          sendJson(409, {error: 'Project changed during save / 保存期间工程已更改', code: 'DISK_UPDATED_EXTERNALLY', active: state.active, request: state.request});
          return true;
        }
        const {active} = await saveArchiveBytes(updatedArchive,{baseSha:baseSha || sha256Hex(diskBytes)});
        sendJson(200, {ok: true, active, request: state.request});
        return true;
      }

      // 4. Import / Open an external `.mgem` file and make it active
      if (pathname === '/api/session/open' && req.method === 'POST') {
        const raw = await readBodyBuffer(req);
        const {active} = await saveArchiveBytes(raw, {validateFull: true, clearRequest: true});
        broadcastSessionEvent('open');
        sendJson(200, {ok: true, active, request: null});
        return true;
      }

      // 5. List recent projects inside `<InstallDir>/Projects`
      if (pathname === '/api/session/projects' && req.method === 'GET') {
        const projects = await listRecentProjects();
        sendJson(200, {ok: true, directory: projectsDir, activeId: state.active?.id || null, projects});
        return true;
      }

      // 6. Switch active project to a chosen recent project
      if (pathname === '/api/session/open-recent' && req.method === 'POST') {
        const body = JSON.parse((await readBodyBuffer(req, 65536)).toString('utf8'));
        const archive = projectArchive(body.path);
        if (!archive) {
          sendJson(404, {error: 'Project file not found in Projects directory'});
          return true;
        }
        const targetPath = archive.file;
        await withProjectSwitch(async () => {
          if (state.active?.path && state.active.path!==targetPath)
            await recoverProjectPublication(state.active.path,state.active.id);
          const saved=await readProjectManifestFromFile(targetPath);
          await recoverProjectPublication(targetPath,saved.id);
          return withProjectTransaction({projectDir:path.dirname(targetPath),
            others:state.active?.directory?[state.active.directory]:[]},async () => {
            const {project, sha256, stat} = await readArchiveSnapshot(targetPath, {validate: true});
            lastKnownMtimeMs = stat.mtimeMs;
            lastKnownSize = stat.size;
            state.active = {
              id: project.id,
              name: project.name,
              path: targetPath,
              directory: path.dirname(targetPath),
              sha256,
              updatedAt: new Date().toISOString(),
            };
            state.request = null;
            await persistState();
            ensureActiveDirectoryWatcher();
            broadcastSessionEvent('open-recent');
          });
        });
        sendJson(200, {ok: true, active: state.active});
        return true;
      }

      // 7. Request an AI Multi-View Decomposition Session (saves latest .mgem & locks target nodes)
      if (pathname === '/api/session/request' && req.method === 'POST') {
        const raw = await readBodyBuffer(req);
        const locale = normalizeLocale(req.headers['x-locale'] || 'zh-CN');
        const targetHeader = String(req.headers['x-target-nodes'] || '').trim();
        const requestedTargets = targetHeader
          ? targetHeader.split(',').map(s => s.trim()).filter(Boolean)
          : null;

        if (options.isAgyRunning?.()) {
          sendJson(409, {error: 'An agy task is running / agy 任务正在运行'});
          return true;
        }
        const {project, active} = await saveArchiveBytes(raw);
        const {targetNodeIds, lockedNodeIds} = computeLockedNodesForViews(project.nodeGraph, requestedTargets);
        const reqId = crypto.randomUUID();
        const origin = `http://${req.headers.host || '127.0.0.1:8766'}`;

        const reqObj = {
          id: reqId,
          projectId: project.id,
          status: 'pending', // 'pending' | 'running' | 'completed' | 'failed'
          locale,
          targetNodeIds,
          lockedNodeIds,
          progress: '',
          error: '',
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          completedSha256: null,
        };
        state.request = reqObj;
        await persistState();
        broadcastSessionEvent('request');

        const prompt = buildNodeGraphViewsPrompt(reqObj, root, origin, project, targetNodeIds, locale);
        sendJson(200, {
          ok: true,
          active,
          request: reqObj,
          prompt,
        });
        return true;
      }

      // 8. CLI Agent begins execution (`mgem-session.mjs begin`)
      if (pathname === '/api/session/begin' && req.method === 'POST') {
        const body = JSON.parse((await readBodyBuffer(req, 65536)).toString('utf8'));
        const reqId = String(body.id || '').trim();
        if (staleRequest(reqId)) return true;
        if (!state.active?.path || !fsSync.existsSync(state.active.path)) {
          sendJson(400, {error: 'No active saved MorphoGem project on disk.'});
          return true;
        }
        if (state.request && (!reqId || state.request.id === reqId)) {
          state.request.status = 'running';
          state.request.progress = state.request.locale === 'en'
            ? 'AI session connected — exporting reference inputs...'
            : 'AI 会话已连接，正在读取参考立绘与节点契约…';
          state.request.updatedAt = new Date().toISOString();
          await persistState();
          broadcastSessionEvent('begin');
        }
        sendJson(200, {
          ok: true,
          saved: true,
          requestId: state.request?.id || reqId || null,
          projectId: state.active.id,
          projectName: state.active.name,
          path: state.active.path,
          directory: state.active.directory,
          targetNodeIds: state.request?.targetNodeIds || [],
          lockedNodeIds: state.request?.lockedNodeIds || [],
        });
        return true;
      }

      // 9. CLI Agent progress report (`mgem-session.mjs progress`)
      if (pathname === '/api/session/progress' && req.method === 'POST') {
        const body = JSON.parse((await readBodyBuffer(req, 65536)).toString('utf8'));
        const reqId = String(body.id || '').trim();
        if (staleRequest(reqId)) return true;
        await syncActiveFromDiskIfChanged({broadcast: false});
        if (state.request) {
          state.request.status = 'running';
          state.request.progress = String(body.message || '').trim().slice(0, 240);
          state.request.updatedAt = new Date().toISOString();
          await persistState();
          broadcastSessionEvent('progress');
        }
        sendJson(200, {ok: true, request: state.request});
        return true;
      }

      // 10. CLI Agent completes execution (`mgem-session.mjs complete`)
      if (pathname === '/api/session/complete' && req.method === 'POST') {
        const body = JSON.parse((await readBodyBuffer(req, 65536)).toString('utf8'));
        const reqId = String(body.id || '').trim();
        if (staleRequest(reqId)) return true;
        if (!state.active?.path || !fsSync.existsSync(state.active.path)) {
          sendJson(400, {error: 'Active project file missing on completion'});
          return true;
        }
        const diskBytes = await fs.readFile(state.active.path);
        const {project} = await unpackProject(diskBytes);
        if (staleRequest(reqId)) return true;
        const newSha = sha256Hex(diskBytes);
        await refreshActiveDiskStat(state.active.path);
        state.active.sha256 = newSha;
        state.active.name = project.name;
        state.active.updatedAt = new Date().toISOString();

        if (state.request && (!reqId || state.request.id === reqId)) {
          state.request.status = 'completed';
          state.request.completedSha256 = newSha;
          state.request.progress = '';
          state.request.updatedAt = new Date().toISOString();
        }
        await persistState();
        broadcastSessionEvent('complete');
        sendJson(200, {ok: true, completed: true, path: state.active.path, sha256: newSha});
        return true;
      }

      // 11. CLI Agent fails execution (`mgem-session.mjs fail`)
      if (pathname === '/api/session/fail' && req.method === 'POST') {
        const body = JSON.parse((await readBodyBuffer(req, 65536)).toString('utf8'));
        const reqId = String(body.id || '').trim();
        const reason = String(body.reason || body.message || 'Unknown error').trim().slice(0, 300);
        if (staleRequest(reqId)) return true;
        if (state.request) {
          state.request = null;
          await persistState();
          broadcastSessionEvent('fail');
        }
        sendJson(200, {ok: true, unlocked: !state.request, reason});
        return true;
      }

      // 12. Frontend acknowledges merge or user cancels lock (`cancel` / `ack`)
      if ((pathname === '/api/session/cancel' || pathname === '/api/session/ack') && req.method === 'POST') {
        state.request = null;
        await persistState();
        broadcastSessionEvent('ack');
        sendJson(200, {ok: true, request: null});
        return true;
      }

      // 13. Granular per-node unlock (`unlock-nodes`): unlocks specific stuck node(s) without losing other active targets
      if (pathname === '/api/session/unlock-nodes' && req.method === 'POST') {
        const rawBody = await readBodyBuffer(req, 65536);
        const body = rawBody.length ? JSON.parse(rawBody.toString('utf8')) : {};
        const unlockIds = Array.isArray(body.nodeIds)
          ? body.nodeIds.map(s => String(s || '').trim()).filter(Boolean)
          : [];
        if (!state.request || !unlockIds.length) {
          state.request = null;
          await persistState();
          broadcastSessionEvent('unlock');
          sendJson(200, {ok: true, request: null});
          return true;
        }

        const unlockSet = new Set(unlockIds);
        const prevTargets = Array.isArray(state.request.targetNodeIds) ? state.request.targetNodeIds : [];
        const nextTargets = prevTargets.filter(id => !unlockSet.has(id));

        let nextLocked = (Array.isArray(state.request.lockedNodeIds) ? state.request.lockedNodeIds : [])
          .filter(id => !unlockSet.has(id));

        if (nextTargets.length > 0 && state.active?.path && fsSync.existsSync(state.active.path)) {
          try {
            const project = await readProjectManifestFromFile(state.active.path);
            const recomputed = computeLockedNodesForViews(project.nodeGraph, nextTargets);
            nextLocked = recomputed.lockedNodeIds.filter(id => !unlockSet.has(id));
          } catch {
            // keep filtered nextLocked fallback
          }
        }

        if (nextTargets.length === 0 || nextLocked.length === 0) {
          state.request = null;
        } else {
          state.request = {
            ...state.request,
            targetNodeIds: nextTargets,
            lockedNodeIds: nextLocked,
            updatedAt: new Date().toISOString(),
          };
        }
        await persistState();
        broadcastSessionEvent('unlock');
        sendJson(200, {ok: true, request: state.request});
        return true;
      }

      sendJson(404, {error: 'Unknown session endpoint'});
      return true;
    } catch (err) {
      sendJson(err?.statusCode || 400, {error: err?.message || String(err),
        ...(['DISK_UPDATED_EXTERNALLY', 'PROJECT_FOLDER_UNAVAILABLE'].includes(err?.code) && {code: err.code})});
      return true;
    }
  }

  async function beginInternalStageRun({stage = 'split', targetNodeIds = [], lockedNodeIds = [], locale = 'zh-CN', progress = ''} = {}) {
    assertProjectStable();
    if (!state.active?.path || !fsSync.existsSync(state.active.path)) {
      throw Error('No active saved MorphoGem project on disk.');
    }
    const reqObj = {
      id: crypto.randomUUID(),
      projectId: state.active.id,
      stage,
      status: 'running',
      locale: normalizeLocale(locale),
      targetNodeIds: Array.isArray(targetNodeIds) ? targetNodeIds : [],
      lockedNodeIds: Array.isArray(lockedNodeIds) ? lockedNodeIds : [],
      progress: String(progress || '').trim().slice(0, 240),
      error: '',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      completedSha256: null,
    };
    state.request = reqObj;
    await persistState();
    broadcastSessionEvent('begin');
    return reqObj;
  }

  function updateInternalProgress(message = '') {
    if (!state.request) return;
    state.request.status = 'running';
    state.request.progress = String(message || '').trim().slice(0, 240);
    state.request.updatedAt = new Date().toISOString();
    void persistState().catch(() => {});
    broadcastSessionEvent('progress');
  }

  async function finishInternalStageRun({ok = true, error = ''} = {}) {
    if (!ok) {
      if (state.request) {
        state.request = null;
        await persistState();
        broadcastSessionEvent('fail');
      }
      return {ok: false, error};
    }
    if (state.active?.path && fsSync.existsSync(state.active.path)) {
      try {
        const diskBytes = await fs.readFile(state.active.path);
        const manifest = readProjectManifestFast(diskBytes);
        const newSha = await sha256BufferAsync(diskBytes);
        await refreshActiveDiskStat(state.active.path);
        state.active.sha256 = newSha;
        state.active.name = manifest.name || state.active.name;
        state.active.updatedAt = new Date().toISOString();
        if (state.request) {
          state.request.status = 'completed';
          state.request.completedSha256 = newSha;
          state.request.progress = '';
          state.request.updatedAt = new Date().toISOString();
        }
        await persistState();
        broadcastSessionEvent('complete');
        return {ok: true, sha256: newSha};
      } catch {
        // fall through to unlock cleanly
      }
    }
    state.request = null;
    await persistState();
    broadcastSessionEvent('complete');
    return {ok: true};
  }

  function close() {
    closed = true;
    closeWatcher();
    for (const client of [...sseClients]) {
      try { client.end(); } catch {}
    }
    sseClients.clear();
  }

  return {
    projectsDir,
    stateFile,
    getState: () => state,
    hasActiveTasks: () => Boolean(switchingProject || pendingWrites || ['pending', 'running'].includes(state.request?.status)),
    assertProjectStable,
    saveArchiveBytes,
    syncActiveFromDiskIfChanged,
    beginInternalStageRun,
    updateInternalProgress,
    finishInternalStageRun,
    broadcastSessionEvent,
    handleSessionRequest,
    close,
  };
}
