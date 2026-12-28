'use strict';

const net = require('node:net');

/**
 * Allocate an available TCP port on 127.0.0.1 from the OS ephemeral range.
 * Ensures parallel worktree verifiers never collide on a shared hardcoded port.
 */
function allocateFreePort(host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, host, () => {
      const addr = server.address();
      const port = addr && typeof addr === 'object' ? addr.port : 0;
      server.close((err) => {
        if (err) reject(err);
        else resolve(port);
      });
    });
  });
}

/**
 * Ensure a URL has an explicit http:// or https:// protocol (defaults to http://).
 */
function normalizeUrl(urlString) {
  const raw = String(urlString || '').trim();
  if (!raw) return '';
  if (/^https?:\/\//i.test(raw)) return raw;
  if (/^(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\d+\.\d+\.\d+\.\d+)(?::\d+)?(?:\/.*)?$/i.test(raw)) {
    return `http://${raw}`;
  }
  return raw;
}

/**
 * Rewrite the port in a URL string (e.g. http://127.0.0.1:4180/path -> http://127.0.0.1:52341/path).
 */
function rewriteUrlPort(urlString, newPort) {
  if (!urlString || !newPort) return urlString;
  const normalized = normalizeUrl(urlString);
  try {
    const parsed = new URL(normalized);
    parsed.port = String(newPort);
    return parsed.toString().replace(/\/$/, normalized.endsWith('/') ? '/' : '');
  } catch {
    return normalized;
  }
}

/**
 * Replace occurrences of the configured base port (or `${PORT}` / `$PORT` / `{{PORT}}`)
 * in a shell command string (e.g., doctorCommand or startCommand) with the allocated port.
 */
function rewriteCommandPort(command, originalUrl, newPort) {
  if (!command || !newPort) return command;
  let updated = String(command)
    .replace(/\{\{PORT\}\}/g, String(newPort))
    .replace(/\$\{PORT\}/g, String(newPort))
    .replace(/\$PORT\b/g, String(newPort));

  if (originalUrl) {
    try {
      const parsed = new URL(normalizeUrl(originalUrl));
      const origPort = parsed.port || (parsed.protocol === 'https:' ? '443' : '80');
      if (origPort && origPort !== String(newPort)) {
        const hostPortRe = new RegExp(`((?:127\\.0\\.0\\.1|localhost|0\\.0\\.0\\.0)):${origPort}\\b`, 'g');
        updated = updated.replace(hostPortRe, `$1:${newPort}`);
        const flagPortRe = new RegExp(`((?:--port|-p)(?:=|\\s+))${origPort}\\b`, 'g');
        updated = updated.replace(flagPortRe, `$1${newPort}`);
      }
    } catch {}
  }

  return updated;
}

module.exports = {
  allocateFreePort,
  normalizeUrl,
  rewriteUrlPort,
  rewriteCommandPort,
};
