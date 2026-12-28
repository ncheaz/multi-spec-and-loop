'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execSync } = require('node:child_process');
const { loadGuardrails, saveGuardrails } = require('./config');
const { getChangedFiles, detectBaseBranch } = require('./git-utils');
const { readText, isBinaryBuffer } = require('./fs-utils');

/**
 * Lightweight glob matcher supporting **, *, and ? without external dependencies.
 */
function globToRegExp(glob) {
  const normalized = String(glob || '').replace(/\\/g, '/');
  let re = '^';
  let i = 0;
  while (i < normalized.length) {
    const ch = normalized[i];
    if (ch === '*' && normalized[i + 1] === '*') {
      if (normalized[i + 2] === '/') {
        re += '(?:.*/)?';
        i += 3;
      } else {
        re += '.*';
        i += 2;
      }
    } else if (ch === '*') {
      re += '[^/]*';
      i += 1;
    } else if (ch === '?') {
      re += '[^/]';
      i += 1;
    } else if ('.+^${}()|[]\\'.includes(ch)) {
      re += '\\' + ch;
      i += 1;
    } else {
      re += ch;
      i += 1;
    }
  }
  re += '$';
  return new RegExp(re);
}

function matchesAnyGlob(filePath, globs) {
  if (!Array.isArray(globs) || globs.length === 0) return false;
  const normalized = String(filePath || '').replace(/\\/g, '/').replace(/^\.\//, '');
  return globs.some((g) => globToRegExp(g).test(normalized));
}

function classifyRiskTier(changedFiles, guardrails) {
  const highGlobs = (guardrails.riskTiers && guardrails.riskTiers.high) || [];
  const mediumGlobs = (guardrails.riskTiers && guardrails.riskTiers.medium) || [];
  const highMatches = [];
  const mediumMatches = [];

  for (const file of changedFiles) {
    if (matchesAnyGlob(file, highGlobs)) {
      highMatches.push(file);
    } else if (matchesAnyGlob(file, mediumGlobs)) {
      mediumMatches.push(file);
    }
  }

  const maxLow = guardrails.maxDiffFilesForLowRisk || 12;
  if (highMatches.length > 0) {
    return {
      tier: 'high',
      reasons: [`Touched high-risk path(s): ${highMatches.join(', ')}`],
      highMatches,
      mediumMatches,
    };
  }
  if (mediumMatches.length > 0 || changedFiles.length > maxLow) {
    const reasons = [];
    if (mediumMatches.length > 0) {
      reasons.push(`Touched medium-risk path(s): ${mediumMatches.join(', ')}`);
    }
    if (changedFiles.length > maxLow) {
      reasons.push(`Changed ${changedFiles.length} files (exceeds low-risk threshold of ${maxLow})`);
    }
    return {
      tier: 'medium',
      reasons,
      highMatches,
      mediumMatches,
    };
  }

  return {
    tier: 'low',
    reasons: [`Changed ${changedFiles.length} low-risk file(s)`],
    highMatches,
    mediumMatches,
  };
}

function extractImports(content) {
  const imports = [];
  const lines = content.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const esm = line.matchAll(/\b(?:import|export)\s+(?:[^'"]+\s+from\s+)?['"]([^'"]+)['"]/g);
    for (const m of esm) {
      imports.push({ specifier: m[1], line: i + 1, text: line.trim() });
    }
    const cjs = line.matchAll(/\brequire\(\s*['"]([^'"]+)['"]\s*\)/g);
    for (const m of cjs) {
      imports.push({ specifier: m[1], line: i + 1, text: line.trim() });
    }
  }
  return imports;
}

function checkGuardrails(projectRoot, { baseRef = null, files = null, runCommands = true, factoryRoot = null } = {}) {
  const harnessRoot = factoryRoot || projectRoot;
  const guardrails = loadGuardrails(harnessRoot);
  const resolvedBase = baseRef || detectBaseBranch(projectRoot, 'main');
  const rawChangedFiles = Array.isArray(files) ? files : getChangedFiles(projectRoot, resolvedBase);
  const changedFiles = rawChangedFiles.filter((f) => !/(?:^|\/)\.ralph(?:\/|$)/.test(f));
  const violations = [];
  const commandResults = [];

  // 1. AGENTS.md bloat check (Inverse Trust Pyramid / Boris Cherny lean rules)
  const agentsMdPath = path.join(harnessRoot, 'AGENTS.md');
  if (fs.existsSync(agentsMdPath)) {
    const lineCount = readText(agentsMdPath).split('\n').length;
    const maxLines = guardrails.agentsMdMaxLines || 80;
    if (lineCount > maxLines) {
      violations.push({
        id: 'agents-md-bloat',
        kind: 'harness',
        severity: 'medium',
        file: 'AGENTS.md',
        line: maxLines + 1,
        message: `AGENTS.md has ${lineCount} lines (limit: ${maxLines}). Promote repeated instructions into .factory/guardrails.json or split path-scoped rules.`,
        remediation: 'Run `m-spec-and-loop maintain` and move prose rules to deterministic guardrails.',
      });
    }
  }

  // 2. Forbidden pattern checks across changed files
  for (const relPath of changedFiles) {
    const absPath = path.resolve(projectRoot, relPath);
    if (!fs.existsSync(absPath) || fs.statSync(absPath).isDirectory()) continue;
    let rawBuf;
    try {
      rawBuf = fs.readFileSync(absPath);
    } catch {
      continue;
    }
    if (isBinaryBuffer(rawBuf)) continue;
    const content = rawBuf.toString('utf8');
    const lines = content.split('\n');

    for (const rule of guardrails.forbiddenPatterns || []) {
      const included = !rule.includeGlobs || rule.includeGlobs.length === 0 || matchesAnyGlob(relPath, rule.includeGlobs);
      const excluded = rule.excludeGlobs && matchesAnyGlob(relPath, rule.excludeGlobs);
      if (!included || excluded) continue;

      let re;
      try {
        re = new RegExp(rule.regex, rule.flags || '');
      } catch (err) {
        violations.push({
          id: rule.id || 'invalid-regex',
          kind: 'config',
          severity: 'high',
          file: '.factory/guardrails.json',
          line: 1,
          message: `Invalid regex in guardrail "${rule.id}": ${err.message}`,
        });
        continue;
      }

      for (let idx = 0; idx < lines.length; idx++) {
        if (re.test(lines[idx])) {
          violations.push({
            id: rule.id,
            kind: 'forbidden-pattern',
            severity: rule.severity || 'high',
            file: relPath,
            line: idx + 1,
            message: rule.description || `Matched forbidden pattern ${rule.id}`,
            remediation: rule.remediation || 'Remove or refactor the forbidden pattern.',
          });
        }
      }
    }

    // 3. Module boundary import checks
    for (const rule of guardrails.boundaryRules || []) {
      if (!matchesAnyGlob(relPath, [rule.from])) continue;
      const imports = extractImports(content);
      for (const imp of imports) {
        const resolvedImport = imp.specifier.startsWith('.')
          ? path.posix.normalize(path.posix.join(path.posix.dirname(relPath.replace(/\\/g, '/')), imp.specifier))
          : imp.specifier;

        if (
          imp.specifier.includes(rule.forbidImport) ||
          resolvedImport.includes(rule.forbidImport)
        ) {
          violations.push({
            id: rule.id,
            kind: 'boundary',
            severity: rule.severity || 'high',
            file: relPath,
            line: imp.line,
            message: rule.description || `Boundary violation: ${relPath} imports "${imp.specifier}" (forbidden: ${rule.forbidImport})`,
            remediation: rule.remediation || `Avoid importing ${rule.forbidImport} from ${rule.from}.`,
          });
        }
      }
    }
  }

  // 4. Required deterministic shell commands (lint, typecheck, etc.)
  if (runCommands) {
    for (const cmdSpec of guardrails.requiredCommands || []) {
      if (!cmdSpec || !cmdSpec.command) continue;
      try {
        const stdout = execSync(cmdSpec.command, {
          cwd: projectRoot,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        commandResults.push({
          id: cmdSpec.id || cmdSpec.command,
          command: cmdSpec.command,
          ok: true,
          exitCode: 0,
          output: stdout.slice(-2000),
        });
      } catch (err) {
        const out = `${err.stdout || ''}\n${err.stderr || ''}`.trim().slice(-2000);
        commandResults.push({
          id: cmdSpec.id || cmdSpec.command,
          command: cmdSpec.command,
          ok: false,
          exitCode: typeof err.status === 'number' ? err.status : 1,
          output: out,
        });
        violations.push({
          id: `cmd-${cmdSpec.id || 'gate'}`,
          kind: 'command',
          severity: cmdSpec.severity || 'high',
          file: '.factory/guardrails.json',
          line: 1,
          message: `Required guardrail command "${cmdSpec.command}" failed (exit ${typeof err.status === 'number' ? err.status : 1}).`,
          remediation: out || 'Fix the failing check before merging.',
        });
      }
    }
  }

  const risk = classifyRiskTier(changedFiles, guardrails);
  const blockingViolations = violations.filter(
    (v) => v.severity === 'critical' || v.severity === 'high'
  );

  return {
    ok: blockingViolations.length === 0,
    baseRef: resolvedBase,
    changedFiles,
    risk,
    violations,
    blockingCount: blockingViolations.length,
    commandResults,
  };
}

function addGuardrailRule(projectRoot, ruleInput) {
  const guardrails = loadGuardrails(projectRoot);
  if (ruleInput.kind === 'boundary') {
    guardrails.boundaryRules = guardrails.boundaryRules || [];
    guardrails.boundaryRules.push({
      id: ruleInput.id,
      from: ruleInput.from,
      forbidImport: ruleInput.forbidImport,
      description: ruleInput.description,
      severity: ruleInput.severity || 'high',
      remediation: ruleInput.remediation || '',
    });
  } else if (ruleInput.kind === 'command') {
    guardrails.requiredCommands = guardrails.requiredCommands || [];
    guardrails.requiredCommands.push({
      id: ruleInput.id,
      command: ruleInput.command,
      severity: ruleInput.severity || 'high',
    });
  } else {
    guardrails.forbiddenPatterns = guardrails.forbiddenPatterns || [];
    guardrails.forbiddenPatterns.push({
      id: ruleInput.id,
      description: ruleInput.description,
      regex: ruleInput.regex,
      includeGlobs: ruleInput.includeGlobs || ['**/*'],
      excludeGlobs: ruleInput.excludeGlobs || ['tests/**'],
      severity: ruleInput.severity || 'high',
      remediation: ruleInput.remediation || '',
    });
  }
  const savedPath = saveGuardrails(projectRoot, guardrails);
  return { savedPath, guardrails };
}

module.exports = {
  globToRegExp,
  matchesAnyGlob,
  classifyRiskTier,
  extractImports,
  checkGuardrails,
  addGuardrailRule,
};
