# multi-spec-and-loop (`m-spec-and-loop`)

> **The Multi-Agent OpenSpec + Ralph Loop Software Factory for OpenCode.**
>
> Evolved from [`spec-and-loop`](https://www.npmjs.com/package/spec-and-loop) with plain Git worktree isolation, a 3-role **Builder → Runtime Verifier (Chrome DevTools MCP) → Isolated Reviewer** pipeline, deterministic architectural guardrails ("Dune"), Lauren Tan-style mutation **Skill Evals**, and Boris Cherny-style **Harness Maintenance & Scheduled Routines**.

[![Node.js >= 24](https://img.shields.io/badge/node-%3E%3D24.0.0-brightgreen.svg)](https://nodejs.org)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)

**[5-Minute Quick Start](./docs/QUICKSTART.md)** · **[Sample Autonomous Factory](./docs/SAMPLE-FACTORY.md)** · **[Ralph-Friendly OpenSpec Rules](./docs/OPENSPEC-RALPH-BP.md)** · **[Third-Party Skill Notices](./docs/THIRD-PARTY-NOTICES.md)**

---

## Why `multi-spec-and-loop`?

`spec-and-loop` solved long-running OpenSpec execution with a single-agent Mini Ralph loop and supervisor self-healing. Moving to a **state-of-the-art software factory** requires shifting focus from raw code generation to **verification, isolation, and deterministic governance**:

| Pillar | Inspiration | Implemented In `m-spec-and-loop` |
| :--- | :--- | :--- |
| **Inverse Trust Pyramid** | Lauren Tan (`@poteto`) | Architecture & deterministic `.factory/guardrails.json` rules first, runtime proofs second, lean `AGENTS.md` (< 80 lines) last. |
| **3-Role Isolated Pipeline** | Lauren Tan + Boris Cherny | Separate fresh OpenCode sessions for **Builder** (Mini Ralph), **Runtime Verifier** (Chrome DevTools MCP), and **Isolated Reviewer** — the model that writes code never grades itself. |
| **Plain Git Worktrees** | Multi-agent CI/CD best practice | Zero VCS friction: every spec runs in an isolated Git worktree (`../<repo>_factory/worktrees/<change>` in external mode, or `../.<repo>-worktrees/<change>` in hosted mode) on branch `factory/<change>`, with automatic gitignored `node_modules` linking and parallel execution (`--changes a,b --concurrency 2`). |
| **Feature Map Auto-Discovery** | Lauren Tan `create-verification-skill` | `m-spec-and-loop feature-map generate` (or `init --auto-map`) interviews your repo read-only via OpenCode (with a zero-LLM static fallback) to discover routes, CLI commands, owning paths, and Chrome DevTools MCP recipes automatically. |
| **Chrome DevTools MCP Proof** | Boris Cherny `/verify` + Lauren Tan | Boots your app, drives real user journeys via `chrome-devtools-mcp`, asserts zero console/network errors, persists screenshots/logs, and rejects hallucinated `PASS` verdicts without on-disk evidence. |
| **High-Signal Multi-Lens Review** | Anthropic `code-review` & `pr-review-toolkit` + Lauren Tan `interrogate` | Deterministic guardrails + risk tier (`low`/`medium`/`high`) + isolated diff review filtering findings `< 80%` confidence + `AUTO_MERGE_ELIGIBLE` vs `HUMAN_REVIEW_REQUIRED` verdicts. |
| **Mutation-Based Skill Evals** | Lauren Tan Skill Evals | `m-spec-and-loop eval` proves your verifier passes on clean `HEAD` AND actually catches a real injected bug (`mutant.patch`) before you trust it. |
| **Harness Upkeep & Routines** | Boris Cherny Routines + Lauren Tan `/correct` | `m-spec-and-loop maintain` audits `AGENTS.md` bloat, Feature Map drift, and recurring review critiques; `m-spec-and-loop routine` + weekly GitHub Actions cron keep the repo clean. |

---

## How the Software Factory Works

```mermaid
flowchart TD
    subgraph Setup["1. Guided Setup & Spec Authoring (foobar_factory/ or hosted)"]
        A["m-spec-and-loop init --auto-map\nGuided setup + built-in readiness check"]
        B["Feature Map Auto-Discovery\nRead-only repo interview -> .factory/feature-map/"]
        C["OpenSpec Change + Pre-scan\nopenspec new change & build --prescan"]
        A --> B --> C
    end

    subgraph Worktree["2. Isolated Git Worktree (branch: factory/{change} · pure product code diff)"]
        D["Role 1: Builder (Mini Ralph)\n1 fresh OpenCode session / task\nPost-task guardrail gate + per-task commit"]
        E["Role 2: Runtime Verifier\nFresh session · Ephemeral port\nChrome DevTools MCP + on-disk proof gate"]
        F["Role 3: Isolated Reviewer\nZero-token guardrails + Risk tier\nFresh diff audit (>= 80% confidence)"]
        G{"All Gates Passed?"}
        H["Bounded Fix Cycle\nStructured errors -> isolated fix pass\n(capped at maxFixCycles)"]
        I["Clean Stop / Handoff\nBLOCKED_HANDOFF · Quota fail-fast · Watchdog"]

        D --> E --> F --> G
        G -- "Fail (cycles left)" --> H --> D
        G -- "Blocked / Cap hit" --> I
    end

    subgraph Delivery["3. Morning Delivery & Continuous Upkeep"]
        J["Evidence Packet + Static HTML Dashboard\n.factory/dashboard.html & evidence-packet.md"]
        K["PR / Merge Decision\nAUTO_MERGE_ELIGIBLE vs HUMAN_REVIEW_REQUIRED"]
        L["Harness Maintenance Loop\nguardrails add · eval · maintain · routine"]
        J --> K --> L
    end

    C --> D
    G -- "Pass" --> J
    I --> J
    L -. "Promote repeat critiques & refresh map" .-> Setup
```

> **See a real end-to-end autonomous build:** Read [docs/SAMPLE-FACTORY.md](./docs/SAMPLE-FACTORY.md) to trace how a single prompt built ***Lawnfall: Plants vs. Zombies 3D Tetris*** ([`ncheaz/pvz-tetris-3d`](https://github.com/ncheaz/pvz-tetris-3d) + external factory [`ncheaz/pvz-tetris-3d_factory`](https://github.com/ncheaz/pvz-tetris-3d_factory)) from factory setup and OpenSpec authoring through parallel worktrees, Chrome DevTools MCP verification, isolated multi-lens review, mutation Skill Evals, and merged stacked PRs.

---

## Installation

```bash
npm install -g multi-spec-and-loop
```

### Prerequisites

- **Node.js `>= 24.0.0`** (Linux or macOS)
- **Git** (plain Git with worktree support)
- **OpenCode CLI**: `npm install -g opencode-ai` (or `curl -fsSL https://opencode.ai/install | bash`)
- **OpenSpec CLI**: `npm install -g @fission-ai/openspec`
- **Google Chrome or Chromium** (used by `chrome-devtools-mcp` via `npx -y chrome-devtools-mcp@latest`)
- Optional: **GitHub CLI (`gh`)** for `--pr` review comments and `--open-pr` creation, **Docker** for `Dockerfile.factory` ephemeral cloud sandboxes.

Verify everything with:

```bash
m-spec-and-loop doctor
```

---

## Starting a Software Factory (External Default vs Hosted)

Run `m-spec-and-loop init` inside any existing or new repository (e.g. `foobar`):

```bash
cd foobar
m-spec-and-loop init
```

`m-spec-and-loop init` asks you to choose between two placement modes (and **defaults to `external`** so existing projects stay 100% clean):

| Mode | Where Factory Assets Live | Best For |
| :--- | :--- | :--- |
| **`external` *(default)*** | Sibling directory `../foobar_factory/` (auto `git init`'d; `foobar/` has **zero** files added or modified; worktrees live in `../foobar_factory/worktrees/<change>`) | Existing projects, shared/team/client repos, pure code-only PRs |
| **`hosted` (`--mode hosted`)** | Inside `foobar/` itself (worktrees live in sibling `../.foobar-worktrees/<change>`) | Greenfield or solo repos that want the harness & CI versioned inside the app repo |

All `m-spec-and-loop` commands (`doctor`, `build`, `verify`, `review`, `run`, `report`, `dashboard`, `eval`, `guardrails`, `maintain`, `routine`, `skills`, `worktree`) work seamlessly from **either** `foobar/` (auto-detecting `../foobar_factory`) or `foobar_factory/` — or pass `--factory <path>` for a custom location.

```bash
m-spec-and-loop init --yes                   # External factory at ../<repo>_factory (default)
m-spec-and-loop init --yes --auto-map        # External factory + auto-discover Feature Map from codebase
m-spec-and-loop init --yes --mode hosted     # Hosted factory inside current repo
m-spec-and-loop init --target ../foobar --factory-dir ../foobar_factory
```

`m-spec-and-loop init` interrogates you (or runs non-interactively with `--yes` / `--from-config <file>`), automatically detects your stack/package manager/scripts/ports, optionally auto-discovers your Feature Map (`--auto-map`), runs a built-in **Readiness Check**, and scaffolds the entire factory:

1. **Feature Map** (`.factory/feature-map/README.md` + per-feature files following Lauren Tan's 4-H2 format: `Sub-features`, `How to get to it`, `Driving it with chrome-devtools-mcp`, `Gotchas`)
2. **Architectural & Security Rules** (`.factory/rules/architecture.md`, `.factory/rules/security.md`)
3. **Deterministic Guardrails ("Dune")** (`.factory/guardrails.json`: forbidden regexes, module-boundary import rules, required lint/typecheck commands, risk-tier globs, `AGENTS.md` line budget)
4. **Factory Config** (`.factory/config.json`: `factory.mode`, `factory.targetRepo`, and OpenCode per-role model overrides/fallback lists for Builder, Verifier, Reviewer, Supervisor, and Maintainer)
5. **Chrome DevTools MCP** wired automatically into `opencode.json` (`npx -y chrome-devtools-mcp@latest --headless --isolated`) — inherited automatically by external worktrees in `foobar_factory/worktrees/<change>` without adding `opencode.json` to `foobar`
6. **Lean `AGENTS.md`** (< 80 lines, with a live Rule Enforcement Table; coexists with any native `AGENTS.md`/`CLAUDE.md` in the target repo)
7. **OpenSpec Setup** (`openspec/config.yaml` with AFK execution rules + `openspec/OPENSPEC-RALPH-BP.md`)
8. **23 Curated Bundled Skills** installed into `.agents/skills/` (19 verbatim MIT skills from Lauren Tan's `pstack` + 4 factory-adapted skills incorporating Boris Cherny / Anthropic's `code-review`, `pr-review-toolkit`, `claude-md-improver`, and `chrome-devtools-mcp`)
9. **CI & Cloud Sandbox Templates** (`Dockerfile.factory`, `.devcontainer/devcontainer.json`, plus `.github/workflows/factory-*.yml` in hosted mode or `.factory/templates/ci/` in external mode)
10. **Static HTML Factory Monitor** (`.factory/dashboard.html`) generated immediately and refreshed at every pipeline stage

---

## Core CLI Commands

### 1. Full 3-Role Pipeline (`m-spec-and-loop run`)

```bash
# Single OpenSpec change in an isolated Git worktree (Builder -> Verifier -> Reviewer + auto fix loop)
m-spec-and-loop run --change add-user-auth

# Run multiple OpenSpec changes concurrently in separate Git worktrees
m-spec-and-loop run --changes add-user-auth,billing-webhooks,search-v2 --concurrency 3

# Run all active OpenSpec changes and open PRs on pass
m-spec-and-loop run --all --concurrency 2 --open-pr
```

How the loop works per change:
1. Creates/reuses an isolated Git worktree (`../<repo>_factory/worktrees/<change>` in external mode, or `../.<repo>-worktrees/<change>` in hosted mode) on branch `factory/<change>`, linking gitignored `node_modules` automatically.
2. **Builder (`m-spec-and-loop build`)**: Runs static pre-scan (`OPENSPEC-RALPH-BP.md`) and executes tasks via the embedded evolved Mini Ralph engine with supervisor self-healing, baseline gates, post-task guardrails, per-task commits, and idle + hard wall-clock watchdogs.
3. **Runtime Verifier (`m-spec-and-loop verify`)**: Spawns a fresh OpenCode session, boots your app if configured, probes readiness, drives Feature Map journeys via **Chrome DevTools MCP**, verifies zero console/network errors, confirms saved proof artifacts exist on disk, and safely tears down only the app process group it started.
4. **Isolated Reviewer (`m-spec-and-loop review`)**: Runs zero-token deterministic guardrails + risk-tier scoring, then spawns a fresh OpenCode session to audit the `git diff` across 5 lenses (Spec/Arch compliance, High-signal bugs/security, Silent-failure hunting, Test adequacy, Type/contract design) with `< 80%` confidence filtering.
5. **Automatic Fix Cycle**: If Verify or Review fails, structured findings and hints are injected into `.ralph/ralph-context.md` and the Builder runs a bounded fix pass (up to `--max-fix-cycles`, default `2`).

### 2. Standalone Role Executables

```bash
# Role 1: Builder (alias: `m-spec-and-loop code`)
m-spec-and-loop build --change my-feature --prescan
m-spec-and-loop build --change my-feature --worktree --model <provider/model>
m-spec-and-loop build --change my-feature --status
m-spec-and-loop build --change my-feature --add-context "Prefer strict schema validation"

# Role 2: Runtime Verifier (Chrome DevTools MCP)
m-spec-and-loop verify --change my-feature --url http://localhost:3000 --model <provider/model>

# Role 3: Isolated Reviewer + Deterministic Guardrails
m-spec-and-loop review --change my-feature --base main --model <provider/model> --pr
m-spec-and-loop review --deterministic-only
```

### 3. Feature Map Auto-Discovery (`m-spec-and-loop feature-map`)

Automatically build a grounded `.factory/feature-map/` by interviewing your target codebase read-only (inspired by Lauren Tan's `create-verification-skill` — zero files modified in your target repo in external mode):

```bash
# Auto-discover routes, pages, CLI commands, owning paths & verification recipes via OpenCode
m-spec-and-loop feature-map generate

# Or pass a specific model / overwrite existing custom docs / fall back to static scan
m-spec-and-loop feature-map generate --model provider/model --overwrite --fallback-deterministic

# Offline / zero-LLM static discovery strictly from detected routes, CLI bins & source layout
m-spec-and-loop feature-map generate --deterministic-only

# Inspect and audit your current Feature Map against target repo paths
m-spec-and-loop feature-map list
m-spec-and-loop feature-map audit
```

Every discovered `owningPaths` entry is validated against real paths on disk before writing, the default `primary-user-flow.md` stub is replaced automatically once real features are generated, and custom feature docs you added manually are preserved unless `--overwrite` is passed. You can also run auto-discovery right during setup with `m-spec-and-loop init --auto-map` (or pick `auto` in Step 3 of interactive `init`).

### 4. Mutation-Based Skill Evals (`m-spec-and-loop eval`)

Never trust a verification skill until you prove it catches a real regression:

```bash
# Scaffold an eval fixture under .factory/evals/login-broken-submit/
m-spec-and-loop eval init login-broken-submit --features login

# Record a realistic bug into .factory/evals/login-broken-submit/mutant.patch
# Then prove the verifier passes on clean HEAD AND fails on the mutant:
m-spec-and-loop eval
```

### 5. Deterministic Guardrails (`m-spec-and-loop guardrails`)

```bash
# Run deterministic checks + risk tier classification on current diff
m-spec-and-loop guardrails check

# Promote a recurring review critique into .factory/guardrails.json
m-spec-and-loop guardrails add --kind boundary --id no-ui-to-db --from "src/ui/**" --forbid-import "src/db" --description "UI layer must call services, not DB directly"
m-spec-and-loop guardrails add --kind pattern --id no-raw-sql --regex "db\\.raw\\(" --description "Use parameterized query builder"
```

### 6. Harness Maintenance & Weekly Routines (`m-spec-and-loop maintain`, `m-spec-and-loop routine`)

```bash
# Audit AGENTS.md line count, Feature Map hygiene, Chrome MCP wiring, skills, and repeated review findings
m-spec-and-loop maintain

# Auto-repair missing skills, prune stale worktrees, and optionally run an OpenCode maintainer pass
m-spec-and-loop maintain --fix
m-spec-and-loop maintain --fix --with-agent

# List and execute Boris Cherny-style scheduled maintenance routines
m-spec-and-loop routine list
m-spec-and-loop routine run verify-map-audit
m-spec-and-loop routine run guardrail-audit
m-spec-and-loop routine run dead-code
m-spec-and-loop routine run flaky-tests
```

### 7. Curated Skills & Worktrees (`m-spec-and-loop skills`, `m-spec-and-loop worktree`)

```bash
m-spec-and-loop skills list                 # Inspect all 23 bundled skills & provenance
m-spec-and-loop skills audit                # Check installed skills in .agents/skills/
m-spec-and-loop skills install              # Re-install bundled skills
m-spec-and-loop skills sync                 # Pull latest verbatim pstack skills from upstream GitHub

m-spec-and-loop worktree list               # List active plain Git worktrees
m-spec-and-loop worktree create my-feature  # Create isolated worktree manually
m-spec-and-loop worktree remove my-feature  # Remove worktree when finished
m-spec-and-loop worktree prune              # Clean stale worktree references
```

### 8. Operator Evidence Packet & Static HTML Dashboard (`report`, `dashboard`)

```bash
# Generate unified Operator Evidence & Acceptance Packet (risk badge, screenshots, NOTES.md, batched - [op] checklist)
m-spec-and-loop report --change my-feature

# Generate and open the zero-server static HTML Factory Status Monitor (.factory/dashboard.html)
m-spec-and-loop dashboard --open
```

The static HTML dashboard (`.factory/dashboard.html`) auto-refreshes across every pipeline stage (`BUILDING` → `VERIFYING` → `REVIEWING` → `PASSED`/`FAILED`/`ERROR`) and includes live task progress bars, Chrome DevTools screenshot thumbnails, review/risk badges, errors/handoffs, and a one-click 5-second auto-refresh toggle — open it directly in Chrome via `file://` with no server needed.

### 9. Resilience & Parallel Hardening

- **Dynamic per-worktree ephemeral ports:** `m-spec-and-loop verify` allocates a free TCP port per worktree (injecting `PORT` / `MSL_PORT` and rewriting `readyUrl`, `startCommand`, and `doctorCommand` flags/ports) so parallel web specs never collide (pass `--fixed-port` to disable).
- **Runner-enforced post-task deterministic gate:** Before committing or accepting `<promise>COMPLETE</promise>` / `<promise>READY_FOR_NEXT_TASK</promise>`, the Builder runner executes `.factory/guardrails.json` checks; any blocking violation rejects the promise and feeds the raw error straight into the next iteration.
- **Model fallback lists, retry escalation & dual watchdogs:** Configure `models: ["provider/primary", "provider/fallback"]` per role in `.factory/config.json` (or `--model primary,fallback`) to automatically fail over on quota/rate-limit/timeout errors and escalate on stalled retries. Every OpenCode session is bounded by both an idle watchdog (`runner.idleTimeoutMs`, default 15m) and a hard wall-clock cap (`runner.maxSessionMs`, default 30m) with process-group cleanup (`SIGINT`/`SIGTERM`/`exit`) so runaway sessions or dev servers are never orphaned overnight.

---

## Bundled Skills & Attribution

`multi-spec-and-loop` bundles **23 curated skills** ready out of the box (offline & deterministic in CI/containers), with full upstream attribution in [docs/THIRD-PARTY-NOTICES.md](./docs/THIRD-PARTY-NOTICES.md):

- **Verbatim from Lauren Tan's `pstack` (MIT):** `create-verification-skill`, `maintain-verification-skill`, `interrogate`, `correct`, `tdd`, `reflect`, `blast-radius`, `architect`, `show-me-your-work`, `unslop`, `principle-prove-it-works`, `principle-encode-lessons-in-structure`, `principle-never-block-on-the-human`, `principle-build-the-lever`, `principle-boundary-discipline`, `principle-guard-the-context-window`, `principle-sequence-verifiable-units`, `principle-test-behavior-not-implementation`, `principle-fix-root-causes`.
- **Factory-Adapted from Anthropic / Boris Cherny (`claude-plugins-official`, Apache-2.0) & `spec-and-loop`:** `factory-verify` (Chrome DevTools MCP runtime proof), `factory-review` (multi-lens high-signal diff review), `factory-openspec-author` (Ralph-safe OpenSpec authoring), `factory-harness-maintainer` (AGENTS.md & guardrail hygiene).

---

## Testing This Package

```bash
npm test
npm run pack:check
```

## License

MIT (see [LICENSE](./LICENSE) and [docs/THIRD-PARTY-NOTICES.md](./docs/THIRD-PARTY-NOTICES.md)).
