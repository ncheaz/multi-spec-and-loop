'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execSync } = require('node:child_process');
const { resolveWorkspace } = require('../config');
const { runOpenCode } = require('../opencode');
const { auditHarness } = require('./maintain');
const { checkGuardrails } = require('../guardrails');
const { ensureDir, writeJson, makeRunId } = require('../fs-utils');

const BUILTIN_ROUTINES = {
  'verify-map-audit': {
    name: 'verify-map-audit',
    description: 'Audit Feature Map coverage & index hygiene and reconcile verification skill drift (Lauren Tan maintain-verification-skill).',
    needsAgent: true,
    buildPrompt(repoRoot, audit) {
      return [
        'Run the `maintain-verification-skill` workflow for this repository.',
        'Check `.factory/feature-map/README.md`, every feature file, and recent git commits.',
        'Update ONLY `.factory/feature-map/` and verification docs/helpers — never edit product source code.',
        '',
        'Current deterministic audit:',
        JSON.stringify(audit.findings, null, 2),
      ].join('\n');
    },
  },
  'guardrail-audit': {
    name: 'guardrail-audit',
    description: 'Scan recent commits and review reports for repeated mistake classes and promote them into .factory/guardrails.json (Lauren Tan /correct).',
    needsAgent: true,
    buildPrompt(repoRoot, audit) {
      return [
        'Run the `correct` skill workflow for this repository.',
        'Inspect repeated review findings and recent git history. Any mistake class that happened >= 2 times MUST be encoded as a deterministic rule in `.factory/guardrails.json` and listed in the `AGENTS.md` Rule Enforcement Table.',
        '',
        'Repeated findings discovered:',
        JSON.stringify(audit.repeatedFindings, null, 2),
      ].join('\n');
    },
  },
  'dead-code': {
    name: 'dead-code',
    description: 'Identify unused files, exports, and dead helpers; remove safely while keeping all tests and guardrails green (Boris Cherny weekly routine).',
    needsAgent: true,
    buildPrompt() {
      return [
        'Weekly Maintenance Routine: Dead Code Sweep.',
        '1. Scan the repository for unused files, unused exports, and dead code paths.',
        '2. Remove ONLY high-confidence dead code (never remove public API entrypoints or dynamically loaded files without proof).',
        '3. Run the full test suite and `m-spec-and-loop guardrails check` to prove zero regressions.',
        '4. Summarize deleted symbols/files and verification outputs.',
      ].join('\n');
    },
  },
  'flaky-tests': {
    name: 'flaky-tests',
    description: 'Run the test suite repeatedly (3x) to surface flaky/nondeterministic tests and diagnose or fix root causes.',
    needsAgent: false,
  },
  'deps-hygiene': {
    name: 'deps-hygiene',
    description: 'Check outdated/vulnerable packages and lockfile consistency.',
    needsAgent: false,
  },
};

function listRoutines() {
  return Object.values(BUILTIN_ROUTINES).map(({ name, description, needsAgent }) => ({
    name,
    description,
    needsAgent,
  }));
}

async function runRoutine(projectRoot, routineName, options = {}) {
  const ws = resolveWorkspace(projectRoot, { factoryDir: options.factoryDir });
  const { factoryRoot, targetRoot, config } = ws;
  const routine = BUILTIN_ROUTINES[routineName];
  if (!routine) {
    throw new Error(`Unknown routine "${routineName}". Available: ${Object.keys(BUILTIN_ROUTINES).join(', ')}`);
  }

  const runId = makeRunId(`routine-${routineName}`);
  const outDir = path.join(factoryRoot, '.factory', 'runs', runId);
  ensureDir(outDir);

  if (routineName === 'flaky-tests') {
    const testCmd = (config.roles.verifier && config.roles.verifier.testCommand) || 'npm test';
    const runs = [];
    const attempts = Number(options.attempts || 3);
    for (let i = 1; i <= attempts; i++) {
      try {
        execSync(testCmd, { cwd: targetRoot, stdio: ['ignore', 'pipe', 'pipe'] });
        runs.push({ attempt: i, ok: true });
      } catch (err) {
        runs.push({ attempt: i, ok: false, stderr: (err.stderr || err.message || '').toString().slice(0, 500) });
      }
    }
    const passCount = runs.filter((r) => r.ok).length;
    const flaky = passCount > 0 && passCount < attempts;
    const report = {
      runId,
      routine: routineName,
      ok: passCount === attempts,
      flaky,
      testCommand: testCmd,
      runs,
    };
    writeJson(path.join(outDir, 'routine-report.json'), report);
    return report;
  }

  if (routineName === 'deps-hygiene') {
    let outdated = '';
    try {
      outdated = execSync('npm outdated --json', { cwd: targetRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      outdated = (err.stdout || '{}').toString();
    }
    const guardrails = checkGuardrails(targetRoot, { runCommands: false, factoryRoot });
    const report = {
      runId,
      routine: routineName,
      ok: guardrails.ok,
      outdated: outdated.slice(0, 4000),
      guardrailViolations: guardrails.violations.length,
    };
    writeJson(path.join(outDir, 'routine-report.json'), report);
    return report;
  }

  // Agent-assisted routine
  const audit = auditHarness(factoryRoot, { factoryDir: factoryRoot });
  const prompt = routine.buildPrompt(factoryRoot, audit);

  if (options.dryRun || (options.dryRunIfNoLlm && !process.env.OPENCODE_API_KEY && !options.openCodeRunner && !process.env.MSL_OPENCODE_BIN)) {
    const report = {
      runId,
      routine: routineName,
      ok: audit.ok,
      dryRun: true,
      auditFindings: audit.findings,
      promptPreview: prompt.slice(0, 600),
    };
    writeJson(path.join(outDir, 'routine-report.json'), report);
    return report;
  }

  const invokeFn = options.openCodeRunner || runOpenCode;
  const agentCwd = routineName === 'dead-code' ? targetRoot : factoryRoot;
  const runnerCfg = config.runner || {};
  const res = await invokeFn({
    prompt,
    model: options.model || (config.roles.maintainer && config.roles.maintainer.model) || '',
    cwd: agentCwd,
    idleTimeoutMs: runnerCfg.idleTimeoutMs,
    maxSessionMs: runnerCfg.maxSessionMs,
    killGraceMs: runnerCfg.killGraceMs,
    verbose: Boolean(options.verbose),
    quiet: Boolean(options.quiet),
  });

  const report = {
    runId,
    routine: routineName,
    ok: res.exitCode === 0,
    exitCode: res.exitCode,
    outputTail: (res.stdout || '').slice(-2000),
  };
  writeJson(path.join(outDir, 'routine-report.json'), report);
  return report;
}

module.exports = {
  BUILTIN_ROUTINES,
  listRoutines,
  runRoutine,
};
