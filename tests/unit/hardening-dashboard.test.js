'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { allocateFreePort, rewriteUrlPort, rewriteCommandPort } = require('../../lib/net-utils');
const { runOpenCodeWithFallback } = require('../../lib/opencode');
const { resolveWorkspace } = require('../../lib/config');
const { runInit } = require('../../lib/commands/init');
const { runBuild } = require('../../lib/commands/build');
const { runVerify } = require('../../lib/commands/verify');
const { generateEvidencePacket } = require('../../lib/commands/report');
const { generateDashboard, updateLiveStatus } = require('../../lib/commands/dashboard');

function makeTempRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'msl-hardening-test-'));
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir, stdio: 'ignore' });
  return dir;
}

test('net-utils allocates free port and rewrites URLs and doctor commands dynamically', async () => {
  const port = await allocateFreePort();
  assert.ok(Number.isInteger(port) && port > 1024);
  assert.equal(rewriteUrlPort('http://127.0.0.1:4180', port), `http://127.0.0.1:${port}`);
  assert.equal(
    rewriteCommandPort('curl -fsS http://127.0.0.1:4180/api/health', 'http://127.0.0.1:4180', port),
    `curl -fsS http://127.0.0.1:${port}/api/health`
  );
  assert.equal(
    rewriteCommandPort('curl -fsS http://localhost:$PORT/health', '', port),
    `curl -fsS http://localhost:${port}/health`
  );
});

test('runOpenCodeWithFallback automatically fails over on provider/quota error', async () => {
  const seen = [];
  const res = await runOpenCodeWithFallback({
    prompt: 'hello',
    models: ['opencode/free-exhausted', 'provider/backup-model'],
    quiet: true,
    runner: async ({ model }) => {
      seen.push(model);
      if (model === 'opencode/free-exhausted') {
        return { exitCode: 0, stdout: 'Error: Free usage limit reached', stderr: '' };
      }
      return { exitCode: 0, stdout: 'OK from backup', stderr: '' };
    },
  });

  assert.deepEqual(seen, ['opencode/free-exhausted', 'provider/backup-model']);
  assert.equal(res.modelUsed, 'provider/backup-model');
  assert.equal(res.providerError, null);
  assert.equal(res.modelAttempts.length, 2);
  assert.equal(res.stdout, 'OK from backup');
});

test('runner-enforced post-task deterministic gate rejects promise on guardrail violation and passes after fix', async () => {
  const dir = makeTempRepo();
  try {
    await runInit(dir, { yes: true, mode: 'hosted', skipOpenspec: true, noCi: true });
    const changeDir = path.join(dir, 'openspec', 'changes', 'gate-demo');
    fs.mkdirSync(changeDir, { recursive: true });
    fs.writeFileSync(path.join(changeDir, 'proposal.md'), '# Proposal\nAdd helper.\n');
    fs.writeFileSync(path.join(changeDir, 'design.md'), '# Design\nAdd src/helper.js.\n');
    fs.writeFileSync(
      path.join(changeDir, 'tasks.md'),
      `## 1. Implementation\n\n- [ ] **1.1 Add helper**\n  - Scope: \`src/helper.js\` (new)\n  - Change: Export greet.\n  - Done when:\n    - \`node -e "require('./src/helper')"\` exits 0\n  - Stop and hand off if:\n    - file exists\n`
    );
    execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });

    let callCount = 0;
    let sawRejectionFeedback = false;
    const res = await runBuild(dir, {
      change: 'gate-demo',
      maxIterations: 4,
      quiet: true,
      invoker: async ({ prompt }) => {
        callCount += 1;
        fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
        if (callCount === 1) {
          // Intentionally introduce forbidden `debugger;` statement
          fs.writeFileSync(path.join(dir, 'src/helper.js'), 'debugger;\nexports.ok = true;\n');
          const t = fs.readFileSync(path.join(changeDir, 'tasks.md'), 'utf8').replace('- [ ]', '- [x]');
          fs.writeFileSync(path.join(changeDir, 'tasks.md'), t);
          return { exitCode: 0, stdout: '<promise>COMPLETE</promise>\n', stderr: '', filesChanged: ['src/helper.js', 'openspec/changes/gate-demo/tasks.md'] };
        }
        sawRejectionFeedback = prompt.includes('Runner Post-Task Deterministic Gate FAILED') && prompt.includes('no-debugger-statements');
        fs.writeFileSync(path.join(dir, 'src/helper.js'), 'exports.ok = true;\n');
        return { exitCode: 0, stdout: '<promise>COMPLETE</promise>\n', stderr: '', filesChanged: ['src/helper.js'] };
      },
    });

    assert.equal(callCount, 2, 'Should reject iter 1 via post-task gate and complete on iter 2');
    assert.equal(sawRejectionFeedback, true, 'Iteration 2 should receive the raw guardrail failure');
    assert.equal(res.completed, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('runVerify boots app on dynamically allocated ephemeral port, and report + dashboard render all artifacts', async () => {
  const dir = makeTempRepo();
  try {
    await runInit(dir, { yes: true, mode: 'hosted', skipOpenspec: true, noCi: true });
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'src/server.js'),
      `const http = require('node:http');
const port = Number(process.env.PORT || 4999);
http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/plain' });
  res.end('ok:' + port);
}).listen(port, '127.0.0.1');
`
    );

    const changeDir = path.join(dir, 'openspec', 'changes', 'dash-demo');
    fs.mkdirSync(changeDir, { recursive: true });
    fs.writeFileSync(path.join(changeDir, 'proposal.md'), '# Proposal\nDashboard test.\n');
    fs.writeFileSync(path.join(changeDir, 'design.md'), '# Design\nDemo.\n');
    fs.writeFileSync(
      path.join(changeDir, 'tasks.md'),
      `## 1. Implementation\n\n- [x] **1.1 Build server**\n\n## Manual verification (operator-only, post-loop)\n\n- [op] Visually confirm brand color\n`
    );
    fs.mkdirSync(path.join(changeDir, '.ralph'), { recursive: true });
    fs.writeFileSync(path.join(changeDir, '.ralph', 'NOTES.md'), '- Deferred minor CSS polish to post-loop.\n');
    execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });

    const verifyReport = await runVerify(dir, {
      cwd: dir,
      change: 'dash-demo',
      startCommand: 'node src/server.js',
      url: 'http://127.0.0.1:4999',
      quiet: true,
      openCodeRunner: async ({ prompt }) => {
        const m = prompt.match(/Evidence output directory \(MUST persist artifacts here\): `([^`]+)`/);
        const evDir = m[1];
        fs.writeFileSync(path.join(evDir, 'shot.png'), 'PNG_DATA');
        return {
          exitCode: 0,
          stderr: '',
          stdout: `<verification_verdict>{"status":"PASS","summary":"Live ephemeral port verified.","featuresChecked":["primary-user-flow"],"consoleErrors":[],"networkErrors":[],"evidenceFiles":["shot.png"],"failures":[]}</verification_verdict>`,
        };
      },
    });

    assert.equal(verifyReport.passed, true);
    assert.ok(verifyReport.allocatedPort && verifyReport.allocatedPort !== 4999);
    assert.ok(verifyReport.targetUrl.includes(String(verifyReport.allocatedPort)));

    const packet = generateEvidencePacket(dir, { change: 'dash-demo', verifyReport });
    assert.ok(fs.existsSync(packet.mdPath));
    assert.ok(packet.markdown.includes('Operator Evidence & Acceptance Packet'));
    assert.ok(packet.markdown.includes('shot.png'));
    assert.ok(packet.markdown.includes('Deferred minor CSS polish'));
    assert.ok(packet.markdown.includes('Visually confirm brand color'));

    updateLiveStatus(dir, 'dash-demo', { stage: 'PASSED' });
    const dash = generateDashboard(dir);
    assert.ok(fs.existsSync(dash.htmlPath));
    assert.ok(fs.existsSync(dash.jsonPath));
    const html = fs.readFileSync(dash.htmlPath, 'utf8');
    assert.ok(html.includes('Software Factory Monitor'));
    assert.ok(html.includes('dash-demo'));
    assert.ok(html.includes('shot.png'));
    assert.ok(html.includes('Auto-Refresh'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('external mode resolveWorkspace works from target repo, subdirs, factory repo, worktrees, and explicit --factory', async () => {
  const targetDir = makeTempRepo();
  const factoryDir = `${targetDir}_factory`;
  const customFactoryDir = `${targetDir}_custom_fac`;
  try {
    fs.mkdirSync(path.join(targetDir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(targetDir, 'src', 'index.js'), 'exports.ok = true;\n');
    execFileSync('git', ['add', '.'], { cwd: targetDir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init target'], { cwd: targetDir, stdio: 'ignore' });

    const initRes = await runInit(targetDir, { yes: true, skipOpenspec: true, noCi: true });
    assert.equal(initRes.mode, 'external');
    assert.equal(initRes.factoryRoot, factoryDir);
    assert.equal(fs.existsSync(path.join(targetDir, '.factory')), false);

    // 1. From target repo root
    const fromTarget = resolveWorkspace(targetDir);
    assert.equal(fromTarget.mode, 'external');
    assert.equal(fromTarget.factoryRoot, factoryDir);
    assert.equal(fromTarget.targetRoot, targetDir);

    // 2. From target repo nested subdir
    const fromTargetSub = resolveWorkspace(path.join(targetDir, 'src'));
    assert.equal(fromTargetSub.mode, 'external');
    assert.equal(fromTargetSub.factoryRoot, factoryDir);
    assert.equal(fromTargetSub.targetRoot, targetDir);

    // 3. From external factory root
    const fromFactory = resolveWorkspace(factoryDir);
    assert.equal(fromFactory.mode, 'external');
    assert.equal(fromFactory.factoryRoot, factoryDir);
    assert.equal(fromFactory.targetRoot, targetDir);

    // 4. From a worktree nested inside factoryDir/worktrees/<change>
    const wtPath = path.join(factoryDir, 'worktrees', 'wt-demo');
    execFileSync('git', ['worktree', 'add', '-b', 'factory/wt-demo', wtPath, 'HEAD'], { cwd: targetDir, stdio: 'ignore' });
    const fromWorktree = resolveWorkspace(wtPath);
    assert.equal(fromWorktree.mode, 'external');
    assert.equal(fromWorktree.factoryRoot, factoryDir);
    assert.equal(fromWorktree.targetRoot, targetDir);

    // 5. Custom --factory-dir resolved via explicit factoryDir option
    await runInit(targetDir, { yes: true, mode: 'external', factoryDir: customFactoryDir, skipOpenspec: true, noCi: true });
    const fromExplicit = resolveWorkspace(targetDir, { factoryDir: customFactoryDir });
    assert.equal(fromExplicit.mode, 'external');
    assert.equal(fromExplicit.factoryRoot, customFactoryDir);
    assert.equal(fromExplicit.targetRoot, targetDir);

    // 6. Dashboard renders external mode badge & paths
    const dash = generateDashboard(targetDir);
    const html = fs.readFileSync(dash.htmlPath, 'utf8');
    assert.ok(dash.htmlPath.startsWith(factoryDir));
    assert.ok(html.includes('Mode: <code>external</code>'));
    assert.ok(html.includes(factoryDir));
    assert.ok(html.includes(targetDir));
  } finally {
    fs.rmSync(factoryDir, { recursive: true, force: true });
    fs.rmSync(customFactoryDir, { recursive: true, force: true });
    fs.rmSync(targetDir, { recursive: true, force: true });
  }
});
