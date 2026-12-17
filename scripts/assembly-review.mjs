#!/usr/bin/env node
// Read-only final comparison. stdout is a single JSON result; Blender logs go to the run directory.
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {findBlender, findVisionPython} from '../server-blender.mjs';

const args = process.argv.slice(2);
const env = {...process.env, PYTHONUTF8: '1'};
const help = args.includes('--help') || args.includes('-h');
if (!help && !args.some(arg => /^--(candidate|blender)(=|$)/.test(arg))) {
  env.BLENDER ||= await findBlender() || 'blender';
}
const python = env.MORPHOGEM_PYTHON || (help ? null : await findVisionPython()) || (process.platform === 'win32' ? 'python' : 'python3');
const child = spawn(python, ['-B', fileURLToPath(new URL('assembly_review.py', import.meta.url)), ...args],
  {env, stdio: 'inherit', windowsHide: true});
child.on('error', err => {
  console.error(`Set MORPHOGEM_PYTHON to Python with numpy, Pillow and opencv-python: ${err.message}`);
  process.exitCode = 1;
});
child.on('exit', code => { process.exitCode = code ?? 1; });
