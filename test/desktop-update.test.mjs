import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import vm from 'node:vm';

const read = file => readFileSync(new URL(`../desktop/${file}`, import.meta.url), 'utf8');
const main = read('main.mjs');
const installer = read('build/installer.nsh');
const tx = read('build/payload-transaction.nsh');
const hooks = read('build/builder-hooks.nsh');
function between(start, end) {
  const from = main.indexOf(start), to = main.indexOf(end, from);
  assert.ok(from >= 0 && to > from);
  return main.slice(from, to);
}

// Exercise the actual main-process functions without starting Electron, touching
// user settings, accessing the network, or ever executing an installer.
const semver = between('function compareSemver', 'function hasPackagedUpdateConfig');
test('SemVer prerelease precedence, build metadata and invalid input', () => {
  const compare = vm.runInNewContext(`${semver}\ncompareSemver`);
  const versions = ['1.9.9', '2.0.0-alpha', '2.0.0-alpha.1', '2.0.0-alpha.beta', '2.0.0-beta',
    '2.0.0-beta.2', '2.0.0-beta.10', '2.0.0-beta.9007199254740992', '2.0.0-beta.9007199254740993',
    '2.0.0-rc.1', '2.0.0', '2.0.1-beta', '2.10.0'];
  versions.forEach((a, i) => versions.forEach((b, j) => assert.equal(compare(a, b), Math.sign(i - j))));
  assert.equal(compare('v2.6.0-beta.1+abc', '2.6.0-beta.1+123'), 0);
  for (const value of ['3.0', '3.0.0-beta.01', '3.0.0+', '3.00.1', null]) {
    assert.ok(!(compare(value, '2.0.0') > 0));
  }
});

function harness() {
  const handlers = {}, calls = [], latest = '2.6.0-beta.2';
  const uiState = { update: { status: 'downloaded', version: '2.6.0-beta.1' } };
  const autoUpdater = {
    installerPath: 'mock',
    checkForUpdates: async () => ({ isUpdateAvailable: true, updateInfo: { version: latest } }),
    downloadUpdate: async () => { calls.push('download'); uiState.update = { status: 'downloaded', version: latest }; },
    quitAndInstall: () => calls.push('quit'),
  };
  const ctx = {
    autoUpdater, uiState, cleanupStarted: false, cleanupFinished: false,
    hasPackagedUpdateConfig: () => true, fsSync: { existsSync: () => true },
    fetchLatestVersionFromCdnYml: async () => ({ version: latest }),
    ipcMain: { handle: (name, handler) => { handlers[name] = handler; } },
    pushUiState() {}, shutdownServicesFast: () => calls.push('shutdown'), setImmediate: fn => fn(),
  };
  vm.runInNewContext(semver + between('let manualAutoDownloadPending', 'function setupAutoUpdater') +
    between("ipcMain.handle('desktop:download-update'", "ipcMain.handle('desktop:reveal-last-download'"), ctx);
  return { calls, ctx, autoUpdater, uiState, install: handlers['desktop:install-update'], download: handlers['desktop:download-update'] };
}

for (const failure of ['check', 'absent', 'stale', 'download']) {
  test(`replacement ${failure} failure never shuts down services or launches a stale package`, async () => {
    const { autoUpdater, calls, install, uiState, ctx } = harness();
    const reject = async () => { throw new Error('offline'); };
    if (failure === 'check') autoUpdater.checkForUpdates = reject;
    if (failure === 'absent') autoUpdater.checkForUpdates = async () => null;
    if (failure === 'stale') autoUpdater.checkForUpdates = async () => ({ isUpdateAvailable: true, updateInfo: { version: '2.6.0-beta.1' } });
    if (failure === 'download') autoUpdater.downloadUpdate = reject;
    assert.equal(await install(), false);
    assert.equal(ctx.cleanupStarted, false);
    assert.deepEqual(calls, []);
    assert.equal(uiState.update.status, 'error');
    assert.equal(await install(), false);
  });
}

test('replacement requires confirmation, concurrent clicks cannot launch twice', async () => {
  const { install, calls } = harness();
  assert.deepEqual(await Promise.all([install(), install()]), [false, false]);
  assert.deepEqual(calls, ['download']);
  assert.equal(await install(), true);
  assert.deepEqual(calls, ['download', 'quit']);
  assert.match(main, /autoUpdater\.autoInstallOnAppQuit = false/);
});

test('offline probe allows only an existing cached installer', async () => {
  for (const exists of [true, false]) {
    const { ctx, install, calls } = harness();
    ctx.fetchLatestVersionFromCdnYml = async () => { throw new Error('timeout'); };
    ctx.fsSync.existsSync = () => exists;
    assert.equal(await install(), exists);
    assert.deepEqual(calls, exists ? ['quit'] : []);
  }
});

test('explicit download does not reuse stale metadata after a failed recheck', async () => {
  const { download, uiState, autoUpdater, calls } = harness();
  uiState.update.status = 'available';
  autoUpdater.checkForUpdates = async () => null;
  assert.equal(await download(), false);
  assert.deepEqual(calls, []);
});

const payload = [...installer.matchAll(/!insertmacro \$\{action\} "([^"]+)"/g)].map(m => m[1]);
test('NSIS limits mutation to the shared payload and private staging area', () => {
  assert.equal(payload.length, new Set(payload).size);
  for (const name of ['${APP_EXECUTABLE_FILENAME}', '${UNINSTALL_FILENAME}', 'resources', 'locales', 'vk_swiftshader_icd.json']) assert.ok(payload.includes(name));
  for (const name of ['Projects', 'Exports', 'Mods', 'userdata', 'tools', 'LICENSE', 'custom.json', 'custom.dll']) assert.ok(!payload.includes(name));
  assert.doesNotMatch(payload.join(''), /[*?\\/]/);
  for (const line of (installer + tx + hooks).split('\n')) {
    if (/^\s*(?:Delete|RMDir)\b/i.test(line)) assert.ok(['RMDir /r "$mgStage"', 'RMDir "$mgRoot"'].includes(line.trim()), line);
  }
  assert.match(tx, /!macroundef uninstallOldVersion/);
  assert.doesNotMatch(hooks, /\bCall uninstallOldVersion|ExecWait/);
  assert.match(tx, /ReadRegStr .* HKCU .* InstallLocation/);
  assert.match(tx, /ReadRegStr .* HKLM .* InstallLocation/);
  assert.match(tx, /mgCheckLocation[\s\S]*CreateDirectoryW[\s\S]*mgPayload mgRequire[\s\S]*mgPayload mgBackup[\s\S]*mgPayload mgPublish/);
});

test('both NSIS process checks pass the root as data and fail closed on probe errors', () => {
  assert.match(tx, /mgCheckProcesses mgWait mgCancel/);
  assert.match(tx, /mgCheckProcesses mgCheckBeforeSwap mgDiscard\s+Push ""\s+!insertmacro mgPayload mgBackup/);
  assert.match(tx, /SetEnvironmentVariableW\(w "MG_INSTALL_ROOT", w r2\)[\s\S]*StrCmp \$3 0 \$\{label\}Fallback/);
  assert.match(tx, /GetCurrentProcessId\(\)i\.r4[\s\S]*SetEnvironmentVariableW\(w "MG_INSTALLER_PID", w r4\)/);
  assert.match(tx, /Pop \$1[\s\S]*SetEnvironmentVariableW\(w "MG_INSTALLER_PID", p 0\)/);
  const command = tx.match(/nsExec::ExecToStack [^`]+`([^`]+)`/)[1];
  assert.match(command, /powershell\.exe" -NoProfile -NonInteractive -WindowStyle Hidden/);
  assert.match(command, /\$\$env:MG_INSTALL_ROOT/);
  assert.doesNotMatch(command, /\$mgRoot|\$INSTDIR/);
  assert.match(command, /\$\$ProgressPreference = 'SilentlyContinue'[\s\S]*Get-CimInstance Win32_Process/);
  assert.match(command, /tries = 32[\s\S]*8000[\s\S]*Start-Sleep -Milliseconds 250/);
  assert.match(command, /2500[\s\S]*MCP_LOCKED/);
  assert.match(tx, /Pop \$0\s+Pop \$1[\s\S]*StrCmp \$0 0 0 \$\{label\}Fallback[\s\S]*nsProcess::FindProcess[\s\S]*StrCmp \$0 603/);
  assert.doesNotMatch(tx, /nsProcess::KillProcess|Stop-Process|taskkill/i);
});

test('PowerShell protects GUI and sibling installs, stopping only verified MCP workers', {
  skip: process.platform !== 'win32',
}, () => {
  // Exercise the embedded command with synthetic CIM rows and no real process handles.
  const probe = tx.match(/-Command "([^`]+)"`/)[1].replace(/\\\r?\n/g, ' ').replaceAll('$$', '$')
    .replace('[Diagnostics.Process]::GetProcessById($id)', '$fake')
    .replace('$release = [Diagnostics.Stopwatch]::StartNew()', '$release = $script:timer');
  assert.doesNotMatch(probe, /GetProcessById|Stop-Process|taskkill/i);
  const script = String.raw`
    function Start-Sleep($Milliseconds) { $script:timer.ElapsedMilliseconds += $Milliseconds }
    function Get-CimInstance {
      if ($ProgressPreference -ne 'SilentlyContinue') { throw 'Unexpected progress output enabled' }
      return $script:rows
    }
    function Check($sample) {
      $script:rows = $sample
      $script:timer = @{ElapsedMilliseconds=0}
      & { ${probe} }
      [Console]::WriteLine()
    }
    $base = $env:MG_INSTALL_ROOT.TrimEnd('\')
    $app = $base + '\MorphoGem.exe'
    $line = '"{0}" "{1}\resources\app-core\tripo_mcp\server.mjs"' -f $app,$base
    $other = @{ExecutablePath=$base+'-test\MorphoGem.exe'; ProcessId=1}
    $mcp = @{ExecutablePath=$app; CommandLine=$line; ProcessId=2}
    $gui = @{ExecutablePath=$app; ProcessId=3}
    $fake = [pscustomobject]@{Handle=1; StartTime=[DateTime]::Now.AddMinutes(-1)}
    # Suppress module loading progress in the fixture, then reset before testing the probe.
    $ProgressPreference = 'SilentlyContinue'
    $fake | Add-Member ScriptMethod Dispose {}
    $fake | Add-Member ScriptMethod Kill {
      [Console]::Write('kill' + $id + ' ')
      $script:rows = $other
      if ($id -eq 2) {
        # One stale row plus a fresh worker started by the IDE.
        $script:rows = @($mcp, @{ExecutablePath=$app; CommandLine=$line; ProcessId=4})
      }
    }
    $ProgressPreference = 'Continue'
    Check $other
    $setup = 'MorphoGem-Setup-2.6.0-beta.1.exe'
    foreach ($file in @("_src\MorphoGem\desktop\dist\$setup", $setup, 'Projects\tool.exe',
                       'Exports\tool.exe', 'tools\helper.exe', 'resources-old\helper.exe')) {
      Check @{ExecutablePath=$base+'\'+$file; CommandLine=$line; ProcessId=5}
    }
    Check @(@{ExecutablePath=$app; ProcessId=$PID},
            @{ExecutablePath=$base+'\Uninstall MorphoGem.exe'; ProcessId=6})
    Check $gui
    Check @{ExecutablePath=$base+'\Uninstall MorphoGem.exe'; ProcessId=7}
    Check @{ExecutablePath=$base+'\resources\app-core\helper.exe'; ProcessId=8}
    Check @{ExecutablePath=$base+'\LOCALES\helper.exe'; ProcessId=9}
    Check @{Name='MorphoGem.exe'; ProcessId=10}
    Check @($mcp, $gui)
    $gui.CommandLine = $line + ' --type=renderer'
    Check $gui
    Check @($other, $mcp)
    $fake.StartTime = [DateTime]::Now.AddMinutes(1)
    Check $mcp
  `;
  const output = execFileSync('powershell.exe', ['-NoProfile','-NonInteractive','-EncodedCommand',
    Buffer.from(script, 'utf16le').toString('base64')],
    {encoding:'utf8', timeout:15000, env:{...process.env, MG_INSTALL_ROOT:"D:\\My MG's $& (1)\\", MG_INSTALLER_PID:'6'}});
  assert.deepEqual(output.trim().split(/\r?\n/), [
    'OK', ...Array(6).fill('OK'), 'OK', // sibling, unmanaged files, probe and installer
    ...Array(7).fill('GUI_RUNNING'), // managed paths, missing path, mixed snapshot and renderer
    'kill2 kill4 OK', 'MCP_LOCKED',
  ]);
});

test('NSIS validates repair and uninstall targets before moving any payload', () => {
  const repair = tx.slice(tx.indexOf('!macro mgCheckLocation'), tx.indexOf('!macro mgCheckCollision'));
  for (const marker of ['${APP_EXECUTABLE_FILENAME}', '${UNINSTALL_FILENAME}', 'resources\\app.asar', 'resources\\app-core\\server.mjs']) {
    assert.ok(repair.includes(`$mgRoot\\${marker}`), marker);
  }
  assert.match(repair, /mgPayload mgCheckCollision/);
  const transaction = tx.slice(tx.indexOf('!macro mgTransaction'));
  const preflight = transaction.slice(0, transaction.indexOf('CreateDirectoryW'));
  assert.match(preflight, /mgTrimPath \$mgRoot[\s\S]*BUILD_UNINSTALLER[\s\S]*ReadRegStr \$0 SHELL_CONTEXT .* InstallLocation\s+!insertmacro mgTrimPath \$0\s+StrCmp \$0 "" mgAbort\s+StrCmp \$0 \$mgRoot 0 mgAbort/);
  assert.match(tx, /!macro mgTrimPath[\s\S]*\$2 <= 3[\s\S]*\$\{ExitDo\}/);
  for (const reg of ['$0', '$1']) {
    assert.ok(repair.includes(`mgTrimPath ${reg}`));
    assert.ok(repair.includes(`${reg} != $mgRoot`));
  }
  assert.match(preflight, /mgPayload mgCheckEntry/);
  assert.match(tx, /GetFileAttributesW[\s\S]*0x410/);
  for (const name of ['Projects', 'Exports', 'Mods', 'userdata', 'local', 'Recovery']) {
    assert.ok(preflight.includes(`!insertmacro mgProtectData ${name}`));
  }
  assert.match(transaction, /mgCleanStage mgCleanCommitted\s+!ifdef BUILD_UNINSTALLER\s+#[^\n]*\s+RMDir "\$mgRoot"/);
  assert.match(transaction, /mgUndo mgRollback[\s\S]*Goto mgDiscard\s+mgDataConflict:[\s\S]*mgDiscard:[\s\S]*mgCleanStage mgCleanDiscarded/);
});

test('NSIS journals only successful moves, unwinds published files before restoring old files', () => {
  const rename = tx.match(/!macro mgRename[^]*?!macroend/)[0];
  assert.match(rename, /StrCpy \$1 12\s+\$\{Do\}\s+StrCpy \$mgFailItem "\$\{name\}"\s+ClearErrors\s+Rename/);
  assert.match(rename, /\$\{IfNot\} \$\{Errors\}\s+\$\{ExitDo\}[^]*\$1 == 0[^]*SetErrors\s+\$\{ExitDo\}[^]*IntOp \$1 \$1 - 1\s+Sleep 250\s+\$\{Loop\}/);
  assert.doesNotMatch(rename, /\bPush\b/);
  assert.match(tx, /!macro mgBackup name[^]*?mgRename "\$\{name\}" "\$mgRoot" "\$mgStage\\old"\s+IfErrors mgRollback\s+Push "\$\{name\}"/);
  assert.match(tx, /!macro mgPublish name\s+!insertmacro mgRename "\$\{name\}" "\$mgStage\\new" "\$mgRoot"\s+IfErrors mgUnpublish\s+Push "\$\{name\}"/);
  assert.match(tx, /mgAbort:[^]*\$mgFailItem != ""[^]*MessageBox .*\$mgFailItem/);
  const swap = tx.slice(tx.indexOf('!insertmacro extractEmbeddedAppPackage'), tx.indexOf('mgDone:'));
  assert.match(swap, /SetOutPath "\$TEMP"[^]*mgPayload mgBackup[^]*mgPayload mgPublish[^]*mgCleanStage mgCleanCommitted/);
  assert.doesNotMatch(swap, /SetOutPath "(?!\$TEMP")/);
  assert.match(tx, /mgDone:\s+!ifndef BUILD_UNINSTALLER\s+SetOutPath "\$mgRoot"/);
  assert.match(tx, /!macro mgCleanStage label\s+StrCpy \$1 8[^]*Sleep 300/);
  assert.match(tx, /mgUndo mgUnpublish "\$mgRoot" "\$mgStage\\new"[\s\S]*mgUndo mgRollback "\$mgStage\\old" "\$mgRoot"/);
  assert.match(tx, /\$mgFailed != 0[\s\S]*Goto mgAbort[\s\S]*mgDiscard:[\s\S]*mgAbort:[\s\S]*SetErrorLevel 2\s+Abort/);
});

test('optional clean electron-builder output matches the mandatory NSIS payload', { skip: !process.env.MG_TEST_UNPACKED }, () => {
  const expected = payload.filter(name => name !== '${UNINSTALL_FILENAME}').map(name => name.replace('${APP_EXECUTABLE_FILENAME}', 'MorphoGem.exe'));
  assert.deepEqual(readdirSync(process.env.MG_TEST_UNPACKED).sort(), expected.sort());
});
