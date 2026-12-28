'use strict';

const { slugify } = require('../fs-utils');

function renderAgentsMd({ projectName, config, guardrails }) {
  const testCmd = config.roles.verifier.testCommand || 'npm test';
  const lintCmd = config.roles.verifier.lintCommand || 'm-spec-and-loop guardrails check';
  const skillsDir = config.project.skillsDir || '.agents/skills';
  const isExternal = Boolean(config && config.factory && config.factory.mode === 'external');
  const targetRepo = (config && config.factory && config.factory.targetRepo) || '.';
  const ruleRows = [
    '| Never commit secrets or debugger statements | `.factory/guardrails.json` (`m-spec-and-loop guardrails check`) |',
    `| Keep \`AGENTS.md\` concise (< ${guardrails.agentsMdMaxLines || 80} lines) | \`m-spec-and-loop maintain\` & \`m-spec-and-loop guardrails check\` |`,
    '| Prove UI/runtime behavior live with saved evidence | `m-spec-and-loop verify` (`factory-verify` + Chrome DevTools MCP) |',
    '| Never review your own code in the Builder context | `m-spec-and-loop review` (isolated session + confidence >= 80) |',
    '| Keep OpenSpec tasks loop-safe (zero `[manual]` mid-loop) | `m-spec-and-loop build --prescan` & `openspec/OPENSPEC-RALPH-BP.md` |',
  ];

  for (const rule of guardrails.boundaryRules || []) {
    ruleRows.push(`| ${rule.description || `${rule.from} must not import ${rule.forbidImport}`} | \`.factory/guardrails.json\` (\`${rule.id}\`) |`);
  }

  const modeLine = isExternal
    ? `- **Factory Mode:** \`external\` — Target repository: \`${targetRepo}\` (never add \`.factory/\` or \`openspec/\` files into the target repo; also honor any native \`AGENTS.md\`/\`CLAUDE.md\` in the target repo)`
    : `- **Factory Mode:** \`hosted\` (factory assets live inside this repository)`;

  return `# ${projectName} — Agent Operating Manual

> Follow the **Inverse Trust Pyramid**: enforce rules in architecture, types, and deterministic guardrails first; prove behavior live with runtime verification; keep prose minimal.

## Factory Sources of Truth

${modeLine}
- **Feature Map:** \`.factory/feature-map/README.md\` (routes, commands, owning paths, live verification recipes)
- **Architectural Rules:** \`.factory/rules/architecture.md\` & \`.factory/rules/security.md\`
- **Deterministic Guardrails:** \`.factory/guardrails.json\` (run \`m-spec-and-loop guardrails check\`)
- **OpenSpec Workflow:** \`openspec/\` (task contract in \`openspec/OPENSPEC-RALPH-BP.md\`)
- **Installed Skills:** \`${skillsDir}/\` (Lauren Tan \`pstack\` + Boris Cherny / Anthropic factory skills)

## Core Commands

- \`${testCmd}\` — Automated test suite
- \`${lintCmd}\` — Deterministic lint / guardrail verification
- \`m-spec-and-loop run --change <slug>\` — Full 3-role pipeline (Builder -> Chrome DevTools Verifier -> Isolated Reviewer)
- \`m-spec-and-loop verify --change <slug>\` — Standalone runtime verification with Chrome DevTools MCP
- \`m-spec-and-loop review --change <slug>\` — Standalone deterministic guardrails + isolated diff review
- \`m-spec-and-loop eval\` — Mutation-based verifier skill evaluation

## Rule Enforcement Table

| Rule | Enforced By |
| :--- | :--- |
${ruleRows.join('\n')}

## Escalation Rule

When a review critique happens twice, promote it into \`.factory/guardrails.json\` (\`m-spec-and-loop guardrails add\`) instead of adding more prose here.
`;
}

function renderFeatureMapReadme({ projectName, features }) {
  const rows = features.map((f) => {
    const slug = slugify(f.slug || f.name);
    const paths = Array.isArray(f.owningPaths) && f.owningPaths.length > 0
      ? f.owningPaths.map((p) => `\`${p}\``).join(', ')
      : '`src/`';
    return `| [${f.name}](./${slug}.md) | \`${f.entryPoint || '/'}\` | ${paths} | ${f.owner || 'team'} |`;
  });

  return `# ${projectName} — Feature Map

The Feature Map is the canonical index of user-facing capabilities for runtime verification (\`m-spec-and-loop verify\`) and harness upkeep (\`m-spec-and-loop maintain\`). Every OpenSpec change that adds or modifies a user-facing surface MUST update the matching feature file here.

| Feature | Entry Point / Route | Owning Paths | Owner |
| :--- | :--- | :--- | :--- |
${rows.join('\n')}

## Maintenance

- Run \`m-spec-and-loop maintain\` to verify index hygiene and check that every owning path exists.
- Use \`/create-verification-skill\` and \`/maintain-verification-skill\` when adding new surfaces or refreshing recipes.
`;
}

function renderFeatureDoc({ feature, surface }) {
  const harnessName = surface === 'web' || surface === 'fullstack' ? 'chrome-devtools-mcp' : 'runtime harness';
  const subFeatures = (feature.subFeatures && feature.subFeatures.length > 0
    ? feature.subFeatures
    : [`Primary flow for ${feature.name}`]
  ).map((item) => `- ${item}`).join('\n');

  const owningPaths = (feature.owningPaths && feature.owningPaths.length > 0
    ? feature.owningPaths
    : ['src/']
  ).map((p) => `- \`${p}\``).join('\n');

  const driveSteps = Array.isArray(feature.driveSteps) && feature.driveSteps.length > 0
    ? feature.driveSteps
        .map((step, idx) => {
          const trimmed = String(step || '').trim();
          return /^\d+\.\s/.test(trimmed) ? trimmed : `${idx + 1}. ${trimmed}`;
        })
        .join('\n')
    : (surface === 'web' || surface === 'fullstack'
      ? [
          `1. Confirm app readiness via Doctor probe at \`${feature.entryPoint || '/'}\`.`,
          `2. Call \`navigate_page\` to \`${feature.entryPoint || '/'}\` using \`chrome-devtools-mcp\`.`,
          `3. Call \`take_snapshot\` and interact with stable ARIA/text/test-id handles to complete: ${feature.verificationGoal || 'core user action'}.`,
          '4. Call `list_console_messages` and assert zero unexpected `error` entries.',
          '5. Call `list_network_requests` and assert zero unexpected 4xx/5xx failures.',
          '6. Call `take_screenshot` and persist proof into the verification `evidenceDir`.',
        ].join('\n')
        : [
            `1. Run the Doctor check to confirm build/service availability.`,
            `2. Execute \`${feature.entryPoint || 'the target command/endpoint'}\` with realistic inputs.`,
            `3. Verify observable end state: ${String(feature.verificationGoal || 'expected output and side effects').replace(/\.+$/, '')}.`,
            '4. Save transcripts/responses into the verification `evidenceDir`.',
          ].join('\n'));

  const gotchas = (feature.gotchas && feature.gotchas.length > 0
    ? feature.gotchas
    : ['Never weaken assertions to make a broken seed or missing precondition pass; report the blocker honestly.']
  ).map((g) => `- ${g}`).join('\n');

  return `# ${feature.name}

**Owning Paths:**
${owningPaths}

## Sub-features

${subFeatures}

## How to get to it (user POV)

- Entry point: \`${feature.entryPoint || '/'}\`
- Expected outcome: ${feature.verificationGoal || `User completes ${feature.name} with visible confirmation and zero errors.`}

## Driving it with ${harnessName}

${driveSteps}

## Gotchas

${gotchas}
`;
}

function renderArchitectureRules({ projectName, architectureNotes, boundaryRules }) {
  const boundarySection = boundaryRules && boundaryRules.length > 0
    ? boundaryRules
        .map((r) => `- **${r.id}**: Files in \`${r.from}\` MUST NOT import/reference \`${r.forbidImport}\` (${r.description || 'enforced by .factory/guardrails.json'}).`)
        .join('\n')
    : '- Add module boundary rules to `.factory/guardrails.json` (`boundaryRules`) whenever an architectural layer boundary should be enforced deterministically.';

  return `# ${projectName} — Architectural Rules

## Guiding Principles

1. **Single Owner per State & Capability:** Keep clear ownership boundaries so an agent reading one file naturally writes code that matches the whole repository.
2. **Enforce Before Documenting:** Any architectural rule violated twice MUST be promoted into \`.factory/guardrails.json\` or CI lint/type checks.
3. **Small, Verifiable Units:** Every OpenSpec task must leave the repository buildable, testable, and cleanly committable.

## Enforced Module Boundaries

${boundarySection}

## Repository-Specific Notes

${architectureNotes || '- Document high-level domain invariants and subsystem contracts here. Keep this file focused on architectural judgment calls that static checks cannot yet encode.'}
`;
}

function renderSecurityRules({ projectName, highRiskPaths }) {
  const pathsList = (highRiskPaths || []).map((p) => `- \`${p}\``).join('\n');
  return `# ${projectName} — Security & Risk Policy

## High-Risk Paths (Human Review Required)

Changes touching any of the following globs are automatically classified as **HIGH RISK** by \`m-spec-and-loop review\` and cannot auto-merge without human sign-off:

${pathsList || '- `**/auth/**`\n- `**/security/**`\n- `**/migrations/**`'}

## Non-Negotiable Checks

- Never commit credentials, private keys, tokens, or \`.env\` secrets.
- Validate all external inputs at system boundaries; avoid shell interpolation with untrusted arguments.
- Never swallow security, auth, or permission errors silently.
- Keep verification sandboxes isolated from production credentials and user data.
`;
}

function renderOpenSpecConfig({ projectName }) {
  return `schema: spec-driven

# --- multi-spec-and-loop (AFK / Ralph Wiggum Factory Rules) ---
context: |
  Project: ${projectName}
  Factory harness: multi-spec-and-loop (away-from-the-keyboard autonomous execution)
  Read .factory/feature-map/README.md, .factory/rules/architecture.md, and openspec/OPENSPEC-RALPH-BP.md before writing specs or tasks.
  Expectation: loops run unattended (AFK). Every implementer task must be self-contained, prove its own scoped change works before moving on, and avoid interrupting the operator unless genuinely impossible to decide safely without major rework.

rules:
  proposal:
    - "State explicit scope, non-goals, rollout boundaries, and impacted Feature Map entries."
    - "Resolve all product and policy decisions upfront so execution can run unattended (AFK)."
  design:
    - "Resolve all architectural, algorithm, schema, and error-handling policy decisions before tasks start (zero open 'maybe X or Y' items)."
    - "Respect module boundaries in .factory/guardrails.json and prefer reversible defaults when minor details are unspecified."
  tasks:
    - "Follow openspec/OPENSPEC-RALPH-BP.md: every '- [ ]' checkbox must be self-contained with one dominant outcome, Scope, Change, Done when (narrow runnable verifier), and Stop and hand off if."
    - "Self-validate every task before advancing: each task MUST run its scoped verifier command(s) and pass before marking '- [x]' and moving to the next task. Reserve broad full-suite gates for a pre-flight baseline and a final integration/cleanup task."
    - "Reserve manual/human-only work strictly for the very end: ZERO '[manual]' checkboxes inside implementer sections. Automate browser/UI checks via chrome-devtools-mcp whenever possible; move truly human-only checks to '## Manual verification (operator-only, post-loop)' using '- [op]' bullets."
    - "Design for away-from-the-keyboard (AFK) forward progress: do NOT write trigger-happy stop conditions for minor ambiguities, naming/style choices, or non-blocking polish. When a minor issue does not cause major rework, resolve it using existing repo conventions or defer it to the final cleanup/integration task and record it in .ralph/NOTES.md."
    - "Reserve 'Stop and hand off if:' strictly for genuine unresolvable blockers requiring human consultation: contradictory requirements that would cause major rework, irreversible/destructive changes, missing external secrets/credentials, or broken environment preconditions."
    - "Include a final integration & cleanup task at the end of tasks.md to reconcile deferred minor fixes, run full quality gates, and update impacted Feature Map docs."
    - "Run 'm-spec-and-loop build --change <name> --prescan' and 'openspec validate <name> --strict' before starting the loop."
`;
}

function renderOpenCodeJson(existingObj, config) {
  const merged = existingObj && typeof existingObj === 'object' ? { ...existingObj } : {};
  if (!merged.$schema) {
    merged.$schema = 'https://opencode.ai/config.json';
  }
  const mcp = merged.mcp && typeof merged.mcp === 'object' ? { ...merged.mcp } : {};
  const servers = mcp.servers && typeof mcp.servers === 'object' ? { ...mcp.servers } : {};
  if (config.chromeDevToolsMcp && config.chromeDevToolsMcp.enabled) {
    servers['chrome-devtools'] = {
      type: 'local',
      command: [config.chromeDevToolsMcp.command || 'npx', ...(config.chromeDevToolsMcp.args || ['-y', 'chrome-devtools-mcp@latest', '--headless', '--isolated'])],
      disabled: false,
    };
  }
  mcp.servers = servers;
  merged.mcp = mcp;
  return merged;
}

function renderFactoryCiWorkflow({ config }) {
  const testCmd = config.roles.verifier.testCommand || 'npm test';
  return `name: Factory Guardrails & Verification CI

on:
  pull_request:
  push:
    branches: [${config.project.baseBranch || 'main'}]

jobs:
  deterministic-gates:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0
      - uses: actions/setup-node@v4
        with:
          node-version: 24
      - name: Install dependencies
        run: npm ci || npm install
      - name: Run deterministic factory guardrails
        run: npx -y -p multi-spec-and-loop m-spec-and-loop guardrails check --base origin/${config.project.baseBranch || 'main'}
      - name: Audit factory harness health
        run: npx -y -p multi-spec-and-loop m-spec-and-loop maintain --check
      - name: Run test suite
        run: ${testCmd}
`;
}

function renderWeeklyRoutineWorkflow({ config }) {
  const routines = (config.routines && config.routines.weekly) || ['verify-map-audit', 'guardrail-audit', 'dead-code'];
  return `name: Factory Weekly Maintenance Routines

on:
  schedule:
    - cron: '0 6 * * 1' # Every Monday 06:00 UTC
  workflow_dispatch:
    inputs:
      routine:
        description: 'Routine to run (or all)'
        required: false
        default: 'all'

permissions:
  contents: write
  pull-requests: write

jobs:
  weekly-maintenance:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0
      - uses: actions/setup-node@v4
        with:
          node-version: 24
      - name: Install dependencies
        run: npm ci || npm install
      - name: Run deterministic harness audit
        run: npx -y -p multi-spec-and-loop m-spec-and-loop maintain --check
      - name: Run scheduled routines
        env:
          OPENCODE_API_KEY: \${{ secrets.OPENCODE_API_KEY }}
        run: |
          if [ -n "\${{ github.event.inputs.routine }}" ] && [ "\${{ github.event.inputs.routine }}" != "all" ]; then
            npx -y -p multi-spec-and-loop m-spec-and-loop routine run "\${{ github.event.inputs.routine }}" --dry-run-if-no-llm
          else
            for r in ${routines.join(' ')}; do
              npx -y -p multi-spec-and-loop m-spec-and-loop routine run "$r" --dry-run-if-no-llm
            done
          fi
`;
}

function renderDockerfileFactory() {
  return `# Ephemeral Cloud Sandbox for multi-spec-and-loop (Builder -> Chrome DevTools Verifier -> Reviewer)
FROM node:24-bookworm-slim

RUN apt-get update && apt-get install -y --no-install-recommends \\
    git \\
    jq \\
    curl \\
    ca-certificates \\
    chromium \\
    fonts-liberation \\
    libnss3 \\
    libatk-bridge2.0-0 \\
    libdrm2 \\
    libxkbcommon0 \\
    libgbm1 \\
    libasound2 \\
    && rm -rf /var/lib/apt/lists/*

ENV CHROME_PATH=/usr/bin/chromium
ENV PUPPETEER_EXECUTABLE_PATH=/usr/bin/chromium

RUN npm install -g @fission-ai/openspec opencode-ai multi-spec-and-loop chrome-devtools-mcp

WORKDIR /workspace
ENTRYPOINT ["m-spec-and-loop"]
CMD ["doctor"]
`;
}

function renderDevcontainerJson({ projectName }) {
  return JSON.stringify(
    {
      name: `${projectName} Software Factory`,
      build: {
        dockerfile: '../Dockerfile.factory',
      },
      postCreateCommand: 'm-spec-and-loop doctor',
      customizations: {
        vscode: {
          extensions: ['dbaeumer.vscode-eslint'],
        },
      },
    },
    null,
    2
  ) + '\n';
}

function renderSampleEvalReadme() {
  return `# Factory Skill Evals (\`m-spec-and-loop eval\`)

Follow Lauren Tan's **Skill Eval** discipline: never trust a verification skill until you prove it:
1. Returns **PASS** on the healthy baseline app.
2. Returns **FAIL** when a real bug (\`mutant.patch\`) is injected into the app.

## Creating an Eval Fixture

\`\`\`bash
m-spec-and-loop eval init login-broken-submit
\`\`\`

This scaffolds \`.factory/evals/login-broken-submit/\` with:
- \`eval.json\` — target feature(s), expected failure reason, optional URL/command overrides
- \`mutant.patch\` — a unified \`git diff\` patch introducing one realistic bug

Run all evals with:

\`\`\`bash
m-spec-and-loop eval
\`\`\`
`;
}

module.exports = {
  renderAgentsMd,
  renderFeatureMapReadme,
  renderFeatureDoc,
  renderArchitectureRules,
  renderSecurityRules,
  renderOpenSpecConfig,
  renderOpenCodeJson,
  renderFactoryCiWorkflow,
  renderWeeklyRoutineWorkflow,
  renderDockerfileFactory,
  renderDevcontainerJson,
  renderSampleEvalReadme,
};
