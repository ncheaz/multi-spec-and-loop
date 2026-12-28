'use strict';

/**
 * Tracks detached child process groups spawned by the factory (managed app
 * servers, OpenCode runs, Mini Ralph iterations) so SIGINT/SIGTERM/exit always
 * tears down every active process group cleanly with zero overnight orphans.
 */

const activePids = new Set();
let hooksInstalled = false;

function killGroup(pid, signal = 'SIGTERM') {
  if (!Number.isInteger(pid) || pid <= 0) return;
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {}
  }
}

function killAllChildGroups(signal = 'SIGTERM') {
  for (const pid of Array.from(activePids)) {
    killGroup(pid, signal);
    activePids.delete(pid);
  }
}

function ensureExitHook() {
  if (hooksInstalled) return;
  hooksInstalled = true;
  process.on('exit', () => {
    killAllChildGroups('SIGTERM');
  });
}

function registerChildGroup(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return;
  ensureExitHook();
  activePids.add(pid);
}

function unregisterChildGroup(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return;
  activePids.delete(pid);
}

function getActiveChildGroupCount() {
  return activePids.size;
}

module.exports = {
  registerChildGroup,
  unregisterChildGroup,
  killAllChildGroups,
  getActiveChildGroupCount,
};
