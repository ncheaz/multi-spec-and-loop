'use strict';

const path = require('node:path');
const pkg = require('../package.json');
const { resolveWorkspace } = require('./config');
const { detectBaseBranch, listWorktrees, resolveWorktreePath, createWorktree, removeWorktree, pruneWorktrees } = require('./git-utils');
const { checkGuardrails, addGuardrailRule } = require('./guardrails');
const { listBundledSkills, installSkills, auditInstalledSkills, syncUpstreamSkills } = require('./skills');
const { runInit } = require('./commands/init');
const { runBuild } = require('./commands/build');
const { runVerify } = require('./commands/verify');
const { runReview } = require('./commands/review');
const { runSingleSpecPipeline, runMultiSpecPipeline } = require('./commands/run');
const { listEvals, initEvalFixture, runEvals } = require('./commands/eval');
const { runMaintain } = require('./commands/maintain');
const { listRoutines, runRoutine } = require('./commands/routine');
const { runDoctor } = require('./commands/doctor');
const { generateEvidencePacket } = require('./commands/report');
const { generateDashboard } = require('./commands/dashboard');
const { generateFeatureMap, listFeatureMap } = require('./commands/feature-map');

const BOOLEAN_FLAGS = new Set([
  'help',
  'version',
  'verbose',
  'quiet',
  'json',
  'yes',
  'hosted',
  'external',
  'auto-map',
  'overwrite',
  'keep-stub',
  'fallback-deterministic',
  'no-ci',
  'no-chrome-mcp',
  'skip-openspec',
  'skip-git',
  'force',
  'worktree',
  'no-worktree',
  'cleanup-worktree',
  'prescan',
  'skip-prescan',
  'no-commit',
  'no-self-heal',
  'no-post-task-gate',
  'status',
  'clear-context',
  'no-boot',
  'fixed-port',
  'run-tests',
  'no-strict-evidence',
  'deterministic-only',
  'skip-commands',
  'all',
  'skip-build',
  'skip-verify',
  'skip-review',
  'open-pr',
  'fix',
  'check',
  'with-agent',
  'dry-run',
  'dry-run-if-no-llm',
  'no-overwrite',
  'open',
]);

function parseFlags(argv) {
  const positionals = [];
  const flags = {};

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (token.startsWith('--')) {
      const eqIdx = token.indexOf('=');
      if (eqIdx !== -1) {
        const key = token.slice(2, eqIdx);
        flags[key] = token.slice(eqIdx + 1);
      } else {
        const key = token.slice(2);
        const next = argv[i + 1];
        if (BOOLEAN_FLAGS.has(key)) {
          flags[key] = true;
        } else if (key === 'pr') {
          if (next !== undefined && /^\d+$/.test(next)) {
            flags[key] = next;
            i += 1;
          } else {
            flags[key] = true;
          }
        } else if (next !== undefined && !next.startsWith('-')) {
          flags[key] = next;
          i += 1;
        } else {
          flags[key] = true;
        }
      }
    } else if (token.startsWith('-') && token.length > 1) {
      const short = token.slice(1);
      if (short === 'h') flags.help = true;
      else if (short === 'v') flags.verbose = true;
      else if (short === 'y') flags.yes = true;
      else if (short === 'V') flags.version = true;
      else flags[short] = true;
    } else {
      positionals.push(token);
    }
  }

  return { positionals, flags };
}

function printMainHelp() {
  process.stdout.write(`
m-spec-and-loop (multi-spec-and-loop v${pkg.version})
Multi-agent OpenSpec + Ralph Loop software factory for OpenCode

USAGE:
  m-spec-and-loop <command> [options]

CORE PIPELINE COMMANDS:
  init                    Guided setup: Feature Map, Architectural Guardrails, Chrome DevTools MCP,
                          OpenSpec AFK rules, lean AGENTS.md, 23 skills, CI/Docker templates & readiness check
  build | code            Role 1: Execute OpenSpec tasks via embedded Mini Ralph loop
  verify                  Role 2: Isolated runtime verification via Chrome DevTools MCP
  review                  Role 3: Deterministic guardrails + risk tier + isolated diff review
  run                     Full automated pipeline: Builder -> Verifier -> Reviewer (+ fix loop)
                          Supports single --change or parallel --changes a,b / --all in Git worktrees

QUALITY & HARNESS COMMANDS:
  feature-map <generate|list|audit>
                          Auto-discover Feature Map from codebase (OpenCode read-only / static scan)
  report                  Generate unified Operator Evidence & Acceptance Packet (.md/.json)
  dashboard               Generate static HTML Factory Status Monitor (.factory/dashboard.html)
  eval [init <name>]      Lauren Tan's mutation-based verifier skill eval harness
  guardrails <check|add>  Deterministic guardrail engine ("Dune") & risk classifier
  maintain                Audit AGENTS.md bloat, Feature Map drift, skills, & repeated findings
  routine <list|run>      Boris Cherny's scheduled maintenance routines
  skills <list|install|audit|sync>
                          Manage bundled verbatim pstack (MIT) + adapted Anthropic/Boris skills
  worktree <list|create|remove|prune>
                          Manage plain Git worktrees for parallel spec execution
  doctor                  Check tools, Git readiness, and missing/incomplete factory assets

GLOBAL OPTIONS:
  --cwd <dir>             Working/target project directory (default: current directory)
  --factory <dir>         Explicit external factory directory (auto-detected if ../<repo>_factory)
  --json                  Emit machine-readable JSON output
  --verbose, -v           Verbose diagnostic output
  --version, -V           Print package version
  --help, -h              Show help (also works per subcommand, e.g. \`m-spec-and-loop run --help\`)

EXAMPLES:
  m-spec-and-loop init                                         # Guided setup (defaults to external ../<repo>_factory)
  m-spec-and-loop init --yes --auto-map                        # External factory + auto-discover Feature Map from codebase
  m-spec-and-loop init --yes --mode hosted                     # Non-interactive hosted factory inside current repo
  m-spec-and-loop feature-map generate                         # Auto-discover routes, commands & verification recipes
  m-spec-and-loop doctor                                       # Verify prerequisites & asset completeness
  m-spec-and-loop run --change add-auth                        # Single-spec 3-role pipeline in a Git worktree
  m-spec-and-loop run --changes feat-a,feat-b --concurrency 2  # Parallel multi-spec factory execution
  m-spec-and-loop build --change add-auth --prescan            # Static pre-scan of tasks.md before looping
  m-spec-and-loop dashboard --open                             # Open static HTML monitor in browser
`.trim() + '\n');
}

function formatReadinessSummary(readiness, { verboseAll = false } = {}) {
  const lines = [];
  if (!readiness) return lines;

  const blockers = readiness.blockers || [];
  const warnings = readiness.warnings || [];
  const passedCount = (readiness.checks || []).filter((c) => c.ok).length;
  const totalCount = (readiness.checks || []).length;

  let headline = 'READY TO GO';
  if (blockers.length > 0) headline = `ACTION REQUIRED (${blockers.length} missing required prerequisite${blockers.length === 1 ? '' : 's'})`;
  else if (warnings.length > 0) headline = `READY WITH ADVISORIES (${warnings.length} incomplete or optional item${warnings.length === 1 ? '' : 's'})`;

  lines.push(`Readiness Check: ${headline} [${passedCount}/${totalCount} checks green]`);

  if (verboseAll) {
    const toolChecks = readiness.checks.filter((c) => c.category === 'tools');
    const assetChecks = readiness.checks.filter((c) => c.category === 'assets');

    lines.push('', 'Environment & Tools:');
    for (const c of toolChecks) {
      const icon = c.ok ? '✓' : (c.required ? '✗' : '!');
      lines.push(`  [${icon}] ${c.name.padEnd(34)} ${c.detail}`);
      if (!c.ok) {
        if (c.why) lines.push(`      Why: ${c.why}`);
        if (c.fix) lines.push(`      Fix: ${c.fix}`);
      }
    }

    lines.push('', 'Factory Assets & Completeness:');
    for (const c of assetChecks) {
      const icon = c.ok ? '✓' : (c.required ? '✗' : '!');
      const tag = !c.ok && c.status ? ` (${c.status})` : '';
      lines.push(`  [${icon}] ${c.name.padEnd(34)} ${c.detail}${tag}`);
      if (!c.ok) {
        if (c.why) lines.push(`      Why: ${c.why}`);
        if (c.fix) lines.push(`      Fix: ${c.fix}`);
      }
    }
  } else {
    for (const c of blockers) {
      lines.push(`  [✗] ${c.name}: ${c.detail}`);
      if (c.why) lines.push(`      Why: ${c.why}`);
      if (c.fix) lines.push(`      Fix: ${c.fix}`);
    }
    for (const c of warnings) {
      // Skip optional tools like jq/gh during init unless core factory asset or chrome
      if (c.category === 'tools' && (c.name === 'jq' || c.name === 'gh (GitHub CLI)')) continue;
      const tag = c.status === 'incomplete' ? 'incomplete' : 'missing';
      lines.push(`  [!] ${c.name} (${tag}): ${c.detail}`);
      if (c.why) lines.push(`      Why: ${c.why}`);
      if (c.fix) lines.push(`      Fix: ${c.fix}`);
    }
  }

  return lines;
}

function formatInitOutput(r) {
  const needsInitialCommit = Boolean(
    r.readiness &&
    r.readiness.checks.some((c) => c.name === 'target git initial commit' && !c.ok)
  );
  const dashboardPath = path.join(r.factoryRoot, '.factory', 'dashboard.html');
  const lines = [
    '',
    `Factory initialized (${r.mode} mode) at ${r.factoryRoot}`,
    r.isExternal ? `- Target repository (untouched): ${r.targetRoot}` : null,
    `- Project: ${r.config.project.name} (${r.config.project.surface})`,
    `- Test command: ${r.config.roles.verifier.testCommand || '(not configured yet)'}`,
    `- Chrome DevTools MCP: ${r.config.chromeDevToolsMcp.enabled ? 'wired in opencode.json' : 'disabled'}`,
    r.featureMapAutoDiscovery
      ? `- Feature Map auto-discovery: ${r.featureMapAutoDiscovery.ok ? `${r.featureMapAutoDiscovery.discoveredFeatures.length} feature(s) via ${r.featureMapAutoDiscovery.source}` : `failed (${r.featureMapAutoDiscovery.error})`}`
      : null,
    `- Bundled skills installed: ${r.skillsInstalled} -> ${path.relative(r.factoryRoot, r.skillsDir)}`,
    `- Files written: ${r.createdFiles.length}`,
    '',
    ...formatReadinessSummary(r.readiness, { verboseAll: false }),
    '',
    'How to Run This Factory Reliably (High-Level AFK Guidelines):',
    '  • Decide upfront in OpenSpec — keep proposal/design/tasks concrete (zero "maybe X or Y", zero [manual] mid-loop).',
    '  • Always run `--prescan` before going AFK — catches bad checkboxes or missing paths before burning tokens.',
    '  • Isolated 3-role pipeline — Builder, Verifier (Chrome DevTools MCP), and Reviewer run in separate fresh sessions',
    '    inside an isolated Git worktree (`factory/<change>`) so your main checkout stays clean.',
    '  • Promote repeat critiques into guardrails — run `m-spec-and-loop guardrails add` instead of bloating AGENTS.md.',
    '  • Review morning evidence — check `.factory/dashboard.html` and `evidence-packet.md` before merging PRs.',
    '',
    'Next Steps — Create & Run Your First OpenSpec Change:',
  ].filter((x) => x !== null);

  let step = 1;
  if (needsInitialCommit) {
    lines.push(
      `  ${step++}. Create an initial commit in your target repo (required for isolated Git worktrees):`,
      `       cd ${r.targetRoot} && git add . && git commit -m "chore: initial commit"`
    );
  }
  const autoMapped = Boolean(r.featureMapAutoDiscovery && r.featureMapAutoDiscovery.ok);
  if (r.isExternal) {
    lines.push(
      autoMapped
        ? `  ${step++}. Enter your external factory & review your auto-discovered Feature Map:`
        : `  ${step++}. Enter your external factory & populate your Feature Map (auto-discover or edit manually):`,
      `       cd ${r.factoryRoot}`,
      autoMapped
        ? '       # Review .factory/feature-map/README.md (re-run `m-spec-and-loop feature-map generate` anytime)'
        : '       m-spec-and-loop feature-map generate   # or edit .factory/feature-map/README.md manually',
      `  ${step++}. Create an OpenSpec change (fill in proposal.md, design.md, specs/, and tasks.md):`,
      '       openspec new change <my-feature>',
      `  ${step++}. Validate your spec is AFK-ready before launching:`,
      '       openspec validate <my-feature> --strict',
      '       m-spec-and-loop build --change <my-feature> --prescan',
      `  ${step++}. Run the full 3-role factory pipeline (works from either ${path.basename(r.factoryRoot)} or ${path.basename(r.targetRoot)}):`,
      '       m-spec-and-loop run --change <my-feature>',
      `  ${step++}. Monitor progress, screenshots, and errors in your browser:`,
      `       m-spec-and-loop dashboard --open   # or open file://${dashboardPath}`
    );
  } else {
    lines.push(
      autoMapped
        ? `  ${step++}. Review your auto-discovered Feature Map:`
        : `  ${step++}. Populate your Feature Map (auto-discover from codebase or edit manually):`,
      autoMapped
        ? '       # Review .factory/feature-map/README.md (re-run `m-spec-and-loop feature-map generate` anytime)'
        : '       m-spec-and-loop feature-map generate   # or edit .factory/feature-map/README.md manually',
      `  ${step++}. Create an OpenSpec change (fill in proposal.md, design.md, specs/, and tasks.md):`,
      '       openspec new change <my-feature>',
      `  ${step++}. Validate your spec is AFK-ready before launching:`,
      '       openspec validate <my-feature> --strict',
      '       m-spec-and-loop build --change <my-feature> --prescan',
      `  ${step++}. Run the full 3-role factory pipeline:`,
      '       m-spec-and-loop run --change <my-feature>',
      `  ${step++}. Monitor progress, screenshots, and errors in your browser:`,
      `       m-spec-and-loop dashboard --open   # or open file://${dashboardPath}`
    );
  }

  return lines.join('\n');
}

function printOutput(data, asJson, humanFormatter) {
  if (asJson) {
    process.stdout.write(JSON.stringify(data, null, 2) + '\n');
  } else {
    process.stdout.write(humanFormatter(data) + '\n');
  }
}

async function main(argv = process.argv.slice(2)) {
  const { positionals, flags } = parseFlags(argv);
  const cmd = positionals[0];

  if (flags.version || cmd === 'version') {
    process.stdout.write(`${pkg.version}\n`);
    return 0;
  }

  if (!cmd || cmd === 'help' || (flags.help && !cmd)) {
    printMainHelp();
    return 0;
  }

  const cwd = flags.cwd ? path.resolve(String(flags.cwd)) : process.cwd();
  const factoryDir = typeof flags.factory === 'string' ? flags.factory : undefined;
  const asJson = Boolean(flags.json);

  switch (cmd) {
    case 'init': {
      if (flags.help) {
        process.stdout.write('Usage: m-spec-and-loop init [--mode external|hosted] [--hosted | --external] [--target <dir>] [--factory-dir <dir>] [--yes] [--auto-map] [--auto-map-model <m>] [--deterministic-only] [--name <name>] [--surface web|fullstack|api|cli|library] [--from-config <file>] [--no-ci] [--no-chrome-mcp] [--skip-openspec] [--skip-git] [--force]\n');
        return 0;
      }
      const res = await runInit(cwd, {
        yes: Boolean(flags.yes),
        mode: typeof flags.mode === 'string' ? flags.mode : undefined,
        hosted: Boolean(flags.hosted),
        external: Boolean(flags.external),
        autoMap: Boolean(flags['auto-map']),
        autoMapModel: typeof flags['auto-map-model'] === 'string' ? flags['auto-map-model'] : (typeof flags.model === 'string' ? flags.model : ''),
        deterministicOnly: Boolean(flags['deterministic-only']),
        target: typeof flags.target === 'string' ? flags.target : undefined,
        factoryDir: typeof flags['factory-dir'] === 'string' ? flags['factory-dir'] : factoryDir,
        name: typeof flags.name === 'string' ? flags.name : undefined,
        surface: typeof flags.surface === 'string' ? flags.surface : undefined,
        fromConfig: typeof flags['from-config'] === 'string' ? flags['from-config'] : undefined,
        noCi: Boolean(flags['no-ci']),
        noChromeMcp: Boolean(flags['no-chrome-mcp']),
        skipOpenspec: Boolean(flags['skip-openspec']),
        skipGit: Boolean(flags['skip-git']),
        force: Boolean(flags.force),
        builderModel: typeof flags['builder-model'] === 'string' ? flags['builder-model'] : '',
        verifierModel: typeof flags['verifier-model'] === 'string' ? flags['verifier-model'] : '',
        reviewerModel: typeof flags['reviewer-model'] === 'string' ? flags['reviewer-model'] : '',
        supervisorModel: typeof flags['supervisor-model'] === 'string' ? flags['supervisor-model'] : '',
        verbose: Boolean(flags.verbose),
        quiet: Boolean(flags.quiet) || asJson,
      });
      printOutput(res, asJson, formatInitOutput);
      return 0;
    }

    case 'build':
    case 'code': {
      if (flags.help) {
        process.stdout.write('Usage: m-spec-and-loop build [--change <name>] [--worktree] [--prescan] [--skip-prescan] [--model <m>] [--max-iterations <n>] [--no-commit] [--no-self-heal] [--status] [--add-context <text>] [--clear-context]\n');
        return 0;
      }
      const res = await runBuild(cwd, {
        factoryDir,
        change: typeof flags.change === 'string' ? flags.change : null,
        worktree: Boolean(flags.worktree),
        prescanOnly: Boolean(flags.prescan),
        skipPrescan: Boolean(flags['skip-prescan']),
        maxIterations: flags['max-iterations'] ? Number(flags['max-iterations']) : undefined,
        stallThreshold: flags['stall-threshold'] !== undefined ? Number(flags['stall-threshold']) : undefined,
        noCommit: flags['no-commit'] ? true : undefined,
        selfHeal: flags['no-self-heal'] ? false : undefined,
        selfHealMaxTries: flags['self-heal-max-tries'] ? Number(flags['self-heal-max-tries']) : undefined,
        postTaskGate: flags['no-post-task-gate'] ? false : undefined,
        postTaskCommand: typeof flags['post-task-command'] === 'string' ? flags['post-task-command'] : undefined,
        model: typeof flags.model === 'string' ? flags.model : '',
        status: Boolean(flags.status),
        addContext: typeof flags['add-context'] === 'string' ? flags['add-context'] : null,
        clearContext: Boolean(flags['clear-context']),
        verbose: Boolean(flags.verbose),
        quiet: Boolean(flags.quiet),
      });
      printOutput(res, asJson, (r) => {
        if (r.output) return r.output;
        if (r.mode === 'prescan') {
          const lines = [`Pre-scan (${r.changeName}): ${r.prescan.ok ? 'PASS' : 'FAIL'} (${r.prescan.taskCount} pending task(s)${r.prescan.completedCount ? `, ${r.prescan.completedCount} completed` : ''})`];
          for (const issue of r.prescan.issues) {
            lines.push(`  [${issue.severity.toUpperCase()}] ${issue.code}: ${issue.message}`);
          }
          if (r.prescan.ok && r.prescan.issues.length === 0) {
            lines.push(`  All checks passed. Ready to run: m-spec-and-loop run --change ${r.changeName}`);
          }
          return lines.join('\n');
        }
        const lines = [
          `Build (${r.changeName}): ${r.completed ? 'COMPLETED' : 'INCOMPLETE'} (reason=${r.exitReason || 'ok'}, iterations=${r.iterations || 0})`,
        ];
        if (!r.completed && r.exitReason === 'prescan_failed' && r.prescan && Array.isArray(r.prescan.issues)) {
          lines.push('- Pre-scan issues (fix tasks.md before looping, or pass --skip-prescan):');
          for (const issue of r.prescan.issues) {
            lines.push(`  [${issue.severity.toUpperCase()}] ${issue.code}: ${issue.message}`);
          }
        } else if (!r.completed && r.exitReason === 'blocked_handoff' && r.ralphDir) {
          lines.push(`- Operator handoff note: ${path.join(r.ralphDir, 'HANDOFF.md')}`);
          lines.push(`- Resume after resolving: m-spec-and-loop build --change ${r.changeName}`);
        } else if (!r.completed && r.exitReason === 'provider_error') {
          lines.push('- All configured OpenCode models hit a provider/quota error. Configure fallback models in `.factory/config.json` (`roles.builder.models`) or pass `--model primary,fallback`.');
        }
        return lines.join('\n');
      });
      return res.completed ? 0 : 1;
    }

    case 'verify': {
      if (flags.help) {
        process.stdout.write('Usage: m-spec-and-loop verify [--change <name>] [--url <url>] [--features a,b] [--model <m>] [--no-boot] [--fixed-port] [--run-tests] [--no-strict-evidence]\n');
        return 0;
      }
      const res = await runVerify(cwd, {
        factoryDir,
        change: typeof flags.change === 'string' ? flags.change : null,
        url: typeof flags.url === 'string' ? flags.url : undefined,
        features: typeof flags.features === 'string' ? flags.features.split(',').map((s) => s.trim()).filter(Boolean) : null,
        model: typeof flags.model === 'string' ? flags.model : '',
        noBoot: Boolean(flags['no-boot']),
        fixedPort: Boolean(flags['fixed-port']),
        runTests: Boolean(flags['run-tests']),
        strictEvidence: flags['no-strict-evidence'] ? false : undefined,
        verbose: Boolean(flags.verbose),
        quiet: Boolean(flags.quiet),
      });
      printOutput(res, asJson, (r) => [
        `Verify (${r.changeName}): ${r.status}`,
        `- Summary: ${r.summary}`,
        `- Evidence dir: ${r.evidenceDir}`,
        `- Verified artifacts: ${r.verifiedEvidenceFiles.length}`,
        r.failures.length > 0 ? `- Failures:\n${r.failures.map((f) => `  - ${f}`).join('\n')}` : '',
      ].filter(Boolean).join('\n'));
      return res.passed ? 0 : 1;
    }

    case 'review': {
      if (flags.help) {
        process.stdout.write('Usage: m-spec-and-loop review [--change <name>] [--base <ref>] [--model <m>] [--deterministic-only] [--skip-commands] [--min-confidence <n>] [--pr [number]]\n');
        return 0;
      }
      const res = await runReview(cwd, {
        factoryDir,
        change: typeof flags.change === 'string' ? flags.change : null,
        base: typeof flags.base === 'string' ? flags.base : undefined,
        model: typeof flags.model === 'string' ? flags.model : '',
        deterministicOnly: Boolean(flags['deterministic-only']),
        skipCommands: Boolean(flags['skip-commands']),
        minConfidence: flags['min-confidence'] ? Number(flags['min-confidence']) : undefined,
        pr: flags.pr,
        verbose: Boolean(flags.verbose),
        quiet: Boolean(flags.quiet),
      });
      printOutput(res, asJson, (r) => [
        `Review (${r.changeName}): ${r.status} | Risk: ${r.risk.tier.toUpperCase()} | Merge: ${r.mergeAction}`,
        `- Deterministic guardrails: ${r.guardrails.ok ? 'PASS' : `FAIL (${r.guardrails.blockingCount} blocking)`}`,
        `- High-signal findings: ${r.findings.length} (dropped <${r.minConfidence}%: ${r.droppedCount})`,
        `- Report: ${path.join(r.evidenceDir, 'review-report.md')}`,
      ].join('\n'));
      return res.passed ? 0 : 1;
    }

    case 'run': {
      if (flags.help) {
        process.stdout.write('Usage: m-spec-and-loop run [--change <name> | --changes a,b | --all] [--concurrency <n>] [--max-fix-cycles <n>] [--max-iterations <n>] [--base <ref>] [--builder-model <m>] [--verifier-model <m>] [--reviewer-model <m>] [--url <url>] [--fixed-port] [--no-worktree] [--cleanup-worktree] [--no-self-heal] [--no-strict-evidence] [--skip-build] [--skip-verify] [--skip-review] [--deterministic-only] [--no-boot] [--open-pr]\n');
        return 0;
      }
      const isMulti = Boolean(flags.changes || flags.all);
      if (isMulti) {
        const changes = typeof flags.changes === 'string'
          ? flags.changes.split(',').map((s) => s.trim()).filter(Boolean)
          : [];
        const res = await runMultiSpecPipeline(cwd, {
          factoryDir,
          changes,
          base: typeof flags.base === 'string' ? flags.base : undefined,
          concurrency: flags.concurrency ? Number(flags.concurrency) : undefined,
          maxIterations: flags['max-iterations'] ? Number(flags['max-iterations']) : undefined,
          maxFixCycles: flags['max-fix-cycles'] !== undefined ? Number(flags['max-fix-cycles']) : undefined,
          builderModel: typeof flags['builder-model'] === 'string' ? flags['builder-model'] : undefined,
          verifierModel: typeof flags['verifier-model'] === 'string' ? flags['verifier-model'] : undefined,
          reviewerModel: typeof flags['reviewer-model'] === 'string' ? flags['reviewer-model'] : undefined,
          url: typeof flags.url === 'string' ? flags.url : undefined,
          fixedPort: Boolean(flags['fixed-port']),
          cleanupWorktree: Boolean(flags['cleanup-worktree']),
          selfHeal: flags['no-self-heal'] ? false : undefined,
          strictEvidence: flags['no-strict-evidence'] ? false : undefined,
          noCommit: Boolean(flags['no-commit']),
          skipBuild: Boolean(flags['skip-build']),
          skipVerify: Boolean(flags['skip-verify']),
          skipReview: Boolean(flags['skip-review']),
          deterministicOnly: Boolean(flags['deterministic-only']),
          noBoot: Boolean(flags['no-boot']),
          openPr: Boolean(flags['open-pr']),
          verbose: Boolean(flags.verbose),
          quiet: Boolean(flags.quiet),
        });
        printOutput(res, asJson, (r) => {
          if (r.results) {
            return [
              `Multi-Spec Run (${r.runId}): ${r.succeeded ? 'ALL PASSED' : 'FAILED'}`,
              ...r.results.map((item) => `  - ${item.changeName}: ${item.succeeded ? 'PASS' : 'FAIL'} (${(item.durationMs / 1000).toFixed(1)}s)`),
            ].join('\n');
          }
          return `Pipeline (${r.changeName}): ${r.succeeded ? 'PASSED' : 'FAILED'}`;
        });
        return res.succeeded ? 0 : 1;
      }

      const res = await runSingleSpecPipeline(cwd, {
        factoryDir,
        change: typeof flags.change === 'string' ? flags.change : null,
        base: typeof flags.base === 'string' ? flags.base : undefined,
        noWorktree: Boolean(flags['no-worktree']),
        cleanupWorktree: Boolean(flags['cleanup-worktree']),
        maxIterations: flags['max-iterations'] ? Number(flags['max-iterations']) : undefined,
        maxFixCycles: flags['max-fix-cycles'] !== undefined ? Number(flags['max-fix-cycles']) : undefined,
        noCommit: Boolean(flags['no-commit']),
        selfHeal: flags['no-self-heal'] ? false : undefined,
        strictEvidence: flags['no-strict-evidence'] ? false : undefined,
        skipBuild: Boolean(flags['skip-build']),
        skipVerify: Boolean(flags['skip-verify']),
        skipReview: Boolean(flags['skip-review']),
        deterministicOnly: Boolean(flags['deterministic-only']),
        builderModel: typeof flags['builder-model'] === 'string' ? flags['builder-model'] : undefined,
        verifierModel: typeof flags['verifier-model'] === 'string' ? flags['verifier-model'] : undefined,
        reviewerModel: typeof flags['reviewer-model'] === 'string' ? flags['reviewer-model'] : undefined,
        url: typeof flags.url === 'string' ? flags.url : undefined,
        fixedPort: Boolean(flags['fixed-port']),
        noBoot: Boolean(flags['no-boot']),
        openPr: Boolean(flags['open-pr']),
        verbose: Boolean(flags.verbose),
        quiet: Boolean(flags.quiet),
      });
      printOutput(res, asJson, (r) => [
        `Pipeline (${r.changeName}): ${r.succeeded ? 'PASSED' : 'FAILED'} (${r.cycles.length} cycle(s))`,
        `- Worktree: ${r.worktree ? `${r.worktree.path} (${r.worktree.branch})` : 'in-place'}`,
        `- Verify: ${r.verify ? r.verify.status : 'N/A'}`,
        `- Review: ${r.review ? `${r.review.status} (${r.review.mergeAction})` : 'N/A'}`,
        r.failureReason ? `- Failure: ${r.failureReason}` : null,
        r.remediation ? `- Next action: ${r.remediation}` : null,
        r.evidencePacketPath ? `- Evidence packet: ${r.evidencePacketPath}` : null,
        r.prUrl ? `- Pull Request: ${r.prUrl}` : null,
        r.factoryRoot ? `- Dashboard: file://${path.join(r.factoryRoot, '.factory', 'dashboard.html')}` : null,
      ].filter(Boolean).join('\n'));
      return res.succeeded ? 0 : 1;
    }

    case 'eval': {
      if (flags.help) {
        process.stdout.write('Usage: m-spec-and-loop eval [list | init <name> [--features a,b] [--description "..."] [--mutate-command "..."] | <name>] [--url <url>] [--no-boot] [--model <m>]\n');
        return 0;
      }
      const sub = positionals[1];
      if (sub === 'init') {
        const name = positionals[2];
        if (!name) {
          process.stderr.write('Usage: m-spec-and-loop eval init <name> [--features a,b] [--description "..."]\n');
          return 1;
        }
        const res = initEvalFixture(cwd, name, {
          factoryDir,
          description: typeof flags.description === 'string' ? flags.description : undefined,
          features: typeof flags.features === 'string' ? flags.features.split(',').map((s) => s.trim()).filter(Boolean) : [],
          mutateCommand: typeof flags['mutate-command'] === 'string' ? flags['mutate-command'] : '',
          expectedFailureSubstring: typeof flags['expect-failure'] === 'string' ? flags['expect-failure'] : '',
        });
        printOutput(res, asJson, (r) => `Scaffolded skill eval "${r.slug}" at ${r.evalDir}\nNext: write a bug diff into ${r.patchPath} and run \`m-spec-and-loop eval\`.`);
        return 0;
      }
      if (sub === 'list') {
        const list = listEvals(cwd, { factoryDir });
        printOutput(list, asJson, (items) => items.length === 0 ? 'No eval fixtures found.' : items.map((e) => `- ${e.name}: ${e.spec.description || ''}`).join('\n'));
        return 0;
      }
      const res = await runEvals(cwd, {
        factoryDir,
        name: sub && !sub.startsWith('-') ? sub : (typeof flags.name === 'string' ? flags.name : undefined),
        url: typeof flags.url === 'string' ? flags.url : undefined,
        noBoot: Boolean(flags['no-boot']),
        model: typeof flags.model === 'string' ? flags.model : '',
        strictEvidence: flags['no-strict-evidence'] ? false : undefined,
        verbose: Boolean(flags.verbose),
        quiet: Boolean(flags.quiet),
      });
      printOutput(res, asJson, (r) => {
        if (r.total === 0) return r.message;
        return [
          `Skill Evals: ${r.passedCount}/${r.total} passed`,
          ...r.results.map((item) => `  - ${item.name}: ${item.passed ? 'PASS' : 'FAIL'} — ${item.reason}`),
        ].join('\n');
      });
      return res.ok ? 0 : 1;
    }

    case 'guardrails': {
      if (flags.help) {
        process.stdout.write('Usage: m-spec-and-loop guardrails <check [--base <ref>] [--skip-commands] | add --kind pattern|boundary|command --id <id> ...>\n');
        return 0;
      }
      const sub = positionals[1] || 'check';
      const ws = resolveWorkspace(cwd, { factoryDir });
      if (sub === 'add') {
        const kind = typeof flags.kind === 'string' ? flags.kind : 'pattern';
        const id = typeof flags.id === 'string' ? flags.id : `rule-${Date.now()}`;
        const res = addGuardrailRule(ws.factoryRoot, {
          kind,
          id,
          description: typeof flags.description === 'string' ? flags.description : id,
          regex: typeof flags.regex === 'string' ? flags.regex : undefined,
          from: typeof flags.from === 'string' ? flags.from : undefined,
          forbidImport: typeof flags['forbid-import'] === 'string' ? flags['forbid-import'] : undefined,
          command: typeof flags.command === 'string' ? flags.command : undefined,
          severity: typeof flags.severity === 'string' ? flags.severity : 'high',
          remediation: typeof flags.remediation === 'string' ? flags.remediation : '',
        });
        printOutput(res, asJson, (r) => `Added ${kind} guardrail "${id}" to ${r.savedPath}`);
        return 0;
      }
      const res = checkGuardrails(ws.targetRoot, {
        factoryRoot: ws.factoryRoot,
        baseRef: typeof flags.base === 'string' ? flags.base : null,
        runCommands: !flags['skip-commands'],
      });
      printOutput(res, asJson, (r) => {
        const lines = [
          `Guardrails: ${r.ok ? 'PASS' : 'FAIL'} | Risk: ${r.risk.tier.toUpperCase()} | Changed files: ${r.changedFiles.length}`,
        ];
        for (const v of r.violations) {
          lines.push(`  [${v.severity.toUpperCase()}] ${v.id} (${v.file}:${v.line}): ${v.message}`);
        }
        return lines.join('\n');
      });
      return res.ok ? 0 : 1;
    }

    case 'maintain': {
      if (flags.help) {
        process.stdout.write('Usage: m-spec-and-loop maintain [--check] [--fix] [--with-agent] [--model <m>]\n');
        return 0;
      }
      const res = await runMaintain(cwd, {
        factoryDir,
        fix: Boolean(flags.fix),
        withAgent: Boolean(flags['with-agent']),
        model: typeof flags.model === 'string' ? flags.model : '',
        verbose: Boolean(flags.verbose),
        quiet: Boolean(flags.quiet),
      });
      printOutput(res, asJson, (r) => {
        const lines = [
          `Harness Maintenance Audit (${r.mode} -> ${r.factoryRoot}): ${r.ok ? 'HEALTHY' : 'ISSUES FOUND'}`,
          `- AGENTS.md: ${r.agentsLineCount}/${r.agentsMaxLines} lines`,
          `- Feature Map: ${r.featureMap.featureCount} feature(s)`,
          `- Bundled skills: ${r.skillsAudit.present.length}/${r.skillsAudit.totalBundled}`,
          `- Chrome DevTools MCP: ${r.chromeMcpWired ? 'wired' : 'not wired'}`,
        ];
        if (r.actionsTaken.length > 0) {
          lines.push('- Actions taken:');
          for (const a of r.actionsTaken) lines.push(`  - ${a}`);
        }
        if (r.findings.length > 0) {
          lines.push('- Findings:');
          for (const f of r.findings) lines.push(`  [${f.severity.toUpperCase()}] ${f.code}: ${f.message}`);
          lines.push('- Tip: Run `m-spec-and-loop maintain --fix` to auto-repair skills, Chrome MCP, OPENSPEC-RALPH-BP.md, and stale worktrees.');
        }
        return lines.join('\n');
      });
      return res.ok ? 0 : 1;
    }

    case 'routine': {
      if (flags.help) {
        process.stdout.write('Usage: m-spec-and-loop routine <list | run <name> [--dry-run] [--dry-run-if-no-llm] [--attempts <n>] [--model <m>]>\n');
        return 0;
      }
      const sub = positionals[1] || 'list';
      if (sub === 'list') {
        const items = listRoutines();
        printOutput(items, asJson, (list) => list.map((r) => `- ${r.name}${r.needsAgent ? ' (OpenCode)' : ' (deterministic)'}: ${r.description}`).join('\n'));
        return 0;
      }
      if (sub === 'run') {
        const name = positionals[2];
        if (!name) {
          process.stderr.write('Usage: m-spec-and-loop routine run <name> [--dry-run] [--dry-run-if-no-llm]\n');
          return 1;
        }
        const res = await runRoutine(cwd, name, {
          factoryDir,
          dryRun: Boolean(flags['dry-run']),
          dryRunIfNoLlm: Boolean(flags['dry-run-if-no-llm']),
          attempts: flags.attempts ? Number(flags.attempts) : undefined,
          model: typeof flags.model === 'string' ? flags.model : '',
          verbose: Boolean(flags.verbose),
          quiet: Boolean(flags.quiet),
        });
        printOutput(res, asJson, (r) => `Routine "${r.routine}": ${r.ok ? 'PASS' : 'FAIL'}${r.dryRun ? ' (dry-run)' : ''}`);
        return res.ok ? 0 : 1;
      }
      process.stderr.write(`Unknown routine subcommand "${sub}". Use: list | run <name>\n`);
      return 1;
    }

    case 'skills': {
      if (flags.help) {
        process.stdout.write('Usage: m-spec-and-loop skills <list [--role <r>] | install [--no-overwrite] | audit | sync [--dry-run]>\n');
        return 0;
      }
      const sub = positionals[1] || 'list';
      const ws = resolveWorkspace(cwd, { factoryDir });
      if (sub === 'list') {
        const items = listBundledSkills({ role: typeof flags.role === 'string' ? flags.role : null });
        printOutput(items, asJson, (list) => list.map((s) => `- ${s.name.padEnd(42)} [${s.role}] (${s.source} / ${s.mode}, ${s.license})`).join('\n'));
        return 0;
      }
      if (sub === 'install') {
        const res = installSkills(ws.factoryRoot, {
          targetDir: typeof flags.target === 'string' ? flags.target : null,
          overwrite: !flags['no-overwrite'],
        });
        printOutput(res, asJson, (r) => `Installed ${r.installed.length} skill(s) into ${r.destRoot} (skipped: ${r.skipped.length}).`);
        return 0;
      }
      if (sub === 'audit') {
        const res = auditInstalledSkills(ws.factoryRoot, { targetDir: typeof flags.target === 'string' ? flags.target : null });
        printOutput(res, asJson, (r) => `Skills Audit: ${r.present.length}/${r.totalBundled} present in ${r.destRoot}${r.missing.length ? `\nMissing: ${r.missing.join(', ')}` : ''}`);
        return res.healthy ? 0 : 1;
      }
      if (sub === 'sync') {
        const res = syncUpstreamSkills({
          projectRoot: ws.factoryRoot,
          targetDir: typeof flags.target === 'string' ? flags.target : null,
          dryRun: Boolean(flags['dry-run']),
        });
        printOutput(res, asJson, (r) => `Synced ${r.updated.length} upstream pstack skill(s) into ${r.destRoot}${r.dryRun ? ' (dry-run)' : ''}.`);
        return 0;
      }
      process.stderr.write(`Unknown skills subcommand "${sub}". Use: list | install | audit | sync\n`);
      return 1;
    }

    case 'worktree': {
      if (flags.help) {
        process.stdout.write('Usage: m-spec-and-loop worktree <list | create <change> [--base <ref>] | remove <change> [--force] | prune>\n');
        return 0;
      }
      const sub = positionals[1] || 'list';
      const ws = resolveWorkspace(cwd, { factoryDir });
      const { targetRoot, factoryRoot, config } = ws;
      if (sub === 'list') {
        const list = listWorktrees(targetRoot);
        printOutput(list, asJson, (items) => items.map((w) => `- ${w.path} [${w.branch || (w.detached ? 'detached' : 'bare')}]`).join('\n'));
        return 0;
      }
      if (sub === 'create') {
        const changeName = positionals[2];
        if (!changeName) {
          process.stderr.write('Usage: m-spec-and-loop worktree create <change-name> [--base <ref>]\n');
          return 1;
        }
        const baseRef = typeof flags.base === 'string' ? flags.base : detectBaseBranch(targetRoot, config.project.baseBranch);
        const branchName = `${config.vcs.branchPrefix || 'factory/'}${changeName}`;
        const wtPath = resolveWorktreePath(targetRoot, config, changeName, factoryRoot);
        const res = createWorktree({ repoRoot: targetRoot, worktreePath: wtPath, branchName, baseRef, config });
        printOutput(res, asJson, (r) => `${r.reused ? 'Reused' : 'Created'} worktree at ${r.path} (branch: ${r.branch})`);
        return 0;
      }
      if (sub === 'remove') {
        const changeName = positionals[2];
        if (!changeName) {
          process.stderr.write('Usage: m-spec-and-loop worktree remove <change-name> [--force]\n');
          return 1;
        }
        const wtPath = resolveWorktreePath(targetRoot, config, changeName, factoryRoot);
        const res = removeWorktree({ repoRoot: targetRoot, worktreePath: wtPath, force: Boolean(flags.force) });
        printOutput(res, asJson, (r) => r.ok ? `Removed worktree ${wtPath}` : `Failed to remove ${wtPath}: ${r.stderr}`);
        return res.ok ? 0 : 1;
      }
      if (sub === 'prune') {
        const res = pruneWorktrees(targetRoot);
        printOutput(res, asJson, () => 'Pruned stale Git worktrees.');
        return res.ok ? 0 : 1;
      }
      process.stderr.write(`Unknown worktree subcommand "${sub}". Use: list | create | remove | prune\n`);
      return 1;
    }

    case 'feature-map':
    case 'features': {
      if (flags.help) {
        process.stdout.write('Usage: m-spec-and-loop feature-map <generate|list|audit> [--model <m>] [--max-features <n>] [--overwrite] [--deterministic-only] [--fallback-deterministic] [--keep-stub]\n');
        return 0;
      }
      const sub = positionals[1] || 'generate';
      if (sub === 'list' || sub === 'audit') {
        const res = listFeatureMap(cwd, { factoryDir });
        printOutput(res, asJson, (r) => {
          const lines = [
            `Feature Map (${r.mode} -> ${r.featureMapDir}): ${r.features.length} feature(s) | Audit: ${r.audit.ok ? 'HEALTHY' : 'ISSUES FOUND'}`,
            ...r.features.map((f) => `  - ${f.name} (${f.entryPoint}) -> ${f.owningPaths.join(', ') || '(none)'}`),
          ];
          if (r.audit.findings.length > 0) {
            lines.push('- Audit findings:');
            for (const f of r.audit.findings) lines.push(`  [${f.severity.toUpperCase()}] ${f.code}: ${f.message}`);
          }
          return lines.join('\n');
        });
        return sub === 'audit' ? (res.audit.ok ? 0 : 1) : 0;
      }
      if (sub === 'generate' || sub === 'discover' || sub === 'auto') {
        const res = await generateFeatureMap(cwd, {
          factoryDir,
          model: typeof flags.model === 'string' ? flags.model : '',
          maxFeatures: flags['max-features'] ? Number(flags['max-features']) : undefined,
          overwrite: Boolean(flags.overwrite || flags.force),
          deterministicOnly: Boolean(flags['deterministic-only']),
          fallbackDeterministic: Boolean(flags['fallback-deterministic']),
          keepStub: Boolean(flags['keep-stub']),
          verbose: Boolean(flags.verbose),
          quiet: Boolean(flags.quiet) || asJson,
        });
        printOutput(res, asJson, (r) => [
          `Feature Map generated (${r.source}${r.modelUsed ? ` via ${r.modelUsed}` : ''}) at ${r.featureMapDir}`,
          `- Summary: ${r.summary}`,
          `- Features indexed: ${r.totalIndexedFeatures}${r.removedStub ? ' (replaced default stub)' : ''}`,
          ...r.discoveredFeatures.map((f) => `  • ${f.name} (${f.entryPoint}) -> ${f.owningPaths.join(', ')}`),
          `- Audit: ${r.audit.ok ? 'HEALTHY' : `ISSUES (${r.audit.findings.length})`}`,
        ].join('\n'));
        return res.ok ? 0 : 1;
      }
      process.stderr.write(`Unknown feature-map subcommand "${sub}". Use: generate | list | audit\n`);
      return 1;
    }

    case 'report': {
      if (flags.help) {
        process.stdout.write('Usage: m-spec-and-loop report [--change <name>]\n');
        return 0;
      }
      const res = generateEvidencePacket(cwd, {
        factoryDir,
        change: typeof flags.change === 'string' ? flags.change : null,
      });
      printOutput(res, asJson, (r) => [
        `Evidence Packet (${r.changeName}): ${r.mdPath}`,
        `- Tasks: ${r.tasks.completed.length}/${r.tasks.total} done (${r.tasks.operatorItems.length} post-loop operator items)`,
        `- Verify: ${r.verify ? r.verify.status : 'NOT_RUN'}`,
        `- Review: ${r.review ? `${r.review.status} (${r.review.mergeAction})` : 'NOT_RUN'}`,
      ].join('\n'));
      return 0;
    }

    case 'dashboard': {
      if (flags.help) {
        process.stdout.write('Usage: m-spec-and-loop dashboard [--out <path>] [--open]\n');
        return 0;
      }
      const res = generateDashboard(cwd, {
        factoryDir,
        out: typeof flags.out === 'string' ? flags.out : undefined,
        open: Boolean(flags.open),
      });
      printOutput(res, asJson, (r) => [
        `Factory Dashboard (${r.data.mode}) generated: ${r.htmlPath}`,
        `Open in browser: ${r.url}`,
        `- Specs: ${r.data.summary.totalSpecs} total (${r.data.summary.activeCount} active, ${r.data.summary.completedCount} completed, ${r.data.summary.errorCount} errors)`,
        `- Harness: ${r.data.harness.ok ? 'HEALTHY' : 'NEEDS ATTENTION'}`,
      ].join('\n'));
      return 0;
    }

    case 'doctor': {
      if (flags.help) {
        process.stdout.write('Usage: m-spec-and-loop doctor [--cwd <dir>] [--factory <dir>] [--json]\n');
        return 0;
      }
      const res = runDoctor(cwd, { factoryDir });
      printOutput(res, asJson, (r) => {
        const header = `Factory Doctor (${r.mode} | factory=${r.factoryRoot} | target=${r.targetRoot})`;
        return [header, '', ...formatReadinessSummary(r, { verboseAll: true })].join('\n');
      });
      return res.ok ? 0 : 1;
    }

    default:
      process.stderr.write(`Unknown command "${cmd}". Run \`m-spec-and-loop --help\` to see available commands.\n`);
      return 1;
  }
}

module.exports = {
  main,
  parseFlags,
};
