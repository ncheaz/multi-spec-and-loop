'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { PACKAGE_ROOT, resolveRoleModels, resolveWorkspace } = require('../config');
const { detectBaseBranch, getDiffText, getChangedFiles, resolveWorktreePath } = require('../git-utils');
const { checkGuardrails } = require('../guardrails');
const { resolveChange } = require('../openspec');
const { checkPipelinePreflight } = require('../readiness');
const { runOpenCode, runOpenCodeWithFallback, detectProviderError } = require('../opencode');
const {
  ensureDir,
  readText,
  writeJson,
  writeText,
  makeRunId,
  listFilesRecursive,
  extractXmlJsonBlock,
} = require('../fs-utils');

function buildReviewerPrompt({
  factoryRoot,
  executionRoot,
  isExternal = false,
  config,
  changeName,
  changeDir,
  baseRef,
  changedFiles,
  diffText,
  guardrailReport,
}) {
  const skillPath = path.join(factoryRoot, config.project.skillsDir || '.agents/skills', 'factory-review', 'SKILL.md');
  const fallbackSkillPath = path.join(PACKAGE_ROOT, 'skills', 'factory-review', 'SKILL.md');
  const reviewSkill = readText(fs.existsSync(skillPath) ? skillPath : fallbackSkillPath);
  const factoryAgentsMd = readText(path.join(factoryRoot, 'AGENTS.md'));
  const targetAgentsMd = isExternal
    ? (readText(path.join(executionRoot, 'AGENTS.md')) || readText(path.join(executionRoot, 'CLAUDE.md')))
    : '';
  const agentsMd = [
    factoryAgentsMd,
    targetAgentsMd ? `### Target Repository Native Instructions\n${targetAgentsMd}` : '',
  ].filter(Boolean).join('\n\n');
  const archRules = readText(path.join(factoryRoot, '.factory', 'rules', 'architecture.md'));
  const secRules = readText(path.join(factoryRoot, '.factory', 'rules', 'security.md'));

  let specSummary = '_No OpenSpec change attached._';
  if (changeDir && fs.existsSync(changeDir)) {
    const proposal = readText(path.join(changeDir, 'proposal.md'));
    const design = readText(path.join(changeDir, 'design.md'));
    const specsDir = path.join(changeDir, 'specs');
    const specFiles = fs.existsSync(specsDir) ? listFilesRecursive(specsDir).filter((f) => f.endsWith('.md')) : [];
    specSummary = [
      proposal ? `### proposal.md\n${proposal}` : '',
      design ? `### design.md\n${design}` : '',
      ...specFiles.map((f) => `### ${path.relative(changeDir, f)}\n${readText(f)}`),
    ].filter(Boolean).join('\n\n');
  }

  const MAX_DIFF_CHARS = 80000;
  const truncatedDiff = diffText.length > MAX_DIFF_CHARS
    ? `${diffText.slice(0, MAX_DIFF_CHARS)}\n\n... [diff truncated at ${MAX_DIFF_CHARS} chars; inspect remaining files directly if needed] ...`
    : diffText;

  return [
    '# Role: Factory Isolated Code Reviewer',
    '',
    'You are executing Role 3 of the 3-role software factory (Builder -> Verifier -> Reviewer).',
    'You are in a completely fresh session separate from the Builder and Verifier. Do NOT edit files.',
    'The full Git diff, OpenSpec contract, and rules are already included below — avoid redundant shell or file reads unless verifying a specific suspect line; emit `<review_verdict>` directly when the diff is self-contained.',
    '',
    '## Review Metadata',
    `- Base ref: \`${baseRef}\``,
    `- Change: \`${changeName || 'working-diff'}\``,
    `- Risk tier (deterministic): \`${guardrailReport.risk.tier}\` (${guardrailReport.risk.reasons.join('; ')})`,
    `- Changed files (${changedFiles.length}): ${changedFiles.map((f) => `\`${f}\``).join(', ') || '_none_'}`,
    `- Deterministic guardrail violations already detected: ${guardrailReport.violations.length}`,
    '',
    '## Reviewer Skill Playbook',
    reviewSkill,
    '',
    '## AGENTS.md',
    agentsMd || '_None_',
    '',
    '## Architectural Rules',
    archRules || '_None_',
    '',
    '## Security Policy',
    secRules || '_None_',
    '',
    '## OpenSpec Contract',
    specSummary,
    '',
    '## Git Diff',
    '```diff',
    truncatedDiff || '(empty diff)',
    '```',
    '',
    '## Mandatory Output Contract',
    'Return ONLY high-signal findings with confidence >= 80, ending with a valid `<review_verdict>{ ... }</review_verdict>` JSON block.',
  ].join('\n');
}

function computeMergeRecommendation({
  guardrailReport,
  survivingFindings,
  blockOnSeverities,
  autoMergeLowRisk,
  verifyPassed,
}) {
  const blockSet = new Set((blockOnSeverities || ['critical', 'high']).map((s) => s.toLowerCase()));
  const llmBlockers = survivingFindings.filter((f) => blockSet.has(String(f.severity || '').toLowerCase()));
  const hasBlockers = !guardrailReport.ok || llmBlockers.length > 0;

  if (hasBlockers || verifyPassed === false) {
    return {
      status: 'CHANGES_REQUESTED',
      mergeAction: 'CHANGES_REQUESTED',
      blockingFindingsCount: guardrailReport.blockingCount + llmBlockers.length,
    };
  }

  if (
    guardrailReport.risk.tier === 'low' &&
    autoMergeLowRisk &&
    survivingFindings.length === 0 &&
    verifyPassed !== false
  ) {
    return {
      status: 'APPROVED',
      mergeAction: 'AUTO_MERGE_ELIGIBLE',
      blockingFindingsCount: 0,
    };
  }

  return {
    status: survivingFindings.length > 0 ? 'COMMENT' : 'APPROVED',
    mergeAction: 'HUMAN_REVIEW_REQUIRED',
    blockingFindingsCount: 0,
  };
}

function renderReviewMarkdown(report) {
  const lines = [
    `# Isolated Code Review Report — ${report.changeName}`,
    '',
    `- **Run ID:** \`${report.runId}\``,
    `- **Review Status:** **${report.status}**`,
    `- **Risk Tier:** **${report.risk.tier.toUpperCase()}** (${report.risk.reasons.join('; ')})`,
    `- **Merge Recommendation:** **${report.mergeAction}**`,
    `- **Deterministic Guardrails:** ${report.guardrails.ok ? 'PASS' : `FAIL (${report.guardrails.blockingCount} blocking)`}`,
    `- **High-Signal LLM Findings (>= ${report.minConfidence} confidence):** ${report.findings.length}`,
    '',
    '## Summary',
    report.summary,
    '',
  ];

  if (report.guardrails.violations.length > 0) {
    lines.push('## Deterministic Guardrail Violations');
    for (const v of report.guardrails.violations) {
      lines.push(`- **[${v.severity.toUpperCase()}]** \`${v.id}\` at \`${v.file}:${v.line}\` — ${v.message}`);
    }
    lines.push('');
  }

  if (report.findings.length > 0) {
    lines.push('## High-Signal Review Findings');
    for (const f of report.findings) {
      lines.push(
        `- **[${String(f.severity || 'medium').toUpperCase()} | ${f.confidence}% | ${f.lens || 'general'}]** \`${f.file}:${f.line || 1}\` — **${f.title}**`,
        `  - Evidence: ${f.evidence}`,
        f.suggestedFix ? `  - Suggested fix: ${f.suggestedFix}` : ''
      );
    }
    lines.push('');
  }

  if (report.guardrailCandidates.length > 0) {
    lines.push('## Candidates to Promote into `.factory/guardrails.json`');
    for (const c of report.guardrailCandidates) {
      lines.push(`- ${typeof c === 'string' ? c : JSON.stringify(c)}`);
    }
    lines.push('');
  }

  return lines.filter((l) => l !== undefined).join('\n') + '\n';
}

async function runReview(projectRoot, options = {}) {
  const ws = resolveWorkspace(projectRoot, { factoryDir: options.factoryDir });
  const { factoryRoot, targetRoot, isExternal, config } = ws;
  if (!options.managedByPipeline) {
    checkPipelinePreflight(ws, {
      role: 'review',
      quiet: Boolean(options.quiet),
      allowUninitialized: Boolean(options.openCodeRunner || options.deterministicOnly),
    });
  }
  const reviewerCfg = config.roles.reviewer || {};
  const runnerCfg = config.runner || {};

  let changeName = options.change || null;
  let changeDir = null;
  if (changeName) {
    try {
      const resolved = resolveChange(factoryRoot, config, changeName);
      changeName = resolved.name;
      changeDir = resolved.dir;
    } catch {}
  }

  let executionRoot;
  if (options.cwd) {
    executionRoot = path.resolve(options.cwd);
  } else if (changeName) {
    const wtPath = resolveWorktreePath(targetRoot, config, changeName, factoryRoot);
    executionRoot = fs.existsSync(wtPath) ? wtPath : targetRoot;
  } else {
    executionRoot = targetRoot;
  }
  const baseRef = options.base || detectBaseBranch(executionRoot, config.project.baseBranch);

  const runId = makeRunId('review');
  const evidenceDir = path.resolve(
    options.evidenceDir || path.join(factoryRoot, '.factory', 'evidence', changeName || 'working-diff', runId)
  );
  ensureDir(evidenceDir);

  // Step 1: Deterministic Guardrails & Risk Tier (zero LLM tokens)
  const changedFiles = getChangedFiles(executionRoot, baseRef);
  const guardrailReport = checkGuardrails(executionRoot, {
    baseRef,
    files: changedFiles,
    runCommands: options.skipCommands ? false : true,
    factoryRoot,
  });

  // Step 2: Isolated LLM review (unless --deterministic-only)
  const minConfidence = options.minConfidence !== undefined ? options.minConfidence : (reviewerCfg.minConfidence || 80);
  let llmFindings = [];
  let droppedCount = 0;
  let guardrailCandidates = [];
  let llmSummary = '';
  let providerError = null;
  let modelUsed = '';
  let modelAttempts = [];

  if (!options.deterministicOnly) {
    const diffText = getDiffText(executionRoot, baseRef);
    const prompt = buildReviewerPrompt({
      factoryRoot,
      executionRoot,
      isExternal,
      config,
      changeName,
      changeDir,
      baseRef,
      changedFiles,
      diffText,
      guardrailReport,
    });
    writeText(path.join(evidenceDir, 'reviewer-prompt.md'), prompt);

    const models = resolveRoleModels(reviewerCfg, options.models || options.model || '');
    const res = await runOpenCodeWithFallback({
      prompt,
      models,
      cwd: executionRoot,
      idleTimeoutMs: runnerCfg.idleTimeoutMs,
      maxSessionMs: runnerCfg.maxSessionMs,
      killGraceMs: runnerCfg.killGraceMs,
      verbose: Boolean(options.verbose),
      quiet: Boolean(options.quiet),
      runner: options.openCodeRunner || runOpenCode,
    });

    const combined = `${res.stdout || ''}\n${res.stderr || ''}`.trim();
    writeText(path.join(evidenceDir, 'reviewer-transcript.log'), combined);

    providerError = res.providerError || detectProviderError(combined);
    modelUsed = res.modelUsed || models[0] || '';
    modelAttempts = res.modelAttempts || [];
    const parsed = extractXmlJsonBlock(res.stdout, 'review_verdict') || extractXmlJsonBlock(combined, 'review_verdict');
    if (parsed) {
      llmSummary = parsed.summary || '';
      const rawFindings = Array.isArray(parsed.findings) ? parsed.findings : [];
      for (const finding of rawFindings) {
        const confidence = Number(finding.confidence ?? 100);
        if (confidence >= minConfidence) {
          llmFindings.push({ ...finding, confidence });
        } else {
          droppedCount += 1;
        }
      }
      droppedCount += Number(parsed.droppedCount || 0);
      guardrailCandidates = Array.isArray(parsed.guardrailCandidates) ? parsed.guardrailCandidates : [];
      for (const f of llmFindings) {
        if (f.promoteToGuardrail) {
          guardrailCandidates.push(`${f.title} (${f.file}:${f.line || 1})`);
        }
      }
    } else if (providerError) {
      llmSummary = `OpenCode provider error: ${providerError}`;
      llmFindings.push({
        id: 'REV-PROVIDER',
        lens: 'harness',
        severity: 'high',
        confidence: 100,
        file: '.factory/evidence',
        line: 1,
        title: 'OpenCode provider error during review',
        evidence: providerError,
        suggestedFix: 'Switch to another configured model via --reviewer-model or wait for provider quota reset.',
      });
    } else {
      llmSummary = 'Reviewer did not emit a structured <review_verdict> JSON block.';
      llmFindings.push({
        id: 'REV-PARSE',
        lens: 'harness',
        severity: 'high',
        confidence: 100,
        file: '.factory/evidence',
        line: 1,
        title: 'Unparseable reviewer verdict',
        evidence: 'OpenCode reviewer output lacked a valid <review_verdict> JSON block.',
        suggestedFix: 'Re-run `m-spec-and-loop review` and inspect reviewer-transcript.log.',
      });
    }
  } else {
    llmSummary = 'Deterministic guardrail review only (--deterministic-only).';
  }

  const decision = computeMergeRecommendation({
    guardrailReport,
    survivingFindings: llmFindings,
    blockOnSeverities: reviewerCfg.blockOnSeverities,
    autoMergeLowRisk: reviewerCfg.autoMergeLowRisk !== false,
    verifyPassed: options.verifyPassed,
  });

  const report = {
    runId,
    changeName: changeName || 'working-diff',
    baseRef,
    timestamp: new Date().toISOString(),
    status: providerError ? 'ERROR' : decision.status,
    mergeAction: providerError ? 'REVIEW_ERROR' : decision.mergeAction,
    passed: !providerError && decision.status !== 'CHANGES_REQUESTED',
    providerError,
    modelUsed,
    modelAttempts,
    minConfidence,
    summary: llmSummary || (decision.status === 'APPROVED' ? 'All deterministic guardrails and isolated review lenses passed.' : 'Blocking review findings detected.'),
    risk: guardrailReport.risk,
    guardrails: guardrailReport,
    findings: llmFindings,
    droppedCount,
    guardrailCandidates: Array.from(new Set(guardrailCandidates)),
    evidenceDir,
  };

  const md = renderReviewMarkdown(report);
  writeJson(path.join(evidenceDir, 'review-report.json'), report);
  writeText(path.join(evidenceDir, 'review-report.md'), md);

  // Optional PR comment via gh CLI
  if (options.pr || reviewerCfg.postPrComments) {
    try {
      const prArgs = ['pr', 'comment'];
      if (typeof options.pr === 'string' && options.pr !== 'true') {
        prArgs.push(options.pr);
      }
      prArgs.push('--body', md);
      execFileSync('gh', prArgs, { cwd: executionRoot, stdio: ['ignore', 'pipe', 'pipe'] });
      report.prCommentPosted = true;
    } catch (err) {
      report.prCommentPosted = false;
      report.prCommentError = err.message;
    }
  }

  return report;
}

module.exports = {
  runReview,
  buildReviewerPrompt,
  computeMergeRecommendation,
  renderReviewMarkdown,
};
