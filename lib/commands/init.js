'use strict';

const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline/promises');
const { execFileSync } = require('node:child_process');
const {
  PACKAGE_ROOT,
  defaultConfig,
  defaultGuardrails,
  saveConfig,
  saveGuardrails,
  getDefaultExternalFactoryDir,
  isSameDirectory,
} = require('../config');
const {
  ensureDir,
  readJson,
  writeJson,
  writeText,
  slugify,
} = require('../fs-utils');
const { isGitRepo, detectBaseBranch, hasCommits, runGit } = require('../git-utils');
const { normalizeUrl } = require('../net-utils');
const { installSkills } = require('../skills');
const {
  ASSET_EXPLANATIONS,
  isPlaceholderTestCommand,
  assessFactoryReadiness,
} = require('../readiness');
const { scanTargetRepository, generateFeatureMap } = require('./feature-map');
const templates = require('../templates/factory-templates');

const VALID_SURFACES = new Set(['web', 'fullstack', 'api', 'cli', 'library']);

function detectPackageManager(projectRoot, pkg) {
  if (pkg && typeof pkg.packageManager === 'string') {
    if (pkg.packageManager.startsWith('pnpm')) return 'pnpm';
    if (pkg.packageManager.startsWith('yarn')) return 'yarn';
    if (pkg.packageManager.startsWith('bun')) return 'bun';
  }
  if (fs.existsSync(path.join(projectRoot, 'pnpm-lock.yaml'))) return 'pnpm';
  if (fs.existsSync(path.join(projectRoot, 'yarn.lock'))) return 'yarn';
  if (fs.existsSync(path.join(projectRoot, 'bun.lock')) || fs.existsSync(path.join(projectRoot, 'bun.lockb'))) return 'bun';
  return 'npm';
}

function formatRunScript(pm, scriptName) {
  if (scriptName === 'test' && pm === 'npm') return 'npm test';
  if (scriptName === 'start' && pm === 'npm') return 'npm start';
  if (pm === 'yarn') return `yarn ${scriptName}`;
  if (pm === 'pnpm') return scriptName === 'test' ? 'pnpm test' : `pnpm run ${scriptName}`;
  if (pm === 'bun') return `bun run ${scriptName}`;
  return `npm run ${scriptName}`;
}

function detectOwningPaths(projectRoot) {
  const candidates = ['src', 'app', 'lib', 'pages', 'packages', 'cmd', 'internal'];
  const found = candidates
    .filter((dir) => fs.existsSync(path.join(projectRoot, dir)) && fs.statSync(path.join(projectRoot, dir)).isDirectory())
    .map((dir) => `${dir}/`);
  return found.length > 0 ? [found[0]] : ['src/'];
}

function detectProjectDefaults(projectRoot) {
  const pkgPath = path.join(projectRoot, 'package.json');
  const hasPkg = fs.existsSync(pkgPath);
  const pkg = hasPkg ? readJson(pkgPath, {}, { ignoreParseError: true }) || {} : {};
  const scripts = (pkg && pkg.scripts) || {};
  const allDeps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };

  const hasPyproject = fs.existsSync(path.join(projectRoot, 'pyproject.toml')) || fs.existsSync(path.join(projectRoot, 'requirements.txt'));
  const hasGoMod = fs.existsSync(path.join(projectRoot, 'go.mod'));
  const hasCargo = fs.existsSync(path.join(projectRoot, 'Cargo.toml'));

  let stack = 'generic';
  let packageManager = null;
  let surface = 'web';
  let startCommand = '';
  let testCommand = '';
  let lintCommand = '';
  let typecheckCommand = '';
  let defaultPort = 3000;
  let placeholderTestDetected = false;

  if (hasPkg) {
    stack = 'node';
    packageManager = detectPackageManager(projectRoot, pkg);

    const hasFrontend = Boolean(
      allDeps.next || allDeps.react || allDeps.vue || allDeps.svelte || allDeps['@sveltejs/kit'] ||
      allDeps.vite || allDeps.astro || allDeps['@angular/core'] || allDeps.nuxt
    );
    const hasBackend = Boolean(
      allDeps.express || allDeps.fastify || allDeps.koa || allDeps.hono || allDeps.next || allDeps.nuxt || allDeps['@nestjs/core']
    );

    if (hasFrontend) {
      surface = hasBackend ? 'fullstack' : 'web';
    } else if (pkg.bin) {
      surface = 'cli';
    } else if (hasBackend) {
      surface = 'api';
    } else if (pkg.main || pkg.exports) {
      surface = 'library';
    }

    if (allDeps.vite || allDeps['@sveltejs/kit']) defaultPort = 5173;
    else if (allDeps.astro) defaultPort = 4321;
    else if (allDeps['@angular/core']) defaultPort = 4200;
    else defaultPort = 3000;

    startCommand = scripts.dev
      ? formatRunScript(packageManager, 'dev')
      : scripts.start
        ? formatRunScript(packageManager, 'start')
        : '';

    if (scripts.test) {
      if (isPlaceholderTestCommand(scripts.test)) {
        placeholderTestDetected = true;
        testCommand = '';
      } else {
        testCommand = formatRunScript(packageManager, 'test');
      }
    }

    lintCommand = scripts.lint ? formatRunScript(packageManager, 'lint') : '';
    typecheckCommand = scripts.typecheck
      ? formatRunScript(packageManager, 'typecheck')
      : scripts['type-check']
        ? formatRunScript(packageManager, 'type-check')
        : '';
  } else if (hasPyproject) {
    stack = 'python';
    const hasManagePy = fs.existsSync(path.join(projectRoot, 'manage.py'));
    surface = hasManagePy ? 'fullstack' : 'api';
    defaultPort = 8000;
    startCommand = hasManagePy ? 'python manage.py runserver 127.0.0.1:$PORT' : '';
    testCommand = 'pytest';
  } else if (hasGoMod) {
    stack = 'go';
    surface = 'api';
    defaultPort = 8080;
    testCommand = 'go test ./...';
    lintCommand = 'go vet ./...';
  } else if (hasCargo) {
    stack = 'rust';
    surface = 'cli';
    testCommand = 'cargo test';
  }

  const inGit = isGitRepo(projectRoot);
  const gitHasCommits = inGit ? hasCommits(projectRoot) : false;
  const nativeDocs = ['AGENTS.md', 'CLAUDE.md'].filter((f) => fs.existsSync(path.join(projectRoot, f)));
  const repoScan = scanTargetRepository(projectRoot, { maxFiles: 60 });

  return {
    projectName: (pkg && pkg.name) || path.basename(projectRoot),
    stack,
    packageManager,
    surface,
    baseBranch: inGit ? detectBaseBranch(projectRoot, 'main') : 'main',
    inGit,
    gitHasCommits,
    nativeDocs,
    hasSourceCode: repoScan.codeFiles.length > 0,
    detectedRoutesCount: repoScan.routes.length,
    owningPaths: detectOwningPaths(projectRoot),
    startCommand,
    readyUrl: surface === 'web' || surface === 'fullstack' || surface === 'api' ? `http://localhost:${defaultPort}` : '',
    testCommand,
    placeholderTestDetected,
    lintCommand,
    typecheckCommand,
  };
}

function normalizeSurface(raw, fallback = 'web') {
  const val = String(raw || '').trim().toLowerCase();
  return VALID_SURFACES.has(val) ? val : fallback;
}

async function promptLine(rl, question, defaultValue = '') {
  const suffix = defaultValue ? ` [${defaultValue}]` : '';
  const answer = await rl.question(`${question}${suffix}: `);
  const trimmed = answer.trim();
  return trimmed || defaultValue;
}

async function promptYesNo(rl, question, defaultYes = true) {
  const hint = defaultYes ? 'Y/n' : 'y/N';
  const answer = (await rl.question(`${question} (${hint}): `)).trim().toLowerCase();
  if (!answer) return defaultYes;
  return answer === 'y' || answer === 'yes';
}

async function interrogateUser(targetRoot, detected, preset = {}) {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  try {
    process.stdout.write('\n=== multi-spec-and-loop: Guided Software Factory Setup ===\n');
    process.stdout.write('This sets up a 3-role unattended (AFK) factory: Builder -> Runtime Verifier -> Isolated Reviewer.\n');
    process.stdout.write('Press Enter on any prompt to accept the auto-detected default.\n\n');

    process.stdout.write('Auto-detected project profile:\n');
    process.stdout.write(`  Target repo : ${targetRoot}\n`);
    process.stdout.write(`  Stack       : ${detected.stack}${detected.packageManager ? ` (${detected.packageManager})` : ''} | surface=${detected.surface}\n`);
    process.stdout.write(`  Git         : ${detected.inGit ? (detected.gitHasCommits ? `repo on "${detected.baseBranch}"` : 'repo with NO commits yet (initial commit needed for worktrees)') : 'not a git repo yet'}\n`);
    if (detected.nativeDocs.length > 0) {
      process.stdout.write(`  Native docs : ${detected.nativeDocs.join(', ')} (preserved & respected in external mode)\n`);
    }
    if (detected.placeholderTestDetected) {
      process.stdout.write('  Note        : package.json "test" is the default npm placeholder — set a real test command below if you have one.\n');
    }
    process.stdout.write('\n');

    const defaultExtDir = preset.factoryDir
      ? path.resolve(targetRoot, preset.factoryDir)
      : getDefaultExternalFactoryDir(targetRoot);
    const defaultExtRel = path.relative(targetRoot, defaultExtDir) || defaultExtDir;

    process.stdout.write('Step 1/5 — Factory Placement\n');
    process.stdout.write('  Why: External mode keeps your target repo and PR diffs 100% pure product code\n');
    process.stdout.write(`       by storing specs, skills, worktrees, and evidence in "${defaultExtRel}".\n`);
    process.stdout.write(`  external — Keep "${path.basename(targetRoot)}" untouched; create sibling "${defaultExtRel}" (recommended)\n`);
    process.stdout.write(`  hosted   — Store all factory assets inside "${path.basename(targetRoot)}"\n`);
    const rawMode = await promptLine(
      rl,
      '0. Factory mode (external | hosted)',
      preset.mode || 'external'
    );
    const factoryMode = rawMode.trim().toLowerCase() === 'hosted' ? 'hosted' : 'external';
    const factoryDir = factoryMode === 'external'
      ? await promptLine(rl, '   External factory directory', defaultExtRel)
      : '.';

    process.stdout.write('\nStep 2/5 — Project & Verification Harness\n');
    process.stdout.write(`  Why: ${ASSET_EXPLANATIONS.config}\n`);
    const projectName = await promptLine(rl, '1. Project name', detected.projectName);
    const rawSurface = await promptLine(
      rl,
      '2. Primary surface (web | fullstack | api | cli | library)',
      detected.surface
    );
    const surface = normalizeSurface(rawSurface, detected.surface);
    if (surface !== rawSurface.trim().toLowerCase()) {
      process.stdout.write(`   (Unrecognized surface "${rawSurface}"; defaulting to "${surface}")\n`);
    }
    const baseBranch = await promptLine(rl, '3. Base Git branch', detected.baseBranch);

    const startCommand = await promptLine(
      rl,
      '4. Local app start command for verification (leave blank if CLI/library)',
      detected.startCommand
    );
    const readyUrl =
      surface === 'web' || surface === 'fullstack' || surface === 'api'
        ? normalizeUrl(await promptLine(rl, '5. Verification readiness URL', detected.readyUrl || 'http://localhost:3000'))
        : '';
    const useChromeDevToolsMcp =
      surface === 'web' || surface === 'fullstack'
        ? await promptYesNo(rl, '6. Wire Chrome DevTools MCP into opencode.json for runtime UI verification?', true)
        : await promptYesNo(rl, '6. Wire Chrome DevTools MCP into opencode.json anyway?', false);

    const testCommand = await promptLine(
      rl,
      '7. Automated test command (safety net for overnight Builder runs)',
      detected.testCommand
    );
    const lintCommand = await promptLine(rl, '8. Lint command (optional, promoted to deterministic guardrail)', detected.lintCommand);
    const typecheckCommand = await promptLine(rl, '9. Typecheck command (optional, promoted to deterministic guardrail)', detected.typecheckCommand);

    process.stdout.write('\nStep 3/5 — Feature Map (.factory/feature-map/)\n');
    process.stdout.write(`  Why: ${ASSET_EXPLANATIONS.featureMap}\n`);
    const features = [];
    let autoMap = Boolean(preset.autoMap);
    const defaultOwning = (detected.owningPaths || ['src/']).join(', ');
    if (!autoMap) {
      const defaultChoice = detected.hasSourceCode ? 'auto' : 'manual';
      process.stdout.write('  auto   — Auto-discover features read-only from your codebase via OpenCode (with static fallback)\n');
      process.stdout.write('  manual — Enter initial features interactively right now\n');
      process.stdout.write('  skip   — Create a starter template (run `m-spec-and-loop feature-map generate` later)\n');
      const fmChoice = (await promptLine(rl, 'Feature Map mode (auto | manual | skip)', defaultChoice)).trim().toLowerCase();
      if (fmChoice === 'auto') {
        autoMap = true;
      } else if (fmChoice === 'manual') {
        let addMore = true;
        while (addMore) {
          const name = await promptLine(rl, '  Feature name (e.g. User Login, Checkout Flow)', features.length === 0 ? 'Core User Flow' : '');
          if (!name) break;
          const entryPoint = await promptLine(rl, '  Entry point (URL route, API endpoint, or CLI command)', surface === 'cli' ? `${projectName} --help` : '/');
          const owningRaw = await promptLine(rl, '  Owning source paths (comma-separated)', defaultOwning);
          const verificationGoal = await promptLine(rl, '  Observable end-state proof', `${name} succeeds with zero console/network errors`);
          const owner = await promptLine(rl, '  Owner / team', 'engineering');
          features.push({
            name,
            slug: slugify(name),
            entryPoint,
            owningPaths: owningRaw.split(',').map((s) => s.trim()).filter(Boolean),
            verificationGoal,
            owner,
          });
          addMore = await promptYesNo(rl, 'Add another feature?', false);
        }
      }
    }

    process.stdout.write('\nStep 4/5 — Architectural Rules & Guardrails ("Dune")\n');
    process.stdout.write(`  Why: ${ASSET_EXPLANATIONS.guardrails}\n`);
    const boundaryRules = [];
    let addBoundary = await promptYesNo(rl, 'Add a deterministic module-boundary rule (e.g. UI cannot import DB directly)?', false);
    while (addBoundary) {
      const from = await promptLine(rl, '  Source glob (e.g. src/ui/**)', 'src/ui/**');
      const forbidImport = await promptLine(rl, '  Forbidden import/path substring (e.g. src/db)', 'src/db');
      const description = await promptLine(rl, '  Rule rationale', `${from} must not depend directly on ${forbidImport}`);
      boundaryRules.push({
        id: `boundary-${slugify(from)}-no-${slugify(forbidImport)}`,
        from,
        forbidImport,
        description,
        severity: 'high',
        remediation: `Route calls through an explicit service/API boundary instead of importing ${forbidImport} from ${from}.`,
      });
      addBoundary = await promptYesNo(rl, 'Add another module-boundary rule?', false);
    }

    const highRiskRaw = await promptLine(
      rl,
      'High-risk path globs requiring human review (comma-separated)',
      '**/auth/**,**/security/**,**/payments/**,**/migrations/**,.github/workflows/**'
    );
    const architectureNotes = await promptLine(
      rl,
      'Key architectural invariant for .factory/rules/architecture.md (optional)',
      ''
    );

    process.stdout.write('\nStep 5/5 — OpenCode Models & CI/Sandbox Templates\n');
    process.stdout.write('  Tip: Leave blank to use OpenCode default, or pass comma-separated fallback models\n');
    process.stdout.write('       (e.g. "provider/primary,provider/backup") for overnight quota failover.\n');
    const builderModel = await promptLine(rl, '  Builder model(s)', '');
    const verifierModel = await promptLine(rl, '  Verifier model(s)', '');
    const reviewerModel = await promptLine(rl, '  Reviewer model(s)', '');
    const supervisorModel = await promptLine(rl, '  Supervisor model(s)', '');

    const includeCi = await promptYesNo(rl, 'Generate GitHub Actions CI + Weekly Routine + Docker/DevContainer templates?', true);

    return {
      factoryMode,
      factoryDir,
      projectName,
      surface,
      baseBranch,
      startCommand,
      readyUrl,
      useChromeDevToolsMcp,
      testCommand,
      lintCommand,
      typecheckCommand,
      features,
      autoMap,
      boundaryRules,
      highRiskPaths: highRiskRaw.split(',').map((s) => s.trim()).filter(Boolean),
      architectureNotes,
      builderModel,
      verifierModel,
      reviewerModel,
      supervisorModel,
      includeCi,
    };
  } finally {
    rl.close();
  }
}

function normalizeFactoryMode(raw) {
  if (!raw) return null;
  const val = String(raw).trim().toLowerCase();
  if (val === 'external' || val === 'hosted') return val;
  throw new Error(`Invalid factory mode "${raw}". Expected "external" or "hosted".`);
}

async function runInit(projectRoot, options = {}) {
  const absTarget = path.resolve(options.target || projectRoot || process.cwd());
  ensureDir(absTarget);

  const explicitMode = options.hosted
    ? 'hosted'
    : options.external
      ? 'external'
      : normalizeFactoryMode(options.mode);

  const detected = detectProjectDefaults(absTarget);
  let answers;

  if (options.fromConfig) {
    answers = { ...detected, ...readJson(path.resolve(options.fromConfig)) };
  } else if (options.yes || !process.stdin.isTTY) {
    const resolvedSurface = normalizeSurface(options.surface, detected.surface);
    const defaultChrome = options.noChromeMcp
      ? false
      : (resolvedSurface === 'web' || resolvedSurface === 'fullstack');
    answers = {
      ...detected,
      factoryMode: explicitMode || 'external',
      factoryDir: options.factoryDir || '',
      projectName: options.name || detected.projectName,
      surface: resolvedSurface,
      useChromeDevToolsMcp: defaultChrome,
      features: [
        {
          name: 'Primary User Flow',
          slug: 'primary-user-flow',
          entryPoint: resolvedSurface === 'cli' ? `${options.name || detected.projectName} --help` : '/',
          owningPaths: detected.owningPaths || ['src/'],
          verificationGoal: 'Core user journey renders and completes with zero console or runtime errors.',
          owner: 'engineering',
        },
      ],
      autoMap: Boolean(options.autoMap),
      boundaryRules: [],
      highRiskPaths: [
        '**/auth/**',
        '**/security/**',
        '**/billing/**',
        '**/payments/**',
        '**/migrations/**',
        '.github/workflows/**',
        'Dockerfile*',
        '.factory/guardrails.json',
      ],
      architectureNotes: '',
      builderModel: options.builderModel || '',
      verifierModel: options.verifierModel || '',
      reviewerModel: options.reviewerModel || '',
      supervisorModel: options.supervisorModel || '',
      includeCi: options.noCi ? false : true,
    };
  } else {
    answers = await interrogateUser(absTarget, detected, {
      mode: explicitMode || 'external',
      factoryDir: options.factoryDir || '',
      autoMap: Boolean(options.autoMap),
    });
  }

  answers.surface = normalizeSurface(answers.surface, detected.surface);
  answers.readyUrl = normalizeUrl(answers.readyUrl || '');

  const factoryMode = explicitMode || normalizeFactoryMode(answers.factoryMode || answers.mode) || 'external';
  const isExternal = factoryMode === 'external';
  const factoryRoot = isExternal
    ? path.resolve(
        absTarget,
        options.factoryDir || answers.factoryDir || getDefaultExternalFactoryDir(absTarget)
      )
    : absTarget;

  if (isExternal && isSameDirectory(factoryRoot, absTarget)) {
    throw new Error(
      `External factory directory ("${factoryRoot}") cannot be the same as the target project ("${absTarget}"). Pass --mode hosted or choose a separate --factory-dir.`
    );
  }

  ensureDir(factoryRoot);

  if (!answers.features || answers.features.length === 0) {
    answers.features = [
      {
        name: 'Primary User Flow',
        slug: 'primary-user-flow',
        entryPoint: answers.surface === 'cli' ? `${answers.projectName} --help` : '/',
        owningPaths: detected.owningPaths || ['src/'],
        verificationGoal: 'Core user journey completes cleanly with observable proof.',
        owner: 'engineering',
      },
    ];
  }

  const createdFiles = [];
  let factoryGitInitialized = false;

  // 1. Ensure Git repo:
  //    - In external mode: NEVER touch target repo; auto-init Git inside <project>_factory!
  //    - In hosted mode: ensure target/factory repo is a Git repo if starting from scratch.
  if (isExternal) {
    if (!isGitRepo(factoryRoot) && !options.skipGit) {
      const gitInitRes = runGit(['init', '-b', 'main'], { cwd: factoryRoot, allowFailure: true });
      factoryGitInitialized = gitInitRes.ok;
    }
  } else if (!isGitRepo(absTarget) && !options.skipGit) {
    runGit(['init', '-b', answers.baseBranch || 'main'], { cwd: absTarget, allowFailure: true });
  }

  // 2. Build & save .factory/config.json and .factory/guardrails.json inside factoryRoot
  const targetRepoRel = isExternal ? (path.relative(factoryRoot, absTarget) || '.') : '.';
  const config = defaultConfig({
    factoryMode,
    targetRepo: targetRepoRel,
    worktreeRoot: isExternal ? 'worktrees' : '',
    projectName: answers.projectName,
    surface: answers.surface,
    baseBranch: answers.baseBranch,
    startCommand: answers.startCommand,
    readyUrl: answers.readyUrl,
    useChromeDevToolsMcp: answers.useChromeDevToolsMcp,
    testCommand: answers.testCommand,
    lintCommand: answers.lintCommand,
    typecheckCommand: answers.typecheckCommand,
    builderModel: answers.builderModel,
    verifierModel: answers.verifierModel,
    reviewerModel: answers.reviewerModel,
    supervisorModel: answers.supervisorModel,
  });

  const requiredCommands = [];
  if (answers.lintCommand) requiredCommands.push({ id: 'lint', command: answers.lintCommand });
  if (answers.typecheckCommand) requiredCommands.push({ id: 'typecheck', command: answers.typecheckCommand });

  const guardrails = defaultGuardrails({
    requiredCommands,
    boundaryRules: answers.boundaryRules || [],
    highRiskPaths: answers.highRiskPaths,
  });

  createdFiles.push(saveConfig(factoryRoot, config));
  createdFiles.push(saveGuardrails(factoryRoot, guardrails));

  // 3. Scaffold Feature Map
  const featureMapDir = path.join(factoryRoot, '.factory', 'feature-map');
  ensureDir(featureMapDir);
  const fmReadmePath = path.join(featureMapDir, 'README.md');
  writeText(fmReadmePath, templates.renderFeatureMapReadme({ projectName: answers.projectName, features: answers.features }));
  createdFiles.push(fmReadmePath);

  for (const feature of answers.features) {
    const slug = slugify(feature.slug || feature.name);
    const featurePath = path.join(featureMapDir, `${slug}.md`);
    writeText(featurePath, templates.renderFeatureDoc({ feature, surface: answers.surface }), { overwrite: Boolean(options.force) });
    createdFiles.push(featurePath);
  }

  // 4. Scaffold Architectural & Security Rules
  const archPath = path.join(factoryRoot, '.factory', 'rules', 'architecture.md');
  const secPath = path.join(factoryRoot, '.factory', 'rules', 'security.md');
  writeText(archPath, templates.renderArchitectureRules({
    projectName: answers.projectName,
    architectureNotes: answers.architectureNotes,
    boundaryRules: answers.boundaryRules,
  }), { overwrite: Boolean(options.force) });
  writeText(secPath, templates.renderSecurityRules({
    projectName: answers.projectName,
    highRiskPaths: guardrails.riskTiers.high,
  }), { overwrite: Boolean(options.force) });
  createdFiles.push(archPath, secPath);

  // 5. Scaffold Eval directory guide
  const evalReadmePath = path.join(factoryRoot, '.factory', 'evals', 'README.md');
  writeText(evalReadmePath, templates.renderSampleEvalReadme());
  createdFiles.push(evalReadmePath);

  // 6. Write lean AGENTS.md (< 80 lines) inside factoryRoot
  const agentsMdPath = path.join(factoryRoot, 'AGENTS.md');
  if (writeText(agentsMdPath, templates.renderAgentsMd({ projectName: answers.projectName, config, guardrails }), { overwrite: Boolean(options.force) })) {
    createdFiles.push(agentsMdPath);
  }

  // 7. Wire Chrome DevTools MCP into opencode.json inside factoryRoot
  const opencodeJsonPath = path.join(factoryRoot, 'opencode.json');
  const existingOpencode = fs.existsSync(opencodeJsonPath) ? readJson(opencodeJsonPath, {}, { ignoreParseError: true }) : {};
  const mergedOpencode = templates.renderOpenCodeJson(existingOpencode, config);
  writeJson(opencodeJsonPath, mergedOpencode);
  createdFiles.push(opencodeJsonPath);

  // 8. Initialize OpenSpec directory + Ralph BP rules inside factoryRoot
  const openspecDir = path.join(factoryRoot, config.project.openspecDir || 'openspec');
  ensureDir(path.join(openspecDir, 'changes'));
  ensureDir(path.join(openspecDir, 'specs'));
  if (!options.skipOpenspec) {
    try {
      execFileSync('openspec', ['init', '--tools', 'none'], { cwd: factoryRoot, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch {
      // Fallback: scaffold openspec config directly even if openspec CLI is unavailable in sandbox
    }
  }
  const openspecConfigPath = path.join(openspecDir, 'config.yaml');
  const existingOpenspecConfig = fs.existsSync(openspecConfigPath) ? fs.readFileSync(openspecConfigPath, 'utf8') : '';
  const shouldWriteOpenspecConfig =
    Boolean(options.force) ||
    !existingOpenspecConfig.trim() ||
    !existingOpenspecConfig.includes('multi-spec-and-loop');
  if (shouldWriteOpenspecConfig) {
    writeText(openspecConfigPath, templates.renderOpenSpecConfig({ projectName: answers.projectName }), { overwrite: true });
    createdFiles.push(openspecConfigPath);
  }

  const bpSrc = path.join(PACKAGE_ROOT, 'docs', 'OPENSPEC-RALPH-BP.md');
  const bpDest = path.join(openspecDir, 'OPENSPEC-RALPH-BP.md');
  if (fs.existsSync(bpSrc)) {
    fs.copyFileSync(bpSrc, bpDest);
    createdFiles.push(bpDest);
  }

  // 9. Install curated skills into factoryRoot/.agents/skills/
  const skillsResult = installSkills(factoryRoot, { overwrite: true });

  // 10. Optional CI, Weekly Routine, Docker, and DevContainer templates
  if (answers.includeCi !== false && !options.noCi) {
    const ciBaseDir = isExternal
      ? path.join(factoryRoot, '.factory', 'templates', 'ci')
      : path.join(factoryRoot, '.github', 'workflows');
    const ciPath = path.join(ciBaseDir, 'factory-ci.yml');
    const routinePath = path.join(ciBaseDir, 'factory-weekly-routine.yml');
    const dockerPath = path.join(factoryRoot, 'Dockerfile.factory');
    const devcontainerPath = path.join(factoryRoot, '.devcontainer', 'devcontainer.json');

    writeText(ciPath, templates.renderFactoryCiWorkflow({ config }), { overwrite: Boolean(options.force) });
    writeText(routinePath, templates.renderWeeklyRoutineWorkflow({ config }), { overwrite: Boolean(options.force) });
    writeText(dockerPath, templates.renderDockerfileFactory(), { overwrite: Boolean(options.force) });
    writeText(devcontainerPath, templates.renderDevcontainerJson({ projectName: answers.projectName }), { overwrite: Boolean(options.force) });
    createdFiles.push(ciPath, routinePath, dockerPath, devcontainerPath);
  }

  // 11. Append factory runtime ignores to factoryRoot/.gitignore (never touching target repo in external mode)
  const gitignorePath = path.join(factoryRoot, '.gitignore');
  const ignoreEntries = [
    ...(isExternal ? ['worktrees/'] : []),
    '.factory/worktrees/',
    '.factory/runs/',
    '.factory/evidence/',
    '.factory/dashboard.html',
    '.factory/dashboard-data.json',
    '.factory/live-status.json',
    '.factory/live-status/',
    'openspec/changes/*/.ralph/',
  ];
  const existingIgnore = fs.existsSync(gitignorePath) ? fs.readFileSync(gitignorePath, 'utf8') : '';
  const missingIgnores = ignoreEntries.filter((entry) => !existingIgnore.includes(entry));
  if (missingIgnores.length > 0) {
    const prefix = existingIgnore && !existingIgnore.endsWith('\n') ? '\n' : '';
    const block = `${prefix}\n# multi-spec-and-loop runtime artifacts\n${missingIgnores.join('\n')}\n`;
    fs.writeFileSync(gitignorePath, existingIgnore + block, 'utf8');
    createdFiles.push(gitignorePath);
  }

  // 12. Optional Feature Map Auto-Discovery (read-only against target repo; writes strictly into factoryRoot)
  let featureMapAutoDiscovery = null;
  if (Boolean(options.autoMap || answers.autoMap)) {
    try {
      featureMapAutoDiscovery = await generateFeatureMap(factoryRoot, {
        factoryDir: factoryRoot,
        model: options.autoMapModel || options.verifierModel || options.builderModel || '',
        deterministicOnly: Boolean(options.deterministicOnly),
        fallbackDeterministic: true,
        overwrite: Boolean(options.force),
        quiet: Boolean(options.quiet),
        verbose: Boolean(options.verbose),
        openCodeRunner: options.openCodeRunner,
      });
      for (const f of featureMapAutoDiscovery.writtenFiles || []) {
        if (!createdFiles.includes(f)) createdFiles.push(f);
      }
    } catch (err) {
      featureMapAutoDiscovery = {
        ok: false,
        error: err && err.message ? err.message : String(err),
      };
    }
  }

  // 13. Generate initial static HTML Factory Status Dashboard (factoryRoot/.factory/dashboard.html)
  try {
    const { generateDashboard } = require('./dashboard');
    generateDashboard(factoryRoot, { factoryDir: factoryRoot });
  } catch {}

  // 14. Run built-in readiness & asset completeness verification right at the end of init
  const readiness = assessFactoryReadiness(factoryRoot, { factoryDir: factoryRoot });

  return {
    mode: factoryMode,
    isExternal,
    factoryRoot,
    targetRoot: absTarget,
    projectRoot: factoryRoot,
    factoryGitInitialized,
    detected,
    config,
    guardrails,
    createdFiles,
    skillsInstalled: skillsResult.installed.length,
    skillsDir: skillsResult.destRoot,
    featureMapAutoDiscovery,
    readiness,
  };
}

module.exports = {
  detectProjectDefaults,
  runInit,
};
