'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { resolveWorkspace } = require('../config');
const { listWorktrees, resolveWorktreePath } = require('../git-utils');
const { listChanges } = require('../openspec');
const { auditHarness } = require('./maintain');
const { parseTasksBreakdown, findLatestReportInDir } = require('./report');
const { ensureDir, readJson, writeJsonAtomic, readText, writeTextAtomic, slugify } = require('../fs-utils');

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === 'EPERM');
  }
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function getLiveStatusPath(repoRoot) {
  return path.join(repoRoot, '.factory', 'live-status.json');
}

function getLiveStatusDir(repoRoot) {
  return path.join(repoRoot, '.factory', 'live-status');
}

function readLiveStatus(repoRoot) {
  const legacy = readJson(getLiveStatusPath(repoRoot), { updatedAt: null, changes: {} }, { ignoreParseError: true });
  const merged = {
    updatedAt: legacy && legacy.updatedAt ? legacy.updatedAt : null,
    changes: { ...((legacy && legacy.changes) || {}) },
  };
  const dir = getLiveStatusDir(repoRoot);
  if (fs.existsSync(dir)) {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!ent.isFile() || !ent.name.endsWith('.json')) continue;
      const entry = readJson(path.join(dir, ent.name), null, { ignoreParseError: true });
      if (!entry || !entry.changeName) continue;
      const prev = merged.changes[entry.changeName];
      if (!prev || String(entry.updatedAt || '') >= String(prev.updatedAt || '')) {
        merged.changes[entry.changeName] = entry;
      }
      if (entry.updatedAt && (!merged.updatedAt || entry.updatedAt > merged.updatedAt)) {
        merged.updatedAt = entry.updatedAt;
      }
    }
  }
  return merged;
}

function updateLiveStatus(factoryRoot, changeName, patch = {}) {
  try {
    const ws = resolveWorkspace(factoryRoot, { factoryDir: patch.factoryDir });
    const root = ws.factoryRoot;
    const now = new Date().toISOString();
    const cleanPatch = { ...patch };
    delete cleanPatch.factoryDir;

    const perChangePath = path.join(getLiveStatusDir(root), `${slugify(changeName)}.json`);
    const existing = readJson(perChangePath, {}, { ignoreParseError: true }) || {};
    const entry = {
      ...existing,
      changeName,
      ...cleanPatch,
      pid: patch.pid !== undefined ? patch.pid : process.pid,
      updatedAt: now,
    };
    writeJsonAtomic(perChangePath, entry);

    // Keep legacy live-status.json updated atomically as an aggregated snapshot
    const snapshot = readLiveStatus(root);
    snapshot.updatedAt = now;
    snapshot.changes[changeName] = entry;
    writeJsonAtomic(getLiveStatusPath(root), snapshot);

    generateDashboard(root, { factoryDir: root });
  } catch {
    // Dashboard refresh must never crash a factory run
  }
}

function collectRecentRuns(repoRoot, limit = 15) {
  const runsDir = path.join(repoRoot, '.factory', 'runs');
  if (!fs.existsSync(runsDir)) return [];
  return fs.readdirSync(runsDir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => {
      const summaryFile = path.join(runsDir, d.name, 'summary.json');
      if (!fs.existsSync(summaryFile)) return null;
      const data = readJson(summaryFile, null, { ignoreParseError: true });
      if (!data) return null;
      return {
        runId: data.runId || d.name,
        changeName: data.changeName || (data.mode === 'multi-spec' ? `batch (${(data.results || []).length} specs)` : d.name),
        mode: data.mode || 'single',
        succeeded: Boolean(data.succeeded),
        timestamp: data.timestamp || new Date(fs.statSync(summaryFile).mtimeMs).toISOString(),
        verifyStatus: data.verify ? data.verify.status : null,
        reviewStatus: data.review ? data.review.status : null,
        mergeAction: data.review ? data.review.mergeAction : null,
        cycles: Array.isArray(data.cycles) ? data.cycles.length : 0,
        summaryFile,
      };
    })
    .filter(Boolean)
    .sort((a, b) => String(b.timestamp).localeCompare(String(a.timestamp)))
    .slice(0, limit);
}

function collectDashboardData(projectRoot, options = {}) {
  const ws = resolveWorkspace(projectRoot, { factoryDir: options.factoryDir });
  const { factoryRoot, targetRoot, isExternal, mode, config } = ws;
  const live = readLiveStatus(factoryRoot);
  const harness = auditHarness(factoryRoot, { factoryDir: factoryRoot });
  const worktrees = listWorktrees(targetRoot);
  const changes = listChanges(factoryRoot, config);
  const recentRuns = collectRecentRuns(factoryRoot);

  const changeCards = changes.map((c) => {
    const wtPath = resolveWorktreePath(targetRoot, config, c.name, factoryRoot);
    const hasWorktree = fs.existsSync(wtPath);
    const execRoot = hasWorktree ? wtPath : targetRoot;
    const execChangeDir = isExternal
      ? c.dir
      : path.join(execRoot, path.relative(factoryRoot, c.dir));
    const ralphDir = path.join(execChangeDir, '.ralph');

    const tasks = parseTasksBreakdown(readText(path.join(execChangeDir, 'tasks.md')));
    const loopState = readJson(path.join(ralphDir, 'ralph-loop.state.json'), null, { ignoreParseError: true });
    const loopHistory = readJson(path.join(ralphDir, 'ralph-history.json'), [], { ignoreParseError: true });
    const errorsText = readText(path.join(ralphDir, 'errors.md')).trim();
    const handoffText = readText(path.join(ralphDir, 'HANDOFF.md')).trim();
    const notesText = readText(path.join(ralphDir, 'NOTES.md')).trim();

    const mainEvDir = path.join(factoryRoot, '.factory', 'evidence', c.name);
    const execEvDir = path.join(execRoot, '.factory', 'evidence', c.name);
    const verifyEntry =
      findLatestReportInDir(mainEvDir, 'verify-', 'verification-report.json') ||
      findLatestReportInDir(execEvDir, 'verify-', 'verification-report.json');
    const reviewEntry =
      findLatestReportInDir(mainEvDir, 'review-', 'review-report.json') ||
      findLatestReportInDir(execEvDir, 'review-', 'review-report.json');

    const verify = verifyEntry ? verifyEntry.data : null;
    const review = reviewEntry ? reviewEntry.data : null;
    const liveEntry = (live.changes && live.changes[c.name]) || null;

    // Derive unified overall status (detect stale PIDs so crashes don't appear stuck as Active,
    // and prefer newer standalone verify/review reports over an older terminal live-status entry).
    const activeStages = new Set(['INITIALIZING', 'BUILDING', 'VERIFYING', 'REVIEWING']);
    const liveSaysActive = Boolean(liveEntry && activeStages.has(liveEntry.stage));
    const liveProcessDead = liveSaysActive && liveEntry.pid && !isProcessAlive(liveEntry.pid);
    const latestReportTs = [verify && verify.timestamp, review && review.timestamp]
      .filter(Boolean)
      .sort()
      .pop() || '';
    const liveIsSuperseded = Boolean(
      liveEntry &&
      (!liveSaysActive || liveProcessDead) &&
      latestReportTs &&
      liveEntry.updatedAt &&
      latestReportTs > liveEntry.updatedAt
    );
    const effectiveLive = liveIsSuperseded ? null : liveEntry;

    let stage = 'IDLE';
    let category = 'pending';
    if (liveSaysActive && !liveProcessDead) {
      stage = liveEntry.stage;
      category = 'active';
    } else if ((liveProcessDead && !liveIsSuperseded) || (effectiveLive && effectiveLive.stage === 'INTERRUPTED')) {
      stage = 'INTERRUPTED';
      category = 'error';
    } else if (loopState && loopState.active) {
      stage = 'BUILDING';
      category = 'active';
    } else if (
      (effectiveLive && effectiveLive.stage === 'ERROR') ||
      (verify && verify.status === 'ERROR') ||
      (review && review.status === 'ERROR')
    ) {
      stage = 'ERROR';
      category = 'error';
    } else if (
      (effectiveLive && effectiveLive.stage === 'BLOCKED') ||
      (loopState && loopState.exitReason === 'blocked_handoff')
    ) {
      stage = 'BLOCKED';
      category = 'error';
    } else if (
      (effectiveLive && effectiveLive.stage === 'FAILED') ||
      (verify && verify.status === 'FAIL') ||
      (review && review.status === 'CHANGES_REQUESTED') ||
      (loopState && loopState.exitReason && !['completion_promise'].includes(loopState.exitReason) && !loopState.completedAt)
    ) {
      stage = 'FAILED';
      category = 'error';
    } else if (
      (effectiveLive && effectiveLive.stage === 'PASSED') ||
      (verify && verify.passed && (!review || review.passed)) ||
      (tasks.total > 0 && tasks.completed.length === tasks.total && !verify && !review)
    ) {
      stage = verify && verify.passed && review && review.passed ? 'PASSED' : 'BUILT';
      category = 'completed';
    }

    const screenshots = verify && Array.isArray(verify.verifiedEvidenceFiles)
      ? verify.verifiedEvidenceFiles.filter((f) => /\.(png|jpe?g|webp)$/i.test(f))
      : [];

    const errorItems = [];
    if (liveProcessDead && !liveIsSuperseded) {
      errorItems.push(`Worker process (pid ${liveEntry.pid}) exited unexpectedly during ${liveEntry.stage}. Re-run \`m-spec-and-loop run --change ${c.name}\` to resume.`);
    }
    if (effectiveLive && effectiveLive.error) {
      errorItems.push(`Pipeline error: ${effectiveLive.error}`);
    }
    if (verify && verify.providerError) errorItems.push(`Verifier provider error: ${verify.providerError}`);
    if (review && review.providerError) errorItems.push(`Reviewer provider error: ${review.providerError}`);
    if (verify && Array.isArray(verify.failures)) {
      for (const f of verify.failures) errorItems.push(`Verify: ${f}`);
    }
    if (review && review.guardrails && Array.isArray(review.guardrails.violations)) {
      for (const v of review.guardrails.violations) {
        errorItems.push(`Guardrail [${v.severity}] ${v.id} (${v.file}:${v.line}): ${v.message}`);
      }
    }
    if (review && Array.isArray(review.findings)) {
      for (const f of review.findings) {
        errorItems.push(`Review [${f.severity} ${f.confidence}%] ${f.file}:${f.line || 1} — ${f.title}`);
      }
    }
    if (handoffText) errorItems.push(`Handoff note recorded in .ralph/HANDOFF.md`);
    if (errorsText && errorItems.length === 0) errorItems.push(`Builder error log recorded in .ralph/errors.md`);

    const packetMdPath = path.join(mainEvDir, 'evidence-packet.md');

    return {
      name: c.name,
      stage,
      category,
      hasWorktree,
      worktreePath: hasWorktree ? wtPath : null,
      branch: hasWorktree ? `${config.vcs.branchPrefix || 'factory/'}${c.name}` : config.project.baseBranch,
      tasks,
      loop: loopState
        ? {
            active: Boolean(loopState.active),
            iteration: loopState.iteration || (Array.isArray(loopHistory) ? loopHistory.length : 0),
            exitReason: loopState.exitReason || null,
            completedAt: loopState.completedAt || null,
          }
        : null,
      live: liveEntry,
      verify: verify
        ? {
            status: verify.status,
            passed: verify.passed,
            summary: verify.summary,
            targetUrl: verify.targetUrl,
            allocatedPort: verify.allocatedPort || null,
            modelUsed: verify.modelUsed || null,
            consoleErrors: (verify.consoleErrors || []).length,
            networkErrors: (verify.networkErrors || []).length,
            evidenceCount: (verify.verifiedEvidenceFiles || []).length,
            evidenceDir: verify.evidenceDir,
            screenshots,
          }
        : null,
      review: review
        ? {
            status: review.status,
            passed: review.passed,
            mergeAction: review.mergeAction,
            riskTier: review.risk ? review.risk.tier : 'unknown',
            modelUsed: review.modelUsed || null,
            guardrailsOk: review.guardrails ? review.guardrails.ok : true,
            findingsCount: (review.findings || []).length,
            summary: review.summary,
            evidenceDir: review.evidenceDir,
          }
        : null,
      errors: errorItems,
      errorsTail: errorsText ? errorsText.slice(-1200) : '',
      handoffTail: handoffText ? handoffText.slice(-1200) : '',
      notesTail: notesText ? notesText.slice(-1200) : '',
      evidencePacketPath: fs.existsSync(packetMdPath) ? packetMdPath : null,
    };
  });

  const summary = {
    totalSpecs: changeCards.length,
    activeCount: changeCards.filter((c) => c.category === 'active').length,
    completedCount: changeCards.filter((c) => c.category === 'completed').length,
    errorCount: changeCards.filter((c) => c.category === 'error').length,
    pendingCount: changeCards.filter((c) => c.category === 'pending').length,
  };

  return {
    generatedAt: new Date().toISOString(),
    projectName: config.project.name || path.basename(targetRoot),
    surface: config.project.surface || 'web',
    mode,
    factoryRoot,
    targetRoot,
    repoRoot: targetRoot,
    summary,
    harness: {
      ok: harness.ok,
      agentsLineCount: harness.agentsLineCount,
      agentsMaxLines: harness.agentsMaxLines,
      featureCount: harness.featureMap.featureCount,
      skillsInstalled: harness.skillsAudit.present.length,
      skillsTotal: harness.skillsAudit.totalBundled,
      chromeMcpWired: harness.chromeMcpWired,
      findingsCount: harness.findings.length,
      findings: harness.findings.slice(0, 10),
    },
    worktrees,
    changes: changeCards,
    recentRuns,
  };
}

function badgeClass(status) {
  const s = String(status || '').toUpperCase();
  if (['PASS', 'PASSED', 'APPROVED', 'AUTO_MERGE_ELIGIBLE', 'HEALTHY', 'BUILT', 'LOW'].includes(s)) return 'ok';
  if (['BUILDING', 'VERIFYING', 'REVIEWING', 'INITIALIZING', 'MEDIUM', 'HUMAN_REVIEW_REQUIRED'].includes(s)) return 'warn';
  if (['FAIL', 'FAILED', 'ERROR', 'INTERRUPTED', 'BLOCKED', 'CHANGES_REQUESTED', 'HIGH'].includes(s)) return 'err';
  return 'muted';
}

function renderDashboardHtml(data) {
  const anyActive = data.summary.activeCount > 0;
  const changeCardsHtml = data.changes.length === 0
    ? `<div class="empty">No OpenSpec changes found under <code>openspec/changes/</code>. Create one with <code>openspec new change &lt;name&gt;</code>.</div>`
    : data.changes.map((c) => {
        const pct = c.tasks.total > 0 ? Math.round((c.tasks.completed.length / c.tasks.total) * 100) : 0;
        const screenshotsHtml = c.verify && c.verify.screenshots.length > 0
          ? `<div class="shots">${c.verify.screenshots.map((s) =>
              `<a class="shot" href="file://${encodeURI(s)}" target="_blank"><img src="file://${encodeURI(s)}" alt="${escapeHtml(path.basename(s))}" /><span>${escapeHtml(path.basename(s))}</span></a>`
            ).join('')}</div>`
          : '';
        const errorsHtml = c.errors.length > 0
          ? `<div class="panel-err"><strong>Errors &amp; Findings (${c.errors.length})</strong><ul>${c.errors.map((e) => `<li>${escapeHtml(e)}</li>`).join('')}</ul></div>`
          : '';
        const notesHtml = c.notesTail
          ? `<details class="subdetail"><summary>Deferred AFK Notes (.ralph/NOTES.md)</summary><pre>${escapeHtml(c.notesTail)}</pre></details>`
          : '';
        const handoffHtml = c.handoffTail
          ? `<details class="subdetail"><summary>Operator Handoff (.ralph/HANDOFF.md)</summary><pre>${escapeHtml(c.handoffTail)}</pre></details>`
          : '';
        const opItemsHtml = c.tasks.operatorItems.length > 0
          ? `<details class="subdetail"><summary>Post-Loop Operator Checklist (${c.tasks.operatorItems.length})</summary><ul>${c.tasks.operatorItems.map((it) => `<li>${escapeHtml(it)}</li>`).join('')}</ul></details>`
          : '';
        const taskListHtml = `<details class="subdetail"><summary>Tasks (${c.tasks.completed.length}/${c.tasks.total} done)</summary><ul class="tasks">${
          c.tasks.completed.map((t) => `<li class="done">✓ ${escapeHtml(t)}</li>`).join('') +
          c.tasks.pending.map((t) => `<li class="todo">○ ${escapeHtml(t)}</li>`).join('')
        }</ul></details>`;

        return `
        <article class="card" data-category="${escapeHtml(c.category)}">
          <div class="card-head">
            <div>
              <h3>${escapeHtml(c.name)}</h3>
              <div class="meta">Branch: <code>${escapeHtml(c.branch)}</code>${c.worktreePath ? ` · Worktree: <code>${escapeHtml(c.worktreePath)}</code>` : ''}</div>
            </div>
            <div class="badges">
              <span class="badge ${badgeClass(c.stage)}">${escapeHtml(c.stage)}</span>
              ${c.review ? `<span class="badge ${badgeClass(c.review.riskTier)}">RISK: ${escapeHtml(String(c.review.riskTier).toUpperCase())}</span>` : ''}
              ${c.review ? `<span class="badge ${badgeClass(c.review.mergeAction)}">${escapeHtml(c.review.mergeAction)}</span>` : ''}
            </div>
          </div>

          <div class="progress-wrap">
            <div class="progress-bar"><div class="progress-fill" style="width:${pct}%"></div></div>
            <span class="progress-label">${c.tasks.completed.length}/${c.tasks.total} tasks (${pct}%)${c.loop ? ` · iter ${c.loop.iteration}` : ''}</span>
          </div>

          <div class="roles-grid">
            <div class="role-box">
              <div class="role-title">1. Builder (Mini Ralph)</div>
              <div>Status: <span class="badge ${badgeClass(c.loop && c.loop.completedAt ? 'PASSED' : c.stage)}">${escapeHtml(c.loop ? (c.loop.active ? 'RUNNING' : (c.loop.exitReason || 'IDLE')) : 'NOT STARTED')}</span></div>
            </div>
            <div class="role-box">
              <div class="role-title">2. Verifier (Chrome DevTools MCP)</div>
              <div>Status: <span class="badge ${badgeClass(c.verify ? c.verify.status : 'IDLE')}">${escapeHtml(c.verify ? c.verify.status : 'NOT RUN')}</span></div>
              ${c.verify ? `<div class="small">${c.verify.evidenceCount} artifacts · ${c.verify.consoleErrors} console err · ${c.verify.networkErrors} net err${c.verify.allocatedPort ? ` · port ${c.verify.allocatedPort}` : ''}</div>` : ''}
            </div>
            <div class="role-box">
              <div class="role-title">3. Isolated Reviewer</div>
              <div>Status: <span class="badge ${badgeClass(c.review ? c.review.status : 'IDLE')}">${escapeHtml(c.review ? c.review.status : 'NOT RUN')}</span></div>
              ${c.review ? `<div class="small">Guardrails: ${c.review.guardrailsOk ? 'PASS' : 'FAIL'} · Findings: ${c.review.findingsCount}${c.review.modelUsed ? ` · ${escapeHtml(c.review.modelUsed)}` : ''}</div>` : ''}
            </div>
          </div>

          ${errorsHtml}
          ${screenshotsHtml}
          ${taskListHtml}
          ${opItemsHtml}
          ${notesHtml}
          ${handoffHtml}
          ${c.evidencePacketPath ? `<div class="links"><a href="file://${encodeURI(c.evidencePacketPath)}" target="_blank">Open Operator Evidence Packet (evidence-packet.md)</a></div>` : ''}
        </article>`;
      }).join('\n');

  const runsRowsHtml = data.recentRuns.length === 0
    ? `<tr><td colspan="6" class="muted-cell">No pipeline runs recorded yet.</td></tr>`
    : data.recentRuns.map((r) => `
      <tr>
        <td><code>${escapeHtml(r.runId)}</code></td>
        <td><strong>${escapeHtml(r.changeName)}</strong></td>
        <td><span class="badge ${badgeClass(r.succeeded ? 'PASSED' : 'FAILED')}">${r.succeeded ? 'PASSED' : 'FAILED'}</span></td>
        <td><span class="badge ${badgeClass(r.verifyStatus || 'IDLE')}">${escapeHtml(r.verifyStatus || 'N/A')}</span></td>
        <td><span class="badge ${badgeClass(r.reviewStatus || 'IDLE')}">${escapeHtml(r.reviewStatus || 'N/A')}</span></td>
        <td>${escapeHtml(r.timestamp)}</td>
      </tr>`).join('');

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(data.projectName)} — Software Factory Dashboard</title>
  <style>
    :root { --bg:#0b1020; --surface:#121931; --surface2:#182140; --border:#263259; --text:#e6ecff; --muted:#95a4cc; --ok:#22c55e; --warn:#f59e0b; --err:#ef4444; --accent:#60a5fa; }
    * { box-sizing: border-box; }
    body { margin:0; font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif; background: var(--bg); color: var(--text); line-height: 1.5; }
    header { padding: 20px 28px; border-bottom: 1px solid var(--border); display:flex; flex-wrap:wrap; justify-content:space-between; align-items:center; gap:12px; background: var(--surface); }
    header h1 { margin:0; font-size: 1.35rem; letter-spacing: -0.01em; }
    .subtitle { color: var(--muted); font-size: 0.88rem; }
    .controls { display:flex; align-items:center; gap:10px; }
    button { background: var(--surface2); color: var(--text); border: 1px solid var(--border); border-radius: 8px; padding: 7px 12px; cursor:pointer; font-size:0.85rem; }
    button:hover { border-color: var(--accent); }
    button.active { background: #1d3566; border-color: var(--accent); }
    main { max-width: 1200px; margin: 0 auto; padding: 24px 20px 60px; }
    .stats { display:grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap: 12px; margin-bottom: 20px; }
    .stat { background: var(--surface); border: 1px solid var(--border); border-radius: 10px; padding: 14px 16px; }
    .stat .label { color: var(--muted); font-size: 0.78rem; text-transform: uppercase; letter-spacing: 0.05em; }
    .stat .val { font-size: 1.6rem; font-weight: 700; margin-top: 4px; }
    .harness-strip { display:flex; flex-wrap:wrap; gap:10px; margin-bottom:20px; background: var(--surface); border:1px solid var(--border); border-radius:10px; padding:12px 16px; font-size:0.86rem; align-items:center; }
    .filters { display:flex; gap:8px; margin-bottom:16px; flex-wrap:wrap; }
    .card { background: var(--surface); border: 1px solid var(--border); border-radius: 12px; padding: 18px; margin-bottom: 16px; }
    .card-head { display:flex; justify-content:space-between; align-items:flex-start; gap:12px; flex-wrap:wrap; }
    .card-head h3 { margin:0 0 4px; font-size:1.1rem; }
    .meta { color: var(--muted); font-size:0.82rem; }
    .badges { display:flex; gap:6px; flex-wrap:wrap; }
    .badge { display:inline-block; padding: 2px 8px; border-radius: 999px; font-size: 0.75rem; font-weight: 600; border: 1px solid transparent; }
    .badge.ok { background: rgba(34,197,94,0.14); color: #86efac; border-color: rgba(34,197,94,0.35); }
    .badge.warn { background: rgba(245,158,11,0.16); color: #fcd34d; border-color: rgba(245,158,11,0.35); }
    .badge.err { background: rgba(239,68,68,0.16); color: #fca5a5; border-color: rgba(239,68,68,0.35); }
    .badge.muted { background: rgba(148,163,184,0.14); color: #cbd5e1; border-color: rgba(148,163,184,0.3); }
    .progress-wrap { display:flex; align-items:center; gap:12px; margin: 14px 0; }
    .progress-bar { flex:1; height: 8px; background: var(--surface2); border-radius: 999px; overflow:hidden; }
    .progress-fill { height:100%; background: linear-gradient(90deg, #3b82f6, #22c55e); }
    .progress-label { font-size:0.82rem; color: var(--muted); white-space:nowrap; }
    .roles-grid { display:grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 10px; margin-bottom: 12px; }
    .role-box { background: var(--surface2); border: 1px solid var(--border); border-radius: 8px; padding: 10px 12px; }
    .role-title { font-size: 0.8rem; color: var(--muted); margin-bottom: 6px; font-weight: 600; }
    .small { font-size: 0.78rem; color: var(--muted); margin-top: 6px; }
    .panel-err { background: rgba(239,68,68,0.1); border: 1px solid rgba(239,68,68,0.35); border-radius: 8px; padding: 10px 14px; margin: 10px 0; font-size: 0.85rem; }
    .panel-err ul { margin: 6px 0 0; padding-left: 18px; }
    .shots { display:flex; gap:10px; flex-wrap:wrap; margin: 12px 0; }
    .shot { display:flex; flex-direction:column; gap:4px; text-decoration:none; color: var(--muted); font-size:0.75rem; background: var(--surface2); padding:6px; border-radius:8px; border:1px solid var(--border); width: 180px; }
    .shot img { width: 100%; height: 105px; object-fit: cover; border-radius: 4px; background:#000; }
    .subdetail { margin-top: 8px; background: var(--surface2); border: 1px solid var(--border); border-radius: 8px; padding: 8px 12px; font-size: 0.84rem; }
    .subdetail summary { cursor:pointer; font-weight: 600; }
    .subdetail pre { white-space: pre-wrap; font-size: 0.78rem; color: #dbeafe; margin: 8px 0 0; }
    ul.tasks { list-style:none; padding-left: 4px; margin: 8px 0 0; }
    ul.tasks li.done { color: #86efac; }
    ul.tasks li.todo { color: var(--muted); }
    .links { margin-top: 10px; font-size: 0.84rem; }
    .links a { color: var(--accent); }
    table { width:100%; border-collapse: collapse; background: var(--surface); border:1px solid var(--border); border-radius:10px; overflow:hidden; font-size:0.85rem; }
    th, td { text-align:left; padding: 10px 12px; border-bottom: 1px solid var(--border); }
    th { background: var(--surface2); color: var(--muted); font-size:0.78rem; text-transform:uppercase; }
    .empty, .muted-cell { color: var(--muted); padding: 20px; text-align:center; }
    code { background: rgba(96,165,250,0.12); padding: 1px 5px; border-radius: 4px; font-size: 0.84em; }
    h2 { font-size: 1.05rem; margin: 26px 0 12px; }
  </style>
</head>
<body>
  <header>
    <div>
      <h1>${escapeHtml(data.projectName)} — Software Factory Monitor</h1>
      <div class="subtitle">Mode: <code>${escapeHtml(data.mode || 'hosted')}</code> · Surface: <code>${escapeHtml(data.surface)}</code> · Target: <code>${escapeHtml(data.targetRoot || data.repoRoot)}</code>${data.mode === 'external' ? ` · Factory: <code>${escapeHtml(data.factoryRoot)}</code>` : ''} · Snapshot: ${escapeHtml(data.generatedAt)}</div>
    </div>
    <div class="controls">
      <button id="refresh-btn" type="button" onclick="window.location.reload()">Refresh Now</button>
      <button id="auto-btn" type="button"></button>
    </div>
  </header>

  <main>
    <section class="stats">
      <div class="stat"><div class="label">Total Specs</div><div class="val">${data.summary.totalSpecs}</div></div>
      <div class="stat"><div class="label">Active / Running</div><div class="val" style="color:var(--warn)">${data.summary.activeCount}</div></div>
      <div class="stat"><div class="label">Completed</div><div class="val" style="color:var(--ok)">${data.summary.completedCount}</div></div>
      <div class="stat"><div class="label">Errors / Attention</div><div class="val" style="color:var(--err)">${data.summary.errorCount}</div></div>
      <div class="stat"><div class="label">Git Worktrees</div><div class="val">${data.worktrees.length}</div></div>
    </section>

    <section class="harness-strip">
      <strong>Harness Health:</strong>
      <span class="badge ${badgeClass(data.harness.ok ? 'HEALTHY' : 'FAILED')}">${data.harness.ok ? 'HEALTHY' : 'NEEDS ATTENTION'}</span>
      <span>AGENTS.md: <code>${data.harness.agentsLineCount}/${data.harness.agentsMaxLines}</code> lines</span>
      <span>Feature Map: <code>${data.harness.featureCount}</code> feature(s)</span>
      <span>Skills: <code>${data.harness.skillsInstalled}/${data.harness.skillsTotal}</code></span>
      <span>Chrome DevTools MCP: <span class="badge ${badgeClass(data.harness.chromeMcpWired ? 'PASSED' : 'FAILED')}">${data.harness.chromeMcpWired ? 'WIRED' : 'MISSING'}</span></span>
      ${data.harness.findings && data.harness.findings.length > 0 ? `<details style="flex-basis:100%;margin-top:6px;"><summary style="cursor:pointer;color:var(--warn);">Harness warnings (${data.harness.findings.length}) — run <code>m-spec-and-loop doctor</code> or <code>maintain --fix</code></summary><ul style="margin:6px 0 0;padding-left:18px;color:var(--muted);">${data.harness.findings.map((f) => `<li><code>[${escapeHtml(String(f.severity || 'warn').toUpperCase())}]</code> ${escapeHtml(f.message)}</li>`).join('')}</ul></details>` : ''}
    </section>

    <section>
      <h2>OpenSpec Changes &amp; Live Pipeline Status</h2>
      <div class="filters">
        <button class="filter-btn active" data-filter="all">All (${data.summary.totalSpecs})</button>
        <button class="filter-btn" data-filter="active">Active (${data.summary.activeCount})</button>
        <button class="filter-btn" data-filter="completed">Completed (${data.summary.completedCount})</button>
        <button class="filter-btn" data-filter="error">Errors (${data.summary.errorCount})</button>
      </div>
      <div id="cards">
        ${changeCardsHtml}
      </div>
    </section>

    <section>
      <h2>Recent Pipeline Runs</h2>
      <table>
        <thead>
          <tr><th>Run ID</th><th>Change</th><th>Outcome</th><th>Verify</th><th>Review</th><th>Timestamp</th></tr>
        </thead>
        <tbody>
          ${runsRowsHtml}
        </tbody>
      </table>
    </section>
  </main>

  <script>
    (function () {
      const KEY = 'msl_dashboard_autorefresh';
      const defaultOn = ${anyActive ? 'true' : 'false'};
      let autoOn = localStorage.getItem(KEY);
      autoOn = autoOn === null ? defaultOn : autoOn === 'true';
      let timer = null;
      const autoBtn = document.getElementById('auto-btn');
      function syncAuto() {
        autoBtn.textContent = autoOn ? 'Auto-Refresh: ON (5s)' : 'Auto-Refresh: OFF';
        autoBtn.classList.toggle('active', autoOn);
        if (timer) clearInterval(timer);
        if (autoOn) timer = setInterval(() => window.location.reload(), 5000);
      }
      autoBtn.addEventListener('click', () => {
        autoOn = !autoOn;
        localStorage.setItem(KEY, String(autoOn));
        syncAuto();
      });
      syncAuto();

      document.querySelectorAll('.filter-btn').forEach((btn) => {
        btn.addEventListener('click', () => {
          document.querySelectorAll('.filter-btn').forEach((b) => b.classList.remove('active'));
          btn.classList.add('active');
          const f = btn.dataset.filter;
          document.querySelectorAll('#cards .card').forEach((card) => {
            card.style.display = (f === 'all' || card.dataset.category === f) ? '' : 'none';
          });
        });
      });
    })();
  </script>
</body>
</html>
`;
}

function generateDashboard(projectRoot, options = {}) {
  const ws = resolveWorkspace(projectRoot, { factoryDir: options.factoryDir });
  const data = collectDashboardData(ws.factoryRoot, { factoryDir: ws.factoryRoot });
  const htmlPath = path.resolve(options.out || path.join(ws.factoryRoot, '.factory', 'dashboard.html'));
  const jsonPath = path.join(path.dirname(htmlPath), 'dashboard-data.json');
  ensureDir(path.dirname(htmlPath));
  writeTextAtomic(htmlPath, renderDashboardHtml(data));
  writeJsonAtomic(jsonPath, data);

  if (options.open) {
    const opener = process.platform === 'darwin' ? 'open' : 'xdg-open';
    try {
      const child = execFile(opener, [htmlPath]);
      child.unref();
    } catch {}
  }

  return {
    htmlPath,
    jsonPath,
    url: `file://${htmlPath}`,
    data,
  };
}

module.exports = {
  collectDashboardData,
  renderDashboardHtml,
  generateDashboard,
  updateLiveStatus,
  readLiveStatus,
};
