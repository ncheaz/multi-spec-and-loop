'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { runInit } = require('../../lib/commands/init');
const { runVerify } = require('../../lib/commands/verify');
const { runReview } = require('../../lib/commands/review');

function makeTempProject() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'msl-vr-unit-'));
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir, stdio: 'ignore' });
  return dir;
}

test('runVerify rejects hallucinated PASS when strictEvidence is enabled and no evidence exists', async () => {
  const dir = makeTempProject();
  try {
    await runInit(dir, { yes: true, mode: 'hosted', skipOpenspec: true, noCi: true });

    const report = await runVerify(dir, {
      cwd: dir,
      change: 'demo',
      noBoot: true,
      quiet: true,
      openCodeRunner: async () => ({
        exitCode: 0,
        stderr: '',
        stdout: `<verification_verdict>{"status":"PASS","summary":"Looks good!","featuresChecked":["primary-user-flow"],"consoleErrors":[],"networkErrors":[],"evidenceFiles":["nonexistent.png"],"failures":[]}</verification_verdict>`,
      }),
    });

    assert.equal(report.passed, false);
    assert.equal(report.status, 'FAIL');
    assert.ok(report.failures.some((f) => f.includes('missing on disk')));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('runVerify passes when real evidence file is saved on disk and zero errors occur', async () => {
  const dir = makeTempProject();
  try {
    await runInit(dir, { yes: true, mode: 'hosted', skipOpenspec: true, noCi: true });
    const evidenceDir = path.join(dir, '.factory', 'evidence', 'demo', 'custom-run');

    const report = await runVerify(dir, {
      cwd: dir,
      change: 'demo',
      noBoot: true,
      quiet: true,
      evidenceDir,
      openCodeRunner: async () => {
        const shot = path.join(evidenceDir, 'home.png');
        fs.writeFileSync(shot, 'PNG_BYTES');
        return {
          exitCode: 0,
          stderr: '',
          stdout: `<verification_verdict>{"status":"PASS","summary":"Verified live.","featuresChecked":["primary-user-flow"],"consoleErrors":[],"networkErrors":[],"evidenceFiles":["home.png"],"failures":[]}</verification_verdict>`,
        };
      },
    });

    assert.equal(report.passed, true);
    assert.equal(report.status, 'PASS');
    assert.equal(report.verifiedEvidenceFiles.length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('runReview drops low-confidence findings (<80) and classifies AUTO_MERGE_ELIGIBLE vs HUMAN_REVIEW_REQUIRED', async () => {
  const dir = makeTempProject();
  try {
    await runInit(dir, { yes: true, mode: 'hosted', skipOpenspec: true, noCi: true });
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src/hello.js'), 'exports.hello = () => "hi";\n');
    execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'base'], { cwd: dir, stdio: 'ignore' });

    // Low-risk change with one low-confidence nit (dropped -> APPROVED & AUTO_MERGE_ELIGIBLE)
    fs.writeFileSync(path.join(dir, 'src/hello.js'), 'exports.hello = () => "hello";\n');
    const lowRisk = await runReview(dir, {
      cwd: dir,
      base: 'main',
      quiet: true,
      skipCommands: true,
      verifyPassed: true,
      openCodeRunner: async () => ({
        exitCode: 0,
        stderr: '',
        stdout: `<review_verdict>{"status":"COMMENT","summary":"Minor nit","findings":[{"id":"R1","lens":"style","severity":"medium","confidence":55,"file":"src/hello.js","line":1,"title":"Nit","evidence":"Personal preference"}]}</review_verdict>`,
      }),
    });

    assert.equal(lowRisk.passed, true);
    assert.equal(lowRisk.findings.length, 0);
    assert.equal(lowRisk.droppedCount, 1);
    assert.equal(lowRisk.risk.tier, 'low');
    assert.equal(lowRisk.mergeAction, 'AUTO_MERGE_ELIGIBLE');

    // High-risk path -> HUMAN_REVIEW_REQUIRED even when clean
    fs.mkdirSync(path.join(dir, 'src/auth'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src/auth/token.js'), 'exports.verify = () => true;\n');
    const highRisk = await runReview(dir, {
      cwd: dir,
      base: 'main',
      quiet: true,
      skipCommands: true,
      verifyPassed: true,
      openCodeRunner: async () => ({
        exitCode: 0,
        stderr: '',
        stdout: `<review_verdict>{"status":"APPROVED","summary":"Clean","findings":[]}</review_verdict>`,
      }),
    });

    assert.equal(highRisk.risk.tier, 'high');
    assert.equal(highRisk.mergeAction, 'HUMAN_REVIEW_REQUIRED');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('runVerify resolves worktree-prefixed evidence paths and runReview surfaces providerError cleanly', async () => {
  const dir = makeTempProject();
  try {
    await runInit(dir, { yes: true, mode: 'hosted', skipOpenspec: true, noCi: true });
    const wtRoot = path.join(dir, '.factory', 'worktrees', 'demo-wt');
    const evidenceDir = path.join(wtRoot, '.factory', 'evidence', 'demo-wt', 'run-1');
    fs.mkdirSync(evidenceDir, { recursive: true });
    fs.writeFileSync(path.join(evidenceDir, 'shot.png'), 'PNG_DATA');

    const verifyReport = await runVerify(wtRoot, {
      cwd: wtRoot,
      change: 'demo-wt',
      noBoot: true,
      quiet: true,
      evidenceDir,
      openCodeRunner: async () => ({
        exitCode: 0,
        stderr: '',
        stdout: `<verification_verdict>{"status":"PASS","summary":"Verified.","featuresChecked":["primary-user-flow"],"consoleErrors":[],"networkErrors":[],"evidenceFiles":[".factory/worktrees/demo-wt/.factory/evidence/demo-wt/run-1/shot.png"],"failures":[]}</verification_verdict>`,
      }),
    });
    assert.equal(verifyReport.passed, true);
    assert.equal(verifyReport.status, 'PASS');
    assert.equal(verifyReport.missingEvidenceFiles.length, 0);
    assert.equal(verifyReport.verifiedEvidenceFiles.length, 1);

    const reviewReport = await runReview(dir, {
      cwd: dir,
      base: 'main',
      quiet: true,
      skipCommands: true,
      openCodeRunner: async () => ({
        exitCode: 0,
        stderr: '',
        stdout: '\u001b[91mError: Free usage limit reached. Subscribe to continue.\u001b[0m',
      }),
    });
    assert.equal(reviewReport.passed, false);
    assert.equal(reviewReport.status, 'ERROR');
    assert.ok(reviewReport.providerError && reviewReport.providerError.includes('Free usage limit reached'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
