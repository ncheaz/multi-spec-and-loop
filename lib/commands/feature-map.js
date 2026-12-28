'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { resolveWorkspace, resolveRoleModels } = require('../config');
const {
  ensureDir,
  readJson,
  readText,
  writeText,
  slugify,
  listFilesRecursive,
  extractXmlJsonBlock,
  isBinaryBuffer,
} = require('../fs-utils');
const { runOpenCode, runOpenCodeWithFallback, detectProviderError } = require('../opencode');
const { auditFeatureMap } = require('./maintain');
const templates = require('../templates/factory-templates');

const IGNORE_SCAN_DIRS = new Set([
  'node_modules',
  '.git',
  '.factory',
  'openspec',
  'worktrees',
  'dist',
  'build',
  '.next',
  '.nuxt',
  '.svelte-kit',
  'out',
  'coverage',
  '.venv',
  'venv',
  '__pycache__',
  'target',
  'vendor',
  '.agents',
]);

const CODE_EXT_RE = /\.(?:js|jsx|mjs|cjs|ts|tsx|py|go|rs|rb|vue|svelte|astro|html)$/i;

/**
 * Deterministically inspect a target repository to collect manifests, file tree,
 * routes/endpoints, CLI binaries, and test files.
 */
function scanTargetRepository(targetRoot, { maxFiles = 160 } = {}) {
  if (!fs.existsSync(targetRoot)) {
    return { files: [], codeFiles: [], routes: [], cliBins: [], tests: [], readmeExcerpt: '', manifestSummary: '' };
  }

  const allFiles = listFilesRecursive(targetRoot, { ignoreDirs: IGNORE_SCAN_DIRS })
    .map((abs) => path.relative(targetRoot, abs).split(path.sep).join('/'));

  const codeFiles = allFiles.filter((f) => CODE_EXT_RE.test(f));
  const tests = allFiles.filter((f) =>
    /(?:^|\/)(?:tests?|__tests__|e2e|cypress|playwright)\//i.test(f) ||
    /\.(?:test|spec)\.[a-z]+$/i.test(f)
  );

  // Manifests & CLI bins
  const cliBins = [];
  let manifestSummary = '';
  const pkgPath = path.join(targetRoot, 'package.json');
  if (fs.existsSync(pkgPath)) {
    const pkg = readJson(pkgPath, {}, { ignoreParseError: true }) || {};
    if (typeof pkg.bin === 'string') {
      cliBins.push({ name: pkg.name || path.basename(targetRoot), target: pkg.bin });
    } else if (pkg.bin && typeof pkg.bin === 'object') {
      for (const [binName, binTarget] of Object.entries(pkg.bin)) {
        cliBins.push({ name: binName, target: String(binTarget) });
      }
    }
    manifestSummary = JSON.stringify(
      {
        name: pkg.name,
        description: pkg.description,
        scripts: pkg.scripts || {},
        bin: pkg.bin || undefined,
        dependencies: Object.keys(pkg.dependencies || {}),
      },
      null,
      2
    );
  } else if (fs.existsSync(path.join(targetRoot, 'pyproject.toml'))) {
    manifestSummary = readText(path.join(targetRoot, 'pyproject.toml')).slice(0, 1800);
  } else if (fs.existsSync(path.join(targetRoot, 'go.mod'))) {
    manifestSummary = readText(path.join(targetRoot, 'go.mod')).slice(0, 1200);
  } else if (fs.existsSync(path.join(targetRoot, 'Cargo.toml'))) {
    manifestSummary = readText(path.join(targetRoot, 'Cargo.toml')).slice(0, 1800);
  }

  const readmePath = ['README.md', 'readme.md', 'README.txt'].map((f) => path.join(targetRoot, f)).find((p) => fs.existsSync(p));
  const readmeExcerpt = readmePath ? readText(readmePath).slice(0, 2500) : '';

  // Lightweight route / endpoint / page discovery
  const routes = [];
  const seenRoutes = new Set();
  const addRoute = (entryPoint, file, kind) => {
    const key = `${entryPoint}::${file}`;
    if (seenRoutes.has(key) || routes.length >= 40) return;
    seenRoutes.add(key);
    routes.push({ entryPoint, file, kind });
  };

  for (const rel of codeFiles) {
    // File-based routes (Next.js app/, pages/, SvelteKit src/routes/, Astro src/pages/)
    const nextApp = rel.match(/^(?:src\/)?app\/(.*\/)?page\.(?:tsx|jsx|ts|js)$/);
    if (nextApp) {
      const seg = (nextApp[1] || '').replace(/\/$/, '');
      addRoute(seg ? `/${seg}` : '/', rel, 'page');
    }
    const pagesMatch = rel.match(/^(?:src\/)?pages\/(.+)\.(?:tsx|jsx|ts|js|astro|vue)$/);
    if (pagesMatch && !path.basename(rel).startsWith('_')) {
      const cleaned = pagesMatch[1].replace(/\/index$/, '').replace(/^index$/, '');
      addRoute(cleaned ? `/${cleaned}` : '/', rel, 'page');
    }
    const svelteRoute = rel.match(/^src\/routes\/(.*\/)?\+page\.svelte$/);
    if (svelteRoute) {
      const seg = (svelteRoute[1] || '').replace(/\/$/, '');
      addRoute(seg ? `/${seg}` : '/', rel, 'page');
    }
  }

  // Scan up to 60 non-test source files for explicit HTTP route registrations
  const nonTestCode = codeFiles.filter((f) => !tests.includes(f)).slice(0, 60);
  for (const rel of nonTestCode) {
    const abs = path.join(targetRoot, rel);
    let buf;
    try {
      buf = fs.readFileSync(abs);
    } catch {
      continue;
    }
    if (buf.length > 128 * 1024 || isBinaryBuffer(buf)) continue;
    const text = buf.toString('utf8');

    // Express / Fastify / Hono / Koa: app.get('/path', ...) or router.post('/api/x', ...)
    for (const m of text.matchAll(/\b(?:app|router|server|fastify)\.(get|post|put|patch|delete|all)\s*\(\s*['"`]([^'"`]+)['"`]/gi)) {
      addRoute(`${m[1].toUpperCase()} ${m[2]}`, rel, 'http-route');
    }
    // Node http.createServer req.url checks: req.url === '/api/health'
    for (const m of text.matchAll(/req\.url\s*(?:===|==|\.startsWith\()\s*['"`]([^'"`]+)['"`]/g)) {
      addRoute(m[1], rel, 'http-handler');
    }
    // Python FastAPI / Flask decorators: @app.get("/users") / @router.route("/login")
    for (const m of text.matchAll(/@(?:app|router|bp)\.(get|post|put|delete|route)\s*\(\s*['"]([^'"]+)['"]/gi)) {
      addRoute(`${m[1].toUpperCase()} ${m[2]}`, rel, 'http-route');
    }
    // Go http.HandleFunc("/health", ...)
    for (const m of text.matchAll(/HandleFunc\s*\(\s*"([^"]+)"/g)) {
      addRoute(m[1], rel, 'http-route');
    }
  }

  return {
    files: allFiles.slice(0, maxFiles),
    totalFiles: allFiles.length,
    codeFiles: nonTestCode,
    routes,
    cliBins,
    tests: tests.slice(0, 30),
    readmeExcerpt,
    manifestSummary,
  };
}

/**
 * Deterministic zero-LLM heuristic fallback when --deterministic-only is passed
 * (or when OpenCode is unavailable). Builds grounded feature docs strictly from
 * real files, routes, and CLI bins observed in targetRoot.
 */
function discoverFeaturesDeterministically(targetRoot, config, scan) {
  const surface = (config && config.project && config.project.surface) || 'web';
  const projectName = (config && config.project && config.project.name) || path.basename(targetRoot);
  const features = [];

  if (surface === 'cli' && scan.cliBins.length > 0) {
    for (const b of scan.cliBins.slice(0, 5)) {
      features.push({
        name: `${b.name} CLI`,
        slug: slugify(`${b.name}-cli`),
        entryPoint: `${b.name} --help`,
        owningPaths: [b.target, ...(scan.codeFiles.slice(0, 2))].filter((p) => fs.existsSync(path.resolve(targetRoot, p))),
        owner: 'engineering',
        subFeatures: [`Command help & primary subcommands for \`${b.name}\``],
        verificationGoal: `Running \`${b.name} --help\` and primary commands exits 0 with expected output.`,
        gotchas: ['Verify non-zero exit codes on invalid flags as well as happy paths.'],
      });
    }
  } else if (scan.routes.length > 0) {
    // Group routes by owning file so we emit clean feature docs instead of 1 doc per endpoint
    const byFile = new Map();
    for (const r of scan.routes) {
      if (!byFile.has(r.file)) byFile.set(r.file, []);
      byFile.get(r.file).push(r);
    }
    for (const [file, fileRoutes] of Array.from(byFile.entries()).slice(0, 6)) {
      const base = path.basename(file, path.extname(file));
      const pretty = base === 'index' || base === 'page' || base === 'server' || base === 'app'
        ? (path.dirname(file) !== '.' && path.dirname(file) !== 'src' ? path.basename(path.dirname(file)) : `${projectName} Home`)
        : base;
      const title = pretty
        .replace(/[-_]+/g, ' ')
        .replace(/\b\w/g, (ch) => ch.toUpperCase());
      const firstRoute = fileRoutes[0].entryPoint;
      features.push({
        name: title,
        slug: slugify(title),
        entryPoint: firstRoute,
        owningPaths: [file],
        owner: 'engineering',
        subFeatures: fileRoutes.map((r) => `Route \`${r.entryPoint}\` (${r.kind})`),
        verificationGoal: `Route \`${firstRoute}\` responds cleanly with expected content and zero console/network errors.`,
        gotchas: ['Always verify against the dynamically allocated Target URL / ephemeral port.'],
      });
    }
  }

  if (features.length === 0) {
    // Fallback to top-level source groups that actually exist on disk
    const topDirs = Array.from(
      new Set(
        scan.codeFiles
          .map((f) => (f.includes('/') ? `${f.split('/')[0]}/` : f))
          .filter((p) => fs.existsSync(path.resolve(targetRoot, p)))
      )
    ).slice(0, 3);
    const owning = topDirs.length > 0 ? topDirs : ['.'];
    features.push({
      name: `${projectName} Core Flow`,
      slug: slugify(`${projectName}-core-flow`),
      entryPoint: surface === 'cli' ? `${projectName} --help` : '/',
      owningPaths: owning,
      owner: 'engineering',
      subFeatures: scan.codeFiles.slice(0, 5).map((f) => `Core module \`${f}\``),
      verificationGoal: `${projectName} starts and completes its primary user flow with zero errors.`,
      gotchas: ['Refine this auto-scanned entry with concrete routes/selectors as features grow.'],
    });
  }

  return features;
}

function buildFeatureMapDiscoveryPrompt({ targetRoot, config, scan, maxFeatures = 6 }) {
  const surface = (config && config.project && config.project.surface) || 'web';
  const projectName = (config && config.project && config.project.name) || path.basename(targetRoot);
  const harnessName = surface === 'web' || surface === 'fullstack' ? 'chrome-devtools-mcp' : 'runtime harness';

  return [
    '# Role: Factory Feature Map Auto-Discoverer (Read-Only)',
    '',
    'Follow Lauren Tan\'s **interview the repo, not the user** principle: explore the codebase in the current working directory and synthesize a grounded, accurate Feature Map for automated runtime verification.',
    'You MUST NOT modify, create, or delete any files in the repository. Read only, then output the final JSON block.',
    '',
    '## Target Project',
    `- Project: \`${projectName}\``,
    `- Surface: \`${surface}\``,
    `- Target root: \`${targetRoot}\``,
    `- Verification harness: \`${harnessName}\``,
    `- Max features to return: \`${maxFeatures}\` (focus on the top 3-${maxFeatures} real user-facing capabilities)`,
    '',
    '## Pre-Scanned Repository Snapshot',
    '',
    '### Manifest',
    '```',
    scan.manifestSummary || '(no package.json / pyproject.toml / go.mod / Cargo.toml found)',
    '```',
    '',
    '### Detected Routes / Endpoints / Pages',
    scan.routes.length > 0
      ? scan.routes.map((r) => `- \`${r.entryPoint}\` -> \`${r.file}\` (${r.kind})`).join('\n')
      : '- None detected automatically; inspect source files below.',
    '',
    '### Detected CLI Binaries',
    scan.cliBins.length > 0
      ? scan.cliBins.map((b) => `- \`${b.name}\` -> \`${b.target}\``).join('\n')
      : '- None',
    '',
    `### Source & Project Files (${scan.files.length}/${scan.totalFiles})`,
    scan.files.map((f) => `- \`${f}\``).join('\n') || '- (empty directory)',
    '',
    scan.readmeExcerpt ? `### README Excerpt\n${scan.readmeExcerpt}` : '',
    '',
    '## Instructions',
    '1. Inspect the key entrypoints/routes/handlers/views above to understand real user-facing flows, exact routes/commands, DOM selectors/ARIA labels/IDs (for web), or CLI flags/outputs (for CLI/API).',
    '2. Every `owningPaths` entry MUST be a real relative file or directory path that exists in this repository.',
    '3. Keep each feature\'s `driveSteps` concrete and actionable (using exact routes, IDs, endpoints, or commands from this codebase — zero generic placeholders).',
    '4. End your response with a valid `<feature_map_discovery>{ ... }</feature_map_discovery>` JSON block matching this exact schema:',
    '',
    '```xml',
    '<feature_map_discovery>',
    '{',
    '  "summary": "One-sentence summary of what was discovered.",',
    '  "features": [',
    '    {',
    '      "name": "Human-readable Feature Name",',
    '      "slug": "kebab-case-slug",',
    '      "entryPoint": "/route or CLI command or API endpoint",',
    '      "owningPaths": ["src/path/file.js"],',
    '      "owner": "engineering",',
    '      "subFeatures": ["Concrete user-visible capability 1", "Capability 2"],',
    '      "verificationGoal": "Observable end-state proof (DOM text, HTTP status + payload, or CLI exit + output).",',
    '      "driveSteps": [',
    '        "1. Concrete step using real route/selector/command...",',
    '        "2. Assert expected visible state and zero console/network errors...",',
    '        "3. Save proof artifact into evidenceDir."',
    '      ],',
    '      "gotchas": ["Concrete precondition, seed data, or edge case."]',
    '    }',
    '  ]',
    '}',
    '</feature_map_discovery>',
    '```',
  ].filter((l) => l !== undefined).join('\n');
}

function sanitizeDiscoveredFeatures(rawFeatures, targetRoot, config, maxFeatures = 6) {
  const surface = (config && config.project && config.project.surface) || 'web';
  const seenSlugs = new Set();
  const valid = [];

  for (const item of Array.isArray(rawFeatures) ? rawFeatures : []) {
    if (!item || typeof item !== 'object') continue;
    const name = String(item.name || '').trim();
    if (!name) continue;
    let slug = slugify(item.slug || name);
    if (!slug || slug === 'readme') slug = `feature-${valid.length + 1}`;
    if (seenSlugs.has(slug)) continue;
    seenSlugs.add(slug);

    // Filter owningPaths strictly to real paths on disk so maintain/doctor stay 100% green
    const rawPaths = Array.isArray(item.owningPaths) ? item.owningPaths : [];
    const verifiedPaths = [];
    for (const p of rawPaths) {
      const cleaned = String(p || '').trim().replace(/^\.\//, '');
      if (!cleaned || cleaned.includes('..')) continue;
      if (fs.existsSync(path.resolve(targetRoot, cleaned))) {
        verifiedPaths.push(cleaned);
      }
    }

    valid.push({
      name,
      slug,
      entryPoint: String(item.entryPoint || (surface === 'cli' ? `${config.project.name} --help` : '/')).trim(),
      owningPaths: verifiedPaths.length > 0 ? verifiedPaths : ['.'],
      owner: String(item.owner || 'engineering').trim(),
      subFeatures: Array.isArray(item.subFeatures) ? item.subFeatures.map((s) => String(s).trim()).filter(Boolean) : [],
      verificationGoal: String(item.verificationGoal || `${name} completes cleanly with observable proof.`).trim(),
      driveSteps: Array.isArray(item.driveSteps) ? item.driveSteps.map((s) => String(s).trim()).filter(Boolean) : [],
      gotchas: Array.isArray(item.gotchas) ? item.gotchas.map((s) => String(s).trim()).filter(Boolean) : [],
    });

    if (valid.length >= maxFeatures) break;
  }

  return valid;
}

function parseExistingFeatureMapEntries(fmDir) {
  const readmePath = path.join(fmDir, 'README.md');
  if (!fs.existsSync(fmDir)) return [];
  const entries = [];
  const files = fs.readdirSync(fmDir).filter((f) => f.endsWith('.md') && f !== 'README.md').sort();
  const readme = fs.existsSync(readmePath) ? readText(readmePath) : '';

  for (const file of files) {
    const slug = path.basename(file, '.md');
    const body = readText(path.join(fmDir, file));
    const titleMatch = body.match(/^#\s+(.+)$/m);
    const entryMatch = body.match(/Entry point:\s*`([^`]+)`/i);
    const owningSection = body.match(/\*\*Owning Paths:\*\*\n([\s\S]*?)(?:\n## |\n\n|$)/);
    const owningPaths = owningSection
      ? Array.from(owningSection[1].matchAll(/`([^`]+)`/g)).map((m) => m[1].trim())
      : [];
    const ownerMatch = readme.match(new RegExp(`\\]\\(\\./${slug.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\.md\\)[^\\n]*\\|\\s*([^|\\n]+)\\s*\\|`));
    entries.push({
      name: titleMatch ? titleMatch[1].trim() : slug,
      slug,
      file,
      entryPoint: entryMatch ? entryMatch[1].trim() : '/',
      owningPaths,
      owner: ownerMatch ? ownerMatch[1].trim() : 'engineering',
    });
  }
  return entries;
}

function listFeatureMap(projectRoot, options = {}) {
  const ws = resolveWorkspace(projectRoot, { factoryDir: options.factoryDir });
  const fmDir = path.join(ws.factoryRoot, '.factory', 'feature-map');
  const features = parseExistingFeatureMapEntries(fmDir);
  const audit = auditFeatureMap(ws.factoryRoot, ws.targetRoot);
  return {
    mode: ws.mode,
    factoryRoot: ws.factoryRoot,
    targetRoot: ws.targetRoot,
    featureMapDir: fmDir,
    features,
    audit,
  };
}

/**
 * Auto-discover user-facing features from `targetRoot` and write grounded
 * `.factory/feature-map/*.md` + `README.md` inside `factoryRoot`.
 */
async function generateFeatureMap(projectRoot, options = {}) {
  const ws = resolveWorkspace(projectRoot, { factoryDir: options.factoryDir });
  const { factoryRoot, targetRoot, mode, isExternal, config } = ws;
  const maxFeatures = Math.max(1, Math.min(15, Number(options.maxFeatures || 6)));
  const surface = (config && config.project && config.project.surface) || 'web';
  const projectName = (config && config.project && config.project.name) || path.basename(targetRoot);

  if (!fs.existsSync(targetRoot)) {
    throw new Error(`Target repository does not exist: ${targetRoot}`);
  }

  const scan = scanTargetRepository(targetRoot);
  let discoveredFeatures = [];
  let source = 'deterministic';
  let summary = '';
  let providerError = null;
  let modelUsed = '';

  if (!options.deterministicOnly) {
    const prompt = buildFeatureMapDiscoveryPrompt({ targetRoot, config, scan, maxFeatures });
    const roleCfg = (config.roles && (config.roles.verifier || config.roles.maintainer)) || {};
    const models = resolveRoleModels(roleCfg, options.models || options.model || '');
    const runnerCfg = config.runner || {};

    const res = await runOpenCodeWithFallback({
      prompt,
      models,
      cwd: targetRoot,
      idleTimeoutMs: runnerCfg.idleTimeoutMs,
      maxSessionMs: runnerCfg.maxSessionMs,
      killGraceMs: runnerCfg.killGraceMs,
      verbose: Boolean(options.verbose),
      quiet: Boolean(options.quiet),
      runner: options.openCodeRunner || runOpenCode,
    });

    const combined = `${res.stdout || ''}\n${res.stderr || ''}`.trim();
    providerError = res.providerError || detectProviderError(combined);
    modelUsed = res.modelUsed || models[0] || '';
    const parsed =
      extractXmlJsonBlock(res.stdout, 'feature_map_discovery') ||
      extractXmlJsonBlock(combined, 'feature_map_discovery');

    if (parsed && Array.isArray(parsed.features) && parsed.features.length > 0) {
      discoveredFeatures = sanitizeDiscoveredFeatures(parsed.features, targetRoot, config, maxFeatures);
      summary = String(parsed.summary || '').trim();
      source = 'opencode';
    } else if (options.fallbackDeterministic) {
      discoveredFeatures = sanitizeDiscoveredFeatures(
        discoverFeaturesDeterministically(targetRoot, config, scan),
        targetRoot,
        config,
        maxFeatures
      );
      summary = providerError
        ? `OpenCode hit provider error (${providerError}); fell back to deterministic repo scan.`
        : 'OpenCode did not emit a structured <feature_map_discovery> block; fell back to deterministic repo scan.';
      source = 'deterministic-fallback';
    } else {
      const reason = providerError
        ? `OpenCode provider error during feature-map discovery: ${providerError}`
        : 'OpenCode did not emit a valid <feature_map_discovery> JSON block.';
      throw new Error(`${reason}\nTip: Re-run with \`--model <provider/model>\` or \`--deterministic-only\` for zero-LLM static discovery.`);
    }
  } else {
    discoveredFeatures = sanitizeDiscoveredFeatures(
      discoverFeaturesDeterministically(targetRoot, config, scan),
      targetRoot,
      config,
      maxFeatures
    );
    summary = `Discovered ${discoveredFeatures.length} feature(s) deterministically from repository structure.`;
    source = 'deterministic';
  }

  const fmDir = path.join(factoryRoot, '.factory', 'feature-map');
  ensureDir(fmDir);

  // Remove the default init placeholder stub once real discovered features are ready
  const stubPath = path.join(fmDir, 'primary-user-flow.md');
  let removedStub = false;
  if (
    !options.keepStub &&
    discoveredFeatures.length > 0 &&
    !discoveredFeatures.some((f) => f.slug === 'primary-user-flow') &&
    fs.existsSync(stubPath) &&
    readText(stubPath).includes('Core user journey')
  ) {
    fs.unlinkSync(stubPath);
    removedStub = true;
  }

  const writtenFiles = [];
  const skippedFiles = [];
  const overwrite = Boolean(options.overwrite);

  for (const feature of discoveredFeatures) {
    const filePath = path.join(fmDir, `${feature.slug}.md`);
    const didWrite = writeText(filePath, templates.renderFeatureDoc({ feature, surface }), { overwrite });
    if (didWrite) writtenFiles.push(filePath);
    else skippedFiles.push(filePath);
  }

  // Merge any pre-existing custom feature docs with the newly discovered ones when rendering README.md
  const existingAfter = parseExistingFeatureMapEntries(fmDir);
  const bySlug = new Map();
  for (const f of existingAfter) bySlug.set(f.slug, f);
  for (const f of discoveredFeatures) {
    if (overwrite || !bySlug.has(f.slug)) {
      bySlug.set(f.slug, f);
    }
  }
  const allIndexedFeatures = Array.from(bySlug.values());
  const readmePath = path.join(fmDir, 'README.md');
  writeText(readmePath, templates.renderFeatureMapReadme({ projectName, features: allIndexedFeatures }), { overwrite: true });
  writtenFiles.push(readmePath);

  const audit = auditFeatureMap(factoryRoot, targetRoot);

  return {
    ok: audit.ok,
    mode,
    isExternal,
    factoryRoot,
    targetRoot,
    featureMapDir: fmDir,
    source,
    modelUsed,
    providerError,
    summary: summary || `Generated ${discoveredFeatures.length} feature map document(s).`,
    discoveredFeatures,
    totalIndexedFeatures: allIndexedFeatures.length,
    removedStub,
    writtenFiles,
    skippedFiles,
    audit,
  };
}

module.exports = {
  scanTargetRepository,
  discoverFeaturesDeterministically,
  buildFeatureMapDiscoveryPrompt,
  sanitizeDiscoveredFeatures,
  listFeatureMap,
  generateFeatureMap,
};
