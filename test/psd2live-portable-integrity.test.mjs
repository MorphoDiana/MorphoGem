// MorphoGem PSD2Live portable asset selection & bundled plugin integrity unit tests (zero network)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import {Readable} from 'node:stream';
import {createHash} from 'node:crypto';

import {
  encodeVtsSummary,
  handleNodeGraphRequest,
  streamPsd2LiveAsset,
  listZipEntryNamesFromFile,
  getExpectedPsd2LiveAssetSuffix,
  getExpectedPsd2LiveSizeHintMB,
  verifyPsd2LiveInstallIntegrity,
  probeLocalPsd2LiveStatus,
} from '../server/server-node-graph.mjs';

function buildMinimalZip(entries) {
  const localParts = [];
  const cdParts = [];
  let offset = 0;

  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, 'utf8');
    const rawData = Buffer.isBuffer(e.data) ? e.data : Buffer.from(e.data || '', 'utf8');
    const compData = zlib.deflateRawSync(rawData);
    const crc = zlib.crc32(rawData) >>> 0;

    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(0, 6);
    lh.writeUInt16LE(8, 8);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(compData.length, 18);
    lh.writeUInt32LE(rawData.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    lh.writeUInt16LE(0, 28);
    localParts.push(lh, nameBuf, compData);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE((3 << 8) | 20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0, 8);
    cd.writeUInt16LE(8, 10);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(compData.length, 20);
    cd.writeUInt32LE(rawData.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt16LE(0, 30);
    cd.writeUInt16LE(0, 32);
    cd.writeUInt32LE((0o100644 << 16) >>> 0, 38);
    cd.writeUInt32LE(offset, 42);
    cdParts.push(cd, nameBuf);

    offset += lh.length + nameBuf.length + compData.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

const SAMPLE_V315_ASSETS = [
  'PSD2Live-3.15.0-headless.jar',
  'PSD2Live-3.15.0-linux-arm64-headless.tar.gz',
  'PSD2Live-3.15.0-linux-arm64.deb',
  'PSD2Live-3.15.0-linux-arm64.tar.gz',
  'PSD2Live-3.15.0-linux-x64-headless.tar.gz',
  'PSD2Live-3.15.0-linux-x64.deb',
  'PSD2Live-3.15.0-linux-x64.tar.gz',
  'PSD2Live-3.15.0-macos-arm64-headless.tar.gz',
  'PSD2Live-3.15.0-macos-arm64.dmg',
  'PSD2Live-3.15.0-macos-x86_64-headless.tar.gz',
  'PSD2Live-3.15.0-macos-x86_64.dmg',
  'PSD2Live-3.15.0-windows-arm64-headless.zip',
  'PSD2Live-3.15.0-windows-arm64-portable.zip',
  'PSD2Live-3.15.0-windows-x64-headless.zip',
  'PSD2Live-3.15.0-windows-x64-portable-ffmpeg.zip',
  'PSD2Live-3.15.0-windows-x64-portable.zip',
  'SHA256SUMS.txt',
];

test('portable asset selection matches exact non-ffmpeg portable archives on Win/Linux and headless on macOS', () => {
  const cases = [
    ['win32', 'x64', 'windows-x64-portable.zip', 'PSD2Live-3.15.0-windows-x64-portable.zip'],
    ['win32', 'arm64', 'windows-arm64-portable.zip', 'PSD2Live-3.15.0-windows-arm64-portable.zip'],
    ['linux', 'x64', '-linux-x64.tar.gz', 'PSD2Live-3.15.0-linux-x64.tar.gz'],
    ['linux', 'arm64', '-linux-arm64.tar.gz', 'PSD2Live-3.15.0-linux-arm64.tar.gz'],
    ['darwin', 'arm64', 'macos-arm64-headless.tar.gz', 'PSD2Live-3.15.0-macos-arm64-headless.tar.gz'],
    ['darwin', 'x64', 'macos-x86_64-headless.tar.gz', 'PSD2Live-3.15.0-macos-x86_64-headless.tar.gz'],
  ];

  for (const [plat, arch, expectedSuffix, expectedAsset] of cases) {
    const suffix = getExpectedPsd2LiveAssetSuffix(plat, arch);
    assert.equal(suffix, expectedSuffix);
    const matches = SAMPLE_V315_ASSETS.filter(name => name.toLowerCase().endsWith(suffix.toLowerCase()));
    assert.deepEqual(matches, [expectedAsset], `unexpected matches for ${plat}/${arch}: ${matches}`);
  }

  assert.equal(getExpectedPsd2LiveSizeHintMB('win32'), 115);
  assert.equal(getExpectedPsd2LiveSizeHintMB('linux'), 121);
  assert.equal(getExpectedPsd2LiveSizeHintMB('darwin'), 75);
});

test('verifyPsd2LiveInstallIntegrity rejects broken headless JAR missing algorithm-plugins/*/runtime.jar', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'mgem-p2l-integrity-'));
  try {
    const appDir = path.join(tmp, 'PSD2Live-headless', 'app');
    await fs.mkdir(appDir, {recursive: true});
    const brokenJar = buildMinimalZip([
      {name: 'META-INF/MANIFEST.MF', data: 'Manifest-Version: 1.0\n'},
      {name: 'algorithm-plugins/body-arms/plugin.json', data: '{"id":"body-arms","files":{"runtime.jar":"abc"}}'},
      {name: 'algorithm-plugins/head-face/plugin.json', data: '{"id":"head-face","files":{"runtime.jar":"def"}}'},
    ]);
    await fs.writeFile(path.join(appDir, 'psd2live-headless.jar'), brokenJar);

    const res = await verifyPsd2LiveInstallIntegrity(tmp);
    assert.equal(res.ok, false);
    assert.equal(res.missingBundledRuntimeJars, true);
    assert.equal(res.pluginManifestCount, 2);
    assert.equal(res.runtimeJarCount, 0);
    assert.match(res.reason || '', /runtime\.jar/);
  } finally {
    await fs.rm(tmp, {recursive: true, force: true}).catch(() => {});
  }
});

test('verifyPsd2LiveInstallIntegrity accepts healthy single-JAR, multi-JAR, and disk-unpacked portable layouts', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'mgem-p2l-ok-'));
  try {
    // 1) Multi-JAR portable layout (plugin.json in core jar, runtime.jar in sibling jar)
    const multiDir = path.join(tmp, 'multi');
    await fs.mkdir(path.join(multiDir, 'PSD2Live', 'app'), {recursive: true});
    await fs.writeFile(
      path.join(multiDir, 'PSD2Live', 'app', 'core.jar'),
      buildMinimalZip([
        {name: 'algorithm-plugins/body-arms/plugin.json', data: '{"id":"body-arms"}'},
      ])
    );
    await fs.writeFile(
      path.join(multiDir, 'PSD2Live', 'app', 'plugins.jar'),
      buildMinimalZip([
        {name: 'algorithm-plugins/body-arms/runtime.jar', data: 'PK-mock-nested-jar'},
      ])
    );
    const multiRes = await verifyPsd2LiveInstallIntegrity(multiDir);
    assert.equal(multiRes.ok, true);
    assert.equal(multiRes.pluginManifestCount, 1);
    assert.equal(multiRes.runtimeJarCount, 1);

    // 2) Disk-unpacked runtime.jar alongside JAR manifest
    const diskDir = path.join(tmp, 'disk');
    await fs.mkdir(path.join(diskDir, 'app'), {recursive: true});
    await fs.mkdir(path.join(diskDir, 'algorithm-plugins', 'body-arms'), {recursive: true});
    await fs.writeFile(
      path.join(diskDir, 'app', 'main.jar'),
      buildMinimalZip([{name: 'algorithm-plugins/body-arms/plugin.json', data: '{"id":"body-arms"}'}])
    );
    await fs.writeFile(path.join(diskDir, 'algorithm-plugins', 'body-arms', 'runtime.jar'), buildMinimalZip([{name: 'Worker.class'}]));
    const diskRes = await verifyPsd2LiveInstallIntegrity(diskDir);
    assert.equal(diskRes.ok, true);
    assert.equal(diskRes.runtimeJarCount, 1);

    // 3) Modular jpackage portable layout (app/algorithm-worker-*.jar + psd2live-*.jar with plugin.json, no nested runtime.jar)
    const jpkgDir = path.join(tmp, 'jpackage-portable');
    await fs.mkdir(path.join(jpkgDir, 'app'), {recursive: true});
    await fs.writeFile(path.join(jpkgDir, 'PSD2Live.exe'), 'MZ-mock');
    await fs.writeFile(
      path.join(jpkgDir, 'app', 'psd2live-3.15.0-deadbeef.jar'),
      buildMinimalZip([{name: 'algorithm-plugins/body-arms/plugin.json', data: '{"id":"body-arms"}'}])
    );
    await fs.writeFile(
      path.join(jpkgDir, 'app', 'algorithm-worker-1.2.0-cafebabe.jar'),
      buildMinimalZip([{name: 'META-INF/MANIFEST.MF', data: 'Manifest-Version: 1.0\n'}])
    );
    const jpkgRes = await verifyPsd2LiveInstallIntegrity(jpkgDir);
    assert.equal(jpkgRes.ok, true);
    assert.equal(jpkgRes.hasStandaloneWorkerJar, true);
    assert.equal(jpkgRes.pluginManifestCount, 1);

    // 4) Minimal native/mock binary install with no JARs -> no false positive
    const nativeDir = path.join(tmp, 'native');
    await fs.mkdir(nativeDir, {recursive: true});
    await fs.writeFile(path.join(nativeDir, 'PSD2Live.exe'), 'MZ-mock');
    const nativeRes = await verifyPsd2LiveInstallIntegrity(nativeDir);
    assert.equal(nativeRes.ok, true);
    assert.equal(nativeRes.pluginManifestCount, 0);
  } finally {
    await fs.rm(tmp, {recursive: true, force: true}).catch(() => {});
  }
});

test('probeLocalPsd2LiveStatus flags broken managed headless install as needsRepair=true and healthy portable as installed=true', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'mgem-p2l-probe-'));
  const prevManaged = process.env.MORPHOGEM_PSD2LIVE_DIR;
  const prevBin = process.env.PSD2LIVE_BIN;
  try {
    delete process.env.PSD2LIVE_BIN;

    // 1) Broken headless managed install
    const brokenDir = path.join(tmp, 'broken-managed');
    await fs.mkdir(path.join(brokenDir, 'PSD2Live-headless', 'bin'), {recursive: true});
    await fs.mkdir(path.join(brokenDir, 'PSD2Live-headless', 'app'), {recursive: true});
    const brokenBin = path.join(
      brokenDir,
      'PSD2Live-headless',
      'bin',
      process.platform === 'win32' ? 'psd2live-headless.bat' : 'psd2live-headless'
    );
    await fs.writeFile(brokenBin, '@echo off\r\n');
    await fs.writeFile(
      path.join(brokenDir, 'PSD2Live-headless', 'app', 'psd2live-headless.jar'),
      buildMinimalZip([{name: 'algorithm-plugins/body-arms/plugin.json', data: '{}'}])
    );
    await fs.writeFile(
      path.join(brokenDir, 'install-meta.json'),
      JSON.stringify({version: 'v3.15.0', assetName: 'PSD2Live-3.15.0-windows-x64-headless.zip', sha256Verified: true, binPath: brokenBin})
    );

    process.env.MORPHOGEM_PSD2LIVE_DIR = brokenDir;
    const brokenStatus = await probeLocalPsd2LiveStatus();
    assert.equal(brokenStatus.ok, true);
    assert.equal(brokenStatus.installed, false);
    assert.equal(brokenStatus.needsRepair, true);
    assert.equal(brokenStatus.binPath, null);
    assert.match(brokenStatus.brokenReason || '', /runtime\.jar/);

    // 2) Healthy portable managed install
    const healthyDir = path.join(tmp, 'healthy-managed');
    await fs.mkdir(path.join(healthyDir, 'PSD2Live', 'app'), {recursive: true});
    const healthyBin = path.join(healthyDir, 'PSD2Live', process.platform === 'win32' ? 'PSD2Live.exe' : 'PSD2Live');
    await fs.writeFile(healthyBin, 'mock-exe');
    await fs.writeFile(
      path.join(healthyDir, 'PSD2Live', 'app', 'psd2live.jar'),
      buildMinimalZip([
        {name: 'algorithm-plugins/body-arms/plugin.json', data: '{}'},
        {name: 'algorithm-plugins/body-arms/runtime.jar', data: 'mock-runtime-jar'},
      ])
    );
    await fs.writeFile(
      path.join(healthyDir, 'install-meta.json'),
      JSON.stringify({version: 'v3.15.0', assetName: 'PSD2Live-3.15.0-windows-x64-portable.zip', sha256Verified: true, binPath: healthyBin})
    );

    process.env.MORPHOGEM_PSD2LIVE_DIR = healthyDir;
    const healthyStatus = await probeLocalPsd2LiveStatus();
    assert.equal(healthyStatus.ok, true);
    assert.equal(healthyStatus.installed, true);
    assert.equal(healthyStatus.needsRepair, false);
    assert.equal(healthyStatus.brokenReason, null);
    assert.equal(path.resolve(healthyStatus.binPath), path.resolve(healthyBin));
  } finally {
    if (prevManaged === undefined) delete process.env.MORPHOGEM_PSD2LIVE_DIR;
    else process.env.MORPHOGEM_PSD2LIVE_DIR = prevManaged;
    if (prevBin === undefined) delete process.env.PSD2LIVE_BIN;
    else process.env.PSD2LIVE_BIN = prevBin;
    await fs.rm(tmp, {recursive: true, force: true}).catch(() => {});
  }
});

test('JAR directory reader handles long ZIP64 comments and rejects partial or inconsistent metadata', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mgem-zip64-'));
  t.after(() => fs.rm(dir, {recursive: true, force: true}));
  const file = path.join(dir, 'probe.jar');
  const read = async buf => {
    await fs.writeFile(file, buf);
    return listZipEntryNamesFromFile(file);
  };
  const zip = buildMinimalZip([{name: 'a'}, {name: 'b'}]);
  const eocd = zip.length - 22;
  const cd = zip.readUInt32LE(eocd + 16);
  const z = Buffer.alloc(76);
  z.writeUInt32LE(0x06064b50);
  for (const [pos, value] of [[4, 44], [24, 2], [32, 2], [40, eocd - cd], [48, cd], [64, eocd]]) {
    z.writeBigUInt64LE(BigInt(value), pos);
  }
  z.writeUInt32LE(0x07064b50, 56);
  z.writeUInt32LE(1, 72);
  const end = Buffer.from(zip.subarray(eocd));
  end.fill(255, 8);
  const zip64 = Buffer.concat([zip.subarray(0, eocd), z, end, Buffer.alloc(65535)]);
  assert.deepEqual(await read(zip64), ['a', 'b']);
  assert.equal(await listZipEntryNamesFromFile(file, {maxEntries: 1}), null);
  for (const pos of [4, 24, 32, 40, 48, 64]) {
    const bad = Buffer.from(zip64);
    bad.writeBigUInt64LE(2n ** 63n, eocd + pos);
    assert.equal(await read(bad), null);
  }
  assert.equal(await read(zip.subarray(0, -1)), null);
  for (const [pos, value] of [[cd + 28, 0], [cd + 30, 65535], [cd + 32, 65535], [cd + 34, 1]]) {
    const bad = Buffer.from(zip);
    bad.writeUInt16LE(value, pos);
    assert.equal(await read(bad), null);
  }
  const huge = Buffer.from(zip);
  huge.writeUInt32LE(0xfffffffe, eocd + 12);
  assert.equal(await read(huge), null);
  for (const pos of [cd + 47, cd + 47 + 28, eocd + 4, eocd + 10, eocd + 12, eocd + 16, eocd + 20]) {
    const bad = Buffer.from(zip);
    bad.writeUInt16LE(65535, pos);
    assert.equal(await read(bad), null);
  }
});

test('partial plugins, corrupt main JAR and misplaced or unreadable workers cannot pass integrity', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mgem-missing-'));
  t.after(() => fs.rm(dir, {recursive: true, force: true}));
  const main = path.join(dir, 'psd2live-headless.jar');
  await fs.writeFile(main, 'bad');
  assert.equal((await verifyPsd2LiveInstallIntegrity(dir)).ok, false);
  await fs.writeFile(main, buildMinimalZip(['body-arms/plugin.json', 'body-arms/runtime.jar', 'head-face/plugin.json']
    .map(name => ({name: 'algorithm-plugins/' + name, data: 'mock'}))));
  await fs.mkdir(path.join(dir, 'unrelated'));
  const worker = 'algorithm-worker-4.jar';
  await fs.writeFile(path.join(dir, worker), 'broken');
  await fs.writeFile(path.join(dir, 'unrelated', worker), buildMinimalZip([{name: 'Worker.class'}]));
  assert.equal((await verifyPsd2LiveInstallIntegrity(dir)).missingBundledRuntimeJars, true);
  await fs.writeFile(path.join(dir, worker), buildMinimalZip([{name: 'Worker.class'}]));
  assert.equal((await verifyPsd2LiveInstallIntegrity(dir)).ok, true);
});

test('large localized VTS warnings retain the failure cause within the response header budget', () => {
  const summary = {compiledMoc3: false, compileError: '失败', warnings: Array(6).fill('错'.repeat(300))};
  const encoded = encodeVtsSummary(summary);
  assert.ok(encoded.length <= 8192);
  const decoded = JSON.parse(decodeURIComponent(encoded));
  assert.equal(decoded.truncated, true);
  assert.equal(decoded.compileError, summary.compileError);
  assert.equal(decoded.compiledMoc3, false);
});

const apiRoot = 'https://api.github.com/repos/tsunehimatoi/psd2live/releases/';
const downloadRoot = 'https://github.com/tsunehimatoi/psd2live/releases/download/v3.15.0/';
const launcher = process.platform === 'win32' ? 'PSD2Live.exe' : 'psd2live';
const archiveName = 'PSD2Live-3.15.0-portable.zip';
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const pluginJar = buildMinimalZip([{name: 'algorithm-plugins/face/plugin.json', data: '{}'}]);
const goodZip = buildMinimalZip([
  {name: launcher, data: 'offline launcher'},
  {name: 'app/psd2live.jar', data: pluginJar},
  {name: 'app/algorithm-worker-1.jar', data: buildMinimalZip([{name: 'Worker.class'}])},
]);

async function installFixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mgem-import-'));
  const managed = path.join(root, 'managed');
  const old = process.env.MORPHOGEM_PSD2LIVE_DIR;
  t.after(async () => {
    if (old === undefined) delete process.env.MORPHOGEM_PSD2LIVE_DIR;
    else process.env.MORPHOGEM_PSD2LIVE_DIR = old;
    await fs.rm(root, {recursive: true, force: true});
  });
  process.env.MORPHOGEM_PSD2LIVE_DIR = managed;
  t.mock.method(os, 'tmpdir', () => root);
  const meta = path.join(managed, 'install-meta.json');
  await fs.mkdir(managed);
  await fs.writeFile(meta, 'old metadata');
  await fs.writeFile(path.join(managed, launcher), 'old launcher');
  const mock = {name: archiveName, bytes: goodZip, calls: [], managed, meta, root};
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    mock.calls.push(url);
    if (url === apiRoot + 'tags/v3.15.0' || url === apiRoot + 'latest') {
      assert.equal(init.redirect, 'error');
      return Response.json({
        tag_name: 'v3.15.0', html_url: 'https://github.com/tsunehimatoi/psd2live/releases/tag/v3.15.0',
        assets: [mock.name, 'SHA256SUMS.txt'].map(name => ({
          name, browser_download_url: (mock.badUrl ? 'https://example.invalid/' : downloadRoot) + name,
        })),
      });
    }
    if (url === downloadRoot + 'SHA256SUMS.txt') {
      if (mock.offline) throw Error('network unavailable');
      return new Response(mock.sums ?? (sha(mock.bytes) + '  ' + mock.name + '\n'));
    }
    if (mock.online && url === downloadRoot + mock.name) return new Response(mock.bytes);
    throw Error('Unexpected network request ' + url);
  });
  mock.checkOld = async () => {
    assert.deepEqual(await fs.readdir(root), ['managed']);
    assert.equal(await fs.readFile(meta, 'utf8'), 'old metadata');
    assert.equal(await fs.readFile(path.join(managed, launcher), 'utf8'), 'old launcher');
  };
  return mock;
}

async function installRequest({name = archiveName, bytes = goodZip, headers, endpoint = 'install-local', body} = {}) {
  const req = body || Readable.from([bytes.subarray(0, 5), bytes.subarray(5)]);
  req.method = endpoint === 'progress' ? 'GET' : 'POST';
  req.headers = {host: 'localhost:8912', 'x-archive-name': name, ...headers};
  const res = {
    setHeader() {},
    writeHead(code) { this.code = code; },
    end(json) { this.data = JSON.parse(json); },
  };
  assert.equal(await handleNodeGraphRequest(req, res, '/api/node-graph/live2d/psd2live/' + endpoint), true);
  return res;
}

test('local ZIP streams into verified staging, promotes, reports bytes and never downloads the archive', async t => {
  const mock = await installFixture(t);
  const {code, data} = await installRequest();
  assert.equal(code, 200, data.error);
  assert.equal(data.sha256Verified, true);
  assert.equal(data.source, 'local');
  assert.equal(data.sizeBytes, goodZip.length);
  assert.equal(JSON.parse(await fs.readFile(mock.meta, 'utf8')).sha256, sha(goodZip));
  assert.equal(await fs.readFile(data.binPath, 'utf8'), 'offline launcher');
  assert.deepEqual(mock.calls, [apiRoot + 'tags/v3.15.0', downloadRoot + 'SHA256SUMS.txt']);
  assert.deepEqual(await fs.readdir(mock.root), ['managed']);
  const progress = (await installRequest({endpoint: 'progress'})).data;
  assert.equal(progress.state, 'done');
  assert.equal(progress.percent, 100);
  assert.equal(progress.downloadedBytes, goodZip.length);
});

test('local verification fails closed on hash, unavailable sums, wrong name, duplicate entries or untrusted URLs', async t => {
  const mock = await installFixture(t);
  for (const sums of ['0'.repeat(64) + '  ' + archiveName, sha(goodZip) + '  other.zip',
      sha(goodZip) + '  x/' + archiveName, (sha(goodZip) + '  ' + archiveName + '\n').repeat(2)]) {
    mock.sums = sums;
    assert.match((await installRequest()).data.error, /SHA/);
    await mock.checkOld();
  }
  mock.offline = true;
  mock.name = 'PSD2Live-portable.zip';
  assert.match((await installRequest({name: mock.name})).data.error, /network unavailable/);
  assert.ok(mock.calls.includes(apiRoot + 'latest'));
  mock.badUrl = true;
  assert.match((await installRequest({name: mock.name})).data.error, /官方/);
  await mock.checkOld();
});

test('verified but broken headless, traversal and promotion failures preserve the previous install', async t => {
  const mock = await installFixture(t);
  for (const [entry, pattern] of [
    [{name: 'psd2live-headless.jar', data: pluginJar}, /runtime\.jar/],
    [{name: '../bad', data: 'bad'}, /路径|穿越/],
    [{name: 'readme', data: 'missing launcher'}, /启动程序/],
  ]) {
    mock.bytes = buildMinimalZip([entry]);
    assert.match((await installRequest(mock)).data.error, pattern);
    assert.equal((await installRequest({endpoint: 'progress'})).data.state, 'error');
    await mock.checkOld();
  }
});

test('upload rejects unsafe names, disallowed origins, oversized or truncated streams without fetching', async t => {
  const mock = await installFixture(t);
  for (const name of ['', '../a.zip', 'a\\b.zip', 'a.zip:bad.zip', 'a.zip\n', 'CON.tgz', 'a%2fb.zip', 'x.rar']) {
    assert.equal((await installRequest({name})).code, 400);
  }
  assert.equal((await installRequest({headers: {origin: 'https://example.invalid'}})).code, 403);
  assert.equal((await installRequest({headers: {'content-length': '536870913'}})).code, 413);
  assert.equal((await installRequest({headers: {'content-length': '1000'}})).code, 400);
  const {Writable} = await import('node:stream');
  const writer = new Writable({write(chunk, enc, cb) { cb(); }});
  await assert.rejects(streamPsd2LiveAsset(Readable.from([Buffer.alloc(1), {byteLength: 536870912}]),
    writer, null, () => {}), {status: 413});
  assert.deepEqual(mock.calls, []);
  await mock.checkOld();
});

function buildLauncherTarGz() {
  const header = Buffer.alloc(512);
  header.write(launcher);
  header.write('0000755\0', 100);
  header.write('00000000001\0', 124);
  header.fill(32, 148, 156);
  header[156] = 48;
  header.write(header.reduce((a, b) => a + b, 0).toString(8).padStart(6, '0') + '\0 ', 148);
  return zlib.gzipSync(Buffer.concat([header, Buffer.from('x'), Buffer.alloc(1535)]));
}

test('online installer uses the same verified byte count for install metadata', async t => {
  const mock = await installFixture(t);
  const suffix = getExpectedPsd2LiveAssetSuffix();
  mock.name = 'PSD2Live-3.15.0-' + suffix.replace(/^-/, '');
  mock.online = true;
  if (!suffix.endsWith('.zip')) {
    mock.bytes = buildLauncherTarGz();
  }
  const {code, data} = await installRequest({endpoint: 'install'});
  assert.equal(code, 200, data.error);
  assert.equal(data.source, 'download');
  assert.equal(JSON.parse(await fs.readFile(mock.meta, 'utf8')).sizeBytes, mock.bytes.length);
  assert.deepEqual(mock.calls, [apiRoot + 'latest', downloadRoot + 'SHA256SUMS.txt', downloadRoot + mock.name]);
});

test('viewport posts the original archive and requires a verified installation before export', async t => {
  const {requestPsd2LiveInstall} = await import('../public/viewport-2d.mjs');
  const file = new File([goodZip], archiveName);
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    calls.push({url, init});
    return Response.json({ok: true, installed: true, sha256Verified: calls.length === 1});
  });
  await requestPsd2LiveInstall(file);
  assert.equal(calls[0].url, '/api/node-graph/live2d/psd2live/install-local');
  assert.equal(calls[0].init.headers['X-Archive-Name'], file.name);
  assert.equal(calls[0].init.body, file);
  assert.equal(calls[0].init.method, 'POST');
  await assert.rejects(requestPsd2LiveInstall(file), /SHA-256/);
  await assert.rejects(requestPsd2LiveInstall(new File([goodZip], '../x.zip')));
  await assert.rejects(requestPsd2LiveInstall(new File([], archiveName)));
  assert.equal(calls.length, 2);
});

test('official local tar.gz and tgz names use the same extraction and hash gate', async t => {
  const mock = await installFixture(t);
  mock.bytes = buildLauncherTarGz();
  for (const ext of ['.tar.gz', '.tgz']) {
    mock.name = 'PSD2Live-3.15.0' + ext;
    const {code, data} = await installRequest(mock);
    assert.equal(code, 200, data.error);
    assert.equal(data.sha256, sha(mock.bytes));
    assert.equal(await fs.readFile(data.binPath, 'utf8'), 'x');
  }
  assert.deepEqual(await fs.readdir(mock.root), ['managed']);
});

test('an interrupted upload releases the installer lock and never replaces old metadata', async t => {
  const mock = await installFixture(t);
  let ready;
  const started = new Promise(resolve => { ready = resolve; });
  const body = new Readable({read() { ready(); }});
  const pending = installRequest({body});
  await started;
  assert.equal((await installRequest()).code, 409);
  assert.equal((await installRequest({endpoint: 'progress'})).data.state, 'uploading');
  body.destroy(Error('connection lost'));
  assert.match((await pending).data.error, /connection lost/);
  assert.deepEqual(mock.calls, []);
  await mock.checkOld();
  assert.equal((await installRequest()).code, 200);
});

test('disk manifests require a worker in the actual package, including Linux lib/app', async t => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'mgem-p2l-layout-'));
  t.after(() => fs.rm(tmp, {recursive: true, force: true}));
  const dir = path.join(tmp, 'algorithm-plugins', 'face');
  await fs.mkdir(dir, {recursive: true});
  await fs.writeFile(path.join(dir, 'plugin.json'), '{}');
  for (const sub of ['unrelated', 'lib/app']) {
    const workerDir = path.join(tmp, sub);
    await fs.mkdir(workerDir, {recursive: true});
    await fs.writeFile(path.join(workerDir, 'algorithm-worker-3.jar'), buildMinimalZip([{name: 'Worker.class'}]));
    assert.equal((await verifyPsd2LiveInstallIntegrity(tmp)).ok, sub === 'lib/app');
  }
});

test('verified archives with forged central-directory counts or lengths are rejected', async t => {
  const mock = await installFixture(t);
  const cd = goodZip.readUInt32LE(goodZip.length - 6);
  for (const pos of [goodZip.length - 12, cd + 24, cd + 28]) {
    mock.bytes = Buffer.from(goodZip);
    mock.bytes.writeUInt16LE(0, pos);
    assert.match((await installRequest(mock)).data.error, /ZIP/);
    await mock.checkOld();
  }
});
