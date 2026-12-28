'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const {
  getConfigPath,
  getGuardrailsPath,
  resolveWorkspace,
} = require('./config');
const { isGitRepo, hasCommits, hasGitIdentity } = require('./git-utils');
const { readJson, readText } = require('./fs-utils');
const { auditInstalledSkills } = require('./skills');
const { listChanges } = require('./openspec');

const ASSET_EXPLANATIONS = {
  config:
    'Stores your project surface, test/dev start commands, and per-role OpenCode models so overnight runs work without asking you.',
  guardrails:
    'Deterministic zero-token checks ("Dune") run after every Builder task and before Review to block secrets, debugger statements, broken lint/types, and forbidden module imports.',
  featureMap:
    'Tells the Runtime Verifier which real user journeys to drive via Chrome DevTools MCP (and what proof to save) so verification tests actual behavior instead of guessing.',
  rules:
    'Records subsystem invariants and high-risk paths so the Builder stays aligned with your architecture and the Reviewer requires human sign-off on sensitive changes.',
  agentsMd:
    'Lean (< 80 line) Agent Operating Manual pointing OpenCode to your Feature Map, guardrails, and commands without bloating its context window.',
  opencodeJson:
    'Wires headless Chrome DevTools MCP into OpenCode so the Verifier can navigate pages, check console/network errors, and capture screenshots.',
  openspec:
    'Turns feature requests into unambiguous proposals, designs, and self-validating task checklists so unattended (AFK) overnight loops do not guess or stall.',
  skills:
    'Provides the 23 bundled verification, multi-lens review, interrogation, TDD, and harness-upkeep playbooks OpenCode uses across all 3 factory roles.',
  gitRepo:
    'Plain Git worktrees isolate each spec on its own branch (factory/<change>) so parallel runs never collide or pollute your main checkout.',
  gitCommits:
    'Git worktrees branch off an existing commit; an empty repo with zero commits cannot create isolated worktrees yet.',
  gitIdentity:
    'Per-task auto-commits during overnight Builder loops fail unless Git user.name and user.email are configured.',
};

function probeBinary(cmd, versionArgs = ['--version']) {
  try {
    const out = execFileSync(cmd, versionArgs, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 5000,
    });
    return { ok: true, detail: out.trim().split('\n')[0] };
  } catch {
    return { ok: false, detail: 'not found in PATH' };
  }
}

function isPlaceholderTestCommand(cmd) {
  const s = String(cmd || '').trim();
  if (!s) return true;
  return /no test specified/i.test(s);
}

function inspectFeatureMapCompleteness(factoryRoot, targetRoot) {
  const fmDir = path.join(factoryRoot, '.factory', 'feature-map');
  const readmePath = path.join(fmDir, 'README.md');
  if (!fs.existsSync(fmDir) || !fs.existsSync(readmePath)) {
    return {
      status: 'missing',
      featureCount: 0,
      isDefaultStub: false,
      brokenLinks: [],
      missingOwningPaths: [],
      detail: 'missing (.factory/feature-map/README.md not found)',
    };
  }

  const readme = readText(readmePath);
  const diskFiles = fs.readdirSync(fmDir).filter((f) => f.endsWith('.md') && f !== 'README.md');
  const diskSet = new Set(diskFiles);
  const brokenLinks = [];
  for (const m of readme.matchAll(/\]\(\.\/([^)]+\.md)\)/g)) {
    if (!diskSet.has(m[1])) brokenLinks.push(m[1]);
  }

  const missingOwningPaths = [];
  if (targetRoot && fs.existsSync(targetRoot)) {
    for (const file of diskFiles) {
      const body = readText(path.join(fmDir, file));
      const owningSection = body.match(/\*\*Owning Paths:\*\*\n([\s\S]*?)(?:\n## |\n\n|$)/);
      if (!owningSection) continue;
      for (const m of owningSection[1].matchAll(/`([^`]+)`/g)) {
        const candidate = m[1].trim();
        if (!candidate || candidate.includes('*') || candidate.includes('<') || candidate === '.') continue;
        const abs = path.resolve(targetRoot, candidate);
        if (!fs.existsSync(abs)) {
          missingOwningPaths.push({ file, path: candidate });
        }
      }
    }
  }

  const isDefaultStub =
    diskFiles.length === 1 &&
    diskFiles[0] === 'primary-user-flow.md' &&
    readText(path.join(fmDir, 'primary-user-flow.md')).includes('Core user journey');

  if (diskFiles.length === 0) {
    return {
      status: 'incomplete',
      featureCount: 0,
      isDefaultStub: false,
      brokenLinks,
      missingOwningPaths,
      detail: 'no feature files found under .factory/feature-map/',
    };
  }
  if (brokenLinks.length > 0) {
    return {
      status: 'incomplete',
      featureCount: diskFiles.length,
      isDefaultStub,
      brokenLinks,
      missingOwningPaths,
      detail: `broken link(s) in README.md: ${brokenLinks.join(', ')}`,
    };
  }
  if (isDefaultStub) {
    return {
      status: 'incomplete',
      featureCount: diskFiles.length,
      isDefaultStub: true,
      brokenLinks,
      missingOwningPaths,
      detail: 'contains only the default "Primary User Flow" template (customize with your real routes/commands)',
    };
  }
  if (missingOwningPaths.length > 0) {
    const sample = missingOwningPaths.slice(0, 3).map((x) => `${x.path} (${x.file})`).join(', ');
    return {
      status: 'incomplete',
      featureCount: diskFiles.length,
      isDefaultStub: false,
      brokenLinks,
      missingOwningPaths,
      detail: `${diskFiles.length} feature(s), but owning path(s) missing in target repo: ${sample}`,
    };
  }

  return {
    status: 'ok',
    featureCount: diskFiles.length,
    isDefaultStub: false,
    brokenLinks,
    missingOwningPaths,
    detail: `.factory/feature-map/README.md (${diskFiles.length} feature${diskFiles.length === 1 ? '' : 's'})`,
  };
}

/**
 * Comprehensive environment + factory asset readiness assessment.
 * Used by `doctor`, `init`, and preflight checks.
 */
function assessFactoryReadiness(projectRoot, options = {}) {
  const ws = resolveWorkspace(projectRoot, { factoryDir: options.factoryDir });
  const { factoryRoot, targetRoot, isExternal, mode, config, configExists } = ws;
  const checks = [];

  // --- Environment & Tools ---
  const major = Number(process.versions.node.split('.')[0]);
  checks.push({
    category: 'tools',
    name: 'node >= 24',
    required: true,
    ok: major >= 24,
    status: major >= 24 ? 'ok' : 'missing',
    detail: `v${process.versions.node}`,
    why: 'multi-spec-and-loop requires Node.js 24+ APIs.',
    fix: 'Install Node.js >= 24 (e.g. `nvm install 24`).',
  });

  const gitProbe = probeBinary('git');
  checks.push({
    category: 'tools',
    name: 'git',
    required: true,
    ok: gitProbe.ok,
    status: gitProbe.ok ? 'ok' : 'missing',
    detail: gitProbe.detail,
    why: ASSET_EXPLANATIONS.gitRepo,
    fix: 'Install Git and ensure `git` is in PATH.',
  });

  const opencodeBin = process.env.MSL_OPENCODE_BIN || 'opencode';
  const opencodeProbe = probeBinary(opencodeBin);
  checks.push({
    category: 'tools',
    name: 'opencode',
    required: true,
    ok: opencodeProbe.ok,
    status: opencodeProbe.ok ? 'ok' : 'missing',
    detail: opencodeProbe.detail,
    why: 'OpenCode executes the Builder, Runtime Verifier, and Isolated Reviewer sessions.',
    fix: 'Install OpenCode: `npm install -g opencode-ai` and sign in / set provider API key.',
  });

  const openspecProbe = probeBinary('openspec');
  checks.push({
    category: 'tools',
    name: 'openspec',
    required: true,
    ok: openspecProbe.ok,
    status: openspecProbe.ok ? 'ok' : 'missing',
    detail: openspecProbe.detail,
    why: ASSET_EXPLANATIONS.openspec,
    fix: 'Install OpenSpec CLI: `npm install -g @fission-ai/openspec`.',
  });

  const jqProbe = probeBinary('jq');
  checks.push({
    category: 'tools',
    name: 'jq',
    required: false,
    ok: jqProbe.ok,
    status: jqProbe.ok ? 'ok' : 'missing',
    detail: jqProbe.detail,
    why: 'Optional helper used by shell scripts and JSON inspection.',
    fix: 'Install jq via your package manager (optional).',
  });

  const ghProbe = probeBinary('gh');
  checks.push({
    category: 'tools',
    name: 'gh (GitHub CLI)',
    required: false,
    ok: ghProbe.ok,
    status: ghProbe.ok ? 'ok' : 'missing',
    detail: ghProbe.detail,
    why: 'Optional CLI needed only for `--open-pr` and `review --pr` comments.',
    fix: 'Install GitHub CLI (`gh`) and run `gh auth login` if you want automated PR creation.',
  });

  const chromeBin =
    probeBinary('google-chrome').ok
      ? { ok: true, detail: `google-chrome (${probeBinary('google-chrome').detail})` }
      : probeBinary('chromium').ok
        ? { ok: true, detail: `chromium (${probeBinary('chromium').detail})` }
        : probeBinary('chromium-browser').ok
          ? { ok: true, detail: `chromium-browser (${probeBinary('chromium-browser').detail})` }
          : { ok: false, detail: 'Chrome/Chromium not found (needed for chrome-devtools-mcp)' };
  const surface = (config && config.project && config.project.surface) || 'web';
  const wantsChrome =
    Boolean(config && config.chromeDevToolsMcp && config.chromeDevToolsMcp.enabled) &&
    (surface === 'web' || surface === 'fullstack');
  checks.push({
    category: 'tools',
    name: 'chrome / chromium',
    required: false,
    ok: chromeBin.ok || !wantsChrome,
    status: chromeBin.ok ? 'ok' : (wantsChrome ? 'missing' : 'ok'),
    detail: chromeBin.ok ? chromeBin.detail : (wantsChrome ? chromeBin.detail : 'not required for non-browser surface'),
    why: 'Headless Chrome/Chromium powers chrome-devtools-mcp for live UI verification and screenshot proof.',
    fix: 'Install Google Chrome or Chromium, or disable Chrome MCP for non-UI repos (`init --no-chrome-mcp`).',
  });

  // --- Target & Factory Git Repositories ---
  const targetExists = fs.existsSync(targetRoot);
  const targetGitOk = targetExists && isGitRepo(targetRoot);
  checks.push({
    category: 'assets',
    name: isExternal ? 'target git repository' : 'git repository',
    required: true,
    ok: targetGitOk,
    status: targetGitOk ? 'ok' : 'missing',
    detail: targetGitOk
      ? targetRoot
      : (targetExists ? `${targetRoot} is not a git repo` : `targetRepo missing: ${targetRoot}`),
    why: ASSET_EXPLANATIONS.gitRepo,
    fix: targetExists
      ? `Initialize Git in "${targetRoot}": \`cd ${targetRoot} && git init -b main && git add . && git commit -m "chore: initial commit"\``
      : `Verify \`factory.targetRepo\` in \`${getConfigPath(factoryRoot)}\`.`,
  });

  if (targetGitOk) {
    const targetHasCommits = hasCommits(targetRoot);
    checks.push({
      category: 'assets',
      name: 'target git initial commit',
      required: false,
      ok: targetHasCommits,
      status: targetHasCommits ? 'ok' : 'incomplete',
      detail: targetHasCommits ? 'HEAD commit present (ready for git worktrees)' : 'no commits yet (git worktree creation will fail until first commit)',
      why: ASSET_EXPLANATIONS.gitCommits,
      fix: `Create an initial commit in "${targetRoot}": \`cd ${targetRoot} && git add . && git commit -m "chore: initial commit"\``,
    });

    const gitId = hasGitIdentity(targetRoot);
    checks.push({
      category: 'assets',
      name: 'git author identity',
      required: false,
      ok: gitId.ok,
      status: gitId.ok ? 'ok' : 'incomplete',
      detail: gitId.ok ? `${gitId.name} <${gitId.email}>` : 'git user.name or user.email not configured',
      why: ASSET_EXPLANATIONS.gitIdentity,
      fix: 'Run `git config --global user.name "Your Name" && git config --global user.email "you@example.com"`.',
    });
  }

  if (isExternal) {
    const factoryGitOk = isGitRepo(factoryRoot);
    checks.push({
      category: 'assets',
      name: 'external factory git repo',
      required: false,
      ok: factoryGitOk,
      status: factoryGitOk ? 'ok' : 'missing',
      detail: factoryGitOk ? factoryRoot : `${factoryRoot} (not a git repo)`,
      why: 'Versioning your external factory tracks OpenSpec changes, Feature Map updates, and guardrail evolution separately from the target repo.',
      fix: `Run \`git -C ${factoryRoot} init -b main\`.`,
    });
  }

  // --- Factory Configuration & Runtime Commands ---
  const hasConfig = fs.existsSync(getConfigPath(factoryRoot));
  const verifierCfg = (config && config.roles && config.roles.verifier) || {};
  const configGaps = [];
  if (hasConfig) {
    if (isPlaceholderTestCommand(verifierCfg.testCommand)) {
      configGaps.push('no automated testCommand configured');
    }
    if ((surface === 'web' || surface === 'fullstack') && !String(verifierCfg.startCommand || '').trim()) {
      configGaps.push('no startCommand configured for auto-booting web app during verify');
    }
    if ((surface === 'web' || surface === 'fullstack' || surface === 'api') && !String(verifierCfg.readyUrl || '').trim()) {
      configGaps.push('no readyUrl configured');
    }
  }
  checks.push({
    category: 'assets',
    name: '.factory/config.json',
    required: false,
    ok: hasConfig && configGaps.length === 0,
    status: !hasConfig ? 'missing' : (configGaps.length > 0 ? 'incomplete' : 'ok'),
    detail: !hasConfig
      ? 'missing — run `m-spec-and-loop init`'
      : configGaps.length > 0
        ? `present (${mode}), incomplete: ${configGaps.join('; ')}`
        : `present (${mode} -> ${targetRoot})`,
    why: ASSET_EXPLANATIONS.config,
    fix: !hasConfig
      ? 'Run `m-spec-and-loop init` to bootstrap the factory.'
      : `Edit \`${getConfigPath(factoryRoot)}\` under \`roles.verifier\` to configure \`testCommand\` / \`startCommand\` / \`readyUrl\`.`,
  });

  // --- Deterministic Guardrails ---
  const guardrailsPath = getGuardrailsPath(factoryRoot);
  const hasGuardrails = fs.existsSync(guardrailsPath);
  let guardrailsValid = hasGuardrails;
  let guardrailsDetail = hasGuardrails ? 'present' : 'missing — run `m-spec-and-loop init`';
  if (hasGuardrails) {
    try {
      const parsedGr = readJson(guardrailsPath);
      const patternCount = Array.isArray(parsedGr.forbiddenPatterns) ? parsedGr.forbiddenPatterns.length : 0;
      const boundaryCount = Array.isArray(parsedGr.boundaryRules) ? parsedGr.boundaryRules.length : 0;
      const cmdCount = Array.isArray(parsedGr.requiredCommands) ? parsedGr.requiredCommands.length : 0;
      guardrailsDetail = `present (${patternCount} pattern, ${boundaryCount} boundary, ${cmdCount} command rules)`;
    } catch (err) {
      guardrailsValid = false;
      guardrailsDetail = err.message;
    }
  }
  checks.push({
    category: 'assets',
    name: '.factory/guardrails.json',
    required: false,
    ok: guardrailsValid,
    status: !hasGuardrails ? 'missing' : (guardrailsValid ? 'ok' : 'incomplete'),
    detail: guardrailsDetail,
    why: ASSET_EXPLANATIONS.guardrails,
    fix: hasGuardrails
      ? `Fix JSON syntax in \`${guardrailsPath}\` or re-run \`m-spec-and-loop init --force\`.`
      : 'Run `m-spec-and-loop init` to create `.factory/guardrails.json`.',
  });

  // --- Feature Map ---
  const fmStatus = inspectFeatureMapCompleteness(factoryRoot, targetRoot);
  checks.push({
    category: 'assets',
    name: 'Feature Map',
    required: false,
    ok: fmStatus.status === 'ok',
    status: fmStatus.status,
    detail: fmStatus.detail,
    why: ASSET_EXPLANATIONS.featureMap,
    fix: fmStatus.status === 'missing'
      ? 'Run `m-spec-and-loop init` or `m-spec-and-loop feature-map generate` to create `.factory/feature-map/`.'
      : `Run \`m-spec-and-loop feature-map generate\` to auto-discover features from your codebase, or edit \`${path.join(factoryRoot, '.factory', 'feature-map')}\`.`,
  });

  // --- Architectural & Security Rules ---
  const archPath = path.join(factoryRoot, '.factory', 'rules', 'architecture.md');
  const secPath = path.join(factoryRoot, '.factory', 'rules', 'security.md');
  const hasArch = fs.existsSync(archPath);
  const hasSec = fs.existsSync(secPath);
  const archIsDefault = hasArch && readText(archPath).includes('Document high-level domain invariants and subsystem contracts here.');
  checks.push({
    category: 'assets',
    name: 'Architecture & Security rules',
    required: false,
    ok: hasArch && hasSec && !archIsDefault,
    status: (!hasArch || !hasSec) ? 'missing' : (archIsDefault ? 'incomplete' : 'ok'),
    detail: (!hasArch || !hasSec)
      ? `missing ${[!hasArch ? 'architecture.md' : '', !hasSec ? 'security.md' : ''].filter(Boolean).join(', ')}`
      : archIsDefault
        ? 'present (architecture.md still uses generic placeholder notes — add your key invariants)'
        : '.factory/rules/architecture.md & security.md',
    why: ASSET_EXPLANATIONS.rules,
    fix: `Record your real subsystem boundaries and invariants in \`${archPath}\` and high-risk globs in \`${guardrailsPath}\`.`,
  });

  // --- AGENTS.md ---
  const agentsPath = path.join(factoryRoot, 'AGENTS.md');
  const hasAgents = fs.existsSync(agentsPath);
  const maxLines = (config && config.roles && config.roles.maintainer && config.roles.maintainer.agentsMdMaxLines) || 80;
  const agentsLines = hasAgents ? readText(agentsPath).split('\n').length : 0;
  const agentsOk = hasAgents && agentsLines > 0 && agentsLines <= maxLines;
  checks.push({
    category: 'assets',
    name: 'AGENTS.md',
    required: false,
    ok: agentsOk,
    status: !hasAgents ? 'missing' : (agentsOk ? 'ok' : 'incomplete'),
    detail: !hasAgents
      ? 'missing at factory root'
      : agentsLines > maxLines
        ? `${agentsLines}/${maxLines} lines (exceeds lean budget)`
        : `${agentsLines}/${maxLines} lines`,
    why: ASSET_EXPLANATIONS.agentsMd,
    fix: !hasAgents
      ? 'Run `m-spec-and-loop init` to generate a lean `AGENTS.md`.'
      : 'Run `m-spec-and-loop maintain` and move repeated prose rules into `.factory/guardrails.json`.',
  });

  // --- OpenSpec Harness ---
  const openspecDir = path.join(factoryRoot, (config && config.project && config.project.openspecDir) || 'openspec');
  const osConfigPath = path.join(openspecDir, 'config.yaml');
  const osBpPath = path.join(openspecDir, 'OPENSPEC-RALPH-BP.md');
  const hasOsConfig = fs.existsSync(osConfigPath);
  const hasOsBp = fs.existsSync(osBpPath);
  const hasAfkRules = hasOsConfig && readText(osConfigPath).includes('multi-spec-and-loop');
  const activeChanges = hasConfig ? listChanges(factoryRoot, config) : [];
  checks.push({
    category: 'assets',
    name: 'OpenSpec AFK harness',
    required: false,
    ok: hasOsConfig && hasOsBp && hasAfkRules,
    status: (!hasOsConfig && !hasOsBp) ? 'missing' : ((hasOsConfig && hasOsBp && hasAfkRules) ? 'ok' : 'incomplete'),
    detail: (!hasOsConfig || !hasOsBp)
      ? `missing ${[!hasOsConfig ? 'openspec/config.yaml' : '', !hasOsBp ? 'openspec/OPENSPEC-RALPH-BP.md' : ''].filter(Boolean).join(', ')}`
      : !hasAfkRules
        ? 'openspec/config.yaml exists but lacks multi-spec-and-loop AFK task rules'
        : `configured (${activeChanges.length} active change${activeChanges.length === 1 ? '' : 's'})`,
    why: ASSET_EXPLANATIONS.openspec,
    fix: 'Run `m-spec-and-loop init --force` (or `m-spec-and-loop maintain --fix`) to restore OpenSpec AFK rules.',
  });

  // --- Chrome DevTools MCP in opencode.json ---
  const opencodeJsonPath = path.join(factoryRoot, 'opencode.json');
  let opencodeJson = null;
  let opencodeJsonError = null;
  if (fs.existsSync(opencodeJsonPath)) {
    try {
      opencodeJson = readJson(opencodeJsonPath);
    } catch (err) {
      opencodeJsonError = err.message;
    }
  }
  const hasChromeMcp = Boolean(
    opencodeJson &&
    opencodeJson.mcp &&
    ((opencodeJson.mcp.servers && opencodeJson.mcp.servers['chrome-devtools'] && opencodeJson.mcp.servers['chrome-devtools'].disabled !== true) ||
      opencodeJson.mcp['chrome-devtools'])
  );
  const mcpWanted = !config || !config.chromeDevToolsMcp || config.chromeDevToolsMcp.enabled !== false;
  checks.push({
    category: 'assets',
    name: 'chrome-devtools-mcp in opencode.json',
    required: false,
    ok: opencodeJsonError ? false : (mcpWanted ? hasChromeMcp : true),
    status: opencodeJsonError
      ? 'incomplete'
      : (!mcpWanted ? 'ok' : (hasChromeMcp ? 'ok' : 'missing')),
    detail: opencodeJsonError
      ? opencodeJsonError
      : (!mcpWanted ? 'disabled in config (non-browser surface)' : (hasChromeMcp ? 'configured' : 'missing — run `m-spec-and-loop init` to wire chrome-devtools-mcp')),
    why: ASSET_EXPLANATIONS.opencodeJson,
    fix: 'Run `m-spec-and-loop maintain --fix` or `m-spec-and-loop init` to wire `chrome-devtools-mcp` in `opencode.json`.',
  });

  // --- Bundled Skills ---
  const skillsAudit = auditInstalledSkills(factoryRoot);
  checks.push({
    category: 'assets',
    name: 'Bundled factory skills',
    required: false,
    ok: skillsAudit.healthy,
    status: skillsAudit.present.length === 0 ? 'missing' : (skillsAudit.healthy ? 'ok' : 'incomplete'),
    detail: `${skillsAudit.present.length}/${skillsAudit.totalBundled} installed in ${path.relative(factoryRoot, skillsAudit.destRoot)}`,
    why: ASSET_EXPLANATIONS.skills,
    fix: 'Run `m-spec-and-loop skills install` (or `m-spec-and-loop maintain --fix`).',
  });

  const blockers = checks.filter((c) => c.required && !c.ok);
  const warnings = checks.filter((c) => !c.required && !c.ok);
  const missingAssets = checks.filter((c) => c.category === 'assets' && c.status === 'missing');
  const incompleteAssets = checks.filter((c) => c.category === 'assets' && c.status === 'incomplete');
  const requiredOk = blockers.length === 0;
  const allOk = checks.every((c) => c.ok);

  return {
    ok: requiredOk,
    allOk,
    ready: requiredOk && missingAssets.length === 0,
    mode,
    isExternal,
    factoryRoot,
    targetRoot,
    repoRoot: targetRoot,
    configExists,
    config: configExists ? config : null,
    activeChangesCount: activeChanges.length,
    checks,
    blockers,
    warnings,
    missingAssets,
    incompleteAssets,
  };
}

/**
 * Preflight check invoked before executing pipeline roles (`build`, `verify`, `review`, `run`).
 * Throws actionable errors on hard blockers and returns/prints non-blocking warnings for incomplete assets.
 */
function checkPipelinePreflight(ws, options = {}) {
  const {
    role = 'run',
    requireWorktree = false,
    changeDir = null,
    quiet = false,
    noBoot = false,
  } = options;
  const { factoryRoot, targetRoot, isExternal, config, configExists } = ws;

  // Hard blockers
  if (!configExists && !options.allowUninitialized) {
    throw new Error(
      `No initialized software factory found (missing ${getConfigPath(factoryRoot)}).\n` +
      `Why: \`init\` creates your Feature Map, deterministic guardrails, OpenSpec AFK rules, Chrome DevTools MCP wiring, and curated skills.\n` +
      `Fix: Run \`m-spec-and-loop init\` inside your project (or pass \`--factory <dir>\` if using a custom external factory location).`
    );
  }

  if (isExternal && !fs.existsSync(targetRoot)) {
    throw new Error(
      `External factory target repository does not exist: ${targetRoot}\n` +
      `Fix: Check \`factory.targetRepo\` in ${getConfigPath(factoryRoot)}.`
    );
  }

  if (requireWorktree) {
    if (!isGitRepo(targetRoot)) {
      throw new Error(
        `Cannot run in isolated Git worktree mode: "${targetRoot}" is not a Git repository.\n` +
        `Why: ${ASSET_EXPLANATIONS.gitRepo}\n` +
        `Fix: Initialize Git (\`cd ${targetRoot} && git init -b main && git add . && git commit -m "chore: initial commit"\`) or pass \`--no-worktree\`.`
      );
    }
    if (!hasCommits(targetRoot)) {
      throw new Error(
        `Cannot create Git worktree: "${targetRoot}" has no commits yet.\n` +
        `Why: ${ASSET_EXPLANATIONS.gitCommits}\n` +
        `Fix: Create an initial commit (\`cd ${targetRoot} && git add . && git commit -m "chore: initial commit"\`) or pass \`--no-worktree\`.`
      );
    }
  }

  // Soft advisories (never block unattended execution, but surface asset gaps clearly)
  const warnings = [];
  const verifierCfg = (config && config.roles && config.roles.verifier) || {};
  const surface = (config && config.project && config.project.surface) || 'web';

  if (role === 'build' || role === 'run') {
    if (config && config.roles && config.roles.builder && config.roles.builder.autoCommit !== false) {
      if (isGitRepo(targetRoot) && !hasGitIdentity(targetRoot).ok) {
        warnings.push(
          'Git user.name / user.email is not configured — per-task auto-commits will fail. Run `git config --global user.name "..." && git config --global user.email "..."`.'
        );
      }
    }
    if (changeDir && fs.existsSync(changeDir)) {
      const missingSpecFiles = ['proposal.md', 'design.md'].filter(
        (f) => !fs.existsSync(path.join(changeDir, f)) || !readText(path.join(changeDir, f)).trim()
      );
      if (missingSpecFiles.length > 0) {
        warnings.push(
          `OpenSpec change "${path.basename(changeDir)}" is missing ${missingSpecFiles.join(' & ')} — Builder and Reviewer will have less architectural context.`
        );
      }
    }
  }

  if (role === 'verify' || role === 'run') {
    const fm = inspectFeatureMapCompleteness(factoryRoot, targetRoot);
    if (fm.status === 'missing') {
      warnings.push(
        `Feature Map is missing (.factory/feature-map/README.md) — Runtime Verifier has no user-journey recipes. Run \`m-spec-and-loop init\`.`
      );
    } else if (fm.status === 'incomplete' && fm.isDefaultStub) {
      warnings.push(
        'Feature Map still uses the default "Primary User Flow" template — update `.factory/feature-map/` with your real routes/commands for stronger verification.'
      );
    }
    if (
      !noBoot &&
      (surface === 'web' || surface === 'fullstack') &&
      !String(verifierCfg.startCommand || '').trim() &&
      !options.startCommand
    ) {
      warnings.push(
        'No `roles.verifier.startCommand` configured in `.factory/config.json` — make sure your app is already running at `readyUrl`, or set `startCommand` for automatic ephemeral-port booting.'
      );
    }
  }

  if (!quiet && warnings.length > 0) {
    for (const w of warnings) {
      process.stderr.write(`[m-spec-and-loop] advisory: ${w}\n`);
    }
  }

  return { ok: true, warnings };
}

module.exports = {
  ASSET_EXPLANATIONS,
  probeBinary,
  isPlaceholderTestCommand,
  inspectFeatureMapCompleteness,
  assessFactoryReadiness,
  checkPipelinePreflight,
};
