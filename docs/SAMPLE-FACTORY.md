# Sample Autonomous Software Factory — *Lawnfall: Plants vs. Zombies 3D Tetris*

> **From a single conversational prompt to a 3D Three.js browser game, 4 validated OpenSpec changes, 153 passing Vitest tests, live Chrome DevTools MCP browser proofs, isolated multi-lens code reviews, a passing mutation Skill Eval, and 8 merged stacked PRs across two clean repositories — built end-to-end with `multi-spec-and-loop@0.5.0`.**

- **Target Product Repository (100% pure product code):** [github.com/ncheaz/pvz-tetris-3d](https://github.com/ncheaz/pvz-tetris-3d) (`5/5` stacked PRs merged)
- **External Software Factory Repository (harness, OpenSpecs, Feature Map, Guardrails, Evals):** [github.com/ncheaz/pvz-tetris-3d_factory](https://github.com/ncheaz/pvz-tetris-3d_factory) (`3/3` stacked PRs merged)
- **Factory CLI & Model:** `multi-spec-and-loop@0.5.0` (`m-spec-and-loop`) running **`deepseek/deepseek-flash`** (DeepSeek V4.1 Flash via OpenCode `v2.0.11`) across all 5 roles
- **Runtime Stack:** Node.js `v24.12.0`, Vite `6.4.6`, Three.js `0.174.0`, Vitest `3.2.7`, OpenSpec `1.3.1`, headless Google Chrome via `chrome-devtools-mcp`

---

## 1. The Single Starting Prompt

The entire factory setup, OpenSpec decomposition, implementation, runtime verification, isolated diff review, and branch documentation was kicked off by **one high-level prompt**:

```text
Please isntall the software factor in https://www.npmjs.com/package/multi-spec-and-loop

THen I want you to understand a nuse it ot create a new project under /home/ncheaz/Projects to create a video game of tetris with bells and whistles. Use three.js for it and make it a bgrowser game. Create the openspec with a good amount of specificaiton so I can showcase the software factory funcitonlity..

I want you to do a plants vs zombies theme that fits in well with the game, make sure it is polished and works well.

Don't creeeate PRs but document where all the branches are. Make good use of the features of the software factory.

Once you finish write a summary of what was done and how into the hidden/SUMMARY.md file in the project.

When using opencode, make sure to uyse the deepseek flash model.
```

> **Note on PRs:** During the initial autonomous build, all work stayed on preserved local `factory/*` and `specs/*` branches with `openPrOnPass: false` and was summarized in `hidden/SUMMARY.md` as requested. Those exact branches — plus a follow-up Wave 3 AAA visual overhaul spec — were subsequently published and merged as stacked PRs on GitHub (`#1`–`#5` in `pvz-tetris-3d` and `#1`–`#3` in `pvz-tetris-3d_factory`) with branch refs preserved for full inspection.

---

## 2. End-to-End Autonomous Workflow

```mermaid
flowchart TD
    P["Single High-Level User Prompt\nInstall multi-spec-and-loop + Build PvZ 3D Tetris\nModel: deepseek/deepseek-flash"]

    subgraph Factory["1. External Factory Setup (pvz-tetris-3d_factory/)"]
        F1["m-spec-and-loop init --yes --mode external --auto-map\nLeaves pvz-tetris-3d/ 100% pure product code"]
        F2["Configure deepseek/deepseek-flash (5 roles)\n+ SwiftShader WebGL flags in opencode.json\n+ Dune Guardrails in .factory/guardrails.json"]
        F3["Readiness Check: m-spec-and-loop doctor (19/19 green)\nm-spec-and-loop maintain (HEALTHY, 39/80 lines, 23 skills)"]
        F1 --> F2 --> F3
    end

    subgraph Specs["2. Spec Authoring & Pre-Flight Spec Review"]
        S1["Author Modular OpenSpec Changes\nproposal.md · design.md · specs/*/spec.md · tasks.md\nUpdate .factory/feature-map/*.md"]
        S2["Automated Spec Validation & Pre-Scan\nopenspec validate --strict\nm-spec-and-loop build --prescan"]
        S1 --> S2
    end

    subgraph Execution["3. Autonomous 3-Role Execution Across 3 Waves (Isolated Worktrees)"]
        W1["Wave 1: core-pvz-tetris-engine (PR #1)\n5 Ralph iters + 2 auto Fix Cycles\nVerify PASS (port 41223) · Review finds REV-001"]
        W2A["Wave 2a (Parallel): almanac-modes-and-atmosphere (PR #2)\n3 iters · Fixes REV-001\nVerify PASS (port 42225, 12 screenshots)"]
        W2B["Wave 2b (Parallel): synth-audio-and-juice (PR #3)\n2 iters + 1 auto Fix Cycle\nVerify PASS (port 36739) · AUTO_MERGE_ELIGIBLE (0 findings)"]
        W3["Wave 3: aaa-assets-pack (PR #4) -> aaa-graphics-overhaul (PR #5)\n5 iters + auto Fix Cycle + Box3 review closure\nVerify PASS (port 39951, 9 screenshots) · APPROVED (0 findings)"]

        W1 --> W2A
        W1 --> W2B
        W2A --> W3
        W2B --> W3
    end

    subgraph Trust["4. Verifier Proof, Routines & Stacked Delivery"]
        T1["Mutation Skill Eval: broken-start-button\nClean HEAD PASS (44797) vs Mutant FAIL (37385) -> 1/1 PASSED"]
        T2["Routines & Static HTML Monitor\nflaky-tests (3/3) · deps-hygiene · dashboard.html (4/4 completed)"]
        T3["Stacked PRs Merged Across Both Repos\npvz-tetris-3d (#1-#5) · pvz-tetris-3d_factory (#1-#3)"]
        T1 --> T2 --> T3
    end

    P --> F1
    F3 --> S1
    S2 --> W1
    W3 --> T1
```

---

## 3. How the Software Factory Was Built (External Mode)

The showcase used `multi-spec-and-loop` v0.5.0's default **External Factory Mode**, separating all orchestration artifacts from the application repository:

| Repository | Role | Contents |
| :--- | :--- | :--- |
| **[`ncheaz/pvz-tetris-3d`](https://github.com/ncheaz/pvz-tetris-3d)** | Pure Target Product Repo | Only product code: `index.html`, `package.json`, `vite.config.js`, `vitest.config.js`, `public/assets/`, `src/`, `tests/`, `README.md`. **Zero** `.factory/`, `openspec/`, `AGENTS.md`, or `opencode.json` files. |
| **[`ncheaz/pvz-tetris-3d_factory`](https://github.com/ncheaz/pvz-tetris-3d_factory)** | External Software Factory | `.factory/` (`config.json`, `guardrails.json`, `feature-map/`, `rules/`, `evals/`, `templates/ci/`), `openspec/` (4 completed changes + `config.yaml` + `OPENSPEC-RALPH-BP.md`), `AGENTS.md` (39/80 lines), `opencode.json`, `.agents/skills/` (23 bundled skills), plus local `worktrees/`, `evidence/`, and `dashboard.html`. |

### Factory Setup Steps Performed Autonomously

1. **Bootstrap & Feature Map Auto-Discovery**
   Installed `multi-spec-and-loop@0.5.0` globally, bootstrapped a minimal Vite + Three.js + Vitest project in `pvz-tetris-3d` (initial commit `2090e2d`), and initialized the sibling external factory:
   ```bash
   m-spec-and-loop init --yes --mode external --auto-map --auto-map-model deepseek/deepseek-flash
   ```
   This auto-installed all **23 bundled skills** into `.agents/skills/`, created the lean `AGENTS.md`, and auto-discovered initial Feature Map entries (`bootstrap-manifest-smoke-test`, `production-build-preview`, `vite-dev-server-delivery`).

2. **Model Pinning Across All 5 Roles (`.factory/config.json`)**
   Configured `deepseek/deepseek-flash` uniformly across `builder`, `verifier`, `reviewer`, `supervisor`, and `maintainer`, with `dynamicPort: true`, `strictEvidence: true`, `postTaskGate.runGuardrails: true`, `maxFixCycles: 2`, and `defaultConcurrency: 2`.

3. **Headless WebGL Chrome DevTools MCP Wiring (`opencode.json`)**
   Because Three.js requires WebGL inside headless Linux Chrome, the factory registered `chrome-devtools-factory` alongside `chrome-devtools` in `pvz-tetris-3d_factory/opencode.json` with SwiftShader ANGLE flags:
   ```json
   "args": [
     "-y", "chrome-devtools-mcp@latest", "--headless", "--isolated",
     "--chromeArg=--use-gl=angle",
     "--chromeArg=--use-angle=swiftshader",
     "--chromeArg=--enable-unsafe-swiftshader"
   ]
   ```
   Because external worktrees live inside `pvz-tetris-3d_factory/worktrees/<change>/`, OpenCode automatically inherited this project-scoped `opencode.json` without touching global user config or `pvz-tetris-3d/`.

4. **Deterministic "Dune" Guardrails (`.factory/guardrails.json`)**
   Encoded the Inverse Trust Pyramid directly as machine-checked rules that execute after every Builder task and before every Review:
   - **4 Module-Boundary Import Rules:**
     - `no-engine-to-scene` (`src/engine/**` cannot import `src/scene`)
     - `no-engine-to-three` (`src/engine/**` cannot import `three` — keeps the Tetris/PvZ simulation 100% pure and headless-testable)
     - `no-engine-to-ui` (`src/engine/**` cannot import `src/ui`)
     - `no-ui-to-three` (`src/ui/**` cannot import `three` — keeps the HUD cleanly decoupled from rendering)
   - **3 Forbidden Patterns:** `no-hardcoded-secrets` (`critical`), `no-debugger-statements` (`high`), `no-browser-alert` (`high`).
   - **2 Required Commands:** `npm test` (`vitest`) and `npm run build` (`vite-build`).

5. **Pre-Flight Readiness Verification**
   Confirmed **`m-spec-and-loop doctor` → `READY TO GO [19/19 checks green]`** and **`m-spec-and-loop maintain` → `HEALTHY`** (`AGENTS.md: 39/80 lines`, 5 Feature Map docs, 23/23 skills) before launching the first loop.

---

## 4. How the Specs Were Authored & Reviewed Before Coding

Rather than writing one monolithic spec, the work was split into **4 modular OpenSpec changes** tracked under `pvz-tetris-3d_factory/openspec/changes/`:

| Wave | OpenSpec Change | Spec Files | Implementer Tasks | Architectural Coordination |
| :--- | :--- | :--- | :---: | :--- |
| **Wave 1** | [`core-pvz-tetris-engine`](https://github.com/ncheaz/pvz-tetris-3d_factory/tree/main/openspec/changes/core-pvz-tetris-engine) | `proposal.md`, `design.md`, 4 Gherkin specs (`tetris-engine`, `pvz-lawn-defense`, `threejs-scene`, `hud-and-controls`), `tasks.md` | 5 | Defined explicit `// @extension:audio`, `// @extension:modes-atmosphere`, and `[data-testid="hud-extensions"]` hooks in `src/main.js` so Wave 2 specs could run in parallel with zero merge conflicts. |
| **Wave 2** | [`almanac-modes-and-atmosphere`](https://github.com/ncheaz/pvz-tetris-3d_factory/tree/main/openspec/changes/almanac-modes-and-atmosphere) | `proposal.md`, `design.md`, `specs/atmosphere-and-almanac/spec.md`, `tasks.md` | 3 | Plugged into `getAtmosphereHooks()`, `// @extension:modes-atmosphere`, and `[data-testid="hud-extensions"]`, plus folded in Wave 1's `REV-001` fix. |
| **Wave 2** | [`synth-audio-and-juice`](https://github.com/ncheaz/pvz-tetris-3d_factory/tree/main/openspec/changes/synth-audio-and-juice) | `proposal.md`, `design.md`, `specs/procedural-audio/spec.md`, `tasks.md` | 2 | Zero-asset Web Audio API synthesizer plugged into `GameEngine`'s event bus and `// @extension:audio` with isolated `src/styles/audio.css`. |
| **Wave 3** | [`aaa-graphics-overhaul`](https://github.com/ncheaz/pvz-tetris-3d_factory/tree/main/openspec/changes/aaa-graphics-overhaul) | `proposal.md`, `design.md`, `specs/aaa-graphics/spec.md`, `tasks.md` | 5 | Stacked cleanly on `--base factory/aaa-assets-pack` (15 curated local `/assets/` PBR textures, sculpted ceramic tiles, and painted horizon). |

### Automated Spec Quality & AFK Readiness Gates

Every OpenSpec change followed `openspec/config.yaml` and `openspec/OPENSPEC-RALPH-BP.md` and passed **two automated spec-review gates** before any Builder session ran:

1. **Structural Spec Validation (`openspec validate <change> --strict`):** Enforced valid proposal/design/Gherkin delta schemas with all product and algorithmic choices settled upfront (zero open `"maybe X or Y"` ambiguities).
2. **AFK Loop Pre-Scan (`m-spec-and-loop build --change <change> --prescan`):** Verified that every `- [ ]` task checkbox was self-contained (one dominant outcome, explicit `Scope`, `Change`, narrow runnable `Done when` command, and calibrated `Stop and hand off if`), contained **zero `[manual]` blockers mid-loop**, deferred non-blocking implementation notes to `.ralph/NOTES.md`, and placed human-only playtesting strictly at the bottom under `## Manual verification (operator-only, post-loop)` using `- [op]` bullets.
3. **Co-Evolved Feature Map:** Before each wave ran, `.factory/feature-map/pvz-tetris-gameplay.md` and `.factory/feature-map/pvz-audio-and-almanac.md` were updated with exact DOM `data-testid` selectors, `window.__PVZ_TETRIS__` probes, and Chrome DevTools MCP click/keyboard recipes so the Runtime Verifier could prove every new surface live.

---

## 5. Autonomous Implementation, Verification & Isolated Review

Each wave executed through the full 3-role pipeline (`Builder → Runtime Verifier → Isolated Reviewer`) in isolated Git worktrees, with **separate fresh OpenCode sessions** so the Builder never graded its own work.

### Wave 1 — Core Engine + Self-Healing Automated Fix Loops

```bash
m-spec-and-loop run --change core-pvz-tetris-engine --max-iterations 15 --max-fix-cycles 2 --verbose
```

- **Role 1 — Builder (Mini Ralph, 5 iterations, commits `30b2dc2..34c1a0d`):** Built the pure headless engine (`src/engine/`), procedural Three.js backyard lawn & planter well (`src/scene/`), PvZ Seed-Packet HUD & DAS/ARR controls (`src/ui/`), and end-to-end simulation tests (`tests/`), auto-committing one verified task per iteration and logging design decisions into `.ralph/NOTES.md`.
- **Self-Healing Fix Cycles (`aefc65f`, `9dc31bd`):** Automated verification and isolated review caught **6 concrete defects** across two bounded fix cycles and automatically fed them back into isolated fix passes:
  1. Uncollapsed grid rows after a line clear
  2. Missing `data-testid="wave-progress"` element required by the HUD contract
  3. Swallowed listener errors in the engine event bus
  4. `Object.prototype` key acceptance in `usePowerUp()` / `setCameraPreset()`
  5. Reversed zombie march direction in the 2D WebGL-fallback renderer
  6. DAS → ARR horizontal repeat timer overrun
- **Role 2 — Runtime Verifier (Chrome DevTools MCP, port `41223`):** **PASS** — booted Vite on an isolated ephemeral port, drove Start → Move/Rotate/Hold/Hard Drop → Ice-Shroom power-up → Camera cycling → Pause/Resume → Game Over/Restart, executed deterministic probes for 7-bag, SRS wall kicks, T-Spin Double, Cherry Bomb, and lawnmowers, and saved 5 screenshots + logs (`0` console errors, `0` network failures, `87/87` Vitest tests).
- **Role 3 — Isolated Reviewer (`deepseek/deepseek-flash`):** Deterministic guardrails **PASS**; isolated diff review surfaced one high-confidence finding (**`REV-001`**, `MEDIUM | 92%` on `src/ui/controls.js:125`): pressing `Enter` on the title screen launched `engine.mode` instead of the HUD's `selectedMode` and intercepted focus on start-screen buttons. Flagged as `HUMAN_REVIEW_REQUIRED` — and scheduled straight into Wave 2.

### Wave 2 — Parallel Multi-Spec Execution (`--concurrency 2`)

```bash
m-spec-and-loop run --changes synth-audio-and-juice,almanac-modes-and-atmosphere --concurrency 2 --max-iterations 12 --max-fix-cycles 2 --verbose
```

Both OpenSpec changes ran **simultaneously** in separate Git worktrees on independent ephemeral Vite ports (`42225` and `36739`), finishing **`2/2 PASSED`** (`batch-2026-12-28T21-56-19-876982`):

- **`almanac-modes-and-atmosphere` (PR #2, branch `factory/almanac-modes-and-atmosphere`):**
  - Built 3 game modes (Adventure, Zen Garden, Crazy Dave Blitz), Day → Sunset → Night 3D lighting with drifting fireflies & flickering jack-o'-lanterns, Crazy Dave's Almanac modal, 6 unlockable achievements, Top-10 per-mode leaderboard, and resolved Wave 1's `REV-001`.
  - **Runtime Verify (port `42225`):** **PASS** — 12 live Chrome screenshots proving Day/Sunset/Night transitions, all 3 Almanac tabs, pause/resume behavior, and `localStorage` persistence across full page reload (`0` console/network errors, `110` tests).
  - **Isolated Review:** Caught one `MEDIUM | 92%` accessibility/input bug (`src/ui/controls.js:141`: `KeyP`/`KeyR` global shortcuts remained active while the Almanac modal was open), which was resolved cleanly on the stacked Wave 2 audio branch.
- **`synth-audio-and-juice` (PR #3, branch `factory/synth-audio-and-juice`):**
  - Built a zero-asset Web Audio API synthesizer (17 PvZ/Tetris SFX + whimsical looping lawn music sequencer with wave tempo scaling and Ice-Shroom freeze modulation `116 → 95.12 BPM`) plus the Almanac shortcut isolation fix.
  - Completed 2 Builder iterations + 1 automated Fix Cycle (`22e7250`).
  - **Runtime Verify (port `36739`):** **PASS** — verified HUD audio mount, mute/volume persistence across reload, live keyboard gameplay SFX dispatch, Ice-Shroom BPM modulation, graceful headless degradation, `42/42` clean network requests (zero external audio files), `0` console errors, `111/111` tests.
  - **Isolated Review:** **`APPROVED` · Risk: `LOW` · `AUTO_MERGE_ELIGIBLE` · `0` findings.**

### Wave 3 — Stacked AAA Visual Overhaul (`--base factory/aaa-assets-pack`)

```bash
m-spec-and-loop run --change aaa-graphics-overhaul --base factory/aaa-assets-pack --max-iterations 15 --max-fix-cycles 2 --verbose
```

- Stacked 15 curated local `/assets/` files (painted suburban horizon, 4 tileable PBR surfaces, 9 sculpted ceramic plant/power-up tiles, zombie emblem) in PR #4 (`factory/aaa-assets-pack`), then ran `aaa-graphics-overhaul` stacked on top (PR #5):
  - **Builder (5 iterations, `d661ea7..c0bfa0d`) + Auto Fix Cycle 1 (`b10a70e`):** Added `src/scene/assets.js` + `src/scene/environment.js`, `PMREMGenerator` + `RoomEnvironment` IBL, `ACESFilmicToneMapping`, `RoundedBoxGeometry` + `MeshPhysicalMaterial` beveled ceramic blocks, weathered cedar & iron-bracketed planter well, full 3D suburban backyard diorama (colonial house with glowing windows, garden shed with lantern, cedar fence, oak/cypress trees, boxwood hedges, cobblestone path, pollen motes), heirloom parchment HUD, and 19 new AAA tests (`tests/aaa-graphics.test.js`).
  - **Review Closure (`b504b5a`, `6e7e0ac`):** Resolved `REV-001` (`ctx.strokeStyle` in procedural bump maps), `REV-002` (muted `0x9ab9cf` horizon fallback when unmapped), HUD single-row alignment, hedge clearance, and 3 runtime `Box3` geometry grounding findings (front door flush on porch deck, terracotta pot stack grounded on lawn, zombie crooked burgundy necktie positioned cleanly in front of the shirt mesh) with regression tests.
  - **Final Gates:** `153/153` Vitest tests across 9 suites, `vite build` clean (`942ms`), Dune guardrails **PASS**, Chrome DevTools MCP Verify **PASS** on port `39951` (all 15 `/assets/*` HTTP 200, 9 live screenshots across Start/Day/Sunset/Night/Pause/Almanac, `0` console/network errors), Isolated Review **`APPROVED` (`0` open findings)**.

---

## 6. Proving the Verifier & Ongoing Factory Hygiene

To make sure the Chrome DevTools MCP verification harness wasn't rubber-stamping passes, the sample project also exercised the factory's meta-verification and upkeep commands:

- **Mutation-Based Skill Eval (`m-spec-and-loop eval --name broken-start-button`):** **1/1 PASSED**
  - Fixture: [`.factory/evals/broken-start-button/`](https://github.com/ncheaz/pvz-tetris-3d_factory/tree/main/.factory/evals/broken-start-button) (`eval.json` + `mutant.patch` deliberately breaking the `PLAY!` button).
  - Control worktree (`HEAD`, port `44797`): Verifier returned **`PASS`**.
  - Mutant worktree (`mutant.patch` applied, port `37385`): Verifier caught the broken `PLAY!` button and returned **`FAIL`** with diagnostic screenshots.
- **Scheduled Routines (`m-spec-and-loop routine run`):** `flaky-tests` passed (`3/3` Vitest runs, `0` flakes), `deps-hygiene` passed, and `verify-map-audit` / `guardrail-audit` passed dry-run checks.
- **Static HTML Factory Dashboard (`.factory/dashboard.html`):** Tracked every stage live with zero server overhead — final state: **`4 total / 0 active / 4 completed / 0 errors / HEALTHY`**.

---

## 7. Stacked PR & Branch Map

### Product Repository — [`ncheaz/pvz-tetris-3d`](https://github.com/ncheaz/pvz-tetris-3d) (`main` @ `707dfaa`)

Stack order: `main` ← `#1` ← `#2` ← `#3` ← `#4` ← `#5`

| PR | Branch | Head SHA | Scope & Factory Gate Result |
| :--- | :--- | :--- | :--- |
| [#1](https://github.com/ncheaz/pvz-tetris-3d/pull/1) | `factory/core-pvz-tetris-engine` | `9dc31bd` | Core PvZ × 3D Tetris engine, Three.js backyard lawn, Seed-Packet HUD (5 Builder iters + 2 Fix Cycles; Verify **PASS** port `41223`; `87/87` tests) |
| [#2](https://github.com/ncheaz/pvz-tetris-3d/pull/2) | `factory/almanac-modes-and-atmosphere` | `ffcfa3c` | Day/Sunset/Night cycle, Crazy Dave's Almanac, Achievements, Leaderboard, `REV-001` fix (Verify **PASS** port `42225`, 12 screenshots) |
| [#3](https://github.com/ncheaz/pvz-tetris-3d/pull/3) | `factory/synth-audio-and-juice` | `22e7250` | Procedural Web Audio SFX (17 sounds) + looping lawn music sequencer + Almanac shortcut isolation (Verify **PASS** port `36739`; **APPROVED / `AUTO_MERGE_ELIGIBLE`**, 0 findings) |
| [#4](https://github.com/ncheaz/pvz-tetris-3d/pull/4) | `factory/aaa-assets-pack` | `b23b5ab` | 15 curated local `/assets/` PBR surfaces, sculpted ceramic plant tiles, and painted suburban horizon |
| [#5](https://github.com/ncheaz/pvz-tetris-3d/pull/5) | `factory/aaa-graphics-overhaul` | `6e7e0ac` | AAA PBR/IBL (`RoomEnvironment`, `RoundedBoxGeometry`), full suburban backyard diorama, toned-down grading, heirloom parchment HUD (Verify **PASS** port `39951`, 9 screenshots, `153/153` tests; **APPROVED**, 0 findings) |

### External Factory Repository — [`ncheaz/pvz-tetris-3d_factory`](https://github.com/ncheaz/pvz-tetris-3d_factory) (`main` @ `08f96a9`)

Stack order: `main` ← `#1` ← `#2` ← `#3`

| PR | Branch | Head SHA | Contents |
| :--- | :--- | :--- | :--- |
| [#1](https://github.com/ncheaz/pvz-tetris-3d_factory/pull/1) | `specs/wave-1-core-pvz-tetris` | `563989d` | External factory config (`deepseek/deepseek-flash`), Dune guardrails, Chrome DevTools MCP SwiftShader wiring, Wave 1 `core-pvz-tetris-engine` OpenSpec & Feature Map |
| [#2](https://github.com/ncheaz/pvz-tetris-3d_factory/pull/2) | `specs/wave-2-parallel-specs` | `fe2ea10` | Wave 2 parallel OpenSpecs (`synth-audio-and-juice`, `almanac-modes-and-atmosphere`), Feature Map updates, `broken-start-button` mutation Skill Eval |
| [#3](https://github.com/ncheaz/pvz-tetris-3d_factory/pull/3) | `specs/wave-3-aaa-graphics-overhaul` | `0945771` | Wave 3 `aaa-graphics-overhaul` OpenSpec (`5/5` completed tasks) & AAA Feature Map verification assertions |

---

## 8. Try the Sample Project Locally

```bash
# Clone the pure product repo and play Lawnfall: Plants vs. Zombies 3D Tetris
git clone https://github.com/ncheaz/pvz-tetris-3d.git
cd pvz-tetris-3d
npm install
npm test        # 153/153 tests passing across 9 Vitest suites
npm run build   # Clean Vite production bundle
npm run dev     # Open http://127.0.0.1:5173

# Optionally clone the sibling external factory beside it to inspect specs, guardrails, and evals
cd ..
git clone https://github.com/ncheaz/pvz-tetris-3d_factory.git
cd pvz-tetris-3d_factory
m-spec-and-loop doctor
m-spec-and-loop maintain
```

---

## 9. Key Takeaways for Running Your Own Factory

1. **External Mode keeps product PRs spotless:** Every spec, guardrail, skill, and worktree stayed in `pvz-tetris-3d_factory`, so all 5 PRs in `pvz-tetris-3d` contain 100% shippable product code.
2. **Design explicit extension hooks before parallelizing:** Adding `// @extension:audio`, `// @extension:modes-atmosphere`, and `[data-testid="hud-extensions"]` in Wave 1 let Wave 2 run two OpenSpec changes concurrently (`--concurrency 2`) on separate ephemeral ports without merge conflicts.
3. **Deterministic guardrails catch architectural drift immediately:** Enforcing `no-engine-to-three` and `no-ui-to-three` in `.factory/guardrails.json` kept the game engine 100% pure across 4 waves and 153 fast headless tests.
4. **Isolated review + bounded fix loops catch real subtle bugs:** Fresh-session review caught `REV-001` (Enter ignoring selected mode), modal keyboard shortcut leaks, uncollapsed line-clear rows, and 3D `Box3` geometry alignment defects that a self-grading builder easily misses.
5. **Prove your browser verifier with a mutation eval:** Running `m-spec-and-loop eval` with a deliberately broken `PLAY!` button proved that Chrome DevTools MCP verification actually detects regressions rather than rubber-stamping screenshots.
