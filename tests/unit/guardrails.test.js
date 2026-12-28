'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { saveGuardrails, defaultGuardrails } = require('../../lib/config');
const {
  matchesAnyGlob,
  classifyRiskTier,
  checkGuardrails,
  addGuardrailRule,
} = require('../../lib/guardrails');

function makeTempRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'msl-guardrails-test-'));
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir, stdio: 'ignore' });
  fs.writeFileSync(path.join(dir, 'README.md'), '# temp\n');
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
  return dir;
}

test('matchesAnyGlob matches nested and exact paths', () => {
  assert.equal(matchesAnyGlob('src/auth/login.js', ['**/auth/**']), true);
  assert.equal(matchesAnyGlob('src/ui/button.tsx', ['src/ui/**']), true);
  assert.equal(matchesAnyGlob('src/db/client.js', ['src/ui/**']), false);
  assert.equal(matchesAnyGlob('Dockerfile.factory', ['Dockerfile*']), true);
});

test('classifyRiskTier distinguishes low, medium, and high risk', () => {
  const gr = defaultGuardrails();
  assert.equal(classifyRiskTier(['src/ui/card.js'], gr).tier, 'low');
  assert.equal(classifyRiskTier(['package.json'], gr).tier, 'medium');
  assert.equal(classifyRiskTier(['src/auth/jwt.js'], gr).tier, 'high');
});

test('checkGuardrails detects forbidden patterns, boundary violations, and AGENTS.md bloat', () => {
  const dir = makeTempRepo();
  try {
    const gr = defaultGuardrails({
      boundaryRules: [
        {
          id: 'no-ui-to-db',
          from: 'src/ui/**',
          forbidImport: 'src/db',
          description: 'UI must not import DB directly',
          severity: 'high',
        },
      ],
    });
    saveGuardrails(dir, gr);

    fs.mkdirSync(path.join(dir, 'src/ui'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'src/ui/view.js'),
      "const db = require('../db/pool');\ndebugger;\nmodule.exports = db;\n"
    );
    fs.writeFileSync(path.join(dir, 'AGENTS.md'), Array(95).fill('line').join('\n') + '\n');

    const res = checkGuardrails(dir, { files: ['src/ui/view.js'], runCommands: false });
    assert.equal(res.ok, false);
    assert.ok(res.violations.some((v) => v.id === 'no-debugger-statements'));
    assert.ok(res.violations.some((v) => v.id === 'no-ui-to-db'));
    assert.ok(res.violations.some((v) => v.id === 'agents-md-bloat'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('addGuardrailRule persists new pattern rule into .factory/guardrails.json', () => {
  const dir = makeTempRepo();
  try {
    saveGuardrails(dir, defaultGuardrails());
    const added = addGuardrailRule(dir, {
      kind: 'pattern',
      id: 'no-console-log',
      regex: 'console\\.log\\(',
      description: 'Use structured logger',
      severity: 'high',
    });
    assert.ok(added.guardrails.forbiddenPatterns.some((r) => r.id === 'no-console-log'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
