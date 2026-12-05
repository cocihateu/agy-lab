'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync, spawn } = require('node:child_process');
const { PassThrough } = require('node:stream');

const RESULT_FILE = 'last-result.json';
const PLAN_FILE = 'swap-plan.json';
const HELPER_FILE = 'swap_helper.py';
const LOG_FILE = 'swap.log';

function updaterDir(userData) {
  return path.join(userData, 'updater');
}

function stageSwapHelper(userData, helperSource = path.join(__dirname, 'updater-swap.py')) {
  const dir = updaterDir(userData);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const dest = path.join(dir, HELPER_FILE);
  fs.writeFileSync(dest, fs.readFileSync(helperSource), { mode: 0o700 });
  return dest;
}

function isMacLauncherPid(pid) {
  try {
    const comm = execFileSync('ps', ['-p', String(pid), '-o', 'comm='], {
      encoding: 'utf8',
      timeout: 2000,
    }).trim();
    return path.basename(comm) === 'AGYLabLauncher';
  } catch {
    return false;
  }
}

function collectWatchPids(platform = process.platform) {
  const pids = [process.pid];
  if (platform === 'darwin' && Number.isInteger(process.ppid) && process.ppid > 1 && isMacLauncherPid(process.ppid)) {
    pids.push(process.ppid);
  }
  return pids;
}

function prepareSwapPlan({
  userData,
  targetPath,
  stagedPath,
  stagingRoot,
  relaunchPath,
  fromVersion,
  toVersion,
  platform = process.platform,
  pids = collectWatchPids(platform),
  relaunchOnFailure = true,
}) {
  const dir = updaterDir(userData);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stamp = `${Date.now()}-${process.pid}`;
  const backupName = `.agy-lab-backup-${String(fromVersion || 'prev').replace(/[^a-zA-Z0-9._-]/g, '_')}-${stamp}`;
  const backup = path.join(path.dirname(targetPath), backupName);
  const resultFile = path.join(dir, RESULT_FILE);
  const plan = {
    platform,
    pids,
    target: targetPath,
    staged: stagedPath,
    stagingRoot,
    backup,
    relaunch: relaunchPath,
    resultFile,
    fromVersion,
    toVersion,
    relaunchOnFailure,
  };
  const planPath = path.join(dir, PLAN_FILE);
  fs.writeFileSync(planPath, JSON.stringify(plan, null, 2) + '\n', { mode: 0o600 });
  return { planPath, plan, logPath: path.join(dir, LOG_FILE) };
}

function launchSwapHelper({ pythonCmd, helperPath, planPath, workDir, logPath }) {
  fs.mkdirSync(workDir, { recursive: true, mode: 0o700 });
  const logFd = fs.openSync(logPath, 'w', 0o600);
  try {
    const child = spawn(pythonCmd.command, [...pythonCmd.args, helperPath, '--plan', planPath], {
      cwd: workDir,
      detached: true,
      stdio: ['ignore', logFd, logFd],
      windowsHide: true,
    });
    child.unref();
    return child;
  } finally {
    fs.closeSync(logFd);
  }
}

function removeIfExists(targetPath) {
  if (!targetPath || typeof targetPath !== 'string') return;
  try {
    if (fs.existsSync(targetPath)) {
      fs.rmSync(targetPath, { recursive: true, force: true });
    }
  } catch { /* ignore */ }
}

function cleanupStaleStaging(parentDir) {
  if (!parentDir) return;
  try {
    for (const entry of fs.readdirSync(parentDir)) {
      if (entry.startsWith('.agy-lab-staging-')) {
        removeIfExists(path.join(parentDir, entry));
      }
    }
  } catch { /* ignore */ }
}

function consumeSwapResult(userData) {
  const dir = updaterDir(userData);
  const file = path.join(dir, RESULT_FILE);
  if (!fs.existsSync(file)) return null;
  let result = null;
  try {
    result = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    result = null;
  }
  try { fs.unlinkSync(file); } catch { /* ignore */ }
  if (!result || typeof result !== 'object') return null;
  if (result.status === 'succeeded') {
    removeIfExists(result.backup);
    removeIfExists(result.stagingRoot);
  }
  return { ...result, logPath: path.join(dir, LOG_FILE) };
}

function wrapGoogleOAuthForBuild(labDir, tempDir) {
  const existing = path.join(labDir, 'google-oauth-client.json');
  if (!fs.existsSync(existing)) return null;
  const parsed = JSON.parse(fs.readFileSync(existing, 'utf8'));
  const wrapped = parsed?.installed ? parsed : { installed: parsed };
  const file = path.join(tempDir, 'google-oauth-client.json');
  fs.writeFileSync(file, JSON.stringify(wrapped), { mode: 0o600 });
  return file;
}

function runUpdateBuild(pythonCmd, scriptPath, args, env, logStream, { signal, onStage } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(pythonCmd.command, [...pythonCmd.args, scriptPath, ...args], {
      env,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const abort = () => {
      try { child.kill('SIGTERM'); } catch { /* ignore */ }
    };
    if (signal?.aborted) {
      abort();
      reject(signal.reason || new Error('更新已取消。'));
      return;
    }
    signal?.addEventListener('abort', abort, { once: true });

    let buffer = '';
    let stderrTail = '';
    let donePayload = null;
    let errorMessage = null;
    child.stdout.on('data', chunk => {
      const text = chunk.toString('utf8');
      logStream.write(text);
      buffer += text;
      let newline;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (!line.startsWith('{')) continue;
        try {
          const event = JSON.parse(line);
          if (event.stage === 'done') donePayload = event;
          else if (event.stage === 'error') errorMessage = event.message;
          else onStage?.(event);
        } catch { /* ignore */ }
      }
    });
    child.stderr.on('data', chunk => {
      const text = chunk.toString('utf8');
      logStream.write(text);
      stderrTail = (stderrTail + text).slice(-4000);
    });
    child.once('error', error => {
      signal?.removeEventListener('abort', abort);
      reject(error);
    });
    child.once('close', code => {
      signal?.removeEventListener('abort', abort);
      if (signal?.aborted) reject(signal.reason || new Error('更新已取消。'));
      else if (code === 0 && donePayload) resolve(donePayload);
      else reject(new Error(errorMessage || stderrTail.trim() || `更新构建失败（退出码 ${code}）。`));
    });
  });
}

async function resolveProxyEnv(resolveProxy, urls) {
  if (typeof resolveProxy !== 'function') return {};
  for (const url of urls) {
    try {
      const result = await resolveProxy(url);
      const entry = String(result || '').split(';').map(part => part.trim()).find(part =>
        /^PROXY\s+/i.test(part) || /^HTTPS\s+/i.test(part));
      if (!entry) continue;
      const [scheme, hostPort] = entry.split(/\s+/);
      if (!hostPort) continue;
      const proxyUrl = `${scheme.toUpperCase() === 'HTTPS' ? 'https' : 'http'}://${hostPort}`;
      return { HTTPS_PROXY: proxyUrl, https_proxy: proxyUrl, HTTP_PROXY: proxyUrl, http_proxy: proxyUrl };
    } catch { /* ignore */ }
  }
  return {};
}

function createElectronFetch(net) {
  return (url, { method = 'GET', headers = {}, redirect = 'manual', signal } = {}) => new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason || new Error('请求已取消。'));
      return;
    }
    const request = net.request({ method, url, redirect });
    for (const [key, value] of Object.entries(headers)) {
      if (value !== undefined) request.setHeader(key, String(value));
    }
    let settled = false;
    const cleanup = () => signal?.removeEventListener('abort', onAbort);
    const finish = fn => value => {
      if (settled) return;
      settled = true;
      cleanup();
      fn(value);
    };
    const onAbort = () => {
      try { request.abort(); } catch { /* ignore */ }
      finish(reject)(signal.reason || new Error('请求已取消。'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    const makeHeaders = raw => ({
      get(name) {
        const value = raw?.[name.toLowerCase()];
        return Array.isArray(value) ? value[0] : (value ?? null);
      },
    });
    request.on('redirect', (statusCode, _method, redirectUrl, responseHeaders) => {
      if (redirect === 'manual') {
        try { request.abort(); } catch { /* ignore */ }
        finish(resolve)({
          ok: false,
          status: statusCode,
          headers: makeHeaders({ ...responseHeaders, location: redirectUrl }),
          body: null,
          json: async () => null,
        });
        return;
      }
      request.followRedirect();
    });
    request.on('response', response => {
      const status = response.statusCode;
      const wrappedHeaders = makeHeaders(response.headers);
      // Buffer synchronously so data/end emitted before the caller awaits body/json is never lost.
      const body = new PassThrough();
      let streamError = null;
      let responseEnded = false;
      const failBody = err => {
        if (!streamError) streamError = err;
        if (!body.destroyed) body.destroy(err);
      };
      // Prevent unhandled 'error' events when an unconsumed response body is aborted or errored.
      body.on('error', err => {
        if (!streamError) streamError = err;
      });
      const onStreamAbort = () => {
        if (responseEnded) return;
        try { request.abort(); } catch { /* ignore */ }
        failBody(signal?.reason || new Error('请求已取消。'));
      };
      const detachAbort = () => signal?.removeEventListener('abort', onStreamAbort);
      body.cancel = async () => {
        detachAbort();
        responseEnded = true;
        try { request.abort(); } catch { /* ignore */ }
        if (!body.destroyed) body.destroy();
      };
      signal?.addEventListener('abort', onStreamAbort, { once: true });
      body.once('close', detachAbort);
      body.once('end', detachAbort);
      response.once('end', () => {
        responseEnded = true;
        detachAbort();
      });
      response.once('close', () => {
        responseEnded = true;
        detachAbort();
      });
      response.on('error', err => {
        detachAbort();
        failBody(err);
      });
      response.pipe(body);
      finish(resolve)({
        ok: status >= 200 && status < 300,
        status,
        headers: wrappedHeaders,
        body,
        json: () => new Promise((resJson, rejJson) => {
          const initialError = streamError || body.errored;
          if (initialError) {
            rejJson(initialError);
            return;
          }
          if (body.destroyed && !body.readableEnded) {
            rejJson(new Error('响应流已关闭。'));
            return;
          }
          const chunks = [];
          body.on('data', chunk => chunks.push(chunk));
          body.on('end', () => {
            try { resJson(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
            catch (err) { rejJson(err); }
          });
          body.on('error', rejJson);
        }),
      });
    });
    request.on('error', finish(reject));
    request.end();
  });
}

module.exports = {
  HELPER_FILE,
  LOG_FILE,
  PLAN_FILE,
  RESULT_FILE,
  cleanupStaleStaging,
  collectWatchPids,
  consumeSwapResult,
  createElectronFetch,
  launchSwapHelper,
  prepareSwapPlan,
  resolveProxyEnv,
  runUpdateBuild,
  stageSwapHelper,
  updaterDir,
  wrapGoogleOAuthForBuild,
};
