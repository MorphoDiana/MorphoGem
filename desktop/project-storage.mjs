import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

function key(dir) {
  const absolute = path.resolve(dir);
  return process.platform === 'win32' ? absolute.toLowerCase() : absolute;
}

function directoryId(dir) {
  return createHash('sha256').update(key(dir)).digest('hex').slice(0, 24);
}

// Keep the original session intact when switching libraries, including on rollback.
export function projectSessionFile(localDir, projectsDir, defaultDir) {
  const suffix = key(projectsDir) === key(defaultDir) ? '' : '-' + directoryId(projectsDir);
  return path.join(localDir, `session${suffix}.json`);
}

function isAbsoluteFolder(dir) {
  return typeof dir === 'string' && path.isAbsolute(dir) && !dir.includes('\0');
}

function checkLocation(resolved, stat, reservedPaths) {
  if (!stat.isDirectory() || !path.relative(path.parse(resolved).root, resolved)) {
    throw Error('请选择子文件夹 / Choose a subfolder');
  }
  for (const target of reservedPaths) {
    const rel = path.relative(target, resolved);
    if (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel)) {
      throw Error('该目录由程序管理 / Reserved application folder: ' + target);
    }
  }
}

function realpathIfPresent(dir) {
  return fs.existsSync(dir) ? fs.realpathSync.native(dir) : path.resolve(dir);
}

function inspectDirectory(dir, reservedPaths) {
  if (!isAbsoluteFolder(dir)) throw Error('请选择绝对路径 / Expected an absolute folder path');
  const resolved = fs.realpathSync.native(dir);
  checkLocation(resolved, fs.statSync(resolved), reservedPaths);
  fs.accessSync(resolved, fs.constants.R_OK | fs.constants.W_OK);
  return resolved;
}

function probeWrite(resolved) {
  const probe = fs.mkdtempSync(path.join(resolved, '.mg-write-'));
  fs.rmdirSync(probe);
}

export function checkProjectDirectory(dir, protectedDirs = []) {
  const resolved = inspectDirectory(dir, protectedDirs.map(realpathIfPresent));
  probeWrite(resolved);
  return resolved;
}

// Picker and switch operations run after the UI has loaded. Keep removable
// drive I/O off the Electron main thread and recheck before each switch.
async function verifyDirectory(dir, protectedDirs, expected) {
  if (!isAbsoluteFolder(dir)) throw Error('请选择绝对路径 / Expected an absolute folder path');
  const io = fs.promises;
  const resolved = await io.realpath(dir);
  if (expected && key(expected) !== key(resolved)) {
    throw Error('目录指向已改变，请重新添加 / Folder target changed. Add it again.');
  }
  const reserved = await Promise.all(protectedDirs.map(async blocked => {
    try { return await io.realpath(blocked); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      return path.resolve(blocked);
    }
  }));
  checkLocation(resolved, await io.stat(resolved), reserved);
  await io.access(resolved, fs.constants.R_OK | fs.constants.W_OK);
  const probe = await io.mkdtemp(path.join(resolved, '.mg-write-'));
  await io.rmdir(probe);
  return resolved;
}

// Only the native picker supplies paths. The renderer can subsequently select
// or forget an existing ID. Return a new snapshot so the caller can commit the
// preferences and session switch together, or keep the old snapshot on error.
export function createProjectLibraries({defaultDir, settings = {}, protectedDirs = [], override}) {
  const readOnly = Boolean(override);
  const original = path.resolve(override || defaultDir);
  const originalTarget = realpathIfPresent(original);
  const asLibrary = resolved => key(resolved) === key(originalTarget) ? original : resolved;
  const item = (dir, unavailable = false) => ({
    id: directoryId(dir), path: dir, isDefault: key(dir) === key(original), unavailable,
  });
  const entries = new Map([[key(original), item(original)]]);
  const saved = readOnly ? {} : settings;
  const preferred = isAbsoluteFolder(saved.projectsDir) ? key(saved.projectsDir) : '';
  const folders = [...(Array.isArray(saved.projectsDirs) ? saved.projectsDirs : []), saved.projectsDir];
  const unique = new Map(folders.filter(isAbsoluteFolder).map(dir => [key(dir), path.resolve(dir)]));
  const reserved = protectedDirs.map(realpathIfPresent);
  let selection = '', warning = '';
  // Canonicalize legacy and saved paths once. Only the requested library gets
  // a write probe. Reading the list later is entirely in memory.
  for (const [identity, dir] of unique) {
    if (identity === key(original)) continue;
    const requested = identity === preferred;
    let resolved = dir, unavailable = false;
    try {
      resolved = asLibrary(inspectDirectory(dir, reserved));
      if (resolved === original) continue;
      if (requested) probeWrite(resolved);
    } catch (error) {
      unavailable = true;
      if (requested) warning = `${resolved}\n${error.message}`;
    }
    if (requested) selection = resolved;
    if (requested || !entries.has(key(resolved))) entries.set(key(resolved), item(resolved, unavailable));
  }
  if (!selection || warning) fs.mkdirSync(original, {recursive: true});

  function snapshot(items, selected, error) {
    // A temporary fallback must not overwrite the offline library preference
    // when the user adds or forgets some other folder.
    const directory = error || !selected ? original : selected;
    function writable() {
      if (readOnly) throw Error('工程目录由环境变量指定 / MORPHOGEM_PROJECTS_ROOT overrides this setting');
    }
    function lookup(id) {
      writable();
      const entry = items.find(row => row.id === id);
      if (!entry) throw Error('未知工程目录 / Unknown project folder');
      return entry;
    }
    return {
      directory, error,
      state: {activeId: directoryId(directory), readOnly, temporaryDefault: Boolean(error), items: items.map(row => ({...row}))},
      settings: readOnly ? {} : {projectsDir: selected, projectsDirs: items.filter(row => !row.isDefault).map(row => row.path)},
      async add(dir) {
        writable();
        const resolved = asLibrary(await verifyDirectory(dir, protectedDirs));
        const entry = item(resolved);
        const existing = items.some(row => row.id === entry.id);
        const next = existing ? items.map(row => row.id === entry.id ? entry : row) : [...items, entry];
        return snapshot(next, selected, error);
      },
      async select(id) {
        const entry = lookup(id);
        if (entry.isDefault) await fs.promises.mkdir(original, {recursive: true});
        await verifyDirectory(entry.path, protectedDirs, entry.isDefault ? originalTarget : entry.path);
        return snapshot(items.map(row => row === entry ? item(entry.path) : row), entry.isDefault ? '' : entry.path, '');
      },
      remove(id) {
        const entry = lookup(id);
        if (entry.isDefault || entry.id === directoryId(directory)) {
          throw Error('不能移除默认或当前工程目录 / Cannot remove the default or active project folder');
        }
        const next = items.filter(row => row !== entry);
        return key(entry.path) === key(selected || original) ? snapshot(next, '', '') : snapshot(next, selected, error);
      },
    };
  }
  return snapshot([...entries.values()], selection, warning);
}
