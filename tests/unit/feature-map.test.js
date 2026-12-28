'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const BIN = path.resolve(__dirname, '..', '..', 'bin', 'm-spec-and-loop');
const { runInit } = require('../../lib/commands/init');
const {
  scanTargetRepository,
  generateFeatureMap,
  listFeatureMap,
} = require('../../lib/commands/feature-map');

function makeSampleWebRepo(prefix = 'msl-fmap-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'dev@example.com'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Dev'], { cwd: dir, stdio: 'ignore' });
  fs.mkdirSync(path.join(dir, 'src', 'routes'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'tests'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify({
      name: 'shop-app',
      scripts: { dev: 'node src/server.js', test: 'node --test' },
      dependencies: { express: '^4.19.0', react: '^19.0.0' },
    })
  );
  fs.writeFileSync(
    path.join(dir, 'src', 'routes', 'auth.js'),
    `app.post('/api/login', (req, res) => res.json({ ok: true }));\napp.get('/login', (req, res) => res.send('<h1>Login</h1>'));\n`
  );
  fs.writeFileSync(
    path.join(dir, 'src', 'routes', 'checkout.js'),
    `router.get('/checkout', (req, res) => res.send('<h1>Checkout</h1>'));\nrouter.post('/api/orders', (req, res) => res.json({ id: 1 }));\n`
  );
  fs.writeFileSync(path.join(dir, 'tests', 'auth.test.js'), '// test\n');
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
  return dir;
}

test('scanTargetRepository discovers routes, tests, and manifests without touching ignored dirs', () => {
  const dir = makeSampleWebRepo('msl-scan-');
  try {
    fs.mkdirSync(path.join(dir, 'node_modules', 'ignored'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'node_modules', 'ignored', 'index.js'), `app.get('/should-ignore', () => {});\n`);

    const scan = scanTargetRepository(dir);
    assert.ok(scan.routes.some((r) => r.entryPoint === 'POST /api/login' && r.file === 'src/routes/auth.js'));
    assert.ok(scan.routes.some((r) => r.entryPoint === 'GET /checkout' && r.file === 'src/routes/checkout.js'));
    assert.ok(!scan.routes.some((r) => r.entryPoint.includes('should-ignore')));
    assert.ok(scan.tests.includes('tests/auth.test.js'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('generateFeatureMap runs OpenCode discovery read-only, filters hallucinated paths, replaces stub, and preserves custom docs', async () => {
  const dir = makeSampleWebRepo('msl-fm-oc-');
  const extFactory = `${dir}_factory`;
  try {
    const beforeFiles = fs.readdirSync(dir).sort();
    await runInit(dir, { yes: true, skipOpenspec: true, noCi: true });
    assert.ok(fs.existsSync(path.join(extFactory, '.factory', 'feature-map', 'primary-user-flow.md')));

    // Add a custom manual doc that should be preserved when overwrite=false
    const customPath = path.join(extFactory, '.factory', 'feature-map', 'manual-admin.md');
    fs.writeFileSync(customPath, '# Manual Admin\n\n**Owning Paths:**\n- `src/routes/auth.js`\n\n## Sub-features\n- Admin\n\n## How to get to it (user POV)\n- Entry point: `/admin`\n\n## Driving it with chrome-devtools-mcp\n1. Open `/admin`.\n\n## Gotchas\n- None\n');

    const res = await generateFeatureMap(dir, {
      quiet: true,
      openCodeRunner: async () => ({
        exitCode: 0,
        stderr: '',
        stdout: `<feature_map_discovery>${JSON.stringify({
          summary: 'Found Auth and Checkout features.',
          features: [
            {
              name: 'User Login',
              slug: 'user-login',
              entryPoint: '/login',
              owningPaths: ['src/routes/auth.js', 'src/does-not-exist.js'],
              subFeatures: ['Email/password login form'],
              verificationGoal: 'POST /api/login succeeds with 200 and zero console errors.',
              driveSteps: [
                'Navigate to `/login` with `navigate_page`.',
                'Submit login form and verify 200 response via `list_network_requests`.',
                'Capture `login.png` into `evidenceDir`.',
              ],
              gotchas: ['Requires seeded test account.'],
            },
            {
              name: 'Checkout Flow',
              slug: 'checkout-flow',
              entryPoint: '/checkout',
              owningPaths: ['src/routes/checkout.js'],
              subFeatures: ['Order placement'],
              verificationGoal: 'Order confirmation renders cleanly.',
              driveSteps: ['Open `/checkout` and verify heading renders.'],
              gotchas: ['Do not charge real cards.'],
            },
          ],
        })}</feature_map_discovery>`,
      }),
    });

    assert.equal(res.ok, true);
    assert.equal(res.source, 'opencode');
    assert.equal(res.removedStub, true, 'Default primary-user-flow.md stub should be removed');
    assert.equal(fs.existsSync(path.join(extFactory, '.factory', 'feature-map', 'primary-user-flow.md')), false);

    // Hallucinated owning path must have been filtered out
    const loginDoc = fs.readFileSync(path.join(extFactory, '.factory', 'feature-map', 'user-login.md'), 'utf8');
    assert.ok(loginDoc.includes('`src/routes/auth.js`'));
    assert.ok(!loginDoc.includes('does-not-exist.js'));
    assert.ok(loginDoc.includes('1. Navigate to `/login` with `navigate_page`.'));

    // Pre-existing custom doc must still exist and stay indexed in README.md
    assert.ok(fs.existsSync(customPath));
    const readme = fs.readFileSync(path.join(extFactory, '.factory', 'feature-map', 'README.md'), 'utf8');
    assert.ok(readme.includes('./user-login.md'));
    assert.ok(readme.includes('./checkout-flow.md'));
    assert.ok(readme.includes('./manual-admin.md'));

    // Target repo MUST remain 100% untouched!
    assert.deepEqual(fs.readdirSync(dir).sort(), beforeFiles);

    // Fallback to deterministic scan on OpenCode provider error
    const fallbackRes = await generateFeatureMap(dir, {
      quiet: true,
      fallbackDeterministic: true,
      overwrite: true,
      openCodeRunner: async () => ({
        exitCode: 0,
        stderr: '',
        stdout: 'Error: Free usage limit reached',
      }),
    });
    assert.equal(fallbackRes.ok, true);
    assert.equal(fallbackRes.source, 'deterministic-fallback');
    assert.ok(fallbackRes.discoveredFeatures.length >= 2);
  } finally {
    fs.rmSync(extFactory, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI init --yes --auto-map --deterministic-only and feature-map list/audit/--help work end-to-end', () => {
  const dir = makeSampleWebRepo('msl-fm-cli-');
  const extFactory = `${dir}_factory`;
  try {
    const initJson = JSON.parse(
      execFileSync(
        process.execPath,
        [BIN, 'init', '--yes', '--auto-map', '--deterministic-only', '--skip-openspec', '--json', '--cwd', dir],
        { encoding: 'utf8' }
      )
    );
    assert.equal(initJson.featureMapAutoDiscovery.ok, true);
    assert.equal(initJson.featureMapAutoDiscovery.source, 'deterministic');
    assert.ok(initJson.featureMapAutoDiscovery.discoveredFeatures.length >= 2);

    // Readiness check MUST immediately report Feature Map as green (`ok: true`)!
    const fmCheck = initJson.readiness.checks.find((c) => c.name === 'Feature Map');
    assert.equal(fmCheck.ok, true);

    const listOut = execFileSync(process.execPath, [BIN, 'feature-map', 'list', '--cwd', dir], { encoding: 'utf8' });
    assert.ok(listOut.includes('Audit: HEALTHY'));

    const auditOut = execFileSync(process.execPath, [BIN, 'feature-map', 'audit', '--cwd', dir], { encoding: 'utf8' });
    assert.ok(auditOut.includes('Audit: HEALTHY'));

    const helpOut = execFileSync(process.execPath, [BIN, 'feature-map', '--help'], { encoding: 'utf8' });
    assert.ok(helpOut.includes('Usage: m-spec-and-loop feature-map'));

    const listed = listFeatureMap(dir);
    assert.equal(listed.audit.ok, true);
    assert.ok(listed.features.length >= 2);
  } finally {
    fs.rmSync(extFactory, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
