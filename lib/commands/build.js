'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execSync } = require('node:child_process');
const { resolveRoleModels, resolveWorkspace } = require('../config');
const { detectBaseBranch, resolveWorktreePath, createWorktree } = require('../git-utils');
const { resolveChange, buildPrdSnapshot, prescanTasks } = require('../openspec');
const { checkGuardrails } = require('../guardrails');
const { checkPipelinePreflight } = require('../readiness');
const { ensureDir, copyDirRecursive } = require('../fs-utils');
const { updateLiveStatus } = require('./dashboard');
const miniRalph = require('../mini-ralph/index');

function syncHostedUncommittedChange(srcChangeDir, destChangeDir, quiet = false) {
  if (!fs.existsSync(srcChangeDir)) return false;
  ensureDir(destChangeDir);
  const entries = fs.readdirSync(srcChangeDir, { withFileTypes: true });
  let copiedAny = false;
  for (const ent of entries) {
    if (ent.name === '.ralph') continue;
    const src = path.join(srcChangeDir, ent.name);
    const dst = path.join(destChangeDir, ent.name);
    if (ent.isDirectory()) {
      copyDirRecursive(src, dst, { overwrite: false });
      copiedAny = true;
    } else if (ent.isFile() && !fs.existsSync(dst)) {
      fs.copyFileSync(src, dst);
      copiedAny = true;
    }
  }
  if (copiedAny && !quiet) {
    process.stderr.write(
      `[m-spec-and-loop] info: synced uncommitted OpenSpec change "${path.basename(srcChangeDir)}" into worktree.\n`
    );
  }
  return copiedAny;
}

function createPostTaskGate(executionRoot, config, baseBranch, options = {}) {
  const gateCfg = (config && config.roles && config.roles.builder && config.roles.builder.postTaskGate) || {};
  const enabled = options.postTaskGate !== undefined ? Boolean(options.postTaskGate) : (gateCfg.enabled !== false);
  if (!enabled) return null;

  return async function postTaskGate() {
    const failures = [];

    if (gateCfg.runGuardrails !== false) {
      const gr = checkGuardrails(executionRoot, {
        baseRef: baseBranch,
        runCommands: Boolean(gateCfg.runCommands),
        factoryRoot: options.factoryRoot || executionRoot,
      });
      if (!gr.ok) {
        for (const v of gr.violations) {
          if (v.severity === 'critical' || v.severity === 'high') {
            failures.push(`[Guardrail:${v.severity}] ${v.id} (${v.file}:${v.line}): ${v.message}`);
          }
        }
      }
    }

    const extraCmd = options.postTaskCommand || gateCfg.command || '';
    if (extraCmd) {
      try {
        execSync(extraCmd, { cwd: executionRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
      } catch (err) {
        const out = `${err.stdout || ''}\n${err.stderr || ''}`.trim().slice(-1500);
        failures.push(`Post-task gate command "${extraCmd}" failed:\n${out}`);
      }
    }

    if (failures.length > 0) {
      return { ok: false, message: failures.join('\n') };
    }
    return { ok: true, message: '' };
  };
}

function ensureTasksSymlink(ralphDir, tasksPath) {
  ensureDir(ralphDir);
  const linkPath = path.join(ralphDir, 'ralph-tasks.md');
  try {
    if (fs.existsSync(linkPath) || fs.lstatSync(linkPath)) {
      fs.rmSync(linkPath, { force: true });
    }
  } catch {}
  const relTarget = path.relative(ralphDir, tasksPath);
  fs.symlinkSync(relTarget, linkPath);
  return linkPath;
}

function ensurePromptTemplate(ralphDir, { tasksMode = true, isExternal = false, factoryRoot = '', executionRoot = '', tasksPath = '' } = {}) {
  ensureDir(ralphDir);
  const templatePath = path.join(ralphDir, tasksMode ? 'prompt-template.md' : 'fix-prompt-template.md');
  const notesPath = isExternal ? path.join(ralphDir, 'NOTES.md') : 'openspec/changes/<change>/.ralph/NOTES.md';
  const externalBlock = isExternal
    ? `\n## External Factory Workspace Layout\n\n- **Target codebase (current working directory — write product code & tests ONLY here):** \`${executionRoot}\`\n- **External factory root (specs, guardrails, Feature Map):** \`${factoryRoot}\`\n- **Tasks file to update (\`- [x]\`):** \`${tasksPath}\`\n- **Deferred AFK notes file:** \`${notesPath}\`\n- Do NOT create \`.factory/\` or \`openspec/\` files inside the target repository. Honor any existing \`AGENTS.md\` or \`CLAUDE.md\` in the target repo alongside \`${path.join(factoryRoot, 'AGENTS.md')}\`.\n`
    : '';
  const content = tasksMode
    ? `# Ralph Iteration {{iteration}} / {{max_iterations}}

{{base_prompt}}
${externalBlock}
## Current Tasks Snapshot (\`tasks.md\`)

{{tasks}}

## Execution & Commit Contract

{{commit_contract}}

## Away-From-Keyboard (AFK) Execution Policy

- **Validate before advancing:** Implement ONE unchecked \`- [ ]\` task per iteration, run its \`Done when\` verifier commands, and mark it \`- [x]\` in \`${isExternal ? tasksPath : 'tasks.md'}\` ONLY after the checks pass.
- **Avoid unnecessary stops:** You are running unattended (AFK). Do NOT halt or emit \`BLOCKED_HANDOFF\` for minor ambiguities, naming/formatting choices, or small non-blocking discrepancies. Make a sound, reversible engineering decision consistent with repo conventions, or defer minor polish (that won't cause major rework) to the final integration/cleanup task and log a short note in \`${notesPath}\`.
- **Manual-only items stay at the end:** Never block mid-loop on human-only visual/manual checks; those belong under \`## Manual verification (operator-only, post-loop)\` with \`- [op]\` bullets.
- **When to interrupt (\`BLOCKED_HANDOFF\`):** Emit \`<promise>BLOCKED_HANDOFF</promise>\` ONLY when you genuinely cannot make an adequate decision without human consultation — e.g., contradictory product requirements that would cause major rework, irreversible/destructive schema or API breakage, missing external credentials/secrets, or an unfixable broken environment precondition.

## Required Control Promise Protocol (MANDATORY)

- Work on ONE unchecked \`- [ ]\` task in this iteration, run its \`Done when\` verifier commands, and mark that task \`- [x]\` in \`${isExternal ? tasksPath : 'tasks.md'}\` ONLY after the verifiers pass.
- When you finish the current task and MORE unchecked \`- [ ]\` tasks remain, end your final response with this exact standalone line:
<promise>{{task_promise}}</promise>
- When ALL \`- [ ]\` tasks in \`tasks.md\` are complete and verified, end your final response with this exact standalone line:
<promise>{{completion_promise}}</promise>
- ONLY if a true unresolvable blocker fires (per the AFK policy above), explain the exact blocker and end your final response with:
<promise>BLOCKED_HANDOFF</promise>
`
    : `# Factory Fix Cycle Iteration {{iteration}} / {{max_iterations}}

{{base_prompt}}
${externalBlock}
## Execution & Commit Contract

{{commit_contract}}

## Required Control Promise Protocol (MANDATORY)

- Fix ONLY the verification/review failures described above, run focused tests to prove the fix, and end your final response with this exact standalone line:
<promise>{{completion_promise}}</promise>
`;
  fs.writeFileSync(templatePath, content, 'utf8');
  return templatePath;
}

async function runBuild(projectRoot, options = {}) {
  const ws = resolveWorkspace(projectRoot, { factoryDir: options.factoryDir });
  const { factoryRoot, targetRoot, isExternal, config } = ws;
  const isControlCmd = Boolean(options.status || options.clearContext || (options.addContext !== undefined && options.addContext !== null));
  if (!isControlCmd && !options.prescanOnly && !options.managedByPipeline) {
    checkPipelinePreflight(ws, {
      role: 'build',
      requireWorktree: Boolean(options.worktree && !options.inWorktree),
      quiet: Boolean(options.quiet),
    });
  }
  const change = resolveChange(factoryRoot, config, options.change || null);

  let executionRoot = options.cwd ? path.resolve(options.cwd) : targetRoot;
  let worktreeInfo = null;

  if (options.inWorktree && !options.cwd) {
    executionRoot = path.resolve(projectRoot);
  } else if (options.worktree && !options.inWorktree) {
    const baseBranch = options.baseBranch || detectBaseBranch(targetRoot, config.project.baseBranch);
    const branchName = `${config.vcs.branchPrefix || 'factory/'}${change.name}`;
    const wtPath = resolveWorktreePath(targetRoot, config, change.name, factoryRoot);
    worktreeInfo = createWorktree({
      repoRoot: targetRoot,
      worktreePath: wtPath,
      branchName,
      baseRef: baseBranch,
      config,
    });
    executionRoot = worktreeInfo.path;
  } else if (!options.cwd && !options.inWorktree) {
    // If an isolated worktree already exists for this change, automatically resume inside it
    const existingWt = resolveWorktreePath(targetRoot, config, change.name, factoryRoot);
    if (fs.existsSync(existingWt)) {
      executionRoot = existingWt;
    }
  }

  const execChangeDir = isExternal
    ? change.dir
    : path.join(executionRoot, path.relative(factoryRoot, change.dir));
  if (!isExternal && executionRoot !== factoryRoot && !fs.existsSync(path.join(execChangeDir, 'tasks.md')) && fs.existsSync(path.join(change.dir, 'tasks.md'))) {
    syncHostedUncommittedChange(change.dir, execChangeDir, Boolean(options.quiet));
  }
  const tasksPath = path.join(execChangeDir, 'tasks.md');
  const ralphDir = options.ralphDirOverride ? path.resolve(options.ralphDirOverride) : path.join(execChangeDir, '.ralph');

  if (!isControlCmd && !options.prescanOnly && !options.managedByPipeline) {
    checkPipelinePreflight(ws, {
      role: 'build',
      changeDir: execChangeDir,
      quiet: Boolean(options.quiet),
    });
  }

  // Control commands: --status, --add-context, --clear-context
  if (options.status) {
    const dashboard = miniRalph.getStatus(ralphDir, tasksPath);
    return { mode: 'status', output: dashboard, completed: true, executionRoot, factoryRoot, targetRoot, changeName: change.name };
  }

  if (options.addContext !== undefined && options.addContext !== null) {
    miniRalph.addContext(ralphDir, options.addContext);
    return {
      mode: 'add-context',
      output: `Added pending context to ${path.join(ralphDir, 'ralph-context.md')}`,
      completed: true,
      executionRoot,
      factoryRoot,
      targetRoot,
      changeName: change.name,
    };
  }

  if (options.clearContext) {
    miniRalph.clearContext(ralphDir);
    return {
      mode: 'clear-context',
      output: 'Cleared pending context.',
      completed: true,
      executionRoot,
      factoryRoot,
      targetRoot,
      changeName: change.name,
    };
  }

  // Mandatory static pre-scan before burning tokens (validates Scope paths against target executionRoot)
  const prescan = prescanTasks(executionRoot, tasksPath);
  if (options.prescanOnly) {
    return {
      mode: 'prescan',
      completed: prescan.ok,
      prescan,
      executionRoot,
      factoryRoot,
      targetRoot,
      changeName: change.name,
    };
  }

  if (!prescan.ok && !options.skipPrescan) {
    return {
      mode: 'build',
      completed: false,
      exitReason: 'prescan_failed',
      prescan,
      executionRoot,
      factoryRoot,
      targetRoot,
      changeName: change.name,
      worktree: worktreeInfo,
    };
  }

  const prdPath = options.promptFileOverride || buildPrdSnapshot(factoryRoot, execChangeDir, config);
  ensureTasksSymlink(ralphDir, tasksPath);

  const builderCfg = config.roles.builder || {};
  const builderModels = resolveRoleModels(builderCfg, options.models || options.model || '');
  const baseBranch = options.baseBranch || detectBaseBranch(targetRoot, config.project.baseBranch);
  const postTaskGate = createPostTaskGate(executionRoot, config, baseBranch, { ...options, factoryRoot });
  const tasksMode = options.tasksMode !== undefined ? Boolean(options.tasksMode) : true;
  const promptTemplatePath = ensurePromptTemplate(ralphDir, {
    tasksMode,
    isExternal,
    factoryRoot,
    executionRoot,
    tasksPath,
  });
  const runnerCfg = config.runner || {};
  if (!options.managedByPipeline) {
    updateLiveStatus(factoryRoot, change.name, { stage: 'BUILDING', error: null });
  }
  const prevCwd = process.cwd();
  const prevPwd = process.env.PWD;
  process.chdir(executionRoot);
  process.env.PWD = executionRoot;
  try {
    const runResult = await miniRalph.run({
      promptFile: prdPath,
      promptTemplate: promptTemplatePath,
      changeDir: execChangeDir,
      ralphDir,
      tasksFile: tasksPath,
      tasksMode,
      commitMessage: options.commitMessage || '',
      maxIterations: options.maxIterations || builderCfg.maxIterations || 50,
      stallThreshold: options.stallThreshold !== undefined ? options.stallThreshold : (builderCfg.stallThreshold ?? 3),
      noCommit: options.noCommit !== undefined ? options.noCommit : (builderCfg.autoCommit === false),
      selfHeal: options.selfHeal !== undefined ? options.selfHeal : (builderCfg.selfHeal !== false),
      selfHealMaxTries: options.selfHealMaxTries || builderCfg.selfHealMaxTries || 3,
      idleTimeoutMs: runnerCfg.idleTimeoutMs,
      maxSessionMs: runnerCfg.maxSessionMs,
      killGraceMs: runnerCfg.killGraceMs,
      model: builderModels[0] || '',
      models: builderModels,
      escalateOnRetry: builderCfg.escalateOnRetry !== false,
      postTaskGate,
      verbose: Boolean(options.verbose),
      quiet: Boolean(options.quiet),
      invoker: options.invoker,
    });

    if (!options.managedByPipeline) {
      const stage = runResult.completed
        ? 'BUILT'
        : runResult.exitReason === 'blocked_handoff'
          ? 'BLOCKED'
          : runResult.exitReason === 'provider_error'
            ? 'ERROR'
            : 'FAILED';
      updateLiveStatus(factoryRoot, change.name, { stage });
    }

    return {
      mode: 'build',
      completed: Boolean(runResult.completed),
      exitReason: runResult.exitReason,
      iterations: runResult.iterations,
      prescan,
      executionRoot,
      factoryRoot,
      targetRoot,
      changeName: change.name,
      ralphDir,
      worktree: worktreeInfo,
      raw: runResult,
    };
  } finally {
    process.chdir(prevCwd);
    if (prevPwd === undefined) delete process.env.PWD;
    else process.env.PWD = prevPwd;
  }
}

module.exports = {
  runBuild,
  ensureTasksSymlink,
};
