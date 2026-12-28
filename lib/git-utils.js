'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync, execSync } = require('node:child_process');

function runGit(args, { cwd = process.cwd(), allowFailure = false } = {}) {
  try {
    const stdout = execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
      maxBuffer: 25 * 1024 * 1024,
    });
    return { ok: true, stdout: stdout.trimEnd(), stderr: '', exitCode: 0 };
  } catch (err) {
    if (allowFailure) {
      return {
        ok: false,
        stdout: (err.stdout || '').toString().trimEnd(),
        stderr: (err.stderr || '').toString().trimEnd(),
        exitCode: typeof err.status === 'number' ? err.status : 1,
      };
    }
    const detail = (err.stderr || err.message || '').toString().trim();
    throw new Error(`git ${args.join(' ')} failed: ${detail}`);
  }
}

function isGitRepo(cwd = process.cwd()) {
  const res = runGit(['rev-parse', '--is-inside-work-tree'], { cwd, allowFailure: true });
  return res.ok && res.stdout.trim() === 'true';
}

function getRepoRoot(cwd = process.cwd()) {
  const res = runGit(['rev-parse', '--show-toplevel'], { cwd, allowFailure: true });
  return res.ok ? res.stdout.trim() : path.resolve(cwd);
}

function getCurrentBranch(cwd = process.cwd()) {
  const res = runGit(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd, allowFailure: true });
  return res.ok ? res.stdout.trim() : '';
}

function detectBaseBranch(cwd = process.cwd(), configured = 'main') {
  const candidates = [configured, 'main', 'master'].filter(Boolean);
  for (const branch of candidates) {
    const check = runGit(['rev-parse', '--verify', `refs/heads/${branch}`], { cwd, allowFailure: true });
    if (check.ok) return branch;
    const remoteCheck = runGit(['rev-parse', '--verify', `refs/remotes/origin/${branch}`], { cwd, allowFailure: true });
    if (remoteCheck.ok) return `origin/${branch}`;
  }
  return getCurrentBranch(cwd) || 'HEAD';
}

function hasCommits(cwd = process.cwd()) {
  return runGit(['rev-parse', '--verify', 'HEAD'], { cwd, allowFailure: true }).ok;
}

function hasGitIdentity(cwd = process.cwd()) {
  const name = runGit(['config', '--get', 'user.name'], { cwd, allowFailure: true });
  const email = runGit(['config', '--get', 'user.email'], { cwd, allowFailure: true });
  return {
    ok: Boolean(name.ok && name.stdout.trim() && email.ok && email.stdout.trim()),
    name: name.ok ? name.stdout.trim() : '',
    email: email.ok ? email.stdout.trim() : '',
  };
}

function isPathIgnored(cwd, relPath) {
  return runGit(['check-ignore', '-q', relPath], { cwd, allowFailure: true }).ok;
}

function bootstrapWorktreeDependencies(repoRoot, worktreePath, config = null) {
  const actions = [];
  const vcsCfg = (config && config.vcs) || {};
  const symlinkEnabled = vcsCfg.symlinkNodeModules !== false;

  if (symlinkEnabled) {
    const srcModules = path.join(repoRoot, 'node_modules');
    const dstModules = path.join(worktreePath, 'node_modules');
    const hasPkg = fs.existsSync(path.join(worktreePath, 'package.json'));
    if (hasPkg && fs.existsSync(srcModules) && !fs.existsSync(dstModules)) {
      if (isPathIgnored(worktreePath, 'node_modules')) {
        try {
          fs.symlinkSync(srcModules, dstModules, 'dir');
          actions.push('symlinked node_modules from target repo');
        } catch {}
      } else if (isPathIgnored(worktreePath, 'node_modules/')) {
        // Git's trailing-slash `node_modules/` rule ignores directories, not symlinks.
        // Create a real node_modules/ directory populated with entry symlinks so git status stays 100% clean.
        try {
          fs.mkdirSync(dstModules, { recursive: true });
          for (const entry of fs.readdirSync(srcModules)) {
            fs.symlinkSync(path.join(srcModules, entry), path.join(dstModules, entry));
          }
          actions.push('linked node_modules entries from target repo');
        } catch {
          try {
            fs.rmSync(dstModules, { recursive: true, force: true });
          } catch {}
        }
      }
    }
  }

  const setupCmd = vcsCfg.worktreeSetupCommand && String(vcsCfg.worktreeSetupCommand).trim();
  if (setupCmd) {
    execSync(setupCmd, { cwd: worktreePath, stdio: ['ignore', 'pipe', 'pipe'] });
    actions.push(`ran worktreeSetupCommand: ${setupCmd}`);
  }

  return actions;
}

function cleanupBootstrappedNodeModules(worktreePath) {
  try {
    const nmPath = path.join(worktreePath, 'node_modules');
    const stat = fs.lstatSync(nmPath);
    if (stat.isSymbolicLink()) {
      fs.unlinkSync(nmPath);
    } else if (stat.isDirectory()) {
      const entries = fs.readdirSync(nmPath);
      const allSymlinks = entries.length > 0 && entries.every((e) => {
        try {
          return fs.lstatSync(path.join(nmPath, e)).isSymbolicLink();
        } catch {
          return false;
        }
      });
      if (allSymlinks) {
        fs.rmSync(nmPath, { recursive: true, force: true });
      }
    }
  } catch {}
}

function getDiffText(cwd = process.cwd(), baseRef = null) {
  if (!hasCommits(cwd)) {
    return runGit(['diff'], { cwd, allowFailure: true }).stdout;
  }
  if (baseRef) {
    const mergeBase = runGit(['merge-base', baseRef, 'HEAD'], { cwd, allowFailure: true });
    if (mergeBase.ok && mergeBase.stdout.trim()) {
      const committed = runGit(['diff', `${mergeBase.stdout.trim()}...HEAD`], { cwd, allowFailure: true }).stdout;
      const working = runGit(['diff', 'HEAD'], { cwd, allowFailure: true }).stdout;
      if (working && working.trim()) {
        return [committed, working].filter(Boolean).join('\n');
      }
      return committed;
    }
  }
  const working = runGit(['diff', 'HEAD'], { cwd, allowFailure: true }).stdout;
  if (working.trim()) return working;
  return runGit(['show', '--format=', 'HEAD'], { cwd, allowFailure: true }).stdout;
}

function getChangedFiles(cwd = process.cwd(), baseRef = null) {
  const files = new Set();
  if (hasCommits(cwd) && baseRef) {
    const mergeBase = runGit(['merge-base', baseRef, 'HEAD'], { cwd, allowFailure: true });
    if (mergeBase.ok && mergeBase.stdout.trim()) {
      const committed = runGit(['diff', '--name-only', `${mergeBase.stdout.trim()}...HEAD`], {
        cwd,
        allowFailure: true,
      });
      if (committed.ok) {
        for (const line of committed.stdout.split('\n')) {
          if (line.trim()) files.add(line.trim());
        }
      }
    }
  }

  const status = runGit(['status', '--porcelain', '-uall'], { cwd, allowFailure: true });
  if (status.ok) {
    for (const line of status.stdout.split('\n')) {
      if (!line.trim()) continue;
      const raw = line.slice(3).trim();
      const target = raw.includes(' -> ') ? raw.split(' -> ').pop().trim() : raw;
      const unquoted = target.replace(/^"(.*)"$/, '$1');
      if (unquoted) files.add(unquoted);
    }
  }

  if (files.size === 0 && hasCommits(cwd)) {
    const headFiles = runGit(['diff-tree', '--no-commit-id', '--name-only', '-r', 'HEAD'], {
      cwd,
      allowFailure: true,
    });
    if (headFiles.ok) {
      for (const line of headFiles.stdout.split('\n')) {
        if (line.trim()) files.add(line.trim());
      }
    }
  }

  return Array.from(files).sort();
}

function listWorktrees(cwd = process.cwd()) {
  const res = runGit(['worktree', 'list', '--porcelain'], { cwd, allowFailure: true });
  if (!res.ok) return [];

  const entries = [];
  let current = null;
  for (const line of res.stdout.split('\n')) {
    if (line.startsWith('worktree ')) {
      if (current) entries.push(current);
      current = { path: line.slice('worktree '.length).trim(), head: '', branch: '', detached: false };
    } else if (line.startsWith('HEAD ') && current) {
      current.head = line.slice('HEAD '.length).trim();
    } else if (line.startsWith('branch ') && current) {
      current.branch = line.slice('branch '.length).trim().replace(/^refs\/heads\//, '');
    } else if (line === 'detached' && current) {
      current.detached = true;
    }
  }
  if (current) entries.push(current);
  return entries;
}

function resolveWorktreePath(repoRoot, config, changeName, factoryRoot = null) {
  const configuredRoot = config && config.vcs && config.vcs.worktreeRoot;
  const isExternal = Boolean(config && config.factory && config.factory.mode === 'external');
  if (configuredRoot && String(configuredRoot).trim()) {
    const base = isExternal && factoryRoot ? factoryRoot : repoRoot;
    return path.resolve(base, configuredRoot, changeName);
  }
  if (isExternal && factoryRoot) {
    return path.resolve(factoryRoot, 'worktrees', changeName);
  }
  const repoBase = path.basename(path.resolve(repoRoot));
  return path.resolve(repoRoot, '..', `.${repoBase}-worktrees`, changeName);
}

function createWorktree({
  repoRoot,
  worktreePath,
  branchName,
  baseRef = 'HEAD',
  config = null,
}) {
  if (!isGitRepo(repoRoot)) {
    throw new Error(
      `Cannot create Git worktree: "${repoRoot}" is not a Git repository. Initialize Git (\`git init && git add . && git commit -m "chore: initial commit"\`) or pass \`--no-worktree\`.`
    );
  }
  if (!hasCommits(repoRoot)) {
    throw new Error(
      `Cannot create Git worktree: repository "${repoRoot}" has no commits yet. Create an initial commit first (\`git add . && git commit -m "chore: initial commit"\`), or pass \`--no-worktree\` to run in-place.`
    );
  }

  const absWorktreePath = path.resolve(repoRoot, worktreePath);
  const allWorktrees = listWorktrees(repoRoot);
  const existing = allWorktrees.find(
    (w) => path.resolve(w.path) === absWorktreePath
  );
  if (existing && fs.existsSync(absWorktreePath)) {
    const bootstrapped = bootstrapWorktreeDependencies(repoRoot, absWorktreePath, config);
    return {
      created: false,
      reused: true,
      path: absWorktreePath,
      branch: existing.branch || branchName,
      bootstrapped,
    };
  }

  // If the target branch is already checked out in another live worktree, reuse it rather than crashing
  const sameBranchWt = allWorktrees.find(
    (w) => w.branch === branchName && fs.existsSync(w.path)
  );
  if (sameBranchWt) {
    const bootstrapped = bootstrapWorktreeDependencies(repoRoot, path.resolve(sameBranchWt.path), config);
    return {
      created: false,
      reused: true,
      path: path.resolve(sameBranchWt.path),
      branch: branchName,
      bootstrapped,
    };
  }

  // Prune stale git metadata if worktree was registered but directory vanished
  if (existing && !fs.existsSync(absWorktreePath)) {
    pruneWorktrees(repoRoot);
  }

  // Clean up orphaned empty directory if left behind from an interrupted run
  if (fs.existsSync(absWorktreePath)) {
    const entries = fs.readdirSync(absWorktreePath);
    if (entries.length === 0) {
      fs.rmdirSync(absWorktreePath);
    } else {
      throw new Error(
        `Worktree directory "${absWorktreePath}" already exists and is not empty (and not registered with git worktree). Remove it or run \`m-spec-and-loop worktree prune\`.`
      );
    }
  }

  fs.mkdirSync(path.dirname(absWorktreePath), { recursive: true });
  const branchExists = runGit(['rev-parse', '--verify', `refs/heads/${branchName}`], {
    cwd: repoRoot,
    allowFailure: true,
  }).ok;

  if (branchExists) {
    runGit(['worktree', 'add', absWorktreePath, branchName], { cwd: repoRoot });
  } else {
    runGit(['worktree', 'add', '-b', branchName, absWorktreePath, baseRef], { cwd: repoRoot });
  }

  const bootstrapped = bootstrapWorktreeDependencies(repoRoot, absWorktreePath, config);

  return {
    created: true,
    reused: false,
    path: absWorktreePath,
    branch: branchName,
    bootstrapped,
  };
}

function removeWorktree({ repoRoot, worktreePath, force = false }) {
  const absWorktreePath = path.resolve(repoRoot, worktreePath);
  // Clean up auto-linked node_modules first so removal never touches target repo dependencies
  cleanupBootstrappedNodeModules(absWorktreePath);
  const args = ['worktree', 'remove'];
  if (force) args.push('--force');
  args.push(absWorktreePath);
  return runGit(args, { cwd: repoRoot, allowFailure: true });
}

function pruneWorktrees(repoRoot) {
  return runGit(['worktree', 'prune'], { cwd: repoRoot, allowFailure: true });
}

function applyPatch(cwd, patchPath) {
  return runGit(['apply', '--whitespace=nowarn', patchPath], { cwd, allowFailure: true });
}

module.exports = {
  runGit,
  isGitRepo,
  getRepoRoot,
  getCurrentBranch,
  detectBaseBranch,
  hasCommits,
  hasGitIdentity,
  isPathIgnored,
  bootstrapWorktreeDependencies,
  cleanupBootstrappedNodeModules,
  getDiffText,
  getChangedFiles,
  listWorktrees,
  resolveWorktreePath,
  createWorktree,
  removeWorktree,
  pruneWorktrees,
  applyPatch,
};
