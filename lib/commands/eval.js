'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execSync } = require('node:child_process');
const { resolveWorkspace } = require('../config');
const { runGit, applyPatch, hasCommits, bootstrapWorktreeDependencies, cleanupBootstrappedNodeModules } = require('../git-utils');
const { ensureDir, readJson, writeJson, writeText, slugify, makeRunId } = require('../fs-utils');
const { runVerify } = require('./verify');

function listEvals(projectRoot, options = {}) {
  const ws = resolveWorkspace(projectRoot, { factoryDir: options.factoryDir });
  const evalsRoot = path.join(ws.factoryRoot, '.factory', 'evals');
  if (!fs.existsSync(evalsRoot)) return [];
  const entries = fs.readdirSync(evalsRoot, { withFileTypes: true });
  return entries
    .filter((e) => e.isDirectory())
    .map((e) => {
      const dir = path.join(evalsRoot, e.name);
      const specPath = path.join(dir, 'eval.json');
      if (!fs.existsSync(specPath)) return null;
      return {
        name: e.name,
        dir,
        specPath,
        spec: readJson(specPath),
      };
    })
    .filter(Boolean)
    .sort((a, b) => a.name.localeCompare(b.name));
}

function initEvalFixture(projectRoot, name, options = {}) {
  const ws = resolveWorkspace(projectRoot, { factoryDir: options.factoryDir });
  const slug = slugify(name);
  const evalDir = path.join(ws.factoryRoot, '.factory', 'evals', slug);
  ensureDir(evalDir);

  const evalSpec = {
    name: slug,
    description: options.description || `Prove the runtime verifier catches a realistic regression for "${slug}".`,
    features: options.features || [],
    patchFile: 'mutant.patch',
    mutateCommand: options.mutateCommand || '',
    expectedFailureSubstring: options.expectedFailureSubstring || '',
    url: options.url || '',
  };

  const specPath = path.join(evalDir, 'eval.json');
  const patchPath = path.join(evalDir, 'mutant.patch');
  writeJson(specPath, evalSpec);
  writeText(
    patchPath,
    '# Replace this file with a real unified diff (`git diff > .factory/evals/' + slug + '/mutant.patch`)\n' +
      '# that introduces a realistic bug your verifier MUST catch.\n',
    { overwrite: false }
  );

  return { slug, evalDir, specPath, patchPath };
}

function createDetachedTempWorktree(targetRoot, prefix, { isExternal = false, factoryRoot = null, config = null } = {}) {
  if (!hasCommits(targetRoot)) {
    throw new Error(
      `Cannot run skill eval: target repository "${targetRoot}" has no commits yet. Create an initial commit first (\`git add . && git commit -m "chore: initial commit"\`).`
    );
  }
  let wtPath;
  if (isExternal && factoryRoot) {
    // Keep detached eval worktree inside factoryRoot/worktrees/ so OpenCode inherits factoryRoot/opencode.json
    const evalWtParent = path.join(factoryRoot, 'worktrees');
    ensureDir(evalWtParent);
    wtPath = path.join(evalWtParent, `.eval-${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
  } else {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `msl-eval-${prefix}-`));
    // git worktree add requires a non-existent or empty target dir; remove empty mkdtemp dir first
    fs.rmSync(tmpDir, { recursive: true, force: true });
    wtPath = tmpDir;
  }
  runGit(['worktree', 'add', '--detach', wtPath, 'HEAD'], { cwd: targetRoot });
  bootstrapWorktreeDependencies(targetRoot, wtPath, config);
  return wtPath;
}

function cleanupTempWorktree(targetRoot, wtPath) {
  if (!wtPath) return;
  cleanupBootstrappedNodeModules(wtPath);
  runGit(['worktree', 'remove', '--force', wtPath], { cwd: targetRoot, allowFailure: true });
  fs.rmSync(wtPath, { recursive: true, force: true });
}

async function runSingleEval(workspace, evalEntry, options = {}) {
  const ws = typeof workspace === 'string'
    ? resolveWorkspace(workspace, { factoryDir: options.factoryDir })
    : workspace;
  const { factoryRoot, targetRoot, isExternal } = ws;
  const runId = makeRunId(`eval-${evalEntry.name}`);
  const evidenceBase = path.join(factoryRoot, '.factory', 'evidence', 'evals', runId);
  ensureDir(evidenceBase);

  const spec = evalEntry.spec || {};
  const patchPath = spec.patchFile ? path.join(evalEntry.dir, spec.patchFile) : null;
  const hasRealPatch = patchPath && fs.existsSync(patchPath) &&
    fs.readFileSync(patchPath, 'utf8').split('\n').some((l) => l.startsWith('diff --git ') || l.startsWith('--- '));
  const hasMutateCmd = Boolean(spec.mutateCommand && spec.mutateCommand.trim());

  if (!hasRealPatch && !hasMutateCmd) {
    return {
      name: evalEntry.name,
      passed: false,
      reason: 'Eval fixture has neither a valid mutant.patch nor a mutateCommand.',
      control: null,
      mutant: null,
    };
  }

  let controlWt = null;
  let mutantWt = null;

  try {
    // 1. Control run on clean HEAD -> Verifier MUST PASS
    controlWt = createDetachedTempWorktree(targetRoot, `${evalEntry.name}-control`, { isExternal, factoryRoot, config: ws.config });
    const controlReport = await runVerify(factoryRoot, {
      factoryDir: factoryRoot,
      cwd: controlWt,
      change: `eval-control-${evalEntry.name}`,
      features: spec.features && spec.features.length > 0 ? spec.features : null,
      url: spec.url || options.url,
      noBoot: options.noBoot,
      model: options.model,
      strictEvidence: options.strictEvidence,
      evidenceDir: path.join(evidenceBase, 'control'),
      verbose: options.verbose,
      quiet: options.quiet,
      openCodeRunner: options.openCodeRunner,
    });

    // 2. Mutant run with injected bug -> Verifier MUST FAIL
    mutantWt = createDetachedTempWorktree(targetRoot, `${evalEntry.name}-mutant`, { isExternal, factoryRoot, config: ws.config });
    if (hasRealPatch) {
      const applied = applyPatch(mutantWt, patchPath);
      if (!applied.ok) {
        return {
          name: evalEntry.name,
          passed: false,
          reason: `Failed to apply mutant.patch: ${applied.stderr}`,
          control: { status: controlReport.status, passed: controlReport.passed },
          mutant: null,
        };
      }
    }
    if (hasMutateCmd) {
      execSync(spec.mutateCommand, { cwd: mutantWt, stdio: ['ignore', 'pipe', 'pipe'] });
    }

    const mutantReport = await runVerify(factoryRoot, {
      factoryDir: factoryRoot,
      cwd: mutantWt,
      change: `eval-mutant-${evalEntry.name}`,
      features: spec.features && spec.features.length > 0 ? spec.features : null,
      url: spec.url || options.url,
      noBoot: options.noBoot,
      model: options.model,
      strictEvidence: options.strictEvidence,
      evidenceDir: path.join(evidenceBase, 'mutant'),
      verbose: options.verbose,
      quiet: options.quiet,
      openCodeRunner: options.openCodeRunner,
    });

    const controlOk = controlReport.status === 'PASS';
    const mutantCaught = mutantReport.status === 'FAIL';
    let substringMatched = true;
    if (spec.expectedFailureSubstring && mutantCaught) {
      const blob = JSON.stringify(mutantReport).toLowerCase();
      substringMatched = blob.includes(spec.expectedFailureSubstring.toLowerCase());
    }

    const passed = controlOk && mutantCaught && substringMatched;
    let reason = 'Verifier passed healthy control and caught injected bug mutation.';
    if (!controlOk) {
      reason = `FALSE POSITIVE: Verifier returned ${controlReport.status} on healthy baseline control.`;
    } else if (!mutantCaught) {
      reason = `FALSE NEGATIVE: Verifier returned ${mutantReport.status} on broken mutant! Tighten factory-verify or Feature Map assertions.`;
    } else if (!substringMatched) {
      reason = `Mutant failed, but report did not mention expected substring "${spec.expectedFailureSubstring}".`;
    }

    const result = {
      name: evalEntry.name,
      runId,
      passed,
      reason,
      evidenceDir: evidenceBase,
      control: { status: controlReport.status, passed: controlReport.passed, summary: controlReport.summary },
      mutant: { status: mutantReport.status, caughtBug: mutantCaught, summary: mutantReport.summary },
    };

    writeJson(path.join(evidenceBase, 'eval-report.json'), result);
    return result;
  } finally {
    cleanupTempWorktree(targetRoot, controlWt);
    cleanupTempWorktree(targetRoot, mutantWt);
  }
}

async function runEvals(projectRoot, options = {}) {
  const ws = resolveWorkspace(projectRoot, { factoryDir: options.factoryDir });
  const all = listEvals(ws.factoryRoot, { factoryDir: ws.factoryRoot });
  const selected = options.name ? all.filter((e) => e.name === options.name) : all;

  if (selected.length === 0) {
    return {
      ok: false,
      total: 0,
      passedCount: 0,
      results: [],
      message: options.name
        ? `Eval fixture "${options.name}" not found under .factory/evals/.`
        : 'No skill eval fixtures found under .factory/evals/. Create one with: m-spec-and-loop eval init <name>',
    };
  }

  const results = [];
  for (const entry of selected) {
    results.push(await runSingleEval(ws, entry, options));
  }

  const passedCount = results.filter((r) => r.passed).length;
  return {
    ok: passedCount === results.length,
    total: results.length,
    passedCount,
    results,
  };
}

module.exports = {
  listEvals,
  initEvalFixture,
  runSingleEval,
  runEvals,
};
