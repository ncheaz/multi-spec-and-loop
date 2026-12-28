'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFileSync } = require('node:child_process');
const { PACKAGE_ROOT, loadConfig } = require('./config');
const { readJson, copyDirRecursive, ensureDir } = require('./fs-utils');

const SKILLS_SOURCE_DIR = path.join(PACKAGE_ROOT, 'skills');
const MANIFEST_PATH = path.join(SKILLS_SOURCE_DIR, 'manifest.json');

function loadManifest() {
  return readJson(MANIFEST_PATH, { version: '1.0.0', upstreams: {}, skills: [] });
}

function listBundledSkills({ role = null } = {}) {
  const manifest = loadManifest();
  return manifest.skills.filter((s) => !role || s.role === role || s.role === 'all');
}

function installSkills(projectRoot, { targetDir = null, overwrite = true, only = null } = {}) {
  const config = loadConfig(projectRoot);
  const destRoot = path.resolve(projectRoot, targetDir || config.project.skillsDir || '.agents/skills');
  ensureDir(destRoot);

  const manifest = loadManifest();
  const filterSet = Array.isArray(only) && only.length > 0 ? new Set(only) : null;
  const installed = [];
  const skipped = [];

  for (const skill of manifest.skills) {
    if (filterSet && !filterSet.has(skill.name)) continue;
    const src = path.join(SKILLS_SOURCE_DIR, skill.name);
    if (!fs.existsSync(src)) {
      skipped.push({ name: skill.name, reason: 'missing_source' });
      continue;
    }
    const dest = path.join(destRoot, skill.name);
    if (!overwrite && fs.existsSync(dest)) {
      skipped.push({ name: skill.name, reason: 'exists' });
      continue;
    }
    copyDirRecursive(src, dest, { overwrite });
    installed.push({
      name: skill.name,
      source: skill.source,
      mode: skill.mode,
      role: skill.role,
      dest,
    });
  }

  return { destRoot, installed, skipped };
}

function auditInstalledSkills(projectRoot, { targetDir = null } = {}) {
  const config = loadConfig(projectRoot);
  const destRoot = path.resolve(projectRoot, targetDir || config.project.skillsDir || '.agents/skills');
  const manifest = loadManifest();
  const missing = [];
  const present = [];

  for (const skill of manifest.skills) {
    const skillMd = path.join(destRoot, skill.name, 'SKILL.md');
    if (fs.existsSync(skillMd)) {
      present.push(skill.name);
    } else {
      missing.push(skill.name);
    }
  }

  return {
    destRoot,
    totalBundled: manifest.skills.length,
    present,
    missing,
    healthy: missing.length === 0,
  };
}

function syncUpstreamSkills({ targetDir = null, projectRoot = process.cwd(), dryRun = false } = {}) {
  const config = loadConfig(projectRoot);
  const destRoot = path.resolve(projectRoot, targetDir || config.project.skillsDir || '.agents/skills');
  const manifest = loadManifest();
  const pstackUpstream = manifest.upstreams && manifest.upstreams.pstack;
  if (!pstackUpstream || !pstackUpstream.repo) {
    throw new Error('skills sync: no upstream pstack repository configured in manifest.json');
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'msl-skills-sync-'));
  const updated = [];
  const missingUpstream = [];

  try {
    execFileSync('git', ['clone', '--depth', '1', '--branch', pstackUpstream.branch || 'main', pstackUpstream.repo, tmpDir], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    for (const skill of manifest.skills) {
      if (skill.source !== 'pstack' || skill.mode !== 'verbatim') continue;
      const upstreamSkillDir = path.join(tmpDir, skill.upstreamPath || path.join('skills', skill.name));
      if (!fs.existsSync(upstreamSkillDir)) {
        missingUpstream.push(skill.name);
        continue;
      }
      const destSkillDir = path.join(destRoot, skill.name);
      if (!dryRun) {
        copyDirRecursive(upstreamSkillDir, destSkillDir, { overwrite: true });
      }
      updated.push({ name: skill.name, from: pstackUpstream.repo, dest: destSkillDir });
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  return { destRoot, dryRun, updated, missingUpstream };
}

module.exports = {
  SKILLS_SOURCE_DIR,
  MANIFEST_PATH,
  loadManifest,
  listBundledSkills,
  installSkills,
  auditInstalledSkills,
  syncUpstreamSkills,
};
