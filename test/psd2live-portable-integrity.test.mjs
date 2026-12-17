// MorphoGem PSD2Live portable asset selection & bundled plugin integrity unit tests (zero network)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

import {
  getExpectedPsd2LiveAssetSuffix,
  getExpectedPsd2LiveSizeHintMB,
  verifyPsd2LiveInstallIntegrity,
  probeLocalPsd2LiveStatus,
} from '../server-node-graph.mjs';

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
    await fs.writeFile(path.join(diskDir, 'algorithm-plugins', 'body-arms', 'runtime.jar'), 'mock');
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
