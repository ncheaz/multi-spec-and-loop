'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { readText, ensureDir, listFilesRecursive } = require('./fs-utils');

function getOpenspecDir(projectRoot, config) {
  return path.join(projectRoot, (config && config.project && config.project.openspecDir) || 'openspec');
}

function listChanges(projectRoot, config) {
  const changesRoot = path.join(getOpenspecDir(projectRoot, config), 'changes');
  if (!fs.existsSync(changesRoot)) return [];
  const entries = fs.readdirSync(changesRoot, { withFileTypes: true });
  return entries
    .filter((e) => e.isDirectory() && e.name !== 'archive' && !e.name.startsWith('.'))
    .map((e) => {
      const dir = path.join(changesRoot, e.name);
      const tasksPath = path.join(dir, 'tasks.md');
      const mtimeMs = fs.existsSync(tasksPath)
        ? fs.statSync(tasksPath).mtimeMs
        : fs.statSync(dir).mtimeMs;
      return {
        name: e.name,
        dir,
        tasksPath,
        hasTasks: fs.existsSync(tasksPath),
        mtimeMs,
      };
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs);
}

function resolveChange(projectRoot, config, changeName = null) {
  const changes = listChanges(projectRoot, config);
  const isExternal = Boolean(config && config.factory && config.factory.mode === 'external');
  const changesDir = path.join(getOpenspecDir(projectRoot, config), 'changes');
  const createHint = isExternal
    ? `cd ${projectRoot} && openspec new change <my-feature>`
    : 'openspec new change <my-feature>';

  if (changeName) {
    const exact = changes.find((c) => c.name === changeName);
    if (!exact) {
      const available = changes.length > 0
        ? ` Available change(s): ${changes.map((c) => c.name).join(', ')}.`
        : ` No active changes exist yet — create one with: ${createHint}`;
      throw new Error(`OpenSpec change "${changeName}" not found under ${changesDir}.${available}`);
    }
    return exact;
  }
  if (changes.length === 0) {
    throw new Error(
      `No active OpenSpec changes found under ${changesDir}.\n` +
      `OpenSpec turns a feature request into a self-validating, loop-safe task list so overnight runs don't guess or stall.\n` +
      `Create one with:\n  ${createHint}`
    );
  }
  return changes[0];
}

function buildPrdSnapshot(projectRoot, changeDir, config) {
  const proposal = readText(path.join(changeDir, 'proposal.md'));
  const design = readText(path.join(changeDir, 'design.md'));
  const specsDir = path.join(changeDir, 'specs');
  const specFiles = fs.existsSync(specsDir)
    ? listFilesRecursive(specsDir).filter((f) => f.endsWith('.md'))
    : [];

  const featureMapReadme = readText(path.join(projectRoot, '.factory', 'feature-map', 'README.md'));
  const archRules = readText(path.join(projectRoot, '.factory', 'rules', 'architecture.md'));

  const sections = [
    `# OpenSpec PRD Snapshot: ${path.basename(changeDir)}`,
    '',
    '## Proposal',
    proposal.trim() || '_No proposal.md content provided._',
    '',
    '## Design',
    design.trim() || '_No design.md content provided._',
  ];

  if (specFiles.length > 0) {
    sections.push('', '## Specifications');
    for (const file of specFiles) {
      const rel = path.relative(changeDir, file);
      sections.push('', `### ${rel}`, '', readText(file).trim());
    }
  }

  if (featureMapReadme.trim()) {
    sections.push('', '## Project Feature Map Index', '', featureMapReadme.trim());
  }

  if (archRules.trim()) {
    sections.push('', '## Architectural Rules', '', archRules.trim());
  }

  const ralphDir = path.join(changeDir, '.ralph');
  ensureDir(ralphDir);
  const prdPath = path.join(ralphDir, 'PRD.md');
  fs.writeFileSync(prdPath, sections.join('\n') + '\n', 'utf8');
  return prdPath;
}

/**
 * Static pre-loop scope-handoff pre-scan based on OPENSPEC-RALPH-BP.md.
 * Catches common mid-loop BLOCKED_HANDOFF failure modes before burning tokens.
 */
function prescanTasks(projectRoot, tasksPath) {
  const content = readText(tasksPath);
  const issues = [];
  if (!content.trim()) {
    return {
      ok: false,
      taskCount: 0,
      issues: [{ severity: 'error', code: 'empty_tasks', message: 'tasks.md is empty or missing.' }],
    };
  }

  const lines = content.split('\n');
  const pendingBlocks = [];
  let completedCount = 0;
  let current = null;
  let inOperatorSection = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^##\s+Manual verification \(operator-only, post-loop\)/i.test(line)) {
      if (current) pendingBlocks.push(current);
      current = null;
      inOperatorSection = true;
      continue;
    }
    if (/^##\s+/.test(line) && !/^##\s+Manual verification/i.test(line)) {
      inOperatorSection = false;
    }

    const checkboxMatch = line.match(/^\s*-\s+\[\s\]\s+(.+)$/);
    if (checkboxMatch) {
      if (inOperatorSection) {
        issues.push({
          severity: 'error',
          code: 'checkbox_in_operator_section',
          line: i + 1,
          message: `Operator-only section contains "- [ ]" checkbox on line ${i + 1}; use "- [op]" bullets instead.`,
        });
        continue;
      }
      if (current) pendingBlocks.push(current);
      current = { line: i + 1, title: checkboxMatch[1].trim(), body: [line] };
    } else if (/^\s*-\s+\[[xX]\]\s+/.test(line)) {
      if (current) pendingBlocks.push(current);
      current = null;
      completedCount += 1;
    } else if (current) {
      current.body.push(line);
    }
  }
  if (current) pendingBlocks.push(current);

  if (pendingBlocks.length === 0 && completedCount === 0 && !issues.some((i) => i.severity === 'error')) {
    issues.push({
      severity: 'error',
      code: 'no_checkbox_tasks',
      line: 1,
      message: 'tasks.md contains no "- [ ]" task checkboxes. Mini Ralph executes "- [ ] **1.1 ...**" items one per iteration; add at least one checkbox task (see openspec/OPENSPEC-RALPH-BP.md).',
    });
  }

  const manualRegex = /\[manual\]|manual verification required|operator captures|human-in-browser|eyes on/i;
  const subjectiveStopRegex = /diffs that cannot be explained|behavior looks wrong|looks good visually/i;

  for (const block of pendingBlocks) {
    const text = block.body.join('\n');

    if (manualRegex.test(text)) {
      issues.push({
        severity: 'error',
        code: 'manual_step_mid_loop',
        line: block.line,
        task: block.title,
        message: `Pending task "${block.title}" contains a manual/operator-only marker. Automate it (e.g. via chrome-devtools-mcp) or move it under "## Manual verification (operator-only, post-loop)" with "- [op]".`,
      });
    }

    if (!/\bDone when:/i.test(text)) {
      issues.push({
        severity: 'warning',
        code: 'missing_done_when',
        line: block.line,
        task: block.title,
        message: `Task "${block.title}" has no explicit "Done when:" runnable verifier clause.`,
      });
    }

    if (!/\bStop and hand off if:/i.test(text)) {
      issues.push({
        severity: 'warning',
        code: 'missing_stop_condition',
        line: block.line,
        task: block.title,
        message: `Task "${block.title}" has no "Stop and hand off if:" boundary.`,
      });
    }

    if (subjectiveStopRegex.test(text)) {
      issues.push({
        severity: 'warning',
        code: 'subjective_stop_condition',
        line: block.line,
        task: block.title,
        message: `Task "${block.title}" uses subjective wording in stop/verification criteria; make it grep-able or command-verifiable.`,
      });
    }

    // Check backticked existing file paths in Scope: line (skip globs and "(new)" paths)
    const scopeLine = block.body.find((l) => /^\s*-\s+Scope:/i.test(l));
    if (scopeLine && !/\(new\)/i.test(scopeLine)) {
      const matches = scopeLine.matchAll(/`([^`]+)`/g);
      for (const m of matches) {
        const candidate = m[1].trim();
        if (!candidate || candidate.includes('*') || candidate.includes('<') || candidate.includes(' ')) continue;
        if (!candidate.includes('/') && !candidate.includes('.')) continue;
        const abs = path.resolve(projectRoot, candidate);
        if (!fs.existsSync(abs)) {
          issues.push({
            severity: 'warning',
            code: 'missing_scope_path',
            line: block.line,
            task: block.title,
            message: `Scope path "${candidate}" does not exist yet (if creating it, annotate "(new)").`,
          });
        }
      }
    }
  }

  const hasErrors = issues.some((i) => i.severity === 'error');
  return {
    ok: !hasErrors,
    taskCount: pendingBlocks.length,
    completedCount,
    issues,
  };
}

module.exports = {
  getOpenspecDir,
  listChanges,
  resolveChange,
  buildPrdSnapshot,
  prescanTasks,
};
