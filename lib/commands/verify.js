'use strict';

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const https = require('node:https');
const { spawn, execSync } = require('node:child_process');
const { PACKAGE_ROOT, resolveRoleModels, resolveWorkspace } = require('../config');
const { resolveWorktreePath } = require('../git-utils');
const { resolveChange } = require('../openspec');
const { checkPipelinePreflight } = require('../readiness');
const { runOpenCode, runOpenCodeWithFallback, detectProviderError } = require('../opencode');
const { registerChildGroup, unregisterChildGroup } = require('../process-registry');
const { allocateFreePort, normalizeUrl, rewriteUrlPort, rewriteCommandPort } = require('../net-utils');
const {
  ensureDir,
  readText,
  writeJson,
  writeText,
  makeRunId,
  listFilesRecursive,
  extractXmlJsonBlock,
} = require('../fs-utils');

function probeUrl(urlString, timeoutMs = 3000) {
  return new Promise((resolve) => {
    let parsed;
    try {
      parsed = new URL(urlString);
    } catch {
      resolve({ ok: false, statusCode: 0, error: 'invalid_url' });
      return;
    }
    const client = parsed.protocol === 'https:' ? https : http;
    const req = client.get(parsed, { timeout: timeoutMs }, (res) => {
      res.resume();
      resolve({ ok: res.statusCode >= 200 && res.statusCode < 500, statusCode: res.statusCode });
    });
    req.on('error', (err) => resolve({ ok: false, statusCode: 0, error: err.message }));
    req.on('timeout', () => {
      req.destroy();
      resolve({ ok: false, statusCode: 0, error: 'timeout' });
    });
  });
}

async function waitForUrlReady(urlString, timeoutMs = 45000, pollIntervalMs = 500, childProc = null) {
  const deadline = Date.now() + timeoutMs;
  let lastError = 'timeout';
  while (Date.now() < deadline) {
    if (childProc && childProc.exitCode !== null) {
      return {
        ready: false,
        exitedEarly: true,
        exitCode: childProc.exitCode,
        error: `app process exited early with code ${childProc.exitCode}`,
      };
    }
    const res = await probeUrl(urlString, 2000);
    if (res.ok) return { ready: true, statusCode: res.statusCode };
    lastError = res.error || `status_${res.statusCode}`;
    await new Promise((r) => setTimeout(r, pollIntervalMs));
  }
  return { ready: false, error: lastError };
}

function startManagedApp(command, cwd, logPath, extraEnv = {}) {
  ensureDir(path.dirname(logPath));
  const logStream = fs.createWriteStream(logPath, { flags: 'a' });
  const child = spawn('sh', ['-c', command], {
    cwd,
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, ...extraEnv },
  });
  registerChildGroup(child.pid);
  child.on('close', () => unregisterChildGroup(child.pid));

  child.stdout.on('data', (chunk) => logStream.write(chunk));
  child.stderr.on('data', (chunk) => logStream.write(chunk));

  const stop = async () => {
    if (!child || child.exitCode !== null) {
      unregisterChildGroup(child && child.pid);
      logStream.end();
      return;
    }
    // Lauren Tan's cleanup invariant: kill ONLY the process group we started, never by process name.
    try {
      process.kill(-child.pid, 'SIGTERM');
    } catch {
      try {
        child.kill('SIGTERM');
      } catch {}
    }
    await new Promise((r) => setTimeout(r, 800));
    if (child.exitCode === null) {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        try {
          child.kill('SIGKILL');
        } catch {}
      }
    }
    unregisterChildGroup(child.pid);
    logStream.end();
  };

  return { child, pid: child.pid, stop };
}

function collectFeatureMapContext(projectRoot, filterFeatures = null) {
  const fmDir = path.join(projectRoot, '.factory', 'feature-map');
  if (!fs.existsSync(fmDir)) return '_No .factory/feature-map/ found._';

  const files = listFilesRecursive(fmDir).filter((f) => f.endsWith('.md'));
  const filterSet = Array.isArray(filterFeatures) && filterFeatures.length > 0
    ? new Set(filterFeatures.map((s) => s.toLowerCase()))
    : null;

  const chunks = [];
  for (const file of files) {
    const base = path.basename(file, '.md').toLowerCase();
    if (base !== 'readme' && filterSet && !filterSet.has(base)) continue;
    const rel = path.relative(projectRoot, file);
    chunks.push(`### ${rel}\n\n${readText(file).trim()}`);
  }
  return chunks.join('\n\n') || '_No matching feature map entries._';
}

function buildVerifierPrompt({
  factoryRoot,
  executionRoot,
  isExternal = false,
  config,
  changeName,
  changeDir,
  evidenceDir,
  targetUrl,
  features,
  appLogPath,
}) {
  const skillPath = path.join(factoryRoot, config.project.skillsDir || '.agents/skills', 'factory-verify', 'SKILL.md');
  const fallbackSkillPath = path.join(PACKAGE_ROOT, 'skills', 'factory-verify', 'SKILL.md');
  const verifySkill = readText(fs.existsSync(skillPath) ? skillPath : fallbackSkillPath);
  const featureMapContext = collectFeatureMapContext(factoryRoot, features);

  let specContext = '_Standalone verification (no OpenSpec change selected)._';
  if (changeDir && fs.existsSync(changeDir)) {
    const proposal = readText(path.join(changeDir, 'proposal.md'));
    const design = readText(path.join(changeDir, 'design.md'));
    const specsDir = path.join(changeDir, 'specs');
    const specFiles = fs.existsSync(specsDir) ? listFilesRecursive(specsDir).filter((f) => f.endsWith('.md')) : [];
    const parts = [
      `Change: ${changeName}`,
      proposal ? `### proposal.md\n${proposal}` : '',
      design ? `### design.md\n${design}` : '',
      ...specFiles.map((f) => `### ${path.relative(changeDir, f)}\n${readText(f)}`),
    ].filter(Boolean);
    specContext = parts.join('\n\n');
  }

  const useChromeMcp = config.roles.verifier.useChromeDevToolsMcp !== false;

  return [
    '# Role: Factory Runtime Verifier (Isolated Session)',
    '',
    'You are executing Role 2 of the 3-role software factory (Builder -> Verifier -> Reviewer).',
    'You MUST NOT modify product source files. Your sole mission is to prove whether the live application satisfies the Feature Map and OpenSpec requirements.',
    '',
    '## Runtime Environment',
    `- Project root: \`${executionRoot}\``,
    isExternal ? `- External factory root: \`${factoryRoot}\`` : '',
    `- Surface: \`${config.project.surface}\``,
    `- Target URL: \`${targetUrl || 'N/A (CLI / library surface)'}\``,
    `- Chrome DevTools MCP enabled: \`${useChromeMcp}\``,
    `- Evidence output directory (MUST persist artifacts here): \`${evidenceDir}\``,
    appLogPath ? `- Managed app log file: \`${appLogPath}\`` : '',
    '',
    '## Verification Skill Instructions',
    verifySkill,
    '',
    '## Feature Map',
    featureMapContext,
    '',
    '## OpenSpec Acceptance Contract',
    specContext,
    '',
    '## Mandatory Output Contract',
    '1. Invoke `chrome-devtools` through OpenCode\'s built-in MCP tool interface (never via `node -e` / `require(...)` hacks in bash). If `chrome-devtools` MCP tools are unavailable in this session, immediately emit `<verification_verdict>` with `"status":"BLOCKED"` explaining that MCP tools are missing.',
    '2. Save concrete proof artifacts (screenshots, DOM/console/network dumps, or CLI transcripts) into the Evidence output directory above.',
    '3. End your response with a valid `<verification_verdict>{ ... }</verification_verdict>` JSON block.',
  ].filter(Boolean).join('\n');
}

function renderVerificationMarkdown(report) {
  const lines = [
    `# Runtime Verification Report — ${report.changeName || 'standalone'}`,
    '',
    `- **Run ID:** \`${report.runId}\``,
    `- **Status:** **${report.status}**`,
    `- **Timestamp:** ${report.timestamp}`,
    `- **Target URL:** ${report.targetUrl || 'N/A'}`,
    `- **Chrome DevTools MCP:** ${report.useChromeDevToolsMcp ? 'enabled' : 'disabled'}`,
    `- **Evidence Dir:** \`${report.evidenceDir}\``,
    '',
    '## Summary',
    report.summary || '_No summary provided._',
    '',
    '## Features Checked',
    ...(report.featuresChecked.length > 0 ? report.featuresChecked.map((f) => `- \`${f}\``) : ['- None listed']),
    '',
    '## Console Errors',
    ...(report.consoleErrors.length > 0 ? report.consoleErrors.map((e) => `- ${e}`) : ['- None']),
    '',
    '## Network Errors',
    ...(report.networkErrors.length > 0 ? report.networkErrors.map((e) => `- ${e}`) : ['- None']),
    '',
    '## Evidence Files (Verified on Disk)',
    ...(report.verifiedEvidenceFiles.length > 0 ? report.verifiedEvidenceFiles.map((f) => `- \`${f}\``) : ['- None']),
    '',
    '## Failures',
    ...(report.failures.length > 0 ? report.failures.map((f) => `- ${typeof f === 'string' ? f : JSON.stringify(f)}`) : ['- None']),
  ];
  return lines.join('\n') + '\n';
}

async function runVerify(projectRoot, options = {}) {
  const ws = resolveWorkspace(projectRoot, { factoryDir: options.factoryDir });
  const { factoryRoot, targetRoot, isExternal, config } = ws;
  if (!options.managedByPipeline) {
    checkPipelinePreflight(ws, {
      role: 'verify',
      quiet: Boolean(options.quiet),
      noBoot: Boolean(options.noBoot),
      startCommand: options.startCommand,
      allowUninitialized: Boolean(options.openCodeRunner),
    });
  }
  const verifierCfg = config.roles.verifier || {};
  const runnerCfg = config.runner || {};

  let changeName = options.change || null;
  let changeDir = null;
  if (changeName) {
    try {
      const resolved = resolveChange(factoryRoot, config, changeName);
      changeName = resolved.name;
      changeDir = resolved.dir;
    } catch {
      // Allow standalone verify even if change slug isn't an openspec folder
    }
  }

  let executionRoot;
  if (options.cwd) {
    executionRoot = path.resolve(options.cwd);
  } else if (changeName) {
    const wtPath = resolveWorktreePath(targetRoot, config, changeName, factoryRoot);
    executionRoot = fs.existsSync(wtPath) ? wtPath : targetRoot;
  } else {
    executionRoot = targetRoot;
  }

  const runId = makeRunId('verify');
  const evidenceDir = path.resolve(
    options.evidenceDir || path.join(factoryRoot, '.factory', 'evidence', changeName || 'standalone', runId)
  );
  ensureDir(evidenceDir);

  const configuredUrl = normalizeUrl(options.url || verifierCfg.readyUrl || '');
  const startCommandRaw = options.noBoot ? '' : (options.startCommand !== undefined ? options.startCommand : verifierCfg.startCommand);
  const useDynamicPort =
    Boolean(startCommandRaw) &&
    !options.fixedPort &&
    verifierCfg.dynamicPort !== false;

  let allocatedPort = null;
  let targetUrl = configuredUrl;
  let startCommand = startCommandRaw;
  let doctorCommand = verifierCfg.doctorCommand || '';

  if (useDynamicPort) {
    allocatedPort = await allocateFreePort();
    if (targetUrl) {
      targetUrl = rewriteUrlPort(targetUrl, allocatedPort);
    }
    startCommand = rewriteCommandPort(startCommandRaw, configuredUrl, allocatedPort);
    if (doctorCommand) {
      doctorCommand = rewriteCommandPort(doctorCommand, configuredUrl, allocatedPort);
    }
  }

  const appLogPath = path.join(evidenceDir, 'app-server.log');
  let managedApp = null;
  const failures = [];

  try {
    // 1. Optional test command pre-check if requested
    if (options.runTests && verifierCfg.testCommand) {
      try {
        const testOut = execSync(verifierCfg.testCommand, {
          cwd: executionRoot,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        writeText(path.join(evidenceDir, 'test-suite.log'), testOut);
      } catch (err) {
        const out = `${err.stdout || ''}\n${err.stderr || ''}`.trim();
        writeText(path.join(evidenceDir, 'test-suite.log'), out);
        failures.push(`Automated test command failed: ${verifierCfg.testCommand}`);
      }
    }

    // 2. Boot app if startCommand configured (always boots fresh on allocated ephemeral port when dynamicPort is active)
    if (startCommand) {
      const alreadyUp = !useDynamicPort && targetUrl ? (await probeUrl(targetUrl, 1500)).ok : false;
      if (!alreadyUp) {
        const portEnv = allocatedPort
          ? { PORT: String(allocatedPort), MSL_PORT: String(allocatedPort) }
          : {};
        managedApp = startManagedApp(startCommand, executionRoot, appLogPath, portEnv);
        if (targetUrl) {
          const readiness = await waitForUrlReady(targetUrl, verifierCfg.readyTimeoutMs || 45000, 500, managedApp.child);
          if (!readiness.ready) {
            // Brief flush so app-server.log captures crash stderr before reading tail
            await new Promise((r) => setTimeout(r, 100));
            const logTail = readText(appLogPath).trim().split('\n').slice(-12).join('\n');
            const detail = logTail ? ` | Last app logs:\n${logTail}` : '';
            failures.push(`App failed readiness check at ${targetUrl}: ${readiness.error}${detail}`);
          }
        }
      }
    }

    // 3. Optional Doctor command
    if (doctorCommand && failures.length === 0) {
      try {
        const docOut = execSync(doctorCommand, {
          cwd: executionRoot,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
          env: allocatedPort ? { ...process.env, PORT: String(allocatedPort), MSL_PORT: String(allocatedPort) } : process.env,
        });
        writeText(path.join(evidenceDir, 'doctor.log'), docOut);
      } catch (err) {
        const out = `${err.stdout || ''}\n${err.stderr || ''}`.trim();
        writeText(path.join(evidenceDir, 'doctor.log'), out);
        failures.push(`Doctor check failed (${doctorCommand}): ${out.slice(0, 300)}`);
      }
    }

    let verdict = null;
    let rawOutput = '';
    let providerError = null;
    let modelUsed = '';
    let modelAttempts = [];

    if (failures.length === 0) {
      const prompt = buildVerifierPrompt({
        factoryRoot,
        executionRoot,
        isExternal,
        config,
        changeName,
        changeDir,
        evidenceDir,
        targetUrl,
        features: options.features || null,
        appLogPath: managedApp ? appLogPath : '',
      });
      writeText(path.join(evidenceDir, 'verifier-prompt.md'), prompt);

      // In external mode: worktrees inside factoryRoot automatically inherit factoryRoot/opencode.json;
      // when verifying in-place directly against targetRoot (outside factoryRoot), run OpenCode from
      // factoryRoot so chrome-devtools-mcp in opencode.json is still loaded unless executionRoot has its own.
      const execInsideFactory = executionRoot === factoryRoot || executionRoot.startsWith(`${factoryRoot}${path.sep}`);
      const opencodeCwd =
        isExternal && !execInsideFactory && !fs.existsSync(path.join(executionRoot, 'opencode.json')) && fs.existsSync(path.join(factoryRoot, 'opencode.json'))
          ? factoryRoot
          : executionRoot;

      const models = resolveRoleModels(verifierCfg, options.models || options.model || '');
      const res = await runOpenCodeWithFallback({
        prompt,
        models,
        cwd: opencodeCwd,
        idleTimeoutMs: runnerCfg.idleTimeoutMs,
        maxSessionMs: runnerCfg.maxSessionMs,
        killGraceMs: runnerCfg.killGraceMs,
        verbose: Boolean(options.verbose),
        quiet: Boolean(options.quiet),
        runner: options.openCodeRunner || runOpenCode,
      });

      rawOutput = `${res.stdout || ''}\n${res.stderr || ''}`.trim();
      writeText(path.join(evidenceDir, 'verifier-transcript.log'), rawOutput);

      providerError = res.providerError || detectProviderError(rawOutput);
      modelUsed = res.modelUsed || models[0] || '';
      modelAttempts = res.modelAttempts || [];
      verdict = extractXmlJsonBlock(res.stdout, 'verification_verdict') || extractXmlJsonBlock(rawOutput, 'verification_verdict');
      if (!verdict) {
        if (providerError) {
          failures.push(`OpenCode provider error: ${providerError}`);
        } else {
          failures.push('Verifier did not emit a valid <verification_verdict> JSON block.');
        }
      }
    }

    // 4. Verify evidence files actually exist on disk (Lauren Tan's anti-hallucination proof gate!)
    const claimedFiles = (verdict && Array.isArray(verdict.evidenceFiles) ? verdict.evidenceFiles : []);
    const verifiedSet = new Set();
    const missingEvidenceFiles = [];

    // Resolve parent repo root when running inside `.factory/worktrees/<slug>`
    const worktreeMarker = `${path.sep}.factory${path.sep}worktrees${path.sep}`;
    const wtIdx = executionRoot.indexOf(worktreeMarker);
    const mainRepoRoot = wtIdx !== -1 ? executionRoot.slice(0, wtIdx) : targetRoot;

    for (const fileRef of claimedFiles) {
      const candidates = path.isAbsolute(fileRef)
        ? [fileRef]
        : [
            path.resolve(evidenceDir, fileRef),
            path.resolve(executionRoot, fileRef),
            path.resolve(factoryRoot, fileRef),
            path.resolve(mainRepoRoot, fileRef),
            path.resolve(evidenceDir, path.basename(fileRef)),
          ];
      const found = candidates.find((c) => fs.existsSync(c));
      if (found) {
        verifiedSet.add(found);
      } else {
        missingEvidenceFiles.push(fileRef);
      }
    }
    const verifiedEvidenceFiles = Array.from(verifiedSet);

    const consoleErrors = (verdict && Array.isArray(verdict.consoleErrors)) ? verdict.consoleErrors : [];
    const networkErrors = (verdict && Array.isArray(verdict.networkErrors)) ? verdict.networkErrors : [];
    const verdictFailures = (verdict && Array.isArray(verdict.failures)) ? verdict.failures : [];
    const allFailures = [...failures, ...verdictFailures];

    if (consoleErrors.length > 0) {
      allFailures.push(`Console errors detected (${consoleErrors.length})`);
    }
    if (networkErrors.length > 0) {
      allFailures.push(`Network errors detected (${networkErrors.length})`);
    }

    const strictEvidence = options.strictEvidence !== undefined ? options.strictEvidence : (verifierCfg.strictEvidence !== false);
    if (strictEvidence && verdict && verdict.status === 'PASS') {
      if (missingEvidenceFiles.length > 0) {
        allFailures.push(`Claimed evidence files missing on disk: ${missingEvidenceFiles.join(', ')}`);
      }
      if (verifiedEvidenceFiles.length === 0) {
        // Also check if agent wrote any extra artifact into evidenceDir besides our own runner files
        const runnerOwned = new Set(['app-server.log', 'verifier-prompt.md', 'verifier-transcript.log', 'verification-report.json', 'verification-report.md', 'test-suite.log', 'doctor.log']);
        const extraFiles = fs.readdirSync(evidenceDir).filter((f) => !runnerOwned.has(f));
        if (extraFiles.length > 0) {
          for (const f of extraFiles) verifiedEvidenceFiles.push(path.join(evidenceDir, f));
        } else {
          allFailures.push('Strict evidence gate failed: verifier reported PASS without saving any proof artifact in evidenceDir.');
        }
      }
    }

    let finalStatus = 'FAIL';
    if (providerError && !verdict) {
      finalStatus = 'ERROR';
    } else if (verdict && verdict.status === 'BLOCKED' && failures.length === 0) {
      finalStatus = 'BLOCKED';
    } else if (verdict && verdict.status === 'PASS' && allFailures.length === 0) {
      finalStatus = 'PASS';
    }

    const report = {
      runId,
      changeName: changeName || 'standalone',
      timestamp: new Date().toISOString(),
      status: finalStatus,
      passed: finalStatus === 'PASS',
      providerError,
      modelUsed,
      modelAttempts,
      allocatedPort,
      summary: (verdict && verdict.summary) || (allFailures[0] || 'Verification failed'),
      targetUrl,
      useChromeDevToolsMcp: verifierCfg.useChromeDevToolsMcp !== false,
      evidenceDir,
      featuresChecked: (verdict && Array.isArray(verdict.featuresChecked)) ? verdict.featuresChecked : [],
      consoleErrors,
      networkErrors,
      verifiedEvidenceFiles,
      missingEvidenceFiles,
      failures: allFailures,
      nextBuilderHints: (verdict && Array.isArray(verdict.nextBuilderHints)) ? verdict.nextBuilderHints : [],
    };

    writeJson(path.join(evidenceDir, 'verification-report.json'), report);
    writeText(path.join(evidenceDir, 'verification-report.md'), renderVerificationMarkdown(report));
    return report;
  } finally {
    if (managedApp) {
      await managedApp.stop();
    }
  }
}

module.exports = {
  runVerify,
  probeUrl,
  waitForUrlReady,
  buildVerifierPrompt,
  renderVerificationMarkdown,
};
