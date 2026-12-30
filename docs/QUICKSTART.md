# Quick Start — `multi-spec-and-loop` (`m-spec-and-loop`)

> **An unattended (AFK), multi-agent software factory for OpenCode.**
> Turn structured OpenSpec changes into verified, reviewed pull requests — overnight or in parallel — without polluting your codebase.

---

## What Is This?

`multi-spec-and-loop` (`m-spec-and-loop`) wraps **OpenSpec**, an evolved **Mini Ralph** iteration loop, **plain Git worktrees**, **Chrome DevTools MCP**, and **deterministic architectural guardrails** into a single CLI that executes changes through **three isolated OpenCode roles**:

```text
OpenSpec Change ──▶ [1. Builder] ──▶ [2. Runtime Verifier] ──▶ [3. Isolated Reviewer] ──▶ Evidence Packet & PR
                    (Mini Ralph,     (Fresh session +           (Zero-token guardrails +
                     1 task/iter,     Chrome DevTools MCP,       risk tier + fresh diff
                     post-task gate)  screenshots & logs)        review >= 80% confidence)
                           ▲                   │                          │
                           └───────── Automatic bounded fix loop ─────────┘
```

Every role runs in a **fresh OpenCode session**. The agent that writes the code never verifies or reviews its own work.

---

## Why Does It Exist?

Single-session AI coding works well interactively, but breaks down when left unattended (AFK / overnight):

| Overnight Failure Mode | How `m-spec-and-loop` Prevents It |
| :--- | :--- |
| **Guessing & scope drift** | **OpenSpec** forces product and design decisions upfront into small, self-validating `- [ ]` tasks (`--prescan` blocks ambiguous or manual mid-loop tasks before burning tokens). |
| **Hallucinated "it works"** | **Runtime Verifier** boots your app on an ephemeral port, drives real user journeys from your **Feature Map** via **Chrome DevTools MCP**, checks zero console/network errors, and rejects `PASS` verdicts that lack on-disk proof artifacts. |
| **Self-grading & subtle regressions** | **Isolated Reviewer** runs deterministic `.factory/guardrails.json` rules first (zero LLM tokens), scores diff risk (`low` / `medium` / `high`), and audits the diff in a fresh session (dropping noise `< 80%` confidence). |
| **Repo & branch clutter** | Defaults to **External Factory Mode** (`../<project>_factory`): your target repo gets **zero** factory files, and each spec runs in an isolated Git worktree on branch `factory/<change>`. |
| **Quota limits & silent hangs** | Supports per-role fallback model lists, process-group idle watchdogs, crash-aware live status, and clean `BLOCKED_HANDOFF` notes. |

---

## When to Use It (and When Not To)

| Great Fit | Overkill (Use Interactive Coding Instead) |
| :--- | :--- |
| Multi-task features or refactors you want executed unattended (AFK / overnight). | One-line typo fixes or tiny ad-hoc edits. |
| Running **2+ independent features in parallel** via isolated Git worktrees. | Exploratory prototyping where you don't know what you want to build yet. |
| Existing or shared repositories where PR diffs must stay **100% pure product code** (External mode). | Repos with zero automated tests and no way to observe runtime behavior yet. |
| Teams enforcing repeatable quality bars (guardrails, live browser proofs, risk-tiered reviews). | Quick one-off scripts you will throw away today. |

---

## Factory Placement: External (Default) vs Hosted

When you run `m-spec-and-loop init` inside `foobar/`:

- **`external` *(default, recommended)*** — Leaves `foobar/` **100% untouched** (zero added files, pure code-only PRs). Creates an auto-git-initialized sibling `../foobar_factory/` holding `.factory/`, `openspec/`, `AGENTS.md`, `opencode.json`, `.agents/skills/`, and `worktrees/<change>/`.
  - **Where to run commands:** Author OpenSpec changes (`openspec new change ...`) inside `../foobar_factory/`. Run any `m-spec-and-loop` command from **either** `foobar_factory/` *(recommended)* or `foobar/` *(auto-detected)*.
- **`hosted` (`--mode hosted`)** — Stores all factory assets directly inside `foobar/` (worktrees live in sibling `../.foobar-worktrees/<change>`). Best for solo/greenfield repos that want specs and CI versioned alongside product code.

---

## Why Each Factory Asset Exists

`m-spec-and-loop init` creates a small, intentional set of assets (and checks their completeness via `doctor`):

| Asset | Why It Exists |
| :--- | :--- |
| **`.factory/config.json`** | Stores surface (`web`/`fullstack`/`api`/`cli`/`library`), test/start commands, readiness URL, and per-role OpenCode fallback models. |
| **`.factory/feature-map/`** | Tells the Runtime Verifier *which* routes/commands to exercise and *what* observable proof to save — without it, browser verification is blind. |
| **`.factory/guardrails.json`** | Deterministic zero-token rules ("Dune"): forbidden patterns, module import boundaries, lint/typecheck commands, and high-risk path globs. Runs after every Builder task and before Review. |
| **`.factory/rules/architecture.md` & `security.md`** | Concise subsystem invariants and security policies fed to Builder and Reviewer. |
| **`openspec/config.yaml` & `OPENSPEC-RALPH-BP.md`** | Enforces AFK-safe OpenSpec task contracts: self-validated tasks, deferred minor polish in `.ralph/NOTES.md`, manual-only items at the end (`- [op]`), and strict `BLOCKED_HANDOFF` boundaries. |
| **`opencode.json`** | Wires headless `chrome-devtools-mcp` into OpenCode (automatically inherited by external worktrees in `foobar_factory/worktrees/`). |
| **`AGENTS.md`** | Lean (`<= 80` lines) Agent Operating Manual linking to your Feature Map, guardrails, and commands (coexists with any native `AGENTS.md`/`CLAUDE.md` in your target repo). |
| **`.agents/skills/`** | 23 bundled offline skills (verification, multi-lens review, interrogation, TDD, harness upkeep). |

---

## 5-Minute Walkthrough

### 1. Install Prerequisites

Requires **Node.js `>= 24`**, **Git**, **OpenCode**, **OpenSpec**, and (for web/fullstack UI verification) **Chrome or Chromium**:

```bash
npm install -g @fission-ai/openspec opencode-ai multi-spec-and-loop
```

Make sure OpenCode is authenticated (or has a configured provider/API key) and Git has your author identity set (`git config --global user.name` & `user.email`).

### 2. Guided Factory Setup

Run `init` inside your target repository (e.g., `foobar/`):

```bash
cd foobar
m-spec-and-loop init
```

- Press **Enter** to accept smart auto-detected defaults (stack, package manager, test/start/lint/typecheck scripts, framework port, owning directories, and `external` placement).
- In Step 3, choose **`auto`** to let OpenCode read-only inspect your codebase and auto-discover your Feature Map (routes, CLI commands, owning paths, and Chrome DevTools MCP recipes) — or skip and run `m-spec-and-loop feature-map generate` anytime later.
- At the end, `init` automatically runs a **Readiness Check** highlighting any missing tools or incomplete assets (with *Why* and *Fix*), plus tailored next steps.
- Need zero prompts? Run `m-spec-and-loop init --yes --auto-map` (external + auto-discovered Feature Map) or `m-spec-and-loop init --yes --mode hosted --auto-map` (pass `--deterministic-only` for zero-LLM static discovery).

Verify everything anytime with:

```bash
m-spec-and-loop doctor
```

> **Note for brand-new repos:** Git worktrees require at least one commit in your target repo (`git add . && git commit -m "chore: initial commit"`).

### 3. Author & Pre-Scan an OpenSpec Change

In **external mode** (default), author specs inside `../foobar_factory`:

```bash
cd ../foobar_factory
openspec new change add-search-filters
```

*(In **hosted mode**, run `openspec new change add-search-filters` directly inside `foobar/`.)*

Fill in `proposal.md`, `design.md`, `specs/*/spec.md`, and `tasks.md` following `openspec/OPENSPEC-RALPH-BP.md` (tip: use `/interrogate` or `/factory-openspec-author` in OpenCode to draft loop-safe specs).

Every implementer checkbox in `tasks.md` should be self-contained and machine-verifiable:

```markdown
- [ ] **1.1 Add query filter helper**
  - Scope: `src/search.js` (new), `tests/search.test.js` (new)
  - Change: Implement `filterItems(items, query)` with case-insensitive matching.
  - Done when:
    - `npm test` exits 0
  - Stop and hand off if:
    - Existing search API signature conflicts with `proposal.md`
```

Move human-only checks to the bottom under `## Manual verification (operator-only, post-loop)` using `- [op]` bullets (never `- [ ]`).

Always validate **before** launching an overnight run:

```bash
openspec validate add-search-filters --strict
m-spec-and-loop build --change add-search-filters --prescan
```

### 4. Run the 3-Role Factory Pipeline

Launch a single spec (works from **either** `foobar_factory/` or `foobar/`):

```bash
m-spec-and-loop run --change add-search-filters
```

Or run **multiple specs in parallel**, each in its own Git worktree and ephemeral verification port:

```bash
m-spec-and-loop run --changes add-search-filters,export-csv --concurrency 2
```

Add `--open-pr` to automatically open a GitHub PR populated with the full Evidence Packet when all 3 roles pass (requires `gh`).

### 5. Monitor Live & Review Morning Evidence

Open the zero-server static HTML monitor in your browser (auto-updates at every pipeline stage with a 5s auto-refresh toggle):

```bash
m-spec-and-loop dashboard --open
```

When the run finishes, inspect the unified acceptance packet:

```bash
m-spec-and-loop report --change add-search-filters
```

Review screenshots, console/network status, risk tier (`AUTO_MERGE_ELIGIBLE` vs `HUMAN_REVIEW_REQUIRED`), deferred AFK notes (`.ralph/NOTES.md`), and your batched `- [op]` checklist — then merge branch `factory/add-search-filters`.

---

## Overnight (AFK) Reliability Playbook

1. **Configure fallback models for quota/rate-limit resilience** in `.factory/config.json`:
   ```json
   "roles": {
     "builder":  { "models": ["provider/fast-primary", "provider/strong-backup"], "escalateOnRetry": true },
     "verifier": { "models": ["provider/verifier-primary", "provider/backup"] },
     "reviewer": { "models": ["provider/reviewer-primary", "provider/backup"] }
   }
   ```
2. **Keep `.factory/feature-map/` grounded automatically:** Run `m-spec-and-loop feature-map generate` (or `init --auto-map`) on existing repos to discover real routes, CLI commands, and Chrome DevTools MCP recipes read-only — pass `--deterministic-only` for zero-LLM static discovery, or `feature-map audit` to check path hygiene.
3. **Resuming after a `BLOCKED_HANDOFF`:** If a genuine blocker occurs overnight, Mini Ralph stops cleanly and saves the diagnosis to `openspec/changes/<change>/.ralph/HANDOFF.md`. Resolve the blocker (or inject guidance via `m-spec-and-loop build --change <change> --add-context "..."`) and re-run `m-spec-and-loop run --change <change>`.
4. **Prove your verifier with Skill Evals:** Don't trust a verification recipe until it passes on clean `HEAD` and catches a real injected bug:
   ```bash
   m-spec-and-loop eval init broken-search-submit
   # Put a realistic bug diff in .factory/evals/broken-search-submit/mutant.patch
   m-spec-and-loop eval
   ```
5. **Promote recurring mistakes into deterministic guardrails** (don't bloat `AGENTS.md`):
   ```bash
   m-spec-and-loop guardrails add --kind boundary --id no-ui-to-db --from "src/ui/**" --forbid-import "src/db"
   m-spec-and-loop maintain --fix
   m-spec-and-loop routine run verify-map-audit
   ```

---

## Troubleshooting & Readiness Quick Reference

| Symptom | Likely Cause | Fix |
| :--- | :--- | :--- |
| `No initialized software factory found` | Running in a directory without `.factory/config.json` or sibling `../<repo>_factory`. | Run `m-spec-and-loop init` (or pass `--factory <path>`). |
| `repository has no commits yet` | Target repo was just `git init`'d with 0 commits (worktrees need a base commit). | `git add . && git commit -m "chore: initial commit"`, or pass `--no-worktree`. |
| `Pre-scan rejected tasks.md` | Missing `- [ ]` checkboxes or `[manual]` step inside implementer section. | Run `m-spec-and-loop build --change <name> --prescan` to see exact line numbers. |
| `App failed readiness check` during `verify` | `startCommand` crashed on boot or ignored `$PORT`. | Check `app-server.log` in `.factory/evidence/<change>/verify-*/`; ensure your dev script honors `PORT` (or pass `--fixed-port`). |
| `Strict evidence gate failed` | Verifier returned `PASS` without saving any screenshot/log file in `evidenceDir`. | Check `verifier-transcript.log`, confirm `chrome-devtools-mcp` in `m-spec-and-loop doctor`, and verify Chrome/Chromium is installed. |
| Dashboard shows `INTERRUPTED` | Overnight worker was killed or crashed mid-stage. | Re-run `m-spec-and-loop run --change <name>` to resume cleanly from the last completed task. |
| Worktree tests fail with missing deps | Target repo had no `node_modules` installed or uses custom setup. | Run `npm install` in target repo (auto-symlinked into worktrees) or set `vcs.worktreeSetupCommand` in `.factory/config.json`. |

---

## See a Complete Real-World Example

Want to see an entire project built from one prompt through external factory setup, OpenSpec validation, parallel execution, Chrome DevTools MCP proofs, isolated reviews, and stacked PRs? Read the [Sample Autonomous Software Factory Walkthrough](./SAMPLE-FACTORY.md).
