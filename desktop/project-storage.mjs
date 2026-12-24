import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

function key(dir) {
  const absolute = path.resolve(dir);
  return process.platform === 'win32' ? absolute.toLowerCase() : absolute;
}

// Keep the original session intact when switching libraries, including on rollback.
export function projectSessionFile(localDir, projectsDir, defaultDir) {
  const suffix = key(projectsDir) === key(defaultDir) ? '' :
    '-' + createHash('sha256').update(key(projectsDir)).digest('hex').slice(0, 24);
  return path.join(localDir, `session${suffix}.json`);
}

export function checkProjectDirectory(dir, protectedDirs) {
  if (typeof dir !== 'string' || !path.isAbsolute(dir)) throw Error('Expected an absolute folder path');
  const resolved = fs.realpathSync.native(dir);
  if (!fs.statSync(resolved).isDirectory() || !path.relative(path.parse(resolved).root, resolved)) {
    throw Error('请选择子文件夹 / Choose a subfolder');
  }
  for (const blocked of protectedDirs) {
    const target = fs.existsSync(blocked) ? fs.realpathSync.native(blocked) : path.resolve(blocked);
    const rel = path.relative(target, resolved);
    if (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel)) {
      throw Error('该目录由程序管理 / Reserved application folder: ' + target);
    }
  }
  fs.accessSync(resolved, fs.constants.R_OK | fs.constants.W_OK);
  const probe = fs.mkdtempSync(path.join(resolved, '.mg-write-'));
  fs.rmdirSync(probe);
  return resolved;
}
