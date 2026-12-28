'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { resolveWorkspace } = require('../config');
const { resolveWorktreePath, runGit } = require('../git-utils');
const { resolveChange } = require('../openspec');
const { ensureDir, readText, readJson, writeJson, writeText } = require('../fs-utils');

function parseTasksBreakdown(tasksText) {
  const lines = String(tasksText || '').split('\n');
  const completed = [];
  const pending = [];
  const operatorItems = [];
  let inOperator = false;

  for (const line of lines) {
    if (/^##\s+Manual verification \(operator-only, post-loop\)/i.test(line)) {
      inOperator = true;
      continue;
    }
    if (/^##\s+/.test(line) && !/^##\s+Manual verification/i.test(line)) {
      inOperator = false;
    }

    if (inOperator) {
      const opMatch = line.match(/^\s*-\s+(?:\[op\]|\[\s\]|\[x\])?\s*(.+)$/i);
      if (opMatch && opMatch[1].trim()) {
        operatorItems.push(opMatch[1].trim());
      }
      continue;
    }

    const doneMatch = line.match(/^\s*-\s+\[[xX]\]\s+(.+)$/);
    if (doneMatch) {
      completed.push(doneMatch[1].trim());
      continue;
    }
    const todoMatch = line.match(/^\s*-\s+\[\s\]\s+(.+)$/);
    if (todoMatch) {
      pending.push(todoMatch[1].trim());
    }
  }

  return {
    completed,
    pending,
    operatorItems,
    total: completed.length + pending.length,
  };
}

function findLatestReportInDir(evidenceChangeDir, prefix, reportFilename) {
  if (!fs.existsSync(evidenceChangeDir)) return null;
  const dirs = fs.readdirSync(evidenceChangeDir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && d.name.startsWith(prefix))
    .map((d) => {
      const full = path.join(evidenceChangeDir, d.name);
      const reportFile = path.join(full, reportFilename);
      if (!fs.existsSync(reportFile)) return null;
      return {
        dir: full,
        reportFile,
        mtimeMs: fs.statSync(reportFile).mtimeMs,
      };
    })
    .filter(Boolean)
    .sort((a, b) => b.mtimeMs - a.mtimeMs);

  if (dirs.length === 0) return null;
  return {
    dir: dirs[0].dir,
    reportFile: dirs[0].reportFile,
    data: readJson(dirs[0].reportFile, null),
  };
}

function renderEvidencePacketMarkdown(packet) {
  const verify = packet.verify;
  const review = packet.review;
  const riskBadge = review && review.risk ? review.risk.tier.toUpperCase() : 'UNKNOWN';
  const mergeRec = review ? review.mergeAction : 'HUMAN_REVIEW_REQUIRED';
  const verifyStatus = verify ? verify.status : 'NOT_RUN';
  const reviewStatus = review ? review.status : 'NOT_RUN';

  const lines = [
    `# Operator Evidence & Acceptance Packet — \`${packet.changeName}\``,
    '',
    '| Gate | Status | Details |',
    '| :--- | :--- | :--- |',
    `| **Tasks** | ${packet.tasks.completed.length}/${packet.tasks.total} done | ${packet.tasks.pending.length} pending |`,
    `| **Runtime Verify (Chrome DevTools MCP)** | **${verifyStatus}** | ${verify ? `${(verify.verifiedEvidenceFiles || []).length} evidence file(s), ${(verify.consoleErrors || []).length} console err, ${(verify.networkErrors || []).length} net err` : 'Not yet run'} |`,
    `| **Isolated Review & Guardrails** | **${reviewStatus}** | ${review ? `Risk: **${riskBadge}**, Merge: **${mergeRec}**, Findings: ${(review.findings || []).length}` : 'Not yet run'} |`,
    '',
    `- **Branch:** \`${packet.branch || 'unknown'}\``,
    `- **Worktree:** \`${packet.executionRoot}\``,
    `- **Generated:** ${packet.generatedAt}`,
    '',
  ];

  if (packet.commits.length > 0) {
    lines.push('## Commits', ...packet.commits.map((c) => `- \`${c}\``), '');
  }

  if (verify) {
    lines.push('## Runtime Verification Proof', '', verify.summary || '_No summary._', '');
    if (verify.allocatedPort) {
      lines.push(`- **Isolated Verification Port:** \`${verify.allocatedPort}\` (\`${verify.targetUrl}\`)`);
    }
    if (verify.modelUsed) {
      lines.push(`- **Verifier Model:** \`${verify.modelUsed}\``);
    }
    const screenshots = (verify.verifiedEvidenceFiles || []).filter((f) => /\.(png|jpe?g|webp)$/i.test(f));
    const otherFiles = (verify.verifiedEvidenceFiles || []).filter((f) => !/\.(png|jpe?g|webp)$/i.test(f));
    if (screenshots.length > 0) {
      lines.push('', '### Screenshots Captured', ...screenshots.map((s) => `- [${path.basename(s)}](file://${s})`));
    }
    if (otherFiles.length > 0) {
      lines.push('', '### Logs & Transcripts', ...otherFiles.map((f) => `- [${path.basename(f)}](file://${f})`));
    }
    if (verify.failures && verify.failures.length > 0) {
      lines.push('', '### Verification Failures', ...verify.failures.map((f) => `- ${f}`));
    }
    lines.push('');
  }

  if (review) {
    lines.push('## Isolated Review & Deterministic Guardrails', '', review.summary || '_No summary._', '');
    if (review.modelUsed) {
      lines.push(`- **Reviewer Model:** \`${review.modelUsed}\``);
    }
    if (review.guardrails && review.guardrails.violations && review.guardrails.violations.length > 0) {
      lines.push('', '### Deterministic Guardrail Violations');
      for (const v of review.guardrails.violations) {
        lines.push(`- **[${String(v.severity || 'high').toUpperCase()}]** \`${v.id}\` at \`${v.file}:${v.line}\` — ${v.message}`);
      }
    }
    if (review.findings && review.findings.length > 0) {
      lines.push('', '### High-Signal LLM Review Findings');
      for (const f of review.findings) {
        lines.push(`- **[${String(f.severity || 'medium').toUpperCase()} | ${f.confidence}%]** \`${f.file}:${f.line || 1}\` — **${f.title}**: ${f.evidence}`);
      }
    }
    lines.push('');
  }

  if (packet.notes && packet.notes.trim()) {
    lines.push('## Deferred AFK Assumptions & Notes (`.ralph/NOTES.md`)', '', packet.notes.trim(), '');
  }

  if (packet.handoff && packet.handoff.trim()) {
    lines.push('## Operator Handoff Note (`.ralph/HANDOFF.md`)', '', packet.handoff.trim(), '');
  }

  lines.push('## Batched Operator Post-Loop Checklist (`- [op]`)');
  if (packet.tasks.operatorItems.length > 0) {
    for (const item of packet.tasks.operatorItems) {
      lines.push(`- [ ] ${item}`);
    }
  } else {
    lines.push('- _No manual operator-only verification items listed for this change._');
  }
  lines.push('');

  return lines.join('\n');
}

function generateEvidencePacket(projectRoot, options = {}) {
  const ws = resolveWorkspace(projectRoot, { factoryDir: options.factoryDir });
  const { factoryRoot, targetRoot, isExternal, mode, config } = ws;
  const change = resolveChange(factoryRoot, config, options.change || null);

  const siblingWt = resolveWorktreePath(targetRoot, config, change.name, factoryRoot);
  const executionRoot = options.cwd
    ? path.resolve(options.cwd)
    : fs.existsSync(siblingWt)
      ? siblingWt
      : targetRoot;

  const execChangeDir = isExternal
    ? change.dir
    : path.join(executionRoot, path.relative(factoryRoot, change.dir));
  const tasksPath = path.join(execChangeDir, 'tasks.md');
  const ralphDir = path.join(execChangeDir, '.ralph');

  const tasks = parseTasksBreakdown(readText(tasksPath));
  const notes = readText(path.join(ralphDir, 'NOTES.md'));
  const handoff = readText(path.join(ralphDir, 'HANDOFF.md'));
  const errorsLog = readText(path.join(ralphDir, 'errors.md'));

  // Search evidence in factoryRoot first (central evidence store), fall back to executionRoot
  const mainEvDir = path.join(factoryRoot, '.factory', 'evidence', change.name);
  const execEvDir = path.join(executionRoot, '.factory', 'evidence', change.name);

  const verifyEntry = options.verifyReport
    ? { data: options.verifyReport }
    : findLatestReportInDir(mainEvDir, 'verify-', 'verification-report.json') ||
      findLatestReportInDir(execEvDir, 'verify-', 'verification-report.json');

  const reviewEntry = options.reviewReport
    ? { data: options.reviewReport }
    : findLatestReportInDir(mainEvDir, 'review-', 'review-report.json') ||
      findLatestReportInDir(execEvDir, 'review-', 'review-report.json');

  const baseBranch = config.project.baseBranch || 'main';
  const branchRes = runGit(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: executionRoot, allowFailure: true });
  const branch = branchRes.ok ? branchRes.stdout.trim() : '';
  const commitsRes = runGit(['log', '--oneline', `${baseBranch}..HEAD`], { cwd: executionRoot, allowFailure: true });
  const commits = commitsRes.ok && commitsRes.stdout.trim()
    ? commitsRes.stdout.trim().split('\n')
    : [];

  const packet = {
    changeName: change.name,
    generatedAt: new Date().toISOString(),
    mode,
    factoryRoot,
    targetRoot,
    repoRoot: targetRoot,
    executionRoot,
    branch,
    commits,
    tasks,
    verify: verifyEntry ? verifyEntry.data : null,
    review: reviewEntry ? reviewEntry.data : null,
    notes,
    handoff,
    hasErrorsLog: Boolean(errorsLog.trim()),
  };

  const markdown = renderEvidencePacketMarkdown(packet);
  const outDir = path.join(factoryRoot, '.factory', 'evidence', change.name);
  ensureDir(outDir);
  const mdPath = path.join(outDir, 'evidence-packet.md');
  const jsonPath = path.join(outDir, 'evidence-packet.json');
  writeText(mdPath, markdown);
  writeJson(jsonPath, packet);

  return {
    ...packet,
    markdown,
    mdPath,
    jsonPath,
  };
}

module.exports = {
  parseTasksBreakdown,
  findLatestReportInDir,
  renderEvidencePacketMarkdown,
  generateEvidencePacket,
};
