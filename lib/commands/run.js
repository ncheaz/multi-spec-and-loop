'use strict';

const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');
const { resolveWorkspace } = require('../config');
const { detectBaseBranch, resolveWorktreePath, createWorktree, removeWorktree } = require('../git-utils');
const { listChanges, resolveChange } = require('../openspec');
const { checkPipelinePreflight } = require('../readiness');
const { ensureDir, writeJsonAtomic, writeTextAtomic, makeRunId } = require('../fs-utils');
const { killAllChildGroups } = require('../process-registry');
const { runBuild } = require('./build');
const { runVerify } = require('./verify');
const { runReview } = require('./review');
const { generateEvidencePacket } = require('./report');
const { updateLiveStatus, generateDashboard } = require('./dashboard');
const miniRalph = require('../mini-ralph/index');

function formatFeedbackForBuilder({ cycle, verifyReport, reviewReport }) {
  const parts = [`## Automated Factory Feedback (Fix Cycle ${cycle})`];
  if (verifyReport && !verifyReport.passed) {
    parts.push('', '### Runtime Verification Failed (`m-spec-and-loop verify`)');
    parts.push(`Summary: ${verifyReport.summary}`);
    for (const fail of verifyReport.failures || []) {
      parts.push(`- Failure: ${typeof fail === 'string' ? fail : JSON.stringify(fail)}`);
    }
    for (const err of verifyReport.consoleErrors || []) {
      parts.push(`- Console error: ${err}`);
    }
    for (const err of verifyReport.networkErrors || []) {
      parts.push(`- Network error: ${err}`);
    }
    for (const hint of verifyReport.nextBuilderHints || []) {
      parts.push(`- Hint: ${hint}`);
    }
  }

  if (reviewReport && !reviewReport.passed) {
    parts.push('', '### Isolated Code Review Requested Changes (`m-spec-and-loop review`)');
    parts.push(`Summary: ${reviewReport.summary}`);
    for (const v of (reviewReport.guardrails && reviewReport.guardrails.violations) || []) {
      parts.push(`- [Guardrail:${v.severity}] ${v.id} at ${v.file}:${v.line}: ${v.message} (Fix: ${v.remediation || 'resolve violation'})`);
    }
    for (const f of reviewReport.findings || []) {
      parts.push(`- [Review:${f.severity}] ${f.file}:${f.line || 1} — ${f.title}: ${f.evidence} (Fix: ${f.suggestedFix || 'fix root cause'})`);
    }
  }

  parts.push('', 'Fix ALL items above, run focused verifiers, and prove the fix before emitting the completion promise.');
  return parts.join('\n');
}

function deriveFailureDiagnosis({ changeName, buildReport, verifyReport, reviewReport, primaryRalphDir }) {
  if (buildReport && !buildReport.completed) {
    if (buildReport.exitReason === 'prescan_failed') {
      const errs = (buildReport.prescan && buildReport.prescan.issues || [])
        .filter((i) => i.severity === 'error')
        .map((i) => i.message)
        .join('; ');
      return {
        reason: `Pre-scan rejected tasks.md: ${errs || 'see issues'}`,
        remediation: `Run \`m-spec-and-loop build --change ${changeName} --prescan\` to inspect and fix tasks.md.`,
      };
    }
    if (buildReport.exitReason === 'blocked_handoff') {
      const handoffPath = primaryRalphDir ? path.join(primaryRalphDir, 'HANDOFF.md') : '.ralph/HANDOFF.md';
      return {
        reason: `Builder requested operator handoff (BLOCKED_HANDOFF).`,
        remediation: `Read ${handoffPath}, resolve the blocker, then resume with \`m-spec-and-loop run --change ${changeName}\`.`,
      };
    }
    if (buildReport.exitReason === 'provider_error') {
      return {
        reason: 'Builder hit an OpenCode provider/quota error across all configured models.',
        remediation: 'Check OpenCode auth/quota or configure fallback models in `.factory/config.json` (`roles.builder.models`).',
      };
    }
    return {
      reason: `Builder did not complete (exitReason=${buildReport.exitReason || 'unknown'}).`,
      remediation: `Inspect \`m-spec-and-loop build --change ${changeName} --status\` or \`.ralph/errors.md\`.`,
    };
  }
  if (verifyReport && verifyReport.providerError) {
    return {
      reason: `Verifier hit OpenCode provider error: ${verifyReport.providerError}`,
      remediation: 'Configure fallback models in `.factory/config.json` (`roles.verifier.models`) or retry after quota reset.',
    };
  }
  if (reviewReport && reviewReport.providerError) {
    return {
      reason: `Reviewer hit OpenCode provider error: ${reviewReport.providerError}`,
      remediation: `Retry with \`m-spec-and-loop review --change ${changeName} --model <fallback>\` or \`--deterministic-only\`.`,
    };
  }
  if (verifyReport && !verifyReport.passed) {
    return {
      reason: `Runtime verification failed: ${verifyReport.summary || (verifyReport.failures || [])[0] || 'unknown'}`,
      remediation: `Inspect ${path.join(verifyReport.evidenceDir || '.factory/evidence', 'verification-report.md')}.`,
    };
  }
  if (reviewReport && !reviewReport.passed) {
    return {
      reason: `Isolated review requested changes: ${reviewReport.summary || 'blocking findings detected'}`,
      remediation: `Inspect ${path.join(reviewReport.evidenceDir || '.factory/evidence', 'review-report.md')}.`,
    };
  }
  return { reason: '', remediation: '' };
}

async function runSingleSpecPipeline(projectRoot, options = {}) {
  const ws = resolveWorkspace(projectRoot, { factoryDir: options.factoryDir });
  const { factoryRoot, targetRoot, mode, config } = ws;
  const useWorktree = options.noWorktree ? false : true;
  checkPipelinePreflight(ws, {
    role: 'run',
    requireWorktree: useWorktree,
    quiet: Boolean(options.quiet),
    noBoot: Boolean(options.noBoot),
  });
  const change = resolveChange(factoryRoot, config, options.change || null);
  checkPipelinePreflight(ws, {
    role: 'build',
    changeDir: change.dir,
    quiet: Boolean(options.quiet),
  });
  const baseBranch = options.base || detectBaseBranch(targetRoot, config.project.baseBranch);
  const maxFixCycles = options.maxFixCycles !== undefined
    ? Number(options.maxFixCycles)
    : (config.pipeline.maxFixCycles ?? 2);

  let executionRoot = targetRoot;
  let worktree = null;
  if (useWorktree) {
    const branchName = `${config.vcs.branchPrefix || 'factory/'}${change.name}`;
    const wtPath = resolveWorktreePath(targetRoot, config, change.name, factoryRoot);
    worktree = createWorktree({
      repoRoot: targetRoot,
      worktreePath: wtPath,
      branchName,
      baseRef: baseBranch,
      config,
    });
    executionRoot = worktree.path;
  }

  const runId = makeRunId(`spec-${change.name}`);
  const runDir = path.join(factoryRoot, '.factory', 'runs', runId);
  ensureDir(runDir);

  const cycles = [];
  let buildReport = null;
  let primaryRalphDir = null;
  let verifyReport = null;
  let reviewReport = null;
  let succeeded = false;

  const onSignal = (sig) => {
    killAllChildGroups('SIGTERM');
    updateLiveStatus(factoryRoot, change.name, {
      stage: 'INTERRUPTED',
      runId,
      error: `Process received ${sig}`,
    });
    process.exit(sig === 'SIGINT' ? 130 : 143);
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);

  try {
    updateLiveStatus(factoryRoot, change.name, { stage: 'INITIALIZING', runId, cycle: 0, error: null });
    let fixPromptPath = null;
    let fixRalphDir = null;
    for (let cycle = 0; cycle <= maxFixCycles; cycle++) {
      // Phase 1: Builder (OpenSpec + Mini Ralph loop; isolated fix-cycle ralphDir on cycle > 0)
      if (!options.skipBuild) {
        updateLiveStatus(factoryRoot, change.name, { stage: 'BUILDING', runId, cycle });
        buildReport = await runBuild(factoryRoot, {
          factoryDir: factoryRoot,
          cwd: executionRoot,
          change: change.name,
          inWorktree: true,
          worktree: false,
          managedByPipeline: true,
          tasksMode: cycle === 0,
          ralphDirOverride: cycle > 0 ? fixRalphDir : undefined,
          commitMessage: cycle > 0 ? `factory(${change.name}): fix cycle ${cycle} (verify/review feedback)` : '',
          promptFileOverride: cycle > 0 ? fixPromptPath : null,
          skipPrescan: cycle > 0,
          maxIterations: cycle > 0 ? Math.min(options.maxIterations || 5, 5) : options.maxIterations,
          noCommit: options.noCommit,
          selfHeal: options.selfHeal,
          model: options.builderModel,
          postTaskGate: options.postTaskGate,
          verbose: options.verbose,
          quiet: options.quiet,
          invoker: options.builderInvoker,
        });

        if (cycle === 0 && buildReport && buildReport.ralphDir) {
          primaryRalphDir = buildReport.ralphDir;
        }

        if (!buildReport.completed) {
          cycles.push({ cycle, stage: 'build', ok: false, exitReason: buildReport.exitReason });
          break;
        }
      }

      // Phase 2: Runtime Verifier (Chrome DevTools MCP in fresh OpenCode session)
      if (!options.skipVerify) {
        updateLiveStatus(factoryRoot, change.name, { stage: 'VERIFYING', runId, cycle });
        verifyReport = await runVerify(factoryRoot, {
          factoryDir: factoryRoot,
          cwd: executionRoot,
          change: change.name,
          managedByPipeline: true,
          url: options.url,
          noBoot: options.noBoot,
          fixedPort: options.fixedPort,
          model: options.verifierModel,
          strictEvidence: options.strictEvidence,
          verbose: options.verbose,
          quiet: options.quiet,
          openCodeRunner: options.openCodeRunner,
        });
      } else {
        verifyReport = { passed: true, status: 'SKIPPED', summary: 'Skipped via --skip-verify' };
      }

      // Abort immediately on OpenCode provider/quota error instead of burning fix cycles
      if (verifyReport && verifyReport.providerError) {
        cycles.push({
          cycle,
          stage: 'verify',
          ok: false,
          verifyStatus: verifyReport.status,
          providerError: verifyReport.providerError,
        });
        break;
      }

      // Phase 3: Isolated Reviewer (Deterministic Guardrails + Risk Tier + Fresh OpenCode Review)
      if (!options.skipReview) {
        updateLiveStatus(factoryRoot, change.name, { stage: 'REVIEWING', runId, cycle });
        reviewReport = await runReview(factoryRoot, {
          factoryDir: factoryRoot,
          cwd: executionRoot,
          change: change.name,
          managedByPipeline: true,
          base: baseBranch,
          model: options.reviewerModel,
          deterministicOnly: options.deterministicOnly,
          verifyPassed: verifyReport ? verifyReport.passed : undefined,
          verbose: options.verbose,
          quiet: options.quiet,
          openCodeRunner: options.openCodeRunner,
        });
      } else {
        reviewReport = {
          passed: true,
          status: 'SKIPPED',
          mergeAction: 'HUMAN_REVIEW_REQUIRED',
          summary: 'Skipped via --skip-review',
        };
      }

      if (reviewReport && reviewReport.providerError) {
        cycles.push({
          cycle,
          stage: 'review',
          ok: false,
          verifyStatus: verifyReport.status,
          reviewStatus: reviewReport.status,
          providerError: reviewReport.providerError,
        });
        break;
      }

      const cyclePassed = Boolean(verifyReport.passed) && Boolean(reviewReport.passed);
      cycles.push({
        cycle,
        stage: 'complete',
        ok: cyclePassed,
        verifyStatus: verifyReport.status,
        reviewStatus: reviewReport.status,
        mergeAction: reviewReport.mergeAction,
      });

      if (cyclePassed) {
        succeeded = true;
        break;
      }

      // Feed structured verify/review failures into an isolated fix-cycle ralphDir so
      // fix passes always start fresh (never blocked by cycle 0's iteration counter).
      if (cycle < maxFixCycles && !options.skipBuild && primaryRalphDir) {
        const nextCycle = cycle + 1;
        fixRalphDir = path.join(primaryRalphDir, 'fix-cycles', `cycle-${nextCycle}`);
        ensureDir(fixRalphDir);
        const feedback = formatFeedbackForBuilder({ cycle: nextCycle, verifyReport, reviewReport });
        fixPromptPath = path.join(fixRalphDir, `FIX-CYCLE-${nextCycle}.md`);
        writeTextAtomic(
          fixPromptPath,
          [
            `# OpenSpec PRD Snapshot: ${change.name} (Fix Cycle ${nextCycle})`,
            '',
            'All original `tasks.md` checkboxes are already completed. Do NOT stall waiting for unchecked checkboxes.',
            'Address ONLY the verification/review failures listed below, run focused tests to prove the fix, and output a standalone `<promise>COMPLETE</promise>` line when finished.',
            '',
            feedback,
          ].join('\n') + '\n'
        );
        miniRalph.addContext(fixRalphDir, feedback);
      }
    }

    let evidencePacket = null;
    try {
      evidencePacket = generateEvidencePacket(factoryRoot, {
        factoryDir: factoryRoot,
        change: change.name,
        cwd: executionRoot,
        verifyReport: verifyReport && verifyReport.status !== 'SKIPPED' ? verifyReport : null,
        reviewReport: reviewReport && reviewReport.status !== 'SKIPPED' ? reviewReport : null,
      });
    } catch {}

    let prUrl = null;
    if (succeeded && (options.openPr || config.pipeline.openPrOnPass) && worktree) {
      try {
        const title = `factory(${change.name}): automated build, verify & review`;
        const body = evidencePacket
          ? evidencePacket.markdown
          : [
              `Automated run \`${runId}\` via \`multi-spec-and-loop\`.`,
              '',
              `- **Verify:** ${verifyReport ? verifyReport.status : 'N/A'}`,
              `- **Review:** ${reviewReport ? reviewReport.status : 'N/A'}`,
              `- **Merge Recommendation:** ${reviewReport ? reviewReport.mergeAction : 'N/A'}`,
            ].join('\n');
        prUrl = execFileSync('gh', ['pr', 'create', '--head', worktree.branch, '--base', baseBranch, '--title', title, '--body', body], {
          cwd: executionRoot,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        }).trim();
      } catch {
        prUrl = null;
      }
    }

    const hadProviderError = Boolean(
      (verifyReport && verifyReport.providerError) ||
      (reviewReport && reviewReport.providerError) ||
      (buildReport && buildReport.exitReason === 'provider_error')
    );
    const wasBlocked = Boolean(buildReport && buildReport.exitReason === 'blocked_handoff');
    const diagnosis = succeeded
      ? { reason: '', remediation: '' }
      : deriveFailureDiagnosis({ changeName: change.name, buildReport, verifyReport, reviewReport, primaryRalphDir });

    const summary = {
      runId,
      mode,
      factoryRoot,
      targetRoot,
      changeName: change.name,
      succeeded,
      failureReason: diagnosis.reason || null,
      remediation: diagnosis.remediation || null,
      baseBranch,
      worktree,
      cycles,
      build: buildReport
        ? {
            completed: buildReport.completed,
            exitReason: buildReport.exitReason,
            iterations: buildReport.iterations,
            prescan: buildReport.prescan || null,
          }
        : null,
      verify: verifyReport ? { status: verifyReport.status, passed: verifyReport.passed, allocatedPort: verifyReport.allocatedPort || null, evidenceDir: verifyReport.evidenceDir, summary: verifyReport.summary } : null,
      review: reviewReport ? { status: reviewReport.status, passed: reviewReport.passed, mergeAction: reviewReport.mergeAction, risk: reviewReport.risk, evidenceDir: reviewReport.evidenceDir, summary: reviewReport.summary } : null,
      evidencePacketPath: evidencePacket ? evidencePacket.mdPath : null,
      prUrl,
      timestamp: new Date().toISOString(),
    };

    writeJsonAtomic(path.join(runDir, 'summary.json'), summary);
    writeTextAtomic(path.join(runDir, 'summary.md'), renderSingleSummaryMd(summary));
    updateLiveStatus(factoryRoot, change.name, {
      stage: succeeded ? 'PASSED' : (hadProviderError ? 'ERROR' : (wasBlocked ? 'BLOCKED' : 'FAILED')),
      runId,
      error: diagnosis.reason || null,
      verifyStatus: verifyReport ? verifyReport.status : null,
      reviewStatus: reviewReport ? reviewReport.status : null,
    });
    return summary;
  } catch (err) {
    const crashSummary = {
      runId,
      mode,
      factoryRoot,
      targetRoot,
      changeName: change.name,
      succeeded: false,
      failureReason: err && err.message ? err.message : String(err),
      baseBranch,
      worktree,
      cycles,
      timestamp: new Date().toISOString(),
    };
    try {
      writeJsonAtomic(path.join(runDir, 'summary.json'), crashSummary);
      writeTextAtomic(path.join(runDir, 'summary.md'), renderSingleSummaryMd(crashSummary));
    } catch {}
    updateLiveStatus(factoryRoot, change.name, {
      stage: 'ERROR',
      runId,
      error: crashSummary.failureReason,
    });
    throw err;
  } finally {
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
    if (worktree && options.cleanupWorktree) {
      removeWorktree({ repoRoot: targetRoot, worktreePath: worktree.path, force: true });
    }
  }
}

function renderSingleSummaryMd(summary) {
  return [
    `# Factory Pipeline Summary — ${summary.changeName}`,
    '',
    `- **Run ID:** \`${summary.runId}\``,
    `- **Outcome:** **${summary.succeeded ? 'PASSED' : 'FAILED'}**`,
    `- **Worktree:** \`${summary.worktree ? summary.worktree.path : 'in-place'}\` (branch: \`${summary.worktree ? summary.worktree.branch : 'current'}\`)`,
    `- **Verify:** ${summary.verify ? summary.verify.status : 'N/A'}`,
    `- **Review:** ${summary.review ? `${summary.review.status} (${summary.review.mergeAction})` : 'N/A'}`,
    summary.prUrl ? `- **PR:** ${summary.prUrl}` : '',
    '',
  ].filter((l) => l !== undefined).join('\n');
}

/**
 * Parallel multi-spec orchestrator: spawns isolated child workers (one per spec,
 * each in its own plain Git worktree) bounded by `concurrency`.
 */
async function runMultiSpecPipeline(projectRoot, options = {}) {
  const ws = resolveWorkspace(projectRoot, { factoryDir: options.factoryDir });
  const { factoryRoot, config } = ws;
  checkPipelinePreflight(ws, {
    role: 'run',
    requireWorktree: true,
    quiet: Boolean(options.quiet),
    noBoot: Boolean(options.noBoot),
  });
  const rawChanges = Array.isArray(options.changes) && options.changes.length > 0
    ? options.changes
    : listChanges(factoryRoot, config).map((c) => c.name);
  const changes = Array.from(new Set(rawChanges.map((s) => String(s || '').trim()).filter(Boolean)));

  if (changes.length === 0) {
    const createHint = ws.isExternal
      ? `cd ${factoryRoot} && openspec new change <my-feature>`
      : 'openspec new change <my-feature>';
    throw new Error(`No OpenSpec changes found to run. Create one first with:\n  ${createHint}`);
  }

  // Fail fast before spawning workers if any requested change slug does not exist
  for (const ch of changes) {
    resolveChange(factoryRoot, config, ch);
  }

  if (changes.length === 1 && !options.forceSubprocess) {
    return runSingleSpecPipeline(factoryRoot, { ...options, factoryDir: factoryRoot, change: changes[0] });
  }

  const concurrency = Math.max(1, Number(options.concurrency || config.pipeline.defaultConcurrency || 2));
  const batchRunId = makeRunId('batch');
  const batchDir = path.join(factoryRoot, '.factory', 'runs', batchRunId);
  ensureDir(batchDir);

  const cliBin = path.resolve(__dirname, '..', '..', 'bin', 'm-spec-and-loop');
  const queue = changes.slice();
  const results = [];

  async function spawnWorker(changeName) {
    const args = ['run', '--change', changeName, '--factory', factoryRoot];
    if (options.base) args.push('--base', String(options.base));
    if (options.maxIterations) args.push('--max-iterations', String(options.maxIterations));
    if (options.maxFixCycles !== undefined) args.push('--max-fix-cycles', String(options.maxFixCycles));
    if (options.builderModel) args.push('--builder-model', String(options.builderModel));
    if (options.verifierModel) args.push('--verifier-model', String(options.verifierModel));
    if (options.reviewerModel) args.push('--reviewer-model', String(options.reviewerModel));
    if (options.url) args.push('--url', String(options.url));
    if (options.fixedPort) args.push('--fixed-port');
    if (options.cleanupWorktree) args.push('--cleanup-worktree');
    if (options.selfHeal === false) args.push('--no-self-heal');
    if (options.strictEvidence === false) args.push('--no-strict-evidence');
    if (options.noCommit) args.push('--no-commit');
    if (options.skipBuild) args.push('--skip-build');
    if (options.skipVerify) args.push('--skip-verify');
    if (options.skipReview) args.push('--skip-review');
    if (options.deterministicOnly) args.push('--deterministic-only');
    if (options.noBoot) args.push('--no-boot');
    if (options.openPr) args.push('--open-pr');
    if (options.verbose) args.push('--verbose');

    const startedAt = Date.now();
    return new Promise((resolve) => {
      const child = spawn(process.execPath, [cliBin, ...args], {
        cwd: factoryRoot,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: process.env,
      });

      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk) => {
        const text = chunk.toString();
        stdout += text;
        if (!options.quiet) {
          for (const line of text.split('\n')) {
            if (line) process.stdout.write(`[${changeName}] ${line}\n`);
          }
        }
      });
      child.stderr.on('data', (chunk) => {
        const text = chunk.toString();
        stderr += text;
        if (!options.quiet) {
          for (const line of text.split('\n')) {
            if (line) process.stderr.write(`[${changeName}] ${line}\n`);
          }
        }
      });

      child.on('close', (code) => {
        const durationMs = Date.now() - startedAt;
        writeTextAtomic(path.join(batchDir, `${changeName}.stdout.log`), stdout);
        writeTextAtomic(path.join(batchDir, `${changeName}.stderr.log`), stderr);
        resolve({
          changeName,
          succeeded: code === 0,
          exitCode: code,
          durationMs,
        });
      });
    });
  }

  const workers = Array.from({ length: Math.min(concurrency, queue.length) }, async () => {
    while (queue.length > 0) {
      const next = queue.shift();
      const res = await spawnWorker(next);
      results.push(res);
    }
  });

  await Promise.all(workers);

  const succeeded = results.every((r) => r.succeeded);
  const summary = {
    runId: batchRunId,
    mode: 'multi-spec',
    concurrency,
    succeeded,
    results,
    timestamp: new Date().toISOString(),
  };

  writeJsonAtomic(path.join(batchDir, 'summary.json'), summary);
  const rows = results.map((r) => `| \`${r.changeName}\` | ${r.succeeded ? 'PASS' : 'FAIL'} | ${r.exitCode} | ${(r.durationMs / 1000).toFixed(1)}s |`);
  writeTextAtomic(
    path.join(batchDir, 'summary.md'),
    `# Multi-Spec Factory Batch — ${batchRunId}\n\n| Change | Status | Exit | Duration |\n| :--- | :--- | :--- | :--- |\n${rows.join('\n')}\n`
  );
  try {
    generateDashboard(factoryRoot, { factoryDir: factoryRoot });
  } catch {}

  return summary;
}

module.exports = {
  runSingleSpecPipeline,
  runMultiSpecPipeline,
  formatFeedbackForBuilder,
};
