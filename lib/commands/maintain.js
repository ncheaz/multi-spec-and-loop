'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { PACKAGE_ROOT, loadGuardrails, resolveWorkspace } = require('../config');
const { isGitRepo, listWorktrees, pruneWorktrees } = require('../git-utils');
const { readText, readJson, writeJson, listFilesRecursive } = require('../fs-utils');
const { auditInstalledSkills, installSkills } = require('../skills');
const { runOpenCode } = require('../opencode');
const templates = require('../templates/factory-templates');

function auditFeatureMap(projectRoot, targetRoot = null) {
  const fmDir = path.join(projectRoot, '.factory', 'feature-map');
  const readmePath = path.join(fmDir, 'README.md');
  const findings = [];

  if (!fs.existsSync(fmDir) || !fs.existsSync(readmePath)) {
    return {
      ok: false,
      featureCount: 0,
      findings: [{ severity: 'error', code: 'missing_feature_map', message: '.factory/feature-map/README.md not found. Run `m-spec-and-loop init`.' }],
    };
  }

  const readme = readText(readmePath);
  const linkedFiles = new Set();
  for (const m of readme.matchAll(/\]\(\.\/([^)]+\.md)\)/g)) {
    linkedFiles.add(m[1]);
  }

  const diskFiles = fs.readdirSync(fmDir).filter((f) => f.endsWith('.md') && f !== 'README.md');
  const diskSet = new Set(diskFiles);

  for (const linked of linkedFiles) {
    if (!diskSet.has(linked)) {
      findings.push({
        severity: 'error',
        code: 'dead_feature_link',
        message: `Feature Map README links to "./${linked}", which does not exist on disk.`,
      });
    }
  }

  const checkBase = targetRoot && fs.existsSync(targetRoot) ? targetRoot : projectRoot;
  for (const file of diskFiles) {
    if (!linkedFiles.has(file)) {
      findings.push({
        severity: 'warning',
        code: 'unindexed_feature_file',
        message: `Feature file ".factory/feature-map/${file}" is not indexed in README.md.`,
      });
    }

    const body = readText(path.join(fmDir, file));
    const requiredHeadings = ['## Sub-features', '## How to get to it', '## Driving it with', '## Gotchas'];
    for (const heading of requiredHeadings) {
      if (!body.includes(heading)) {
        findings.push({
          severity: 'warning',
          code: 'missing_feature_section',
          message: `Feature file "${file}" is missing recommended section "${heading}".`,
        });
      }
    }

    const owningSection = body.match(/\*\*Owning Paths:\*\*\n([\s\S]*?)(?:\n## |\n\n|$)/);
    if (owningSection) {
      for (const m of owningSection[1].matchAll(/`([^`]+)`/g)) {
        const candidate = m[1].trim();
        if (!candidate || candidate.includes('*') || candidate.includes('<') || candidate === '.') continue;
        if (!fs.existsSync(path.resolve(checkBase, candidate))) {
          findings.push({
            severity: 'warning',
            code: 'missing_feature_owning_path',
            message: `Feature file "${file}" references owning path "${candidate}" which does not exist in target repository.`,
          });
        }
      }
    }
  }

  return {
    ok: !findings.some((f) => f.severity === 'error'),
    featureCount: diskFiles.length,
    findings,
  };
}

function findRepeatedReviewFindings(projectRoot) {
  const evidenceDir = path.join(projectRoot, '.factory', 'evidence');
  if (!fs.existsSync(evidenceDir)) return [];

  const reportFiles = listFilesRecursive(evidenceDir, { ignoreDirs: new Set() }).filter(
    (f) => path.basename(f) === 'review-report.json'
  );
  const counts = new Map();

  for (const file of reportFiles) {
    const report = readJson(file, null);
    if (!report || !Array.isArray(report.findings)) continue;
    for (const f of report.findings) {
      const key = `${f.lens || 'general'}::${(f.title || '').trim().toLowerCase()}`;
      if (!counts.has(key)) {
        counts.set(key, { key, lens: f.lens || 'general', title: f.title, count: 0, examples: [] });
      }
      const rec = counts.get(key);
      rec.count += 1;
      if (rec.examples.length < 3) {
        rec.examples.push(`${f.file}:${f.line || 1}`);
      }
    }
  }

  return Array.from(counts.values())
    .filter((item) => item.count >= 2)
    .sort((a, b) => b.count - a.count);
}

function auditHarness(projectRoot, options = {}) {
  const ws = resolveWorkspace(projectRoot, { factoryDir: options.factoryDir });
  const { factoryRoot, targetRoot, isExternal, mode, config } = ws;
  const guardrails = loadGuardrails(factoryRoot);
  const findings = [];

  if (isExternal) {
    if (!fs.existsSync(targetRoot)) {
      findings.push({
        severity: 'error',
        code: 'missing_target_repo',
        message: `External factory targetRepo "${targetRoot}" does not exist.`,
      });
    } else if (!isGitRepo(targetRoot)) {
      findings.push({
        severity: 'warning',
        code: 'target_not_git_repo',
        message: `External factory targetRepo "${targetRoot}" is not a Git repository (worktrees require Git).`,
      });
    }
  }

  // 1. AGENTS.md bloat check
  const agentsPath = path.join(factoryRoot, 'AGENTS.md');
  const maxLines = (config.roles.maintainer && config.roles.maintainer.agentsMdMaxLines) || guardrails.agentsMdMaxLines || 80;
  let agentsLineCount = 0;
  if (!fs.existsSync(agentsPath)) {
    findings.push({ severity: 'warning', code: 'missing_agents_md', message: 'AGENTS.md not found at factory root.' });
  } else {
    agentsLineCount = readText(agentsPath).split('\n').length;
    if (agentsLineCount > maxLines) {
      findings.push({
        severity: 'error',
        code: 'agents_md_bloat',
        message: `AGENTS.md is ${agentsLineCount} lines (budget: <= ${maxLines}). Move repeated rules into .factory/guardrails.json.`,
      });
    }
  }

  // 2. Feature Map audit
  const featureMap = auditFeatureMap(factoryRoot, targetRoot);
  findings.push(...featureMap.findings);

  // 3. Skills completeness audit
  const skillsAudit = auditInstalledSkills(factoryRoot);
  if (!skillsAudit.healthy) {
    findings.push({
      severity: 'warning',
      code: 'missing_skills',
      message: `${skillsAudit.missing.length} bundled factory skill(s) missing from ${path.relative(factoryRoot, skillsAudit.destRoot)}: ${skillsAudit.missing.slice(0, 5).join(', ')}`,
    });
  }

  // 4. Chrome DevTools MCP wiring in opencode.json
  const opencodePath = path.join(factoryRoot, 'opencode.json');
  const opencodeCfg = fs.existsSync(opencodePath) ? readJson(opencodePath, {}) : null;
  const chromeMcpWired = Boolean(
    opencodeCfg &&
    opencodeCfg.mcp &&
    ((opencodeCfg.mcp.servers && opencodeCfg.mcp.servers['chrome-devtools'] && opencodeCfg.mcp.servers['chrome-devtools'].disabled !== true) ||
      opencodeCfg.mcp['chrome-devtools'])
  );
  if (config.chromeDevToolsMcp && config.chromeDevToolsMcp.enabled && !chromeMcpWired) {
    findings.push({
      severity: 'warning',
      code: 'missing_chrome_devtools_mcp',
      message: 'chrome-devtools MCP server is enabled in .factory/config.json but missing from opencode.json.',
    });
  }

  // 5. OpenSpec rules check
  const bpPath = path.join(factoryRoot, config.project.openspecDir || 'openspec', 'OPENSPEC-RALPH-BP.md');
  if (!fs.existsSync(bpPath)) {
    findings.push({
      severity: 'warning',
      code: 'missing_openspec_bp',
      message: 'openspec/OPENSPEC-RALPH-BP.md is missing.',
    });
  }

  // 6. Stale worktrees check (on targetRepo)
  const worktrees = fs.existsSync(targetRoot) ? listWorktrees(targetRoot) : [];
  const staleWorktrees = worktrees.filter((w) => !fs.existsSync(w.path));
  if (staleWorktrees.length > 0) {
    findings.push({
      severity: 'warning',
      code: 'stale_worktrees',
      message: `Found ${staleWorktrees.length} stale Git worktree reference(s). Run \`m-spec-and-loop worktree prune\`.`,
    });
  }

  // 7. Repeated review findings -> Guardrail promotion candidates
  const repeatedFindings = findRepeatedReviewFindings(factoryRoot);
  for (const rep of repeatedFindings) {
    findings.push({
      severity: 'warning',
      code: 'promote_to_guardrail',
      message: `Review finding "${rep.title}" occurred ${rep.count} times (${rep.examples.join(', ')}). Promote it into .factory/guardrails.json via \`m-spec-and-loop guardrails add\`.`,
    });
  }

  const errors = findings.filter((f) => f.severity === 'error');
  return {
    ok: errors.length === 0,
    mode,
    factoryRoot,
    targetRoot,
    repoRoot: factoryRoot,
    agentsLineCount,
    agentsMaxLines: maxLines,
    featureMap,
    skillsAudit,
    chromeMcpWired,
    repeatedFindings,
    findings,
  };
}

async function runMaintain(projectRoot, options = {}) {
  const ws = resolveWorkspace(projectRoot, { factoryDir: options.factoryDir });
  const { factoryRoot, targetRoot, config } = ws;
  const actionsTaken = [];

  if (options.fix) {
    // Deterministic auto-repairs first
    const skillsAudit = auditInstalledSkills(factoryRoot);
    if (!skillsAudit.healthy) {
      const installed = installSkills(factoryRoot, { overwrite: false });
      actionsTaken.push(`Installed ${installed.installed.length} missing bundled skill(s).`);
    }
    const bpDest = path.join(factoryRoot, config.project.openspecDir || 'openspec', 'OPENSPEC-RALPH-BP.md');
    const bpSrc = path.join(PACKAGE_ROOT, 'docs', 'OPENSPEC-RALPH-BP.md');
    if (!fs.existsSync(bpDest) && fs.existsSync(bpSrc)) {
      fs.mkdirSync(path.dirname(bpDest), { recursive: true });
      fs.copyFileSync(bpSrc, bpDest);
      actionsTaken.push('Restored missing openspec/OPENSPEC-RALPH-BP.md.');
    }
    if (config.chromeDevToolsMcp && config.chromeDevToolsMcp.enabled) {
      const opencodePath = path.join(factoryRoot, 'opencode.json');
      const existingOc = fs.existsSync(opencodePath) ? readJson(opencodePath, {}, { ignoreParseError: true }) : {};
      const hasMcp = Boolean(
        existingOc && existingOc.mcp && existingOc.mcp.servers && existingOc.mcp.servers['chrome-devtools'] && existingOc.mcp.servers['chrome-devtools'].disabled !== true
      );
      if (!hasMcp) {
        writeJson(opencodePath, templates.renderOpenCodeJson(existingOc, config));
        actionsTaken.push('Wired chrome-devtools MCP server in opencode.json.');
      }
    }
    if (fs.existsSync(targetRoot) && isGitRepo(targetRoot)) {
      pruneWorktrees(targetRoot);
      actionsTaken.push('Pruned stale Git worktrees.');
    }
  }

  const audit = auditHarness(factoryRoot, { factoryDir: factoryRoot });

  if (options.fix && options.withAgent) {
    const skillPath = path.join(factoryRoot, config.project.skillsDir || '.agents/skills', 'factory-harness-maintainer', 'SKILL.md');
    const fallback = path.join(PACKAGE_ROOT, 'skills', 'factory-harness-maintainer', 'SKILL.md');
    const prompt = [
      '# Role: Factory Harness Maintainer',
      '',
      readText(fs.existsSync(skillPath) ? skillPath : fallback),
      '',
      '## Current Audit Findings',
      JSON.stringify(audit.findings, null, 2),
      '',
      'Fix ONLY harness files (AGENTS.md, .factory/**, openspec/OPENSPEC-RALPH-BP.md). Never modify product source code.',
    ].join('\n');

    const invokeFn = options.openCodeRunner || runOpenCode;
    await invokeFn({
      prompt,
      model: options.model || (config.roles.maintainer && config.roles.maintainer.model) || '',
      cwd: factoryRoot,
      verbose: Boolean(options.verbose),
      quiet: Boolean(options.quiet),
    });
    actionsTaken.push('Ran OpenCode harness maintainer pass.');
  }

  return {
    ...audit,
    actionsTaken,
  };
}

module.exports = {
  auditFeatureMap,
  findRepeatedReviewFindings,
  auditHarness,
  runMaintain,
};
