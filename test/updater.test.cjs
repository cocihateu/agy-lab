'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { EventEmitter, once } = require('node:events');
const { PassThrough } = require('node:stream');
const test = require('node:test');

const core = require('../lab/update-core.cjs');
const sourceMod = require('../lab/updater-source.cjs');
const swapMod = require('../lab/updater-swap.cjs');
const { UpdateState, createDesktopUpdater } = require('../lab/updater-desktop.cjs');
const cliUpdate = require('../lab/cli-update.cjs');

function makeTempDir(t, prefix = 'agy-updater-test-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function createMinimalAsar(pkgJson) {
  const payload = Buffer.from(JSON.stringify(pkgJson), 'utf8');
  const header = Buffer.from(JSON.stringify({
    files: { 'package.json': { size: payload.length, offset: '0' } },
  }), 'utf8');
  const pad = (4 - (header.length % 4)) % 4;
  const paddedHeader = Buffer.concat([header, Buffer.alloc(pad)]);
  const prefix = Buffer.alloc(16);
  prefix.writeUInt32LE(4, 0);
  prefix.writeUInt32LE(paddedHeader.length + 8, 4);
  prefix.writeUInt32LE(paddedHeader.length + 4, 8);
  prefix.writeUInt32LE(header.length, 12);
  return Buffer.concat([prefix, paddedHeader, payload]);
}

function createZipWithPython(zipPath, files) {
  const spec = Object.entries(files);
  execFileSync('python3', ['-c', `
import json, sys, zipfile
from pathlib import Path
out = Path(sys.argv[1])
entries = json.loads(sys.argv[2])
with zipfile.ZipFile(out, "w", compression=zipfile.ZIP_DEFLATED) as zf:
    for name, content in entries:
        zf.writestr(name, content)
`, zipPath, JSON.stringify(spec)]);
}

async function startServer(t, handler) {
  const server = http.createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  return `http://127.0.0.1:${server.address().port}`;
}

test('version comparison and URL allowlist enforce HTTPS and trusted hosts', () => {
  assert.equal(core.compareVersions('0.9.6', '0.9.6'), 0);
  assert.equal(core.compareVersions('v0.10.0', '0.9.6'), 1);
  assert.equal(core.compareVersions('2.37.0', '2.38.0'), -1);
  assert.equal(core.compareVersions('0.9.7-test.1', '0.9.6'), 1);
  assert.equal(core.compareVersions('0.9.7-test.2', '0.9.7-test.1'), 1);
  assert.equal(core.compareVersions('0.9.7', '0.9.7-test.2'), 1);
  assert.equal(core.compareVersions('0.9.7-test.1', '0.9.7-test.1'), 0);
  assert.doesNotThrow(() => core.assertAllowedUrl('https://github.com/Fanch-hui/agy-lab/releases/latest'));
  assert.throws(() => core.assertAllowedUrl('http://github.com/Fanch-hui/agy-lab'), /仅允许 HTTPS/);
  assert.throws(() => core.assertAllowedUrl('https://evil.example/file.zip'), /不在允许列表/);
  assert.throws(() => core.assertAllowedUrl('https://user:pass@github.com/x'), /凭据/);
  assert.doesNotThrow(() => core.assertAllowedUrl('http://127.0.0.1:8080/a', { allowLoopback: true }));
});

test('evaluateDesktopUpdate picks minimal assets and detects source, zh, and version states', () => {
  const hash = 'a'.repeat(64);
  const release = core.normalizeManifest({
    labVersion: '0.10.0',
    supportedAntigravity: {
      'darwin-arm64': ['2.37.0', '2.38.0'],
      'win32-x64': ['2.38.0'],
      'linux-x64': ['2.38.0'],
    },
    zhCompatible: ['2.37.0'],
    sshServerVersion: '2.38.0',
    assets: {
      [core.DESKTOP_ASSETS.lite]: { sha256: hash, size: 3600000 },
      [core.DESKTOP_ASSETS.full]: { sha256: hash, size: 245000000 },
      [core.DESKTOP_ASSETS.googleImport]: { sha256: hash, size: 245000500 },
    },
  });

  // Lite macOS gets 3.6MB Lite zip
  const lite = core.evaluateDesktopUpdate({
    buildInfo: { labVersion: '0.9.6', antigravityVersion: '2.38.0', platform: 'darwin', arch: 'arm64', zh: false, ssh: false, wsl: false, googleImport: false },
    release,
    localSource: { path: '/Applications/Antigravity.app', version: '2.38.0' },
  });
  assert.equal(lite.status, 'update-available');
  assert.equal(lite.asset.name, core.DESKTOP_ASSETS.lite);

  // macOS Full with cached linux-server reuses cache and only downloads Lite zip!
  const macCached = core.evaluateDesktopUpdate({
    buildInfo: { labVersion: '0.9.6', antigravityVersion: '2.38.0', platform: 'darwin', arch: 'arm64', zh: true, ssh: true, wsl: false, googleImport: true },
    release,
    localSource: { path: '/Applications/Antigravity.app', version: '2.38.0' },
    hasCachedLinuxServer: true,
    hasLocalGoogleOAuth: true,
  });
  assert.equal(macCached.status, 'update-available');
  assert.equal(macCached.asset.name, core.DESKTOP_ASSETS.lite);
  assert.equal(macCached.zhIncompatible, true);

  // macOS Full without cached linux-server downloads Full zip
  const macUncached = core.evaluateDesktopUpdate({
    buildInfo: { labVersion: '0.9.6', antigravityVersion: '2.38.0', platform: 'darwin', arch: 'arm64', zh: false, ssh: true, wsl: false, googleImport: false },
    release,
    localSource: { path: '/Applications/Antigravity.app', version: '2.38.0' },
    hasCachedLinuxServer: false,
  });
  assert.equal(macUncached.asset.name, core.DESKTOP_ASSETS.full);

  // Linux desktop Full uses local server, so downloads Lite zip
  const linuxFull = core.evaluateDesktopUpdate({
    buildInfo: { labVersion: '0.9.6', antigravityVersion: '2.38.0', platform: 'linux', arch: 'x64', zh: false, ssh: true, wsl: false, googleImport: false },
    release,
    localSource: { path: '/opt/Antigravity', version: '2.38.0' },
  });
  assert.equal(linuxFull.asset.name, core.DESKTOP_ASSETS.lite);

  // Same Lab version, but local official Antigravity upgraded 2.37 -> 2.38 triggers rebuild
  const sourceUpgraded = core.evaluateDesktopUpdate({
    buildInfo: { labVersion: '0.10.0', antigravityVersion: '2.37.0', platform: 'darwin', arch: 'arm64', zh: false, ssh: false, wsl: false, googleImport: false },
    release,
    localSource: { path: '/Applications/Antigravity.app', version: '2.38.0' },
  });
  assert.equal(sourceUpgraded.status, 'update-available');
  assert.equal(sourceUpgraded.reason, 'antigravity');

  // Unsupported local Antigravity version blocks safely
  const unsupported = core.evaluateDesktopUpdate({
    buildInfo: { labVersion: '0.9.6', antigravityVersion: '2.38.0', platform: 'darwin', arch: 'arm64', zh: false, ssh: false, wsl: false, googleImport: false },
    release,
    localSource: { path: '/Applications/Antigravity.app', version: '2.99.0' },
  });
  assert.equal(unsupported.status, 'source-unsupported');
});

test('fetchLatestRelease falls back to GitHub API and downloadVerifiedFile checks SHA-256', async t => {
  const dir = makeTempDir(t);
  const payload = Buffer.from('verified-update-archive-bytes');
  const digest = sha256(payload);
  let baseUrl = '';
  baseUrl = await startServer(t, (req, res) => {
    if (req.url === '/manifest.json') {
      res.writeHead(404);
      return res.end('missing');
    }
    if (req.url === '/api/latest') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({
        tag_name: 'v0.10.1',
        html_url: 'https://github.com/Fanch-hui/agy-lab/releases/tag/v0.10.1',
        body: 'Bug fixes',
        assets: [{
          name: core.DESKTOP_ASSETS.lite,
          size: payload.length,
          digest: `sha256:${digest}`,
          browser_download_url: `${baseUrl}/redirect`,
        }],
      }));
    }
    if (req.url === '/redirect') {
      res.writeHead(302, { location: `${baseUrl}/file.zip` });
      return res.end();
    }
    if (req.url === '/file.zip') {
      res.writeHead(200, { 'content-length': String(payload.length) });
      return res.end(payload);
    }
    res.writeHead(404);
    res.end();
  });

  const release = await core.fetchLatestRelease({
    manifestUrl: `${baseUrl}/manifest.json`,
    apiUrl: `${baseUrl}/api/latest`,
    allowLoopback: true,
  });
  assert.equal(release.source, 'github-api');
  assert.equal(release.labVersion, '0.10.1');
  assert.equal(release.assets[core.DESKTOP_ASSETS.lite].sha256, digest);

  const dest = path.join(dir, 'downloaded.zip');
  const downloaded = await core.downloadVerifiedFile(release.assets[core.DESKTOP_ASSETS.lite].url, dest, {
    expectedSha256: digest,
    allowLoopback: true,
  });
  assert.equal(downloaded.sha256, digest);
  assert.deepEqual(fs.readFileSync(dest), payload);

  const badDest = path.join(dir, 'bad.zip');
  await assert.rejects(
    core.downloadVerifiedFile(`${baseUrl}/file.zip`, badDest, { expectedSha256: '0'.repeat(64), allowLoopback: true }),
    /SHA-256 校验不匹配/,
  );
  assert.equal(fs.existsSync(badDest), false);
});

test('fetchLatestRelease selects highest non-draft prerelease and loads its manifest when enabled', async t => {
  const hash = 'b'.repeat(64);
  let baseUrl = '';
  baseUrl = await startServer(t, (req, res) => {
    if (req.url === '/releases') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify([
        { tag_name: 'v0.9.8-draft.1', draft: true, prerelease: true, assets: [] },
        {
          tag_name: 'v0.9.7-test.1',
          draft: false,
          prerelease: true,
          assets: [{ name: 'update-manifest.json', browser_download_url: `${baseUrl}/pre-manifest.json` }],
        },
        { tag_name: 'v0.9.6', draft: false, prerelease: false, assets: [] },
      ]));
    }
    if (req.url === '/pre-manifest.json') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({
        labVersion: '0.9.7-test.1',
        supportedAntigravity: { 'darwin-arm64': ['2.38.0'] },
        assets: { [core.DESKTOP_ASSETS.lite]: { sha256: hash, size: 3600000 } },
      }));
    }
    res.writeHead(404);
    res.end();
  });

  const release = await core.fetchLatestRelease({
    releasesListUrl: `${baseUrl}/releases`,
    includePrerelease: true,
    allowLoopback: true,
  });
  assert.equal(release.labVersion, '0.9.7-test.1');
  assert.equal(release.prerelease, true);
  assert.equal(release.source, 'manifest');
  assert.equal(release.assets[core.DESKTOP_ASSETS.lite].sha256, hash);
});

test('updater-source parses ASAR version, official app bundle, and detects translocated macOS apps', async t => {
  const dir = makeTempDir(t);
  const asarFile = path.join(dir, 'app.asar');
  fs.writeFileSync(asarFile, createMinimalAsar({ name: 'antigravity', version: '2.38.0' }));
  assert.equal(sourceMod.readAsarPackageVersion(asarFile), '2.38.0');

  const macApp = path.join(dir, 'Antigravity.app');
  fs.mkdirSync(path.join(macApp, 'Contents', 'Resources'), { recursive: true });
  fs.writeFileSync(path.join(macApp, 'Contents', 'Resources', 'app.asar'), fs.readFileSync(asarFile));
  fs.writeFileSync(path.join(macApp, 'Contents', 'Info.plist'), `<?xml version="1.0"?>
<plist version="1.0"><dict>
  <key>CFBundleIdentifier</key><string>com.google.antigravity</string>
  <key>CFBundleShortVersionString</key><string>2.38.0</string>
</dict></plist>`);
  const inspected = await sourceMod.inspectOfficialSource(macApp, 'darwin');
  assert.deepEqual(inspected, { path: macApp, version: '2.38.0' });

  const translocated = sourceMod.detectTargetPath({
    platform: 'darwin',
    appPath: '/private/var/folders/xx/AppTranslocation/1234/d/Antigravity Lab.app/Contents/Resources/app.asar',
  });
  assert.equal(translocated.translocated, true);
});

test('desktop updater state machine drives native states from check through download, build, and swap', async t => {
  const dir = makeTempDir(t);
  const labDir = path.join(dir, 'lab');
  const userData = path.join(dir, 'userData');
  const installParent = path.join(dir, 'apps');
  const targetApp = path.join(installParent, process.platform === 'darwin' ? 'Antigravity Lab.app' : 'Antigravity Lab');
  fs.mkdirSync(labDir, { recursive: true });
  fs.mkdirSync(userData, { recursive: true });
  fs.mkdirSync(targetApp, { recursive: true });
  fs.copyFileSync(path.resolve(__dirname, '../lab/updater-swap.py'), path.join(labDir, 'updater-swap.py'));
  fs.writeFileSync(path.join(labDir, 'build-info.json'), JSON.stringify({
    labVersion: '0.9.6',
    antigravityVersion: '2.38.0',
    platform: process.platform,
    arch: process.arch,
    zh: false,
    ssh: false,
    wsl: false,
    googleImport: false,
  }));

  const zipPath = path.join(dir, 'release.zip');
  createZipWithPython(zipPath, {
    'Antigravity-Lab-Installer/scripts/update_build.py': '#!/usr/bin/env python3\nprint("stub")\n',
  });
  const zipBytes = fs.readFileSync(zipPath);
  const zipSha = sha256(zipBytes);

  let baseUrl = '';
  baseUrl = await startServer(t, (req, res) => {
    if (req.url === '/manifest.json') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({
        labVersion: '0.10.0',
        supportedAntigravity: { [`${process.platform}-${process.arch}`]: ['2.38.0'] },
        notes: 'Built-in updater',
        assets: {
          [core.DESKTOP_ASSETS.lite]: {
            name: core.DESKTOP_ASSETS.lite,
            size: zipBytes.length,
            sha256: zipSha,
            url: `${baseUrl}/lite.zip`,
          },
        },
      }));
    }
    if (req.url === '/lite.zip') {
      res.writeHead(200, { 'content-length': String(zipBytes.length) });
      return res.end(zipBytes);
    }
    res.writeHead(404);
    res.end();
  });

  const states = [];
  const menuUpdates = [];
  let lastState = { type: UpdateState.Idle };
  let preparedQuit = false;
  let quitCalled = false;
  let launchedSwap = null;

  const updater = createDesktopUpdater({
    labDir,
    platform: process.platform,
    getUserData: () => userData,
    getAppPath: () => path.join(targetApp, 'Contents', 'Resources', 'app.asar'),
    getExecPath: () => path.join(targetApp, 'Antigravity Lab'),
    quitApp: () => { quitCalled = true; },
    prepareQuit: () => { preparedQuit = true; },
    fetchImpl: fetch,
    syncMenu: item => menuUpdates.push(item),
    allowLoopback: true,
    manifestUrl: `${baseUrl}/manifest.json`,
    apiUrl: null,
    initialDelayMs: 60000,
    sourceFinder: async () => ({ path: path.join(dir, 'official'), version: '2.38.0' }),
    targetDetector: () => ({ path: targetApp, translocated: false, relaunch: targetApp }),
    targetWriteCheck: () => true,
    buildRunner: async (_py, _script, args) => {
      const stagedArg = args[args.indexOf('--output-staged') + 1];
      fs.mkdirSync(stagedArg, { recursive: true });
      fs.writeFileSync(path.join(stagedArg, 'marker'), '0.10.0');
      return { staged: stagedArg, labVersion: '0.10.0', antigravityVersion: '2.38.0' };
    },
    swapLauncher: payload => { launchedSwap = payload; },
    dialogs: {
      promptConfirmUpdate: async () => true,
      promptReadyRestart: async () => true,
      showBuildError: async msg => { throw new Error(`Unexpected build error: ${msg}`); },
      showWarning: async (_t, msg) => { throw new Error(`Unexpected warning: ${msg}`); },
    },
  });

  updater.initAutoUpdater(false, { getSetting: async () => false }, {
    broadcastState: s => { lastState = s; states.push(s.type); },
    getLastState: () => lastState,
  });

  await updater.checkForUpdates(false);
  assert.deepEqual(states, [UpdateState.CheckingForUpdates, UpdateState.Downloaded]);
  assert.equal(updater.getHostUpdateStatus().updateAvailable, true);

  await updater.applyUpdate();
  assert.deepEqual(states, [
    UpdateState.CheckingForUpdates,
    UpdateState.Downloaded,
    UpdateState.Downloading,
    UpdateState.Updating,
    UpdateState.Ready,
  ]);
  assert.match(menuUpdates.at(-1).label, /重启以更新/);

  await updater.quitAndInstall();
  assert.equal(preparedQuit, true);
  assert.equal(quitCalled, true);
  assert.ok(launchedSwap && fs.existsSync(launchedSwap.planPath) && fs.existsSync(launchedSwap.helperPath));
  const plan = JSON.parse(fs.readFileSync(launchedSwap.planPath, 'utf8'));
  assert.equal(plan.target, targetApp);
  assert.equal(plan.toVersion, '0.10.0');
});

test('consumeSwapResult deletes old backup after success and reports rollback failures', t => {
  const dir = makeTempDir(t);
  const userData = path.join(dir, 'userData');
  const backup = path.join(dir, '.agy-lab-backup-0.9.6');
  fs.mkdirSync(backup, { recursive: true });
  fs.mkdirSync(swapMod.updaterDir(userData), { recursive: true });
  fs.writeFileSync(path.join(swapMod.updaterDir(userData), swapMod.RESULT_FILE), JSON.stringify({
    status: 'succeeded', backup, fromVersion: '0.9.6', toVersion: '0.10.0',
  }));
  const ok = swapMod.consumeSwapResult(userData);
  assert.equal(ok.status, 'succeeded');
  assert.equal(fs.existsSync(backup), false);
  assert.equal(swapMod.consumeSwapResult(userData), null);

  fs.writeFileSync(path.join(swapMod.updaterDir(userData), swapMod.RESULT_FILE), JSON.stringify({
    status: 'rolled_back', rolledBack: true, error: 'EBUSY',
  }));
  const failed = swapMod.consumeSwapResult(userData);
  assert.equal(failed.status, 'rolled_back');
  assert.equal(failed.rolledBack, true);
});

test('CLI updater checks, downloads verified zip, and updates an installed portable CLI in place', {
  skip: process.platform === 'win32',
}, async t => {
  const dir = makeTempDir(t);
  const officialAgy = path.join(dir, 'official', 'agy');
  fs.mkdirSync(path.dirname(officialAgy), { recursive: true });
  fs.writeFileSync(officialAgy, "#!/bin/sh\nprintf '1.5.16\\n'\n", { mode: 0o755 });

  const cliDir = path.join(dir, 'installed-cli');
  const dataDir = path.join(dir, 'cli-data');
  fs.mkdirSync(path.join(cliDir, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(cliDir, 'install.json'), JSON.stringify({
    product: 'Antigravity Lab CLI', version: '1.5.16', labVersion: '0.9.6', googleLogin: false, portable: true,
  }));
  fs.writeFileSync(path.join(cliDir, 'user-note.txt'), 'keep-me');

  // Build a real CLI installer zip containing the real install_cli.py + minimal stub launcher
  const repoRoot = path.resolve(__dirname, '..');
  const zipPath = path.join(dir, core.CLI_ASSET);
  const zipFiles = {
    'Antigravity-Lab-CLI-Installer/package.json': JSON.stringify({ name: 'agy-lab', version: '0.10.0' }),
    'Antigravity-Lab-CLI-Installer/lab/cli-launcher.cjs': "console.log('v0.10.0-updated');\n",
  };
  for (const script of [
    'install_cli.py', 'bundle_cli.py', 'bundle_cli_linux.py', 'bundle_cli_windows.py',
    'bundle_binary.py', 'bundle_context.py', 'bundle_login.py',
  ]) {
    zipFiles[`Antigravity-Lab-CLI-Installer/scripts/${script}`] =
      fs.readFileSync(path.join(repoRoot, 'scripts', script), 'utf8');
  }
  createZipWithPython(zipPath, zipFiles);
  const zipBytes = fs.readFileSync(zipPath);
  const zipSha = sha256(zipBytes);

  let baseUrl = '';
  baseUrl = await startServer(t, (req, res) => {
    if (req.url === '/manifest.json') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({
        labVersion: '0.10.0',
        cliSupportedVersion: '1.5.16',
        assets: {
          [core.CLI_ASSET]: { name: core.CLI_ASSET, size: zipBytes.length, sha256: zipSha, url: `${baseUrl}/cli.zip` },
        },
      }));
    }
    if (req.url === '/cli.zip') {
      res.writeHead(200, { 'content-length': String(zipBytes.length) });
      return res.end(zipBytes);
    }
    res.writeHead(404);
    res.end();
  });

  const makeBuffer = () => {
    let text = '';
    return { write: s => { text += s; }, read: () => text };
  };

  // --check reports update without mutating install
  const checkOut = makeBuffer();
  const checkCode = await cliUpdate.runCliUpdate(['--check', '--source', officialAgy], {
    directory: cliDir,
    dataDir,
    installInfo: JSON.parse(fs.readFileSync(path.join(cliDir, 'install.json'), 'utf8')),
    manifestUrl: `${baseUrl}/manifest.json`,
    apiUrl: null,
    allowLoopback: true,
    stdout: checkOut,
    stderr: makeBuffer(),
  });
  assert.equal(checkCode, 0);
  assert.match(checkOut.read(), /发现可用更新：AGY Lab CLI v0\.10\.0/);
  assert.match(cliUpdate.cachedUpdateNotice(dataDir, { labVersion: '0.9.6' }), /agy-lab update/);

  // Full in-place update applies new launcher, records labVersion, keeps user-note.txt
  const out = makeBuffer();
  const code = await cliUpdate.runCliUpdate(['--source', officialAgy], {
    directory: cliDir,
    dataDir,
    installInfo: JSON.parse(fs.readFileSync(path.join(cliDir, 'install.json'), 'utf8')),
    manifestUrl: `${baseUrl}/manifest.json`,
    apiUrl: null,
    allowLoopback: true,
    stdout: out,
    stderr: makeBuffer(),
  });
  assert.equal(code, 0);
  assert.match(out.read(), /已更新至 AGY Lab CLI v0\.10\.0/);
  assert.equal(fs.readFileSync(path.join(cliDir, 'cli-launcher.cjs'), 'utf8'), "console.log('v0.10.0-updated');\n");
  assert.equal(fs.readFileSync(path.join(cliDir, 'user-note.txt'), 'utf8'), 'keep-me');
  assert.equal(JSON.parse(fs.readFileSync(path.join(cliDir, 'install.json'), 'utf8')).labVersion, '0.10.0');
  assert.equal(cliUpdate.cachedUpdateNotice(dataDir, { labVersion: '0.10.0' }), null);
});

function trackProcessErrors(t) {
  const errors = [];
  const onUncaught = err => errors.push({ kind: 'uncaughtException', err });
  const onUnhandled = err => errors.push({ kind: 'unhandledRejection', err });
  process.prependListener('uncaughtException', onUncaught);
  process.prependListener('unhandledRejection', onUnhandled);
  t.after(() => {
    process.removeListener('uncaughtException', onUncaught);
    process.removeListener('unhandledRejection', onUnhandled);
  });
  return errors;
}

function createFakeNet(handler) {
  return {
    request({ method = 'GET', url, redirect = 'manual' }) {
      const req = new EventEmitter();
      req.headers = {};
      req.setHeader = (k, v) => { req.headers[k] = v; };
      req.aborted = false;
      req.abort = () => { req.aborted = true; };
      req.followRedirect = () => {};
      req.end = () => handler(req, { method, url, redirect });
      return req;
    },
  };
}

test('createElectronFetch discards 404 responses safely when AbortSignal.timeout later expires', async t => {
  const keepAlive = setTimeout(() => {}, 5000);
  t.after(() => clearTimeout(keepAlive));
  const processErrors = trackProcessErrors(t);
  const fetchImpl = swapMod.createElectronFetch(createFakeNet(req => {
    queueMicrotask(() => {
      const res = new PassThrough();
      res.statusCode = 404;
      res.headers = { 'content-type': 'application/json' };
      req.emit('response', res);
      res.end('{"message":"Not Found"}');
    });
  }));

  await assert.rejects(
    core.fetchLatestRelease({
      fetchImpl,
      manifestUrl: 'https://github.com/cocihateu/agy-lab/releases/latest/download/update-manifest.json',
      apiUrl: 'https://api.github.com/repos/cocihateu/agy-lab/releases/latest',
      signal: AbortSignal.timeout(80),
    }),
    /尚未发布 AGY Lab 版本（HTTP 404）/,
  );

  await new Promise(resolve => setTimeout(resolve, 250));
  assert.deepEqual(processErrors, []);
});

test('createElectronFetch handles stalled streams across unconsumed, json(), and downloadVerifiedFile() without uncaught errors', async t => {
  const keepAlive = setTimeout(() => {}, 5000);
  t.after(() => clearTimeout(keepAlive));
  const processErrors = trackProcessErrors(t);
  const dir = makeTempDir(t);
  const activeResponses = [];
  const fetchImpl = swapMod.createElectronFetch(createFakeNet(req => {
    queueMicrotask(() => {
      const res = new PassThrough();
      res.statusCode = 200;
      res.headers = { 'content-type': 'application/json' };
      activeResponses.push(res);
      req.emit('response', res);
      res.write('{"partial":');
    });
  }));
  t.after(() => {
    for (const res of activeResponses) {
      if (!res.destroyed) res.destroy();
    }
  });

  // 1. Unconsumed response discarded while AbortSignal.timeout fires
  const discarded = await fetchImpl('https://github.com/cocihateu/agy-lab/releases/latest', {
    signal: AbortSignal.timeout(60),
  });
  assert.equal(discarded.status, 200);
  await new Promise(resolve => setTimeout(resolve, 120));
  assert.equal(typeof discarded.body.cancel, 'function');

  // 2. Active response.json() rejects with TimeoutError
  const resForJson = await fetchImpl('https://github.com/cocihateu/agy-lab/releases/latest', {
    signal: AbortSignal.timeout(60),
  });
  await assert.rejects(resForJson.json(), err => err?.name === 'TimeoutError');

  // 3. Active downloadVerifiedFile() pipeline rejects cleanly and cleans temp files
  const dest = path.join(dir, 'stalled.zip');
  await assert.rejects(
    core.downloadVerifiedFile('https://github.com/cocihateu/agy-lab/releases/download/v0.1.0/a.zip', dest, {
      expectedSha256: 'a'.repeat(64),
      fetchImpl,
      signal: AbortSignal.timeout(60),
    }),
    err => err?.name === 'TimeoutError',
  );
  assert.equal(fs.readdirSync(dir).length, 0);

  await new Promise(resolve => setTimeout(resolve, 150));
  assert.deepEqual(processErrors, []);
});

test('createElectronFetch propagates pre-read response stream errors to json() and pipeline() without leaking exceptions', async t => {
  const processErrors = trackProcessErrors(t);
  const dir = makeTempDir(t);
  const fetchImpl = swapMod.createElectronFetch(createFakeNet(req => {
    queueMicrotask(() => {
      const res = new PassThrough();
      res.statusCode = 200;
      res.headers = { 'content-type': 'application/json' };
      req.emit('response', res);
      res.emit('error', new Error('upstream reset'));
    });
  }));

  const resJson = await fetchImpl('https://github.com/cocihateu/agy-lab/releases/latest', {});
  await new Promise(resolve => setTimeout(resolve, 20));
  await assert.rejects(resJson.json(), /upstream reset/);

  const dest = path.join(dir, 'reset.zip');
  await assert.rejects(
    core.downloadVerifiedFile('https://github.com/cocihateu/agy-lab/releases/download/v0.1.0/a.zip', dest, {
      expectedSha256: 'b'.repeat(64),
      fetchImpl,
    }),
    /upstream reset/,
  );

  await new Promise(resolve => setTimeout(resolve, 100));
  assert.deepEqual(processErrors, []);
});

// A transport that ignores the abort signal leaves pipeline() itself as the only abort listener,
// which is the path that surfaced AbortError instead of TimeoutError on Node 22 in CI.
function stalledDownload(t) {
  const streams = [];
  const state = { cancelled: 0 };
  const fetchImpl = async () => {
    const body = new PassThrough();
    body.write('{"partial":');
    streams.push(body);
    body.cancel = async () => {
      state.cancelled += 1;
      if (!body.destroyed) body.destroy();
    };
    return { ok: true, status: 200, headers: { get: () => null }, body };
  };
  t.after(() => {
    for (const body of streams) {
      if (!body.destroyed) body.destroy();
    }
  });
  return { fetchImpl, state };
}

test('downloadVerifiedFile unwraps pipeline abort reason to TimeoutError, preserves AbortError, and cancels response body', async t => {
  const keepAlive = setTimeout(() => {}, 5000);
  t.after(() => clearTimeout(keepAlive));
  const processErrors = trackProcessErrors(t);
  const dir = makeTempDir(t);
  const url = 'https://github.com/cocihateu/agy-lab/releases/download/v0.1.0/a.zip';

  // 1. An internal timeout must surface as TimeoutError, like fetch() and response.json() do
  const timedOut = stalledDownload(t);
  await assert.rejects(
    core.downloadVerifiedFile(url, path.join(dir, 'timeout.zip'), {
      expectedSha256: 'a'.repeat(64), fetchImpl: timedOut.fetchImpl, timeoutMs: 40,
    }),
    err => err?.name === 'TimeoutError',
  );
  assert.equal(timedOut.state.cancelled, 1);
  assert.equal(fs.readdirSync(dir).length, 0);

  // 2. An explicit cancellation keeps AbortError
  const aborted = stalledDownload(t);
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 20);
  await assert.rejects(
    core.downloadVerifiedFile(url, path.join(dir, 'cancelled.zip'), {
      expectedSha256: 'a'.repeat(64), fetchImpl: aborted.fetchImpl, signal: controller.signal,
    }),
    err => err?.name === 'AbortError',
  );
  assert.equal(aborted.state.cancelled, 1);
  assert.equal(fs.readdirSync(dir).length, 0);

  // 3. A non-Error abort reason is never thrown as a bare value
  const plainReason = stalledDownload(t);
  const plainController = new AbortController();
  setTimeout(() => plainController.abort('plain-reason'), 20);
  await assert.rejects(
    core.downloadVerifiedFile(url, path.join(dir, 'plain.zip'), {
      expectedSha256: 'a'.repeat(64), fetchImpl: plainReason.fetchImpl, signal: plainController.signal,
    }),
    err => err instanceof Error && err.name === 'AbortError',
  );
  assert.equal(plainReason.state.cancelled, 1);
  assert.equal(fs.readdirSync(dir).length, 0);

  await new Promise(resolve => setTimeout(resolve, 100));
  assert.deepEqual(processErrors, []);
});
