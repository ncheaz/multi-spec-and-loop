'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const BIN = path.resolve(__dirname, '..', '..', 'bin', 'm-spec-and-loop');

test('m-spec-and-loop CLI --version, --help, skills list, routine list, and init --yes work end-to-end', () => {
  const ver = execFileSync(process.execPath, [BIN, '--version'], { encoding: 'utf8' }).trim();
  assert.match(ver, /^\d+\.\d+\.\d+$/);

  const help = execFileSync(process.execPath, [BIN, '--help'], { encoding: 'utf8' });
  assert.ok(help.includes('CORE PIPELINE COMMANDS:'));
  assert.ok(help.includes('chrome-devtools-mcp') || help.includes('Chrome DevTools MCP'));

  const skillsJson = JSON.parse(
    execFileSync(process.execPath, [BIN, 'skills', 'list', '--json'], { encoding: 'utf8' })
  );
  assert.ok(Array.isArray(skillsJson) && skillsJson.length >= 20);
  assert.ok(skillsJson.some((s) => s.name === 'create-verification-skill' && s.mode === 'verbatim'));
  assert.ok(skillsJson.some((s) => s.name === 'factory-verify'));
  assert.ok(skillsJson.some((s) => s.name === 'factory-review'));

  const routinesJson = JSON.parse(
    execFileSync(process.execPath, [BIN, 'routine', 'list', '--json'], { encoding: 'utf8' })
  );
  assert.ok(routinesJson.some((r) => r.name === 'verify-map-audit'));
  assert.ok(routinesJson.some((r) => r.name === 'dead-code'));

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'msl-cli-test-'));
  const extFactory = `${tmp}_factory`;
  const hostedTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'msl-cli-hosted-'));
  try {
    // 1. Default mode: external (<project>_factory), target repo stays untouched
    execFileSync('git', ['init', '-b', 'main'], { cwd: tmp, stdio: 'ignore' });
    fs.writeFileSync(path.join(tmp, 'README.md'), '# Existing Target Project\n');
    const beforeFiles = fs.readdirSync(tmp).sort();

    const initExtOut = JSON.parse(
      execFileSync(process.execPath, [BIN, 'init', '--yes', '--skip-openspec', '--json', '--cwd', tmp], {
        encoding: 'utf8',
      })
    );
    assert.equal(initExtOut.mode, 'external');
    assert.equal(initExtOut.isExternal, true);
    assert.equal(initExtOut.factoryRoot, extFactory);
    assert.equal(initExtOut.targetRoot, tmp);
    assert.equal(initExtOut.factoryGitInitialized, true);
    assert.ok(fs.existsSync(path.join(extFactory, '.git')));
    assert.ok(initExtOut.skillsInstalled >= 20);
    // Target project directory MUST have zero files added
    assert.deepEqual(fs.readdirSync(tmp).sort(), beforeFiles);

    // maintain & doctor work from BOTH the untouched target repo AND the external factory dir
    const maintainFromTarget = JSON.parse(
      execFileSync(process.execPath, [BIN, 'maintain', '--json', '--cwd', tmp], { encoding: 'utf8' })
    );
    assert.equal(maintainFromTarget.ok, true);
    assert.equal(maintainFromTarget.mode, 'external');
    assert.equal(maintainFromTarget.factoryRoot, extFactory);

    const maintainFromFactory = JSON.parse(
      execFileSync(process.execPath, [BIN, 'maintain', '--json', '--cwd', extFactory], { encoding: 'utf8' })
    );
    assert.equal(maintainFromFactory.ok, true);
    assert.equal(maintainFromFactory.targetRoot, tmp);

    const openspecConfig = fs.readFileSync(path.join(extFactory, 'openspec', 'config.yaml'), 'utf8');
    assert.ok(openspecConfig.includes('away-from-the-keyboard (AFK)'));
    assert.ok(openspecConfig.includes('Manual verification (operator-only, post-loop)'));
    assert.ok(openspecConfig.includes('.ralph/NOTES.md'));

    // 2. Hosted mode (--mode hosted): all assets live inside hostedTmp, no _factory sibling
    const initHostedOut = JSON.parse(
      execFileSync(process.execPath, [BIN, 'init', '--yes', '--mode', 'hosted', '--skip-openspec', '--json', '--cwd', hostedTmp], {
        encoding: 'utf8',
      })
    );
    assert.equal(initHostedOut.mode, 'hosted');
    assert.equal(initHostedOut.isExternal, false);
    assert.equal(initHostedOut.factoryRoot, hostedTmp);
    assert.equal(initHostedOut.targetRoot, hostedTmp);
    assert.equal(fs.existsSync(`${hostedTmp}_factory`), false);

    const maintainHosted = JSON.parse(
      execFileSync(process.execPath, [BIN, 'maintain', '--json', '--cwd', hostedTmp], { encoding: 'utf8' })
    );
    assert.equal(maintainHosted.ok, true);
    assert.equal(maintainHosted.mode, 'hosted');
  } finally {
    fs.rmSync(extFactory, { recursive: true, force: true });
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(hostedTmp, { recursive: true, force: true });
  }
});
