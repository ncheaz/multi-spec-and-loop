'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { runInit } = require('../../lib/commands/init');
const { runDoctor } = require('../../lib/commands/doctor');
const { runMaintain } = require('../../lib/commands/maintain');
const { runSingleSpecPipeline, runMultiSpecPipeline } = require('../../lib/commands/run');
const { initEvalFixture, runEvals } = require('../../lib/commands/eval');
const { runRoutine } = require('../../lib/commands/routine');
const { generateDashboard } = require('../../lib/commands/dashboard');

function createMockOpenCodeBin(tmpDir, scriptBody) {
  const binPath = path.join(tmpDir, 'mock-opencode.js');
  fs.writeFileSync(binPath, `#!/usr/bin/env node\n'use strict';\n${scriptBody}\n`, 'utf8');
  fs.chmodSync(binPath, 0o755);
  return binPath;
}

function setupSampleGitRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'msl-e2e-'));
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'factory@example.com'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Factory Bot'], { cwd: dir, stdio: 'ignore' });
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'sample-app', version: '1.0.0', scripts: { test: 'node -e "process.exit(0)"' } }, null, 2));
  fs.writeFileSync(path.join(dir, 'src/math.js'), 'exports.add = (a, b) => a + b;\n');
  return dir;
}

function addOpenSpecChange(repoDir, changeName) {
  const changeDir = path.join(repoDir, 'openspec', 'changes', changeName);
  fs.mkdirSync(path.join(changeDir, 'specs', 'core'), { recursive: true });
  fs.writeFileSync(path.join(changeDir, 'proposal.md'), `# Proposal: ${changeName}\nAdd ${changeName} helper.\n`);
  fs.writeFileSync(path.join(changeDir, 'design.md'), `# Design: ${changeName}\nExport helper from src/${changeName}.js.\n`);
  fs.writeFileSync(path.join(changeDir, 'specs', 'core', 'spec.md'), `# Spec\nHelper returns expected value.\n`);
  fs.writeFileSync(
    path.join(changeDir, 'tasks.md'),
    `## 1. Implementation\n\n- [ ] **1.1 Implement ${changeName}**\n  - Scope: \`src/${changeName}.js\` (new)\n  - Change: Create helper file.\n  - Done when:\n    - \`node -e "require('./src/${changeName}')"\` exits 0\n  - Stop and hand off if:\n    - file already exists with conflicting API\n`
  );
}

test('E2E (Hosted mode): init --mode hosted -> maintain -> 3-role worktree pipeline with fix cycle -> multi-spec -> skill eval', async () => {
  const repoDir = setupSampleGitRepo();
  const mockDir = fs.mkdtempSync(path.join(os.tmpdir(), 'msl-mock-bin-'));
  const prevBin = process.env.MSL_OPENCODE_BIN;

  try {
    // 1. m-spec-and-loop init --yes --mode hosted
    const initRes = await runInit(repoDir, { yes: true, mode: 'hosted', skipOpenspec: true });
    assert.equal(initRes.mode, 'hosted');
    assert.equal(initRes.isExternal, false);
    assert.equal(initRes.factoryRoot, repoDir);
    assert.equal(initRes.targetRoot, repoDir);
    assert.equal(fs.existsSync(`${repoDir}_factory`), false);
    assert.ok(fs.existsSync(path.join(repoDir, '.factory/config.json')));
    assert.ok(fs.existsSync(path.join(repoDir, '.factory/guardrails.json')));
    assert.ok(fs.existsSync(path.join(repoDir, '.factory/feature-map/README.md')));
    assert.ok(fs.existsSync(path.join(repoDir, 'AGENTS.md')));
    assert.ok(fs.existsSync(path.join(repoDir, '.github/workflows/factory-ci.yml')));
    assert.ok(fs.existsSync(path.join(repoDir, '.github/workflows/factory-weekly-routine.yml')));
    assert.ok(fs.existsSync(path.join(repoDir, 'Dockerfile.factory')));
    assert.ok(fs.existsSync(path.join(repoDir, '.devcontainer/devcontainer.json')));
    assert.ok(initRes.skillsInstalled >= 20);

    const opencodeJson = JSON.parse(fs.readFileSync(path.join(repoDir, 'opencode.json'), 'utf8'));
    assert.ok(opencodeJson.mcp && opencodeJson.mcp.servers && opencodeJson.mcp.servers['chrome-devtools']);
    assert.equal(opencodeJson.mcp.servers['chrome-devtools'].disabled, false);

    const agentsLines = fs.readFileSync(path.join(repoDir, 'AGENTS.md'), 'utf8').split('\n').length;
    assert.ok(agentsLines <= 80, `AGENTS.md should be <= 80 lines, got ${agentsLines}`);

    // 2. m-spec-and-loop maintain audit should be healthy right after init
    const maintainRes = await runMaintain(repoDir);
    assert.equal(maintainRes.ok, true);
    assert.equal(maintainRes.chromeMcpWired, true);

    // 3. Create 2 OpenSpec changes and commit baseline
    addOpenSpecChange(repoDir, 'feat-alpha');
    addOpenSpecChange(repoDir, 'feat-beta');
    execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'chore: init factory & specs'], { cwd: repoDir, stdio: 'ignore' });

    // 4. Create mock opencode binary that handles Builder, Verifier, and Reviewer roles
    const stateFile = path.join(mockDir, 'verify-count.txt');
    const mockBin = createMockOpenCodeBin(
      mockDir,
      `
const fs = require('node:fs');
const path = require('node:path');
const prompt = process.argv[process.argv.length - 1] || '';

if (prompt.includes('# Role: Factory Runtime Verifier')) {
  const m = prompt.match(/Evidence output directory \\(MUST persist artifacts here\\): \`([^\`]+)\`/);
  const evidenceDir = m ? m[1] : process.cwd();
  fs.mkdirSync(evidenceDir, { recursive: true });
  fs.writeFileSync(path.join(evidenceDir, 'proof.png'), 'FAKE_PNG_EVIDENCE');

  // If testing eval mutant: check src/math.js actually adds 2+2 === 4
  const mathMod = require(path.join(process.cwd(), 'src', 'math.js'));
  if (mathMod.add(2, 2) !== 4) {
    console.log('<verification_verdict>' + JSON.stringify({
      status: 'FAIL',
      summary: 'math.add(2,2) returned wrong result',
      featuresChecked: ['primary-user-flow'],
      consoleErrors: [],
      networkErrors: [],
      evidenceFiles: ['proof.png'],
      failures: ['math.add regression detected']
    }) + '</verification_verdict>');
    process.exit(0);
  }

  // Trigger one fix cycle on feat-alpha first verify attempt
  if (prompt.includes('Change: feat-alpha')) {
    const count = fs.existsSync(${JSON.stringify(stateFile)})
      ? Number(fs.readFileSync(${JSON.stringify(stateFile)}, 'utf8'))
      : 0;
    fs.writeFileSync(${JSON.stringify(stateFile)}, String(count + 1));
    if (count === 0) {
      console.log('<verification_verdict>' + JSON.stringify({
        status: 'FAIL',
        summary: 'First verify failed to test fix loop',
        featuresChecked: ['primary-user-flow'],
        consoleErrors: [],
        networkErrors: [],
        evidenceFiles: ['proof.png'],
        failures: ['Missing greeting export'],
        nextBuilderHints: ['Add greeting export to src/feat-alpha.js']
      }) + '</verification_verdict>');
      process.exit(0);
    }
  }

  console.log('<verification_verdict>' + JSON.stringify({
    status: 'PASS',
    summary: 'Verified live with Chrome DevTools MCP mock',
    featuresChecked: ['primary-user-flow'],
    consoleErrors: [],
    networkErrors: [],
    evidenceFiles: ['proof.png'],
    failures: []
  }) + '</verification_verdict>');
  process.exit(0);
}

if (prompt.includes('# Role: Factory Isolated Code Reviewer')) {
  console.log('<review_verdict>' + JSON.stringify({
    status: 'APPROVED',
    summary: 'Zero high-signal findings.',
    findings: [],
    droppedCount: 0,
    guardrailCandidates: []
  }) + '</review_verdict>');
  process.exit(0);
}

// Builder role (Mini Ralph iteration)
const changeMatch = prompt.match(/OpenSpec PRD Snapshot: ([a-z0-9-]+)/i);
const changeName = changeMatch ? changeMatch[1] : 'feat-alpha';
const targetFile = path.join(process.cwd(), 'src', changeName + '.js');
fs.writeFileSync(targetFile, 'exports.ok = true;\\nexports.name = ' + JSON.stringify(changeName) + ';\\n');

const tasksFile = path.join(process.cwd(), 'openspec', 'changes', changeName, 'tasks.md');
if (fs.existsSync(tasksFile)) {
  const updated = fs.readFileSync(tasksFile, 'utf8').replace('- [ ]', '- [x]');
  fs.writeFileSync(tasksFile, updated);
}
console.log('Implemented ' + changeName);
console.log('<promise>COMPLETE</promise>');
`
    );

    process.env.MSL_OPENCODE_BIN = mockBin;

    // 5. Run single-spec 3-role pipeline (verifies worktree isolation + automatic fix cycle!)
    const singleRes = await runSingleSpecPipeline(repoDir, {
      change: 'feat-alpha',
      noBoot: true,
      maxFixCycles: 2,
      maxIterations: 5,
      quiet: true,
    });
    assert.equal(singleRes.succeeded, true);
    assert.equal(singleRes.cycles.length, 2, 'Expected cycle 0 verify FAIL -> auto-fix -> cycle 1 PASS');
    assert.ok(singleRes.worktree && fs.existsSync(singleRes.worktree.path));
    assert.equal(singleRes.review.mergeAction, 'AUTO_MERGE_ELIGIBLE');

    // 6. Run parallel multi-spec pipeline across feat-alpha and feat-beta in 2 separate Git worktrees
    const batchRes = await runMultiSpecPipeline(repoDir, {
      changes: ['feat-alpha', 'feat-beta'],
      concurrency: 2,
      noBoot: true,
      maxIterations: 5,
      quiet: true,
    });
    assert.equal(batchRes.succeeded, true);
    assert.equal(batchRes.results.length, 2);
    const betaWtDir = path.resolve(repoDir, '..', `.${path.basename(repoDir)}-worktrees`, 'feat-beta');
    assert.ok(fs.existsSync(path.join(betaWtDir, 'src/feat-beta.js')));

    // 7. Lauren Tan's Skill Eval Harness: prove verifier passes baseline AND catches mutant bug!
    const evalFixture = initEvalFixture(repoDir, 'math-broken-add', {
      mutateCommand: "node -e \"require('fs').writeFileSync('src/math.js', 'exports.add = (a, b) => a - b;\\\\n')\"",
      expectedFailureSubstring: 'math.add regression',
    });
    assert.ok(fs.existsSync(evalFixture.specPath));

    const evalRes = await runEvals(repoDir, { noBoot: true, quiet: true });
    assert.equal(evalRes.ok, true);
    assert.equal(evalRes.passedCount, 1);
    assert.equal(evalRes.results[0].control.status, 'PASS');
    assert.equal(evalRes.results[0].mutant.status, 'FAIL');
  } finally {
    if (prevBin === undefined) delete process.env.MSL_OPENCODE_BIN;
    else process.env.MSL_OPENCODE_BIN = prevBin;
    const siblingWtRoot = path.resolve(repoDir, '..', `.${path.basename(repoDir)}-worktrees`);
    fs.rmSync(siblingWtRoot, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
    fs.rmSync(mockDir, { recursive: true, force: true });
  }
});

test('E2E (External mode default): foobar stays untouched, foobar_factory runs full 3-role pipeline, parallel specs, eval, routine & dashboard', async () => {
  const parentTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'msl-ext-e2e-'));
  const foobarDir = path.join(parentTmp, 'foobar');
  const factoryDir = path.join(parentTmp, 'foobar_factory');
  const mockDir = fs.mkdtempSync(path.join(os.tmpdir(), 'msl-ext-mock-bin-'));
  const prevBin = process.env.MSL_OPENCODE_BIN;

  try {
    // 0. Set up existing target project `foobar` with its own git history & native AGENTS.md
    fs.mkdirSync(path.join(foobarDir, 'src'), { recursive: true });
    execFileSync('git', ['init', '-b', 'main'], { cwd: foobarDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'dev@example.com'], { cwd: foobarDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Existing Dev'], { cwd: foobarDir, stdio: 'ignore' });
    fs.writeFileSync(
      path.join(foobarDir, 'package.json'),
      JSON.stringify({ name: 'foobar', version: '1.0.0', scripts: { test: 'node -e "process.exit(0)"' } }, null, 2)
    );
    fs.writeFileSync(path.join(foobarDir, 'src/math.js'), 'exports.add = (a, b) => a + b;\n');
    fs.writeFileSync(path.join(foobarDir, 'AGENTS.md'), '# Foobar Native Rules\n- Keep exports pure.\n');
    execFileSync('git', ['add', '.'], { cwd: foobarDir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'feat: initial existing project'], { cwd: foobarDir, stdio: 'ignore' });

    const targetSnapshotBefore = fs.readdirSync(foobarDir).sort();

    // 1. Default `m-spec-and-loop init --yes` targeting `foobar` -> creates sibling `foobar_factory`
    const initRes = await runInit(foobarDir, { yes: true, skipOpenspec: true });
    assert.equal(initRes.mode, 'external');
    assert.equal(initRes.isExternal, true);
    assert.equal(initRes.targetRoot, foobarDir);
    assert.equal(initRes.factoryRoot, factoryDir);
    assert.equal(initRes.factoryGitInitialized, true);
    assert.ok(fs.existsSync(path.join(factoryDir, '.git')), 'foobar_factory must be auto git-initialized');
    assert.ok(fs.existsSync(path.join(factoryDir, '.factory/config.json')));
    assert.ok(fs.existsSync(path.join(factoryDir, '.factory/guardrails.json')));
    assert.ok(fs.existsSync(path.join(factoryDir, '.factory/feature-map/README.md')));
    assert.ok(fs.existsSync(path.join(factoryDir, '.factory/templates/ci/factory-ci.yml')));
    assert.ok(fs.existsSync(path.join(factoryDir, 'opencode.json')));
    assert.ok(fs.existsSync(path.join(factoryDir, 'AGENTS.md')));
    assert.ok(initRes.skillsInstalled >= 20);

    // Target repo `foobar` MUST remain 100% untouched!
    assert.deepEqual(fs.readdirSync(foobarDir).sort(), targetSnapshotBefore);
    assert.equal(fs.existsSync(path.join(foobarDir, '.factory')), false);
    assert.equal(fs.existsSync(path.join(foobarDir, 'openspec')), false);
    assert.equal(fs.existsSync(path.join(foobarDir, 'opencode.json')), false);
    assert.equal(fs.existsSync(path.join(foobarDir, '.github')), false);
    assert.equal(execFileSync('git', ['status', '--porcelain'], { cwd: foobarDir, encoding: 'utf8' }).trim(), '');

    // 2. Doctor & Maintain work seamlessly from BOTH `foobar` and `foobar_factory`
    const docFromTarget = runDoctor(foobarDir);
    assert.equal(docFromTarget.mode, 'external');
    assert.equal(docFromTarget.factoryRoot, factoryDir);
    assert.equal(docFromTarget.targetRoot, foobarDir);
    assert.ok(docFromTarget.checks.find((c) => c.name === 'external factory git repo' && c.ok));

    const maintainFromTarget = await runMaintain(foobarDir);
    assert.equal(maintainFromTarget.ok, true);
    assert.equal(maintainFromTarget.chromeMcpWired, true);

    const maintainFromFactory = await runMaintain(factoryDir);
    assert.equal(maintainFromFactory.ok, true);
    assert.equal(maintainFromFactory.targetRoot, foobarDir);

    // 3. Author 2 OpenSpec changes INSIDE `foobar_factory/openspec/changes/` (NOT inside `foobar`!)
    addOpenSpecChange(factoryDir, 'feat-alpha');
    addOpenSpecChange(factoryDir, 'feat-beta');

    // 4. Mock opencode binary handling External Mode Builder (updates external tasks.md, writes code in worktree),
    //    Verifier (writes proof into external evidenceDir), and Reviewer (sees native foobar/AGENTS.md!)
    const stateFile = path.join(mockDir, 'ext-verify-count.txt');
    const reviewSawNativeAgentsFile = path.join(mockDir, 'saw-native-agents.txt');
    const mockBin = createMockOpenCodeBin(
      mockDir,
      `
const fs = require('node:fs');
const path = require('node:path');
const prompt = process.argv[process.argv.length - 1] || '';

if (prompt.includes('# Role: Factory Runtime Verifier')) {
  const m = prompt.match(/Evidence output directory \\(MUST persist artifacts here\\): \`([^\`]+)\`/);
  const evidenceDir = m ? m[1] : process.cwd();
  fs.mkdirSync(evidenceDir, { recursive: true });
  fs.writeFileSync(path.join(evidenceDir, 'proof.png'), 'FAKE_PNG_EVIDENCE');

  // Verify math.js from target worktree (supports skill eval mutation test)
  const projMatch = prompt.match(/Project root: \`([^\`]+)\`/);
  const targetCwd = projMatch ? projMatch[1] : process.cwd();
  const mathMod = require(path.join(targetCwd, 'src', 'math.js'));
  if (mathMod.add(2, 2) !== 4) {
    console.log('<verification_verdict>' + JSON.stringify({
      status: 'FAIL',
      summary: 'math.add(2,2) returned wrong result',
      featuresChecked: ['primary-user-flow'],
      consoleErrors: [],
      networkErrors: [],
      evidenceFiles: ['proof.png'],
      failures: ['math.add regression detected']
    }) + '</verification_verdict>');
    process.exit(0);
  }

  // Trigger 1 fix cycle on feat-alpha first verify attempt
  if (prompt.includes('Change: feat-alpha')) {
    const count = fs.existsSync(${JSON.stringify(stateFile)})
      ? Number(fs.readFileSync(${JSON.stringify(stateFile)}, 'utf8'))
      : 0;
    fs.writeFileSync(${JSON.stringify(stateFile)}, String(count + 1));
    if (count === 0) {
      console.log('<verification_verdict>' + JSON.stringify({
        status: 'FAIL',
        summary: 'First verify failed to exercise external fix loop',
        featuresChecked: ['primary-user-flow'],
        consoleErrors: [],
        networkErrors: [],
        evidenceFiles: ['proof.png'],
        failures: ['Missing greeting export'],
        nextBuilderHints: ['Add greeting export to src/feat-alpha.js']
      }) + '</verification_verdict>');
      process.exit(0);
    }
  }

  console.log('<verification_verdict>' + JSON.stringify({
    status: 'PASS',
    summary: 'External factory verified live.',
    featuresChecked: ['primary-user-flow'],
    consoleErrors: [],
    networkErrors: [],
    evidenceFiles: ['proof.png'],
    failures: []
  }) + '</verification_verdict>');
  process.exit(0);
}

if (prompt.includes('# Role: Factory Isolated Code Reviewer')) {
  if (prompt.includes('Foobar Native Rules')) {
    fs.writeFileSync(${JSON.stringify(reviewSawNativeAgentsFile)}, 'yes');
  }
  console.log('<review_verdict>' + JSON.stringify({
    status: 'APPROVED',
    summary: 'Clean external factory diff with zero findings.',
    findings: [],
    droppedCount: 0,
    guardrailCandidates: []
  }) + '</review_verdict>');
  process.exit(0);
}

// Builder role: write product file ONLY in current worktree, tick external tasks.md path from prompt!
const changeMatch = prompt.match(/OpenSpec PRD Snapshot: ([a-z0-9-]+)/i);
const changeName = changeMatch ? changeMatch[1] : 'feat-alpha';
const targetFile = path.join(process.cwd(), 'src', changeName + '.js');
fs.writeFileSync(targetFile, 'exports.ok = true;\\nexports.name = ' + JSON.stringify(changeName) + ';\\n');

const tasksMatch = prompt.match(/Tasks file to update \\(\`- \\[x\\]\`\\):\\*\\* \`([^\`]+)\`/);
if (tasksMatch && fs.existsSync(tasksMatch[1])) {
  const updated = fs.readFileSync(tasksMatch[1], 'utf8').replace('- [ ]', '- [x]');
  fs.writeFileSync(tasksMatch[1], updated);
}
console.log('Implemented ' + changeName);
console.log('<promise>COMPLETE</promise>');
`
    );

    process.env.MSL_OPENCODE_BIN = mockBin;

    // 5. Run single-spec pipeline invoked FROM `foobar/` (auto-detecting `../foobar_factory`!)
    const singleRes = await runSingleSpecPipeline(foobarDir, {
      change: 'feat-alpha',
      noBoot: true,
      maxFixCycles: 2,
      maxIterations: 5,
      quiet: true,
    });
    assert.equal(singleRes.mode, 'external');
    assert.equal(singleRes.succeeded, true);
    assert.equal(singleRes.cycles.length, 2, 'Expected cycle 0 verify FAIL -> auto-fix -> cycle 1 PASS');
    assert.equal(singleRes.review.mergeAction, 'AUTO_MERGE_ELIGIBLE');
    assert.equal(fs.readFileSync(reviewSawNativeAgentsFile, 'utf8'), 'yes', 'Reviewer should include target native AGENTS.md');

    // Worktree MUST live inside `foobar_factory/worktrees/feat-alpha`!
    const expectedAlphaWt = path.join(factoryDir, 'worktrees', 'feat-alpha');
    assert.equal(singleRes.worktree.path, expectedAlphaWt);
    assert.ok(fs.existsSync(path.join(expectedAlphaWt, 'src', 'feat-alpha.js')));

    // External tasks.md in foobar_factory MUST have been ticked `- [x]`
    const extTasksText = fs.readFileSync(path.join(factoryDir, 'openspec', 'changes', 'feat-alpha', 'tasks.md'), 'utf8');
    assert.ok(extTasksText.includes('- [x]'), 'External tasks.md should be ticked [x]');

    // Committed diff on `foobar` branch MUST contain ONLY product code (zero openspec/.factory files!)
    const committedFiles = execFileSync('git', ['diff', '--name-only', 'main...HEAD'], {
      cwd: expectedAlphaWt,
      encoding: 'utf8',
    }).trim().split('\n').filter(Boolean);
    assert.deepEqual(committedFiles, ['src/feat-alpha.js']);

    // Evidence packet & dashboard live inside `foobar_factory/.factory/`
    assert.ok(singleRes.evidencePacketPath.startsWith(factoryDir));
    assert.ok(fs.existsSync(singleRes.evidencePacketPath));
    const dash = generateDashboard(foobarDir);
    assert.equal(dash.htmlPath, path.join(factoryDir, '.factory', 'dashboard.html'));
    const dashHtml = fs.readFileSync(dash.htmlPath, 'utf8');
    assert.ok(dashHtml.includes('Mode: <code>external</code>'));
    assert.ok(dashHtml.includes('feat-alpha'));
    assert.ok(dashHtml.includes('proof.png'));

    // `foobar` main checkout MUST STILL be 100% spotless!
    assert.deepEqual(fs.readdirSync(foobarDir).sort(), targetSnapshotBefore);
    assert.equal(execFileSync('git', ['status', '--porcelain'], { cwd: foobarDir, encoding: 'utf8' }).trim(), '');

    // 6. Parallel multi-spec execution across feat-alpha & feat-beta in separate worktrees under `foobar_factory/worktrees/`
    const batchRes = await runMultiSpecPipeline(foobarDir, {
      changes: ['feat-alpha', 'feat-beta'],
      concurrency: 2,
      noBoot: true,
      maxIterations: 5,
      quiet: true,
    });
    assert.equal(batchRes.succeeded, true);
    assert.equal(batchRes.results.length, 2);
    assert.ok(fs.existsSync(path.join(factoryDir, 'worktrees', 'feat-beta', 'src', 'feat-beta.js')));

    // 7. Skill Eval in External Mode (control PASS, mutant FAIL, detached worktrees inside foobar_factory/worktrees/)
    const evalFixture = initEvalFixture(foobarDir, 'math-broken-add', {
      mutateCommand: "node -e \"require('fs').writeFileSync('src/math.js', 'exports.add = (a, b) => a - b;\\\\n')\"",
      expectedFailureSubstring: 'math.add regression',
    });
    assert.ok(evalFixture.specPath.startsWith(factoryDir));
    const evalRes = await runEvals(foobarDir, { noBoot: true, quiet: true });
    assert.equal(evalRes.ok, true);
    assert.equal(evalRes.results[0].control.status, 'PASS');
    assert.equal(evalRes.results[0].mutant.status, 'FAIL');

    // 8. Routine executes tests against `foobar` and writes report under `foobar_factory/.factory/runs/`
    const routineRes = await runRoutine(foobarDir, 'flaky-tests', { attempts: 2 });
    assert.equal(routineRes.ok, true);

    // Final check: `foobar/` STILL untouched!
    assert.deepEqual(fs.readdirSync(foobarDir).sort(), targetSnapshotBefore);
  } finally {
    if (prevBin === undefined) delete process.env.MSL_OPENCODE_BIN;
    else process.env.MSL_OPENCODE_BIN = prevBin;
    fs.rmSync(parentTmp, { recursive: true, force: true });
    fs.rmSync(mockDir, { recursive: true, force: true });
  }
});
