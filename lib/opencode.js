'use strict';

const { spawn } = require('node:child_process');
const { registerChildGroup, unregisterChildGroup } = require('./process-registry');

/**
 * Invoke the OpenCode CLI (`opencode run [--model <m>] <prompt>`) in a target cwd
 * with streaming output capture, an idle watchdog, and a hard wall-clock cap.
 *
 * Testability: Set `MSL_OPENCODE_BIN` or pass `bin` / `spawnImpl` to mock OpenCode.
 */
function runOpenCode({
  prompt,
  model = '',
  cwd = process.cwd(),
  verbose = false,
  quiet = false,
  idleTimeoutMs = undefined,
  maxSessionMs = undefined,
  killGraceMs = undefined,
  env = process.env,
  bin = process.env.MSL_OPENCODE_BIN || 'opencode',
  extraArgs = [],
} = {}) {
  if (!prompt || !String(prompt).trim()) {
    return Promise.reject(new Error('opencode runner: prompt is empty'));
  }

  const args = ['run'];
  if (env.MSL_OPENCODE_STANDALONE !== '0') {
    args.push('--standalone');
  }
  if (env.MSL_OPENCODE_AUTO !== '0') {
    args.push('--auto');
  }
  if (model) {
    args.push('--model', model);
  }
  if (Array.isArray(extraArgs) && extraArgs.length > 0) {
    args.push(...extraArgs);
  }
  args.push(prompt);

  const timeoutMs =
    idleTimeoutMs !== undefined
      ? Number(idleTimeoutMs)
      : env.RALPH_ITERATION_IDLE_TIMEOUT_MS !== undefined
        ? Number(env.RALPH_ITERATION_IDLE_TIMEOUT_MS)
        : 900000;
  const wallCapMs =
    maxSessionMs !== undefined
      ? Number(maxSessionMs)
      : env.RALPH_ITERATION_MAX_DURATION_MS !== undefined
        ? Number(env.RALPH_ITERATION_MAX_DURATION_MS)
        : 1800000;
  const graceMs =
    killGraceMs !== undefined
      ? Number(killGraceMs)
      : env.RALPH_ITERATION_KILL_GRACE_MS !== undefined
        ? Number(env.RALPH_ITERATION_KILL_GRACE_MS)
        : 10000;
  const watchdogEnabled = Number.isFinite(timeoutMs) && timeoutMs > 0;
  const wallCapEnabled = Number.isFinite(wallCapMs) && wallCapMs > 0;

  if (verbose) {
    process.stderr.write(`[m-spec-and-loop] invoking: ${bin} ${args.slice(0, -1).join(' ')} <prompt> (cwd=${cwd})\n`);
  }

  const resolvedCwd = require('node:path').resolve(cwd);
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, {
      cwd: resolvedCwd,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...env, PWD: resolvedCwd },
    });
    registerChildGroup(child.pid);

    let stdout = '';
    let stderr = '';
    let watchdogFired = false;
    let watchdogReason = 'iteration_timeout_idle';
    let idleTimer = null;
    let wallTimer = null;
    const sessionStart = Date.now();
    let idleStart = sessionStart;
    const TAIL_CAP = 200;
    let stdoutTail = '';
    let stderrTail = '';

    function appendTail(current, chunk) {
      const combined = current + chunk;
      return combined.length > TAIL_CAP ? combined.slice(-TAIL_CAP) : combined;
    }

    function terminateChildGroup(signal) {
      try {
        process.kill(-child.pid, signal);
      } catch {
        try {
          child.kill(signal);
        } catch {}
      }
    }

    function fireWatchdog(reason) {
      if (watchdogFired) return;
      watchdogFired = true;
      watchdogReason = reason;
      if (idleTimer) clearTimeout(idleTimer);
      if (wallTimer) clearTimeout(wallTimer);
      const observedMs = reason === 'iteration_timeout_wall'
        ? Date.now() - sessionStart
        : Date.now() - idleStart;
      terminateChildGroup('SIGTERM');
      const killTimer = setTimeout(() => {
        terminateChildGroup('SIGKILL');
      }, graceMs);
      if (typeof killTimer.unref === 'function') killTimer.unref();
      child._watchdogMeta = {
        idleMs: observedMs,
        durationMs: Date.now() - sessionStart,
        lastStdoutBytes: stdoutTail,
        lastStderrBytes: stderrTail,
      };
    }

    function resetIdleTimer() {
      if (!watchdogEnabled || watchdogFired) return;
      if (idleTimer) clearTimeout(idleTimer);
      idleStart = Date.now();
      idleTimer = setTimeout(() => fireWatchdog('iteration_timeout_idle'), timeoutMs);
    }

    if (watchdogEnabled) resetIdleTimer();
    if (wallCapEnabled) {
      wallTimer = setTimeout(() => fireWatchdog('iteration_timeout_wall'), wallCapMs);
    }

    child.stdout.on('data', (chunk) => {
      const text = chunk.toString();
      stdout += text;
      stdoutTail = appendTail(stdoutTail, text);
      if (!quiet) process.stdout.write(chunk);
      resetIdleTimer();
    });

    child.stderr.on('data', (chunk) => {
      const text = chunk.toString();
      stderr += text;
      stderrTail = appendTail(stderrTail, text);
      if (!quiet) process.stderr.write(chunk);
      resetIdleTimer();
    });

    child.on('error', (err) => {
      if (idleTimer) clearTimeout(idleTimer);
      if (wallTimer) clearTimeout(wallTimer);
      unregisterChildGroup(child.pid);
      if (err.code === 'ENOENT') {
        reject(new Error(`opencode CLI not found ("${bin}"). Install OpenCode: npm install -g opencode-ai`));
      } else {
        reject(new Error(`failed to start ${bin}: ${err.message}`));
      }
    });

    child.on('close', (code, signal) => {
      if (idleTimer) clearTimeout(idleTimer);
      if (wallTimer) clearTimeout(wallTimer);
      unregisterChildGroup(child.pid);
      const base = {
        stdout,
        stderr,
        exitCode: typeof code === 'number' ? code : null,
        signal: signal || null,
      };
      if (watchdogFired && child._watchdogMeta) {
        resolve({
          ...base,
          failureReason: watchdogReason,
          ...child._watchdogMeta,
        });
      } else {
        resolve(base);
      }
    });
  });
}

function stripAnsi(text) {
  return String(text || '').replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '');
}

function detectProviderError(text) {
  const clean = stripAnsi(text);
  const patterns = [
    /Error:\s*Free usage limit reached[^\n]*/i,
    /Error:\s*Model unavailable[^\n]*/i,
    /Error:\s*(?:Rate limit|Too many requests|Quota exceeded|Insufficient credits|Unauthorized|Authentication failed|Invalid API key|Not logged in|Missing API key)[^\n]*/i,
    /Error:\s*Provider[^\n]*?(?:failed|unavailable|error)[^\n]*/i,
    /Error:\s*Transport\b[^\n]*/i,
    /AI_APICallError[^\n]*(?:429|503|529|rate limit|overloaded|unauthorized|quota)[^\n]*/i,
    /"type"\s*:\s*"(?:rate_limit_error|overloaded_error|authentication_error|insufficient_quota)"/i,
  ];
  for (const re of patterns) {
    const match = clean.match(re);
    if (match) return match[0].trim();
  }
  return null;
}

/**
 * Invoke OpenCode across an ordered list of fallback models.
 * Automatically fails over to the next model when a provider/quota/unavailable error occurs.
 */
async function runOpenCodeWithFallback(options = {}) {
  const models = Array.isArray(options.models) && options.models.length > 0
    ? options.models
    : [options.model || ''];
  const runner = options.runner || runOpenCode;
  const attempts = [];
  let lastResult = null;

  for (let i = 0; i < models.length; i++) {
    const model = models[i] || '';
    const res = await runner({ ...options, model });
    const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
    const providerError = detectProviderError(combined);
    const timedOut = res.failureReason === 'iteration_timeout_idle' || res.failureReason === 'iteration_timeout_wall';
    attempts.push({
      model: model || '(default)',
      exitCode: res.exitCode,
      providerError,
      ...(timedOut ? { failureReason: res.failureReason } : {}),
    });
    lastResult = {
      ...res,
      modelUsed: model || '(default)',
      providerError,
      modelAttempts: attempts,
    };

    if (!providerError && !timedOut) {
      return lastResult;
    }

    if (i < models.length - 1 && !options.quiet) {
      const reason = providerError || res.failureReason;
      process.stderr.write(
        `[m-spec-and-loop] model "${model || '(default)'}" hit ${timedOut ? 'session timeout' : 'provider error'} (${reason}); failing over to "${models[i + 1]}"...\n`
      );
    }
  }

  return lastResult;
}

module.exports = {
  runOpenCode,
  runOpenCodeWithFallback,
  stripAnsi,
  detectProviderError,
};
