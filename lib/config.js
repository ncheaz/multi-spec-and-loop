'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { readJson, writeJson } = require('./fs-utils');
const { isGitRepo, getRepoRoot } = require('./git-utils');

const PACKAGE_ROOT = path.resolve(__dirname, '..');
const FACTORY_DIR = '.factory';
const CONFIG_REL_PATH = path.join(FACTORY_DIR, 'config.json');
const GUARDRAILS_REL_PATH = path.join(FACTORY_DIR, 'guardrails.json');
const EXTERNAL_FACTORY_SUFFIX = '_factory';

function parseModelList(modelInput) {
  if (Array.isArray(modelInput)) {
    return modelInput.map((m) => String(m || '').trim()).filter(Boolean);
  }
  if (typeof modelInput === 'string' && modelInput.trim()) {
    return modelInput.split(',').map((m) => m.trim()).filter(Boolean);
  }
  return [];
}

function resolveRoleModels(roleCfg, overrideModel = '') {
  const fromOverride = parseModelList(overrideModel);
  if (fromOverride.length > 0) return fromOverride;
  if (roleCfg) {
    const fromModels = parseModelList(roleCfg.models);
    if (fromModels.length > 0) return fromModels;
    const fromSingle = parseModelList(roleCfg.model);
    if (fromSingle.length > 0) return fromSingle;
  }
  return [''];
}

function defaultConfig(overrides = {}) {
  const mode = overrides.factoryMode === 'external' ? 'external' : 'hosted';
  const base = {
    schemaVersion: 1,
    factory: {
      mode, // external | hosted
      targetRepo: overrides.targetRepo || '.',
    },
    project: {
      name: overrides.projectName || 'my-app',
      surface: overrides.surface || 'web', // web | fullstack | api | cli | library
      baseBranch: overrides.baseBranch || 'main',
      skillsDir: overrides.skillsDir || '.agents/skills',
      openspecDir: overrides.openspecDir || 'openspec',
    },
    vcs: {
      strategy: 'git-worktree',
      worktreeRoot: overrides.worktreeRoot !== undefined ? overrides.worktreeRoot : (mode === 'external' ? 'worktrees' : ''),
      branchPrefix: 'factory/',
      autoCleanupWorktree: false,
      symlinkNodeModules: true,
      worktreeSetupCommand: overrides.worktreeSetupCommand || '',
    },
    runner: {
      tool: 'opencode',
      idleTimeoutMs: 900000,
      maxSessionMs: 1800000,
      killGraceMs: 10000,
    },
    roles: {
      builder: {
        model: overrides.builderModel || '',
        models: parseModelList(overrides.builderModels || overrides.builderModel || ''),
        escalateOnRetry: true,
        maxIterations: 50,
        stallThreshold: 3,
        autoCommit: true,
        selfHeal: true,
        selfHealMaxTries: 3,
        postTaskGate: {
          enabled: true,
          runGuardrails: true,
          runCommands: false,
          command: '',
        },
      },
      verifier: {
        model: overrides.verifierModel || '',
        models: parseModelList(overrides.verifierModels || overrides.verifierModel || ''),
        useChromeDevToolsMcp: overrides.useChromeDevToolsMcp !== undefined ? overrides.useChromeDevToolsMcp : true,
        strictEvidence: true,
        dynamicPort: true,
        startCommand: overrides.startCommand || '',
        readyUrl: overrides.readyUrl || 'http://localhost:3000',
        readyTimeoutMs: 45000,
        doctorCommand: overrides.doctorCommand || '',
        testCommand: overrides.testCommand || 'npm test',
        lintCommand: overrides.lintCommand || '',
        typecheckCommand: overrides.typecheckCommand || '',
      },
      reviewer: {
        model: overrides.reviewerModel || '',
        models: parseModelList(overrides.reviewerModels || overrides.reviewerModel || ''),
        minConfidence: 80,
        blockOnSeverities: ['critical', 'high'],
        autoMergeLowRisk: true,
        postPrComments: false,
      },
      supervisor: {
        model: overrides.supervisorModel || '',
        models: parseModelList(overrides.supervisorModels || overrides.supervisorModel || ''),
      },
      maintainer: {
        model: overrides.maintainerModel || '',
        models: parseModelList(overrides.maintainerModels || overrides.maintainerModel || ''),
        agentsMdMaxLines: 80,
      },
    },
    pipeline: {
      maxFixCycles: 2,
      defaultConcurrency: 2,
      openPrOnPass: false,
    },
    chromeDevToolsMcp: {
      enabled: overrides.useChromeDevToolsMcp !== undefined ? overrides.useChromeDevToolsMcp : true,
      command: 'npx',
      args: ['-y', 'chrome-devtools-mcp@latest', '--headless', '--isolated'],
    },
    routines: {
      weekly: ['verify-map-audit', 'guardrail-audit', 'dead-code'],
    },
  };

  return deepMerge(base, overrides.raw || {});
}

function defaultGuardrails(overrides = {}) {
  const base = {
    schemaVersion: 1,
    agentsMdMaxLines: 80,
    maxDiffFilesForLowRisk: 12,
    requiredCommands: overrides.requiredCommands || [],
    forbiddenPatterns: overrides.forbiddenPatterns || [
      {
        id: 'no-hardcoded-secrets',
        description: 'Block committed API keys or private key headers in source changes',
        regex: '(-----BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY-----|sk-[a-zA-Z0-9]{32,}|ghp_[a-zA-Z0-9]{30,})',
        includeGlobs: ['**/*'],
        excludeGlobs: ['**/*.md', '.factory/evals/**', 'tests/**'],
        severity: 'critical',
        remediation: 'Load credentials from environment variables or a secret manager; never hardcode them.',
      },
      {
        id: 'no-debugger-statements',
        description: 'Disallow leftover debugger statements in committed code',
        regex: '^\\s*debugger\\s*;?\\s*$',
        includeGlobs: ['**/*.js', '**/*.jsx', '**/*.ts', '**/*.tsx', '**/*.mjs', '**/*.cjs'],
        excludeGlobs: ['tests/**'],
        severity: 'high',
        remediation: 'Remove debugger statements before committing.',
      },
    ],
    boundaryRules: overrides.boundaryRules || [],
    riskTiers: {
      high: overrides.highRiskPaths || [
        '**/auth/**',
        '**/security/**',
        '**/billing/**',
        '**/payments/**',
        '**/migrations/**',
        '.github/workflows/**',
        'Dockerfile*',
        '.factory/guardrails.json',
      ],
      medium: overrides.mediumRiskPaths || [
        'package.json',
        'package-lock.json',
        'pnpm-lock.yaml',
        'src/api/**',
        'src/server/**',
        'lib/**',
      ],
    },
  };

  return deepMerge(base, overrides.raw || {});
}

function deepMerge(target, source) {
  if (!source || typeof source !== 'object') return target;
  const output = Array.isArray(target) ? target.slice() : { ...target };
  for (const [key, value] of Object.entries(source)) {
    if (
      value &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      output[key] &&
      typeof output[key] === 'object' &&
      !Array.isArray(output[key])
    ) {
      output[key] = deepMerge(output[key], value);
    } else if (value !== undefined) {
      output[key] = value;
    }
  }
  return output;
}

function getConfigPath(projectRoot) {
  return path.join(projectRoot, CONFIG_REL_PATH);
}

function getGuardrailsPath(projectRoot) {
  return path.join(projectRoot, GUARDRAILS_REL_PATH);
}

function loadConfig(projectRoot) {
  const filePath = getConfigPath(projectRoot);
  if (!fs.existsSync(filePath)) {
    return defaultConfig({ projectName: path.basename(projectRoot) });
  }
  const parsed = readJson(filePath);
  return deepMerge(defaultConfig({ projectName: path.basename(projectRoot) }), parsed);
}

function saveConfig(projectRoot, config) {
  const filePath = getConfigPath(projectRoot);
  writeJson(filePath, config);
  return filePath;
}

function loadGuardrails(projectRoot) {
  const filePath = getGuardrailsPath(projectRoot);
  if (!fs.existsSync(filePath)) {
    return defaultGuardrails();
  }
  const parsed = readJson(filePath);
  return deepMerge(defaultGuardrails(), parsed);
}

function saveGuardrails(projectRoot, guardrails) {
  const filePath = getGuardrailsPath(projectRoot);
  writeJson(filePath, guardrails);
  return filePath;
}

function realPathSafe(targetPath) {
  const abs = path.resolve(targetPath);
  try {
    return fs.realpathSync(abs);
  } catch {
    return abs;
  }
}

function isSameDirectory(a, b) {
  return realPathSafe(a) === realPathSafe(b);
}

function getDefaultExternalFactoryDir(targetRoot) {
  const absTarget = path.resolve(targetRoot);
  const baseName = path.basename(absTarget);
  return path.join(path.dirname(absTarget), `${baseName}${EXTERNAL_FACTORY_SUFFIX}`);
}

function findEnclosingFactoryRoot(startDir) {
  let current = path.resolve(startDir);
  while (true) {
    if (fs.existsSync(getConfigPath(current))) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

/**
 * Resolves the active factoryRoot (where .factory/, openspec/, AGENTS.md,
 * opencode.json, and .agents/skills live) and targetRoot (the target project's
 * Git repository root).
 *
 * Works seamlessly in both modes and from either directory:
 * - External mode invoked from `foobar_factory` (or a worktree inside it)
 * - External mode invoked from `foobar` (auto-detects sibling `../foobar_factory`)
 * - Hosted mode invoked from `foobar` (or a worktree of `foobar`)
 * - Explicit override via `{ factoryDir: '../custom_factory' }`
 */
function resolveWorkspace(startDir = process.cwd(), options = {}) {
  const absStart = path.resolve(startDir || process.cwd());

  if (options.factoryDir) {
    const explicitFactory = path.resolve(absStart, options.factoryDir);
    const configExists = fs.existsSync(getConfigPath(explicitFactory));
    const config = loadConfig(explicitFactory);
    const mode = config.factory && config.factory.mode === 'external' ? 'external' : 'hosted';
    let targetRoot = mode === 'external'
      ? path.resolve(explicitFactory, (config.factory && config.factory.targetRepo) || '.')
      : explicitFactory;
    if (fs.existsSync(targetRoot) && isGitRepo(targetRoot)) {
      targetRoot = getRepoRoot(targetRoot);
    }
    return {
      mode,
      isExternal: mode === 'external',
      factoryRoot: explicitFactory,
      targetRoot,
      config,
      configExists,
    };
  }

  // 1. Check startDir, its git toplevel, or enclosing parent directory (e.g. foobar_factory/worktrees/<slug>)
  const startIsGit = isGitRepo(absStart);
  const gitRoot = startIsGit ? getRepoRoot(absStart) : absStart;
  let detectedFactory = null;
  if (fs.existsSync(getConfigPath(absStart))) {
    detectedFactory = absStart;
  } else if (fs.existsSync(getConfigPath(gitRoot))) {
    detectedFactory = gitRoot;
  } else {
    detectedFactory = findEnclosingFactoryRoot(absStart);
  }

  if (detectedFactory) {
    const config = loadConfig(detectedFactory);
    const mode = config.factory && config.factory.mode === 'external' ? 'external' : 'hosted';
    let targetRoot = mode === 'external'
      ? path.resolve(detectedFactory, (config.factory && config.factory.targetRepo) || '.')
      : detectedFactory;
    if (fs.existsSync(targetRoot) && isGitRepo(targetRoot)) {
      targetRoot = getRepoRoot(targetRoot);
    }
    return {
      mode,
      isExternal: mode === 'external',
      factoryRoot: detectedFactory,
      targetRoot,
      config,
      configExists: true,
    };
  }

  // 2. Auto-detect sibling `<repo>_factory` when invoked from inside the target repo `foobar`
  const siblingFactory = getDefaultExternalFactoryDir(gitRoot);
  if (fs.existsSync(getConfigPath(siblingFactory))) {
    const sibConfig = loadConfig(siblingFactory);
    if (sibConfig.factory && sibConfig.factory.mode === 'external') {
      const sibTarget = path.resolve(siblingFactory, sibConfig.factory.targetRepo || '.');
      if (isSameDirectory(sibTarget, gitRoot)) {
        return {
          mode: 'external',
          isExternal: true,
          factoryRoot: siblingFactory,
          targetRoot: gitRoot,
          config: sibConfig,
          configExists: true,
        };
      }
    }
  }

  // 3. Uninitialized fallback (treated as hosted until initialized)
  return {
    mode: 'hosted',
    isExternal: false,
    factoryRoot: gitRoot,
    targetRoot: gitRoot,
    config: loadConfig(gitRoot),
    configExists: false,
  };
}

module.exports = {
  PACKAGE_ROOT,
  FACTORY_DIR,
  CONFIG_REL_PATH,
  GUARDRAILS_REL_PATH,
  EXTERNAL_FACTORY_SUFFIX,
  parseModelList,
  resolveRoleModels,
  defaultConfig,
  defaultGuardrails,
  deepMerge,
  getConfigPath,
  getGuardrailsPath,
  loadConfig,
  saveConfig,
  loadGuardrails,
  saveGuardrails,
  realPathSafe,
  isSameDirectory,
  getDefaultExternalFactoryDir,
  resolveWorkspace,
};
