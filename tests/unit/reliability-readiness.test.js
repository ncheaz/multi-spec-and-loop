'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const BIN = path.resolve(__dirname, '..', '..', 'bin', 'm-spec-and-loop');
const { parseFlags } = require('../../lib/cli');
const { detectProjectDefaults, runInit } = require('../../lib/commands/init');
const { runBuild } = require('../../lib/commands/build');
const { runVerify } = require('../../lib/commands/verify');
const { runReview } = require('../../lib/commands/review');
const { runSingleSpecPipeline } = require('../../lib/commands/run');
const { runOpenCode, runOpenCodeWithFallback } = require('../../lib/opencode');
const { generateDashboard, updateLiveStatus } = require('../../lib/commands/dashboard');
const { runMaintain } = require('../../lib/commands/maintain');
const { assessFactoryReadiness, checkPipelinePreflight } = require('../../lib/readiness');
const { resolveWorkspace } = require('../../lib/config');
const { createWorktree, removeWorktree } = require('../../lib/git-utils');
const { prescanTasks } = require('../../lib/openspec');
const { rewriteCommandPort, normalizeUrl } = require('../../lib/net-utils');

function makeGitRepo(prefix = 'msl-rel-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'bot@example.com'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Factory Bot'], { cwd: dir, stdio: 'ignore' });
  return dir;
}

test('parseFlags keeps boolean flags from swallowing positional args and handles optional numeric --pr', () => {
  const r1 = parseFlags(['--yes', 'init', '--mode', 'hosted']);
  assert.deepEqual(r1.positionals, ['init']);
  assert.equal(r1.flags.yes, true);
  assert.equal(r1.flags.mode, 'hosted');

  const r2 = parseFlags(['eval', '--no-boot', 'login-broken']);
  assert.deepEqual(r2.positionals, ['eval', 'login-broken']);
  assert.equal(r2.flags['no-boot'], true);

  const r3 = parseFlags(['review', '--pr', '42']);
  assert.deepEqual(r3.positionals, ['review']);
  assert.equal(r3.flags.pr, '42');

  const r4 = parseFlags(['review', '--pr', 'extra-pos']);
  assert.deepEqual(r4.positionals, ['review', 'extra-pos']);
  assert.equal(r4.flags.pr, true);
});

test('net-utils normalizes bare localhost URLs and rewrites --port/-p flags', () => {
  assert.equal(normalizeUrl('localhost:5173'), 'http://localhost:5173');
  assert.equal(normalizeUrl('http://127.0.0.1:3000'), 'http://127.0.0.1:3000');
  assert.equal(
    rewriteCommandPort('vite --port 5173 --strictPort', 'http://localhost:5173', 44123),
    'vite --port 44123 --strictPort'
  );
  assert.equal(
    rewriteCommandPort('next dev -p 3000', 'http://localhost:3000', 44124),
    'next dev -p 44124'
  );
});

test('detectProjectDefaults detects package manager, ignores placeholder npm test, detects framework ports & non-Node stacks', () => {
  const nodeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'msl-det-node-'));
  const pyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'msl-det-py-'));
  const goDir = fs.mkdtempSync(path.join(os.tmpdir(), 'msl-det-go-'));
  try {
    fs.mkdirSync(path.join(nodeDir, 'app'), { recursive: true });
    fs.writeFileSync(path.join(nodeDir, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n');
    fs.writeFileSync(
      path.join(nodeDir, 'package.json'),
      JSON.stringify({
        name: 'vite-demo',
        dependencies: { react: '^19.0.0', vite: '^6.0.0' },
        scripts: {
          dev: 'vite',
          test: 'echo "Error: no test specified" && exit 1',
          lint: 'eslint .',
        },
      })
    );
    const nd = detectProjectDefaults(nodeDir);
    assert.equal(nd.stack, 'node');
    assert.equal(nd.packageManager, 'pnpm');
    assert.equal(nd.surface, 'web');
    assert.equal(nd.readyUrl, 'http://localhost:5173');
    assert.equal(nd.startCommand, 'pnpm run dev');
    assert.equal(nd.testCommand, '');
    assert.equal(nd.placeholderTestDetected, true);
    assert.equal(nd.lintCommand, 'pnpm run lint');
    assert.deepEqual(nd.owningPaths, ['app/']);

    fs.writeFileSync(path.join(pyDir, 'pyproject.toml'), '[project]\nname="api"\n');
    const pd = detectProjectDefaults(pyDir);
    assert.equal(pd.stack, 'python');
    assert.equal(pd.testCommand, 'pytest');
    assert.equal(pd.readyUrl, 'http://localhost:8000');

    fs.writeFileSync(path.join(goDir, 'go.mod'), 'module example.com/svc\n');
    const gd = detectProjectDefaults(goDir);
    assert.equal(gd.stack, 'go');
    assert.equal(gd.testCommand, 'go test ./...');
    assert.equal(gd.lintCommand, 'go vet ./...');
  } finally {
    fs.rmSync(nodeDir, { recursive: true, force: true });
    fs.rmSync(pyDir, { recursive: true, force: true });
    fs.rmSync(goDir, { recursive: true, force: true });
  }
});

test('assessFactoryReadiness and checkPipelinePreflight detect missing and incomplete assets with guidance', async () => {
  const dir = makeGitRepo('msl-ready-');
  const extFactory = `${dir}_factory`;
  try {
    // 1. Uninitialized workspace: preflight must throw actionable init guidance
    const uninitWs = resolveWorkspace(dir);
    assert.throws(
      () => checkPipelinePreflight(uninitWs, { role: 'run', requireWorktree: true, quiet: true }),
      /No initialized software factory found[\s\S]*m-spec-and-loop init/
    );

    // 2. Init on zero-commit repo with placeholder test script -> readiness catches incomplete items!
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ name: 'demo', scripts: { test: 'echo "Error: no test specified" && exit 1' } })
    );
    const initRes = await runInit(dir, { yes: true, skipOpenspec: true, noCi: true });
    assert.ok(initRes.readiness);
    assert.ok(
      initRes.readiness.incompleteAssets.some((c) => c.name === 'target git initial commit'),
      'Should alert that target repo has 0 commits yet'
    );
    assert.ok(
      initRes.readiness.incompleteAssets.some((c) => c.name === '.factory/config.json'),
      'Should alert that testCommand/startCommand are incomplete'
    );
    assert.ok(
      initRes.readiness.incompleteAssets.some((c) => c.name === 'Feature Map'),
      'Should alert that Feature Map is still the default stub'
    );
    assert.ok(
      initRes.readiness.incompleteAssets.every((c) => c.why && c.fix),
      'Every incomplete asset alert must explain Why and Fix'
    );

    // 3. Preflight on zero-commit repo rejects worktree creation cleanly before calling git
    const ws = resolveWorkspace(dir);
    assert.throws(
      () => checkPipelinePreflight(ws, { role: 'run', requireWorktree: true, quiet: true }),
      /has no commits yet/
    );

    // 4. After initial commit, readiness clears target git initial commit warning
    execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'chore: initial commit'], { cwd: dir, stdio: 'ignore' });
    const afterCommit = assessFactoryReadiness(dir);
    assert.ok(afterCommit.checks.find((c) => c.name === 'target git initial commit' && c.ok));
  } finally {
    fs.rmSync(extFactory, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('worktree auto-symlinks gitignored node_modules and removeWorktree preserves target node_modules', () => {
  const dir = makeGitRepo('msl-wt-nm-');
  const wtDir = path.join(os.tmpdir(), `msl-wt-nm-checkout-${Date.now()}`);
  try {
    fs.writeFileSync(path.join(dir, '.gitignore'), 'node_modules/\n');
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'nm-demo' }));
    fs.mkdirSync(path.join(dir, 'node_modules', 'fake-pkg'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'node_modules', 'fake-pkg', 'index.js'), 'exports.ok = 42;\n');
    execFileSync('git', ['add', '.gitignore', 'package.json'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });

    const wt = createWorktree({
      repoRoot: dir,
      worktreePath: wtDir,
      branchName: 'factory/nm-test',
      baseRef: 'main',
    });
    assert.equal(wt.created, true);
    assert.ok(fs.existsSync(path.join(wtDir, 'node_modules', 'fake-pkg', 'index.js')));
    assert.equal(require(path.join(wtDir, 'node_modules', 'fake-pkg')).ok, 42);
    assert.equal(
      execFileSync('git', ['status', '--porcelain'], { cwd: wtDir, encoding: 'utf8' }).trim(),
      '',
      'Linked gitignored node_modules/ must keep worktree git status spotless'
    );

    const rm = removeWorktree({ repoRoot: dir, worktreePath: wtDir, force: true });
    assert.equal(rm.ok, true);
    assert.ok(
      fs.existsSync(path.join(dir, 'node_modules', 'fake-pkg', 'index.js')),
      'Target repo node_modules MUST remain untouched after worktree removal'
    );
  } finally {
    fs.rmSync(wtDir, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('multi-task (>=6 tasks) pipeline runs isolated fix cycle AND commits fix-cycle changes to git history', async () => {
  const dir = makeGitRepo('msl-fix6-');
  const extFactory = `${dir}_factory`;
  try {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'fix6', scripts: { test: 'node -e "process.exit(0)"' } }));
    fs.writeFileSync(path.join(dir, 'src', 'index.js'), 'exports.base = true;\n');
    execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });

    await runInit(dir, { yes: true, skipOpenspec: true, noCi: true });
    const changeDir = path.join(extFactory, 'openspec', 'changes', 'six-tasks');
    fs.mkdirSync(changeDir, { recursive: true });
    fs.writeFileSync(path.join(changeDir, 'proposal.md'), '# Proposal\nSix tasks.\n');
    fs.writeFileSync(path.join(changeDir, 'design.md'), '# Design\nSix files.\n');
    const tasksMd = Array.from({ length: 6 }, (_, idx) => {
      const n = idx + 1;
      return `- [ ] **1.${n} Create file ${n}**\n  - Scope: \`src/f${n}.js\` (new)\n  - Change: Add f${n}.\n  - Done when:\n    - \`node -e "require('./src/f${n}')"\` exits 0\n  - Stop and hand off if:\n    - conflict`;
    }).join('\n');
    fs.writeFileSync(path.join(changeDir, 'tasks.md'), `## 1. Tasks\n\n${tasksMd}\n`);

    let buildCalls = 0;
    let verifyCalls = 0;
    const res = await runSingleSpecPipeline(dir, {
      change: 'six-tasks',
      noBoot: true,
      maxFixCycles: 2,
      maxIterations: 20,
      quiet: true,
      builderInvoker: async ({ prompt }) => {
        buildCalls += 1;
        if (prompt.includes('Fix Cycle 1')) {
          fs.writeFileSync(path.join(process.cwd(), 'src', 'fix-patch.js'), 'exports.fixed = true;\n');
          return { exitCode: 0, stdout: '<promise>COMPLETE</promise>\n', stderr: '', filesChanged: ['src/fix-patch.js'] };
        }
        const n = buildCalls;
        fs.writeFileSync(path.join(process.cwd(), 'src', `f${n}.js`), `exports.n = ${n};\n`);
        const tasksPath = path.join(changeDir, 'tasks.md');
        const updated = fs.readFileSync(tasksPath, 'utf8').replace('- [ ]', '- [x]');
        fs.writeFileSync(tasksPath, updated);
        const promise = n < 6 ? '<promise>READY_FOR_NEXT_TASK</promise>' : '<promise>COMPLETE</promise>';
        return { exitCode: 0, stdout: `${promise}\n`, stderr: '', filesChanged: [`src/f${n}.js`] };
      },
      openCodeRunner: async ({ prompt }) => {
        if (prompt.includes('# Role: Factory Runtime Verifier')) {
          verifyCalls += 1;
          const m = prompt.match(/Evidence output directory \(MUST persist artifacts here\): `([^`]+)`/);
          fs.writeFileSync(path.join(m[1], 'shot.png'), 'PNG');
          if (verifyCalls === 1) {
            return {
              exitCode: 0,
              stderr: '',
              stdout: `<verification_verdict>{"status":"FAIL","summary":"Need fix-patch","featuresChecked":[],"consoleErrors":[],"networkErrors":[],"evidenceFiles":["shot.png"],"failures":["Missing fix-patch.js"]}</verification_verdict>`,
            };
          }
          return {
            exitCode: 0,
            stderr: '',
            stdout: `<verification_verdict>{"status":"PASS","summary":"Fixed","featuresChecked":[],"consoleErrors":[],"networkErrors":[],"evidenceFiles":["shot.png"],"failures":[]}</verification_verdict>`,
          };
        }
        return {
          exitCode: 0,
          stderr: '',
          stdout: `<review_verdict>{"status":"APPROVED","summary":"LGTM","findings":[]}</review_verdict>`,
        };
      },
    });

    assert.equal(res.succeeded, true);
    assert.equal(res.cycles.length, 2, 'Must complete cycle 0 (6 iterations) AND run fix cycle 1');
    assert.equal(buildCalls, 7, '6 task iterations + 1 fix cycle iteration');

    // Verify fix-cycle change WAS actually committed to the worktree branch!
    const gitLog = execFileSync('git', ['log', '--oneline', 'main..HEAD'], {
      cwd: res.worktree.path,
      encoding: 'utf8',
    });
    assert.ok(gitLog.includes('fix cycle 1'), `Expected fix cycle commit in git log, got:\n${gitLog}`);
    assert.equal(
      execFileSync('git', ['status', '--porcelain'], { cwd: res.worktree.path, encoding: 'utf8' }).trim(),
      '',
      'Worktree must have zero leftover uncommitted fix-cycle files'
    );
  } finally {
    fs.rmSync(extFactory, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('hosted mode runBuild syncs uncommitted OpenSpec change into newly created worktree', async () => {
  const dir = makeGitRepo('msl-hosted-sync-');
  const wtRoot = path.resolve(dir, '..', `.${path.basename(dir)}-worktrees`);
  try {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'app.js'), 'exports.ok = true;\n');
    await runInit(dir, { yes: true, mode: 'hosted', skipOpenspec: true, noCi: true });
    execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init hosted'], { cwd: dir, stdio: 'ignore' });

    // Create a brand-new UNCOMMITTED OpenSpec change
    const changeDir = path.join(dir, 'openspec', 'changes', 'fresh-spec');
    fs.mkdirSync(changeDir, { recursive: true });
    fs.writeFileSync(path.join(changeDir, 'proposal.md'), '# Proposal\nFresh.\n');
    fs.writeFileSync(path.join(changeDir, 'design.md'), '# Design\nFresh.\n');
    fs.writeFileSync(
      path.join(changeDir, 'tasks.md'),
      `## 1. Tasks\n\n- [ ] **1.1 Add fresh**\n  - Scope: \`src/fresh.js\` (new)\n  - Change: Create fresh.js.\n  - Done when:\n    - \`node -e "require('./src/fresh')"\` exits 0\n  - Stop and hand off if:\n    - conflict\n`
    );

    const res = await runBuild(dir, {
      change: 'fresh-spec',
      worktree: true,
      maxIterations: 2,
      quiet: true,
      invoker: async () => {
        fs.writeFileSync(path.join(process.cwd(), 'src', 'fresh.js'), 'exports.fresh = true;\n');
        const wtTasks = path.join(process.cwd(), 'openspec', 'changes', 'fresh-spec', 'tasks.md');
        fs.writeFileSync(wtTasks, fs.readFileSync(wtTasks, 'utf8').replace('- [ ]', '- [x]'));
        return { exitCode: 0, stdout: '<promise>COMPLETE</promise>\n', stderr: '', filesChanged: ['src/fresh.js', 'openspec/changes/fresh-spec/tasks.md'] };
      },
    });
    assert.equal(res.completed, true);
    assert.ok(fs.existsSync(path.join(res.executionRoot, 'src', 'fresh.js')));
  } finally {
    fs.rmSync(wtRoot, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('runVerify fails fast when managed app crashes immediately on boot and includes app-server.log tail', async () => {
  const dir = makeGitRepo('msl-fast-crash-');
  try {
    await runInit(dir, { yes: true, mode: 'hosted', skipOpenspec: true, noCi: true });
    const startedAt = Date.now();
    const report = await runVerify(dir, {
      cwd: dir,
      change: 'crash-demo',
      startCommand: 'node -e "console.error(\'BOOM_BOOT_FAILURE\'); process.exit(1)"',
      url: 'http://127.0.0.1:4998',
      quiet: true,
      openCodeRunner: async () => {
        throw new Error('OpenCode should not be invoked when app boot crashes');
      },
    });
    const elapsedMs = Date.now() - startedAt;
    assert.equal(report.passed, false);
    assert.ok(elapsedMs < 5000, `Expected fast crash detection (<5s), took ${elapsedMs}ms`);
    assert.ok(report.failures.some((f) => f.includes('exited early') && f.includes('BOOM_BOOT_FAILURE')));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('prescanTasks catches tasks.md with zero checkboxes, dashboard marks dead PIDs INTERRUPTED, and maintain --fix restores missing harness files', async () => {
  const dir = makeGitRepo('msl-edge-');
  const extFactory = `${dir}_factory`;
  try {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'a.js'), 'exports.a = 1;\n');
    execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });

    await runInit(dir, { yes: true, skipOpenspec: true, noCi: true });

    // 1. prescanTasks catches prose-only tasks.md with zero checkboxes
    const changeDir = path.join(extFactory, 'openspec', 'changes', 'bad-tasks');
    fs.mkdirSync(changeDir, { recursive: true });
    const badTasksPath = path.join(changeDir, 'tasks.md');
    fs.writeFileSync(badTasksPath, '# Tasks\n\n1. Forgot checkbox syntax\n');
    const pre = prescanTasks(dir, badTasksPath);
    assert.equal(pre.ok, false);
    assert.ok(pre.issues.some((i) => i.code === 'no_checkbox_tasks'));

    // 2. Dashboard detects dead PID in BUILDING state -> INTERRUPTED (error category)
    updateLiveStatus(extFactory, 'bad-tasks', { stage: 'BUILDING', pid: 999999999 });
    const dash = generateDashboard(extFactory);
    const card = dash.data.changes.find((c) => c.name === 'bad-tasks');
    assert.equal(card.stage, 'INTERRUPTED');
    assert.equal(card.category, 'error');
    assert.ok(card.errors.some((e) => e.includes('exited unexpectedly')));

    // 3. maintain --fix restores missing OPENSPEC-RALPH-BP.md and chrome-devtools in opencode.json
    fs.unlinkSync(path.join(extFactory, 'openspec', 'OPENSPEC-RALPH-BP.md'));
    fs.writeFileSync(path.join(extFactory, 'opencode.json'), '{}\n');
    const m = await runMaintain(extFactory, { fix: true });
    assert.ok(m.actionsTaken.some((a) => a.includes('OPENSPEC-RALPH-BP.md')));
    assert.ok(m.actionsTaken.some((a) => a.includes('chrome-devtools')));
    assert.equal(m.chromeMcpWired, true);
  } finally {
    fs.rmSync(extFactory, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI guided init human output includes readiness check, AFK guidelines, and tailored next steps; subcommand --help works', () => {
  const dir = makeGitRepo('msl-cli-ux-');
  const extFactory = `${dir}_factory`;
  try {
    const initHuman = execFileSync(process.execPath, [BIN, 'init', '--yes', '--skip-openspec', '--cwd', dir], {
      encoding: 'utf8',
    });
    assert.ok(initHuman.includes('Readiness Check:'));
    assert.ok(initHuman.includes('High-Level AFK Guidelines'));
    assert.ok(initHuman.includes('Next Steps'));
    assert.ok(initHuman.includes('openspec new change'));
    assert.ok(initHuman.includes('--prescan'));
    assert.ok(initHuman.includes('m-spec-and-loop run --change'));
    assert.ok(initHuman.includes('initial commit'), 'Zero-commit repo should include initial commit step');

    for (const sub of ['doctor', 'maintain', 'dashboard', 'report', 'eval', 'guardrails', 'skills', 'worktree', 'routine']) {
      const helpOut = execFileSync(process.execPath, [BIN, sub, '--help'], { encoding: 'utf8' });
      assert.ok(helpOut.includes(`Usage: m-spec-and-loop ${sub}`), `Expected Usage help for ${sub}`);
    }
  } finally {
    fs.rmSync(extFactory, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('standalone review and verify auto-resolve existing change worktree when cwd is omitted', async () => {
  const dir = makeGitRepo('msl-auto-wt-');
  const extFactory = `${dir}_factory`;
  try {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'base.js'), 'exports.a = 1;\n');
    execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });

    await runInit(dir, { yes: true, skipOpenspec: true, noCi: true });
    const changeDir = path.join(extFactory, 'openspec', 'changes', 'wt-auto');
    fs.mkdirSync(changeDir, { recursive: true });
    fs.writeFileSync(path.join(changeDir, 'proposal.md'), '# Proposal\nAuto WT.\n');
    fs.writeFileSync(path.join(changeDir, 'tasks.md'), '## 1. Tasks\n- [x] 1.1 Done\n');

    const wtPath = path.join(extFactory, 'worktrees', 'wt-auto');
    createWorktree({ repoRoot: dir, worktreePath: wtPath, branchName: 'factory/wt-auto', baseRef: 'main' });
    fs.writeFileSync(path.join(wtPath, 'src', 'feature.js'), 'exports.f = true;\n');
    execFileSync('git', ['add', 'src/feature.js'], { cwd: wtPath, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'add feature'], { cwd: wtPath, stdio: 'ignore' });

    // Standalone review from factory root WITHOUT --cwd must inspect the worktree diff!
    const rev = await runReview(extFactory, { change: 'wt-auto', deterministicOnly: true, quiet: true });
    assert.deepEqual(rev.guardrails.changedFiles, ['src/feature.js']);
    assert.equal(rev.passed, true);

    // Provider error on standalone review reports mergeAction === 'REVIEW_ERROR'
    const revErr = await runReview(extFactory, {
      change: 'wt-auto',
      quiet: true,
      skipCommands: true,
      openCodeRunner: async () => ({ exitCode: 0, stdout: 'Error: Free usage limit reached', stderr: '' }),
    });
    assert.equal(revErr.status, 'ERROR');
    assert.equal(revErr.mergeAction, 'REVIEW_ERROR');
  } finally {
    fs.rmSync(extFactory, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('maxSessionMs wall-clock watchdog kills endlessly chattering process and fallback fails over to next model', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'msl-wallcap-'));
  try {
    // Mock binary that prints every 40ms forever (defeats idleTimeoutMs, caught by maxSessionMs!)
    const chatterBin = path.join(tmp, 'chatter.js');
    fs.writeFileSync(
      chatterBin,
      `#!/usr/bin/env node\nsetInterval(() => process.stdout.write('still working...\\n'), 40);\n`,
      'utf8'
    );
    fs.chmodSync(chatterBin, 0o755);

    const res = await runOpenCode({
      prompt: 'test wall cap',
      bin: chatterBin,
      cwd: tmp,
      idleTimeoutMs: 5000,
      maxSessionMs: 250,
      killGraceMs: 100,
      quiet: true,
    });
    assert.equal(res.failureReason, 'iteration_timeout_wall');

    // runOpenCodeWithFallback fails over on iteration_timeout_wall to the next model
    const seen = [];
    const fallbackRes = await runOpenCodeWithFallback({
      prompt: 'test failover',
      models: ['slow/model', 'fast/backup'],
      quiet: true,
      runner: async ({ model }) => {
        seen.push(model);
        if (model === 'slow/model') {
          return { exitCode: null, stdout: '', stderr: '', failureReason: 'iteration_timeout_wall' };
        }
        return { exitCode: 0, stdout: 'BACKUP_OK', stderr: '' };
      },
    });
    assert.deepEqual(seen, ['slow/model', 'fast/backup']);
    assert.equal(fallbackRes.stdout, 'BACKUP_OK');
    assert.equal(fallbackRes.modelUsed, 'fast/backup');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
