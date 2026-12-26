// MorphoGem PR10 PSD2Live portable asset selection, plugin integrity, ZIP64 & pipeline stream tests (zero network)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import {Writable} from 'node:stream';

import {
  encodeVtsSummary,
  extractArchiveSafely,
  promoteStagedPsd2LiveInstall,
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
    const method = e.method ?? 8;
    const compData = method === 8 ? zlib.deflateRawSync(rawData) : rawData;
    const crc = zlib.crc32(rawData) >>> 0;
    const declaredUncomp = e.spoofUncompSize ?? rawData.length;

    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(0, 6);
    lh.writeUInt16LE(method, 8);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(compData.length, 18);
    lh.writeUInt32LE(declaredUncomp, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    lh.writeUInt16LE(0, 28);
    localParts.push(lh, nameBuf, compData);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE((3 << 8) | 20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0, 8);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(compData.length, 20);
    cd.writeUInt32LE(declaredUncomp, 24);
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
      {name: 'algorithm-plugins/body-arms/plugin.json', data: '{"id":"body-arms"}'},
      {name: 'algorithm-plugins/head-face/plugin.json', data: '{"id":"head-face"}'},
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

test('verifyPsd2LiveInstallIntegrity accepts healthy multi-JAR, disk-unpacked, modular jpackage worker, and native-only layouts', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'mgem-p2l-ok-'));
  try {
    // 1) Multi-JAR portable layout
    const multiDir = path.join(tmp, 'multi');
    await fs.mkdir(path.join(multiDir, 'PSD2Live', 'app'), {recursive: true});
    await fs.writeFile(
      path.join(multiDir, 'PSD2Live', 'app', 'core.jar'),
      buildMinimalZip([{name: 'algorithm-plugins/body-arms/plugin.json', data: '{"id":"body-arms"}'}])
    );
    await fs.writeFile(
      path.join(multiDir, 'PSD2Live', 'app', 'plugins.jar'),
      buildMinimalZip([{name: 'algorithm-plugins/body-arms/runtime.jar', data: 'PK-mock-nested-jar'}])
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
    await fs.writeFile(
      path.join(diskDir, 'algorithm-plugins', 'body-arms', 'runtime.jar'),
      buildMinimalZip([{name: 'Worker.class', data: 'bytecode'}])
    );
    const diskRes = await verifyPsd2LiveInstallIntegrity(diskDir);
    assert.equal(diskRes.ok, true);
    assert.equal(diskRes.runtimeJarCount, 1);

    // 3) Modular jpackage portable layout (app/algorithm-worker-*.jar + psd2live-*.jar)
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

    // 4) Minimal native binary with no JARs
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

test('verifyPsd2LiveInstallIntegrity rejects misplaced/sources worker JARs and corrupt main psd2live JAR', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'mgem-p2l-edge-'));
  try {
    // Worker in unrelated directory cannot satisfy headless manifest dir
    const splitDir = path.join(tmp, 'misplaced-worker');
    await fs.mkdir(path.join(splitDir, 'app'), {recursive: true});
    await fs.mkdir(path.join(splitDir, 'other'), {recursive: true});
    await fs.writeFile(
      path.join(splitDir, 'app', 'psd2live-headless.jar'),
      buildMinimalZip([{name: 'algorithm-plugins/body-arms/plugin.json', data: '{"id":"body-arms"}'}])
    );
    await fs.writeFile(
      path.join(splitDir, 'other', 'algorithm-worker-1.0.jar'),
      buildMinimalZip([{name: 'META-INF/MANIFEST.MF', data: 'Manifest-Version: 1.0\n'}])
    );
    const splitRes = await verifyPsd2LiveInstallIntegrity(splitDir);
    assert.equal(splitRes.ok, false);
    assert.equal(splitRes.hasStandaloneWorkerJar, false);

    // Sources JAR does not count as executable worker
    const srcDir = path.join(tmp, 'sources-worker');
    await fs.mkdir(path.join(srcDir, 'app'), {recursive: true});
    await fs.writeFile(
      path.join(srcDir, 'app', 'psd2live-3.15.0.jar'),
      buildMinimalZip([{name: 'algorithm-plugins/body-arms/plugin.json', data: '{"id":"body-arms"}'}])
    );
    await fs.writeFile(
      path.join(srcDir, 'app', 'algorithm-worker-1.0-sources.jar'),
      buildMinimalZip([{name: 'META-INF/MANIFEST.MF', data: 'Manifest-Version: 1.0\n'}])
    );
    const srcRes = await verifyPsd2LiveInstallIntegrity(srcDir);
    assert.equal(srcRes.ok, false);

    // Corrupt main psd2live JAR fails integrity
    const corruptDir = path.join(tmp, 'corrupt-main');
    await fs.mkdir(path.join(corruptDir, 'app'), {recursive: true});
    await fs.writeFile(path.join(corruptDir, 'app', 'psd2live-3.15.0.jar'), 'not-a-zip');
    const corruptRes = await verifyPsd2LiveInstallIntegrity(corruptDir);
    assert.equal(corruptRes.ok, false);
    assert.match(corruptRes.reason || '', /损坏|上限/);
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
    process.env.MORPHOGEM_PSD2LIVE_DIR = tmp;

    const binName = process.platform === 'win32' ? 'PSD2Live.exe' : 'psd2live';
    const binPath = path.join(tmp, binName);
    await fs.mkdir(path.join(tmp, 'app'), {recursive: true});
    await fs.writeFile(binPath, 'mock-bin');
    await fs.writeFile(
      path.join(tmp, 'app', 'psd2live-headless.jar'),
      buildMinimalZip([{name: 'algorithm-plugins/body-arms/plugin.json', data: '{"id":"body-arms"}'}])
    );
    await fs.writeFile(
      path.join(tmp, 'install-meta.json'),
      JSON.stringify({version: 'v3.15.0', sha256Verified: true, binPath}),
      'utf8'
    );

    const brokenStatus = await probeLocalPsd2LiveStatus();
    assert.equal(brokenStatus.installed, false);
    assert.equal(brokenStatus.needsRepair, true);
    assert.match(brokenStatus.brokenReason || '', /runtime\.jar/);

    // Upgrade in-place with modular worker JAR -> installed=true, needsRepair=false
    await fs.writeFile(
      path.join(tmp, 'app', 'algorithm-worker-3.15.0.jar'),
      buildMinimalZip([{name: 'META-INF/MANIFEST.MF', data: 'Manifest-Version: 1.0\n'}])
    );
    const healthyStatus = await probeLocalPsd2LiveStatus();
    assert.equal(healthyStatus.installed, true);
    assert.equal(healthyStatus.needsRepair, false);
    assert.equal(healthyStatus.brokenReason, null);
    assert.equal(healthyStatus.binPath, binPath);
  } finally {
    if (prevManaged === undefined) delete process.env.MORPHOGEM_PSD2LIVE_DIR;
    else process.env.MORPHOGEM_PSD2LIVE_DIR = prevManaged;
    if (prevBin === undefined) delete process.env.PSD2LIVE_BIN;
    else process.env.PSD2LIVE_BIN = prevBin;
    await fs.rm(tmp, {recursive: true, force: true}).catch(() => {});
  }
});

test('listZipEntryNamesFromFile rejects malformed, truncated, and oversized ZIP64 metadata safely', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'mgem-zip64-'));
  try {
    const validPath = path.join(tmp, 'ok.zip');
    await fs.writeFile(validPath, buildMinimalZip([{name: 'a/b.txt', data: 'ok'}]));
    assert.deepEqual(await listZipEntryNamesFromFile(validPath), ['a/b.txt']);

    // Truncated <22 byte file
    const shortPath = path.join(tmp, 'short.zip');
    await fs.writeFile(shortPath, Buffer.from('PK\x05\x06tiny'));
    assert.equal(await listZipEntryNamesFromFile(shortPath), null);

    // Oversized CD size claim (>16 MiB)
    const bogusEocd = Buffer.alloc(22);
    bogusEocd.writeUInt32LE(0x06054b50, 0);
    bogusEocd.writeUInt16LE(1, 8);
    bogusEocd.writeUInt16LE(1, 10);
    bogusEocd.writeUInt32LE(32 * 1024 * 1024, 12);
    bogusEocd.writeUInt32LE(0, 16);
    const bogusPath = path.join(tmp, 'bogus.zip');
    await fs.writeFile(bogusPath, bogusEocd);
    assert.equal(await listZipEntryNamesFromFile(bogusPath), null);

    // Zero-length entry name in central directory
    const badNameZip = buildMinimalZip([{name: 'x', data: '1'}]);
    const cdStart = badNameZip.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    badNameZip.writeUInt16LE(0, cdStart + 28); // nameLen = 0
    const badNamePath = path.join(tmp, 'badname.zip');
    await fs.writeFile(badNamePath, badNameZip);
    assert.equal(await listZipEntryNamesFromFile(badNamePath), null);
  } finally {
    await fs.rm(tmp, {recursive: true, force: true}).catch(() => {});
  }
});

test('extractArchiveSafely rejects mismatched declared vs inflated size and inconsistent entry count', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'mgem-zip-strict-'));
  try {
    const mismatchZip = path.join(tmp, 'mismatch.zip');
    await fs.writeFile(
      mismatchZip,
      buildMinimalZip([{name: 'a.txt', data: 'hello world', spoofUncompSize: 3, method: 8}])
    );
    await assert.rejects(
      () => extractArchiveSafely(mismatchZip, path.join(tmp, 'out1')),
      /解压长度与目录声明不一致/
    );

    // Mismatched totalEntries in EOCD
    const badCountBuf = buildMinimalZip([{name: 'a.txt', data: 'ok'}]);
    const eocdOff = badCountBuf.length - 22;
    badCountBuf.writeUInt16LE(2, eocdOff + 10);
    const badCountZip = path.join(tmp, 'badcount.zip');
    await fs.writeFile(badCountZip, badCountBuf);
    await assert.rejects(
      () => extractArchiveSafely(badCountZip, path.join(tmp, 'out2')),
      /条目数量不一致/
    );
  } finally {
    await fs.rm(tmp, {recursive: true, force: true}).catch(() => {});
  }
});

test('streamPsd2LiveAsset propagates write-stream disk error during backpressure, aborts fetch, and enforces size cap', async () => {
  // 1) Disk write error during backpressure rejects cleanly and aborts controller
  const writer = new Writable({
    highWaterMark: 1,
    write(_chunk, _enc, callback) {
      callback(new Error('ENOSPC: disk full'));
    },
  });
  const abortCtrl = new AbortController();
  await assert.rejects(
    () => streamPsd2LiveAsset(new Response('mock-archive-payload').body, writer, abortCtrl, () => {}),
    /ENOSPC: disk full/
  );
  assert.equal(abortCtrl.signal.aborted, true);

  // 2) Exceeding maxBytes rejects cleanly and aborts controller
  const sink = new Writable({
    write(_chunk, _enc, cb) {
      cb();
    },
  });
  const capAbort = new AbortController();
  await assert.rejects(
    () => streamPsd2LiveAsset(new Response('0123456789abcdef_extra').body, sink, capAbort, () => {}, {maxBytes: 16}),
    /超出安全下载上限/
  );
  assert.equal(capAbort.signal.aborted, true);

  // 3) Happy path returns exact byte count
  const chunks = [];
  const okWriter = new Writable({
    write(chunk, _enc, cb) {
      chunks.push(Buffer.from(chunk));
      cb();
    },
  });
  const okAbort = new AbortController();
  const total = await streamPsd2LiveAsset(new Response('hello-psd2live').body, okWriter, okAbort, () => {});
  assert.equal(total, 14);
  assert.equal(Buffer.concat(chunks).toString('utf8'), 'hello-psd2live');
  assert.equal(okAbort.signal.aborted, false);
});

test('promoteStagedPsd2LiveInstall preserves prior installation on failed promotion and encodeVtsSummary caps header size', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'mgem-rollback-'));
  try {
    const managedDir = path.join(tmp, 'managed');
    await fs.mkdir(managedDir, {recursive: true});
    await fs.writeFile(path.join(managedDir, 'old-ok.txt'), 'keep-old');

    const badStage = path.join(tmp, 'stage-no-bin');
    await fs.mkdir(badStage, {recursive: true});
    await fs.writeFile(path.join(badStage, 'README.txt'), 'missing executable');

    await assert.rejects(
      () =>
        promoteStagedPsd2LiveInstall({
          stageDir: badStage,
          managedDir,
          metaBuilder: async b => ({sha256Verified: true, binPath: b}),
        }),
      /未找到/
    );
    assert.equal(await fs.readFile(path.join(managedDir, 'old-ok.txt'), 'utf8'), 'keep-old');
  } finally {
    await fs.rm(tmp, {recursive: true, force: true}).catch(() => {});
  }

  // Oversized localized warnings must truncate cleanly within 8192 bytes
  const bigSummary = {
    compiledMoc3: false,
    mode: 'auto',
    layerCount: 12,
    psdFilename: 'char-psd2live.psd',
    compileError: 'Missing runtime.jar',
    warnings: Array.from({length: 20}, () => '中文警告信息'.repeat(40)),
  };
  const encoded = encodeVtsSummary(bigSummary);
  assert.ok(encoded.length <= 8192, `expected <= 8192, got ${encoded.length}`);
  const decoded = JSON.parse(decodeURIComponent(encoded));
  assert.equal(decoded.truncated, true);
  assert.equal(decoded.compileError, 'Missing runtime.jar');
});
