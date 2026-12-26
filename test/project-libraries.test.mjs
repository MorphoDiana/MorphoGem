import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {createProjectLibraries, projectSessionFile} from '../desktop/project-storage.mjs';

function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'mg-libraries-')));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  function folder(...parts) {
    const dir = path.join(root, ...parts);
    fs.mkdirSync(dir, {recursive: true});
    return fs.realpathSync.native(dir);
  }
  const local = folder('local'), defaultDir = folder('Projects');
  const a = folder('甲', '工程 库'), b = folder('乙', '工程 库');
  const restore = (settings, override) => createProjectLibraries({defaultDir, settings, override, protectedDirs: [local]});
  return {root, folder, local, defaultDir, a, b, restore};
}

test('legacy preference migrates, same-named libraries preserve distinct sessions after restart', async t => {
  const {local, defaultDir, a, b, restore} = fixture(t);
  const start = restore({projectsDir: a});
  assert.equal(start.directory, a);
  assert.deepEqual(start.settings.projectsDirs, [a]);
  const added = await start.add(b);
  assert.deepEqual(start.settings.projectsDirs, [a], 'an uncommitted addition cannot change caller state');
  assert.equal(added.directory, a);
  const [original, first, second] = added.state.items;
  assert.equal(original.isDefault, true);
  assert.notEqual(first.id, second.id);
  assert.equal(added.state.activeId, first.id);
  const session = dir => projectSessionFile(local, dir, defaultDir);
  assert.equal(session(defaultDir), path.join(local, 'session.json'));
  assert.equal(new Set([defaultDir, a, b].map(session)).size, 3);
  for (const dir of [defaultDir, a, b]) fs.writeFileSync(session(dir), dir);
  let current = added;
  for (const target of [second, original, first]) {
    const next = await current.select(target.id);
    current = restore(JSON.parse(JSON.stringify(next.settings)));
    assert.equal(current.directory, target.path);
    assert.equal(current.state.activeId, target.id);
    assert.equal(fs.readFileSync(session(current.directory), 'utf8'), target.path);
    assert.deepEqual(current.settings.projectsDirs, [a, b]);
  }
});

test('paths are canonicalized and duplicate additions do not reorder libraries or probe on list reads', async t => {
  const {root, defaultDir, a, b, restore} = fixture(t);
  const alias = path.join(root, 'alias');
  fs.symlinkSync(a, alias, 'junction');
  const variant = process.platform === 'win32' ? a.toUpperCase() : a;
  const start = restore({projectsDir: alias, projectsDirs: [a, a + path.sep, variant, alias, b, defaultDir, null, 'relative']});
  assert.deepEqual(start.settings, {projectsDir: a, projectsDirs: [a, b]});
  let current = start;
  for (const dir of [alias, variant, defaultDir]) current = await current.add(dir);
  assert.deepEqual(current.state, start.state);
  assert.deepEqual(fs.readdirSync(a), []);
  const probes = t.mock.method(fs, 'mkdtempSync');
  const inspections = t.mock.method(fs.realpathSync, 'native');
  for (let i = 0; i < 10; i++) assert.equal(current.state.items.length, 3);
  assert.equal(probes.mock.callCount(), 0);
  assert.equal(inspections.mock.callCount(), 0);
});

test('only registered IDs may switch, managed folders are rejected and forgetting preserves all project files', async t => {
  const {root, folder, local, a, b, restore} = fixture(t);
  const alias = path.join(root, 'managed-alias');
  fs.symlinkSync(local, alias, 'junction');
  const start = restore({projectsDir: a, projectsDirs: [a, b]});
  const [original, first, second] = start.state.items;
  await assert.rejects(start.select(b), /Unknown/);
  assert.throws(() => start.remove('unknown'), /Unknown/);
  assert.throws(() => start.remove(first.id), /active/);
  assert.throws(() => start.remove(original.id), /default/);
  await assert.rejects(start.add(alias), /Reserved/);
  await assert.rejects(start.add(folder('local', 'cache')), /Reserved/);
  await assert.rejects(start.add(path.parse(root).root), /subfolder/);
  await assert.rejects(start.add('relative'), /absolute/);
  const project = path.join(b, 'project.mgem');
  const checkpoint = path.join(folder('乙', '工程 库', 'work'), 'checkpoint');
  fs.writeFileSync(project, 'original');
  fs.writeFileSync(checkpoint, 'checkpoint');
  const next = start.remove(second.id);
  assert.deepEqual(next.settings.projectsDirs, [a]);
  await assert.rejects(next.select(second.id), /Unknown/);
  assert.equal(fs.readFileSync(project, 'utf8'), 'original');
  assert.equal(fs.readFileSync(checkpoint, 'utf8'), 'checkpoint');
});

test('temporarily missing preferred folder survives unrelated edits and is only forgotten explicitly', async t => {
  const {root, defaultDir, a, b, restore} = fixture(t);
  const missing = path.join(root, 'removable');
  const fallback = restore({projectsDir: missing, projectsDirs: [a, missing]});
  const [original, first, unavailable] = fallback.state.items;
  assert.equal(fallback.directory, defaultDir);
  assert.equal(fallback.state.activeId, original.id);
  assert.equal(fallback.state.temporaryDefault, true);
  assert.equal((await fallback.select(original.id)).state.temporaryDefault, false);
  assert.ok(fallback.error.includes(missing));
  assert.equal(unavailable.unavailable, true);
  await assert.rejects(fallback.select(unavailable.id), /ENOENT/);
  assert.equal(fs.existsSync(missing), false);
  const edited = await fallback.remove(first.id).add(b);
  assert.deepEqual(edited.settings, {projectsDir: missing, projectsDirs: [missing, b]});
  assert.equal(restore(edited.settings).directory, defaultDir);
  assert.equal((await fallback.select(original.id)).settings.projectsDir, '');
  assert.deepEqual(fallback.remove(unavailable.id).settings, {projectsDir: '', projectsDirs: [a]});
  fs.mkdirSync(missing);
  assert.equal(restore(edited.settings).directory, missing);
  const retried = await fallback.select(unavailable.id);
  assert.equal(retried.directory, missing);
  assert.equal(retried.error, '');
  assert.equal(retried.state.items[2].unavailable, false);
});

test('a registered folder replaced by a junction is not silently redirected during selection', async t => {
  const {a, b, restore} = fixture(t);
  const start = restore({projectsDirs: [b]});
  const id = start.state.items[1].id;
  fs.rmdirSync(b);
  fs.symlinkSync(a, b, 'junction');
  await assert.rejects(start.select(id), /target changed/);
  assert.deepEqual(fs.readdirSync(a), []);
  const readded = await start.remove(id).add(b);
  assert.deepEqual(readded.settings.projectsDirs, [a]);
});

test('failed write probe temporarily falls back, failed switch leaves selection and project contents intact', async t => {
  const {defaultDir, a, b, restore} = fixture(t);
  const fail = () => { throw Object.assign(Error('EACCES'), {code: 'EACCES'}); };
  const denied = t.mock.method(fs, 'mkdtempSync', fail);
  const fallback = restore({projectsDir: a, projectsDirs: [a, a + path.sep, b]});
  assert.equal(denied.mock.callCount(), 1, 'only the preferred folder needs a write probe');
  assert.equal(fallback.directory, defaultDir);
  assert.match(fallback.error, /EACCES/);
  assert.equal(fallback.state.items[1].unavailable, true);
  assert.equal(fallback.settings.projectsDir, a);
  denied.mock.restore();
  const asyncDenied = t.mock.method(fs.promises, 'mkdtemp', fail);
  await assert.rejects(fallback.select(fallback.state.items[1].id), /EACCES/);
  await assert.rejects(fallback.add(b), /EACCES/);
  assert.equal(fallback.directory, defaultDir);
  asyncDenied.mock.restore();
  assert.equal(restore(fallback.settings).directory, a);
  assert.deepEqual(fs.readdirSync(a), []);
});

test('environment override exposes one read-only folder and ignores saved preferences', async t => {
  const {root, a, b, restore} = fixture(t);
  const settings = {projectsDir: a, projectsDirs: [a, b]};
  const forced = path.join(root, 'forced');
  const current = restore(settings, forced);
  assert.equal(current.directory, forced);
  assert.equal(current.state.readOnly, true);
  assert.equal(current.state.items.length, 1);
  assert.deepEqual(current.settings, {});
  assert.equal(fs.statSync(forced).isDirectory(), true);
  await assert.rejects(current.add(b), /MORPHOGEM_PROJECTS_ROOT/);
  await assert.rejects(current.select(current.state.activeId), /MORPHOGEM_PROJECTS_ROOT/);
  assert.throws(() => current.remove(current.state.activeId), /MORPHOGEM_PROJECTS_ROOT/);
  assert.deepEqual(restore(settings).settings, settings);
});
