# Third-Party Notices and Attribution

`multi-spec-and-loop` bundles curated open-source agent skills and reference playbooks alongside original software factory code and evolved components from `spec-and-loop`.

---

## 1. `pstack` (Lauren Tan / `@poteto`)

- **Upstream Repository:** https://github.com/backnotprop/pstack (community cross-agent mirror of Lauren Tan's `pstack` skills)
- **License:** MIT License
- **Copyright:** Copyright (c) 2026 Lauren Tan
- **Included Verbatim Under `skills/`:**
  - `architect`
  - `blast-radius`
  - `correct`
  - `create-verification-skill` (including `references/feature-map-example/`)
  - `interrogate`
  - `maintain-verification-skill`
  - `principle-boundary-discipline`
  - `principle-build-the-lever`
  - `principle-encode-lessons-in-structure`
  - `principle-fix-root-causes`
  - `principle-guard-the-context-window`
  - `principle-never-block-on-the-human`
  - `principle-prove-it-works`
  - `principle-sequence-verifiable-units`
  - `principle-test-behavior-not-implementation`
  - `reflect`
  - `show-me-your-work`
  - `tdd`
  - `unslop`

```text
MIT License

Copyright (c) 2026 Lauren Tan

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

---

## 2. `claude-plugins-official` (Anthropic / Boris Cherny et al.)

- **Upstream Repository:** https://github.com/anthropics/claude-plugins-official
- **License:** Apache License, Version 2.0 (http://www.apache.org/licenses/LICENSE-2.0)
- **Included Reference Files & Adapted Factory Skills:**
  - `skills/factory-review/references/upstream-code-review.md` (from `plugins/code-review/commands/code-review.md`)
  - `skills/factory-review/references/upstream-code-reviewer.md` (from `plugins/pr-review-toolkit/agents/code-reviewer.md`)
  - `skills/factory-review/references/upstream-silent-failure-hunter.md` (from `plugins/pr-review-toolkit/agents/silent-failure-hunter.md`)
  - `skills/factory-review/references/upstream-pr-test-analyzer.md` (from `plugins/pr-review-toolkit/agents/pr-test-analyzer.md`)
  - `skills/factory-review/references/upstream-type-design-analyzer.md` (from `plugins/pr-review-toolkit/agents/type-design-analyzer.md`)
  - `skills/factory-review/references/upstream-code-simplifier.md` (from `plugins/pr-review-toolkit/agents/code-simplifier.md`)
  - `skills/factory-harness-maintainer/references/upstream-quality-criteria.md` (from `plugins/claude-md-management/skills/claude-md-improver/references/quality-criteria.md`)
  - `skills/factory-review/SKILL.md` and `skills/factory-harness-maintainer/SKILL.md` adapt these playbooks for OpenCode + OpenSpec + `.factory/guardrails.json`.

---

## 3. `spec-and-loop`

- **Upstream Repository:** https://github.com/ncheaz/spec-and-loop (v3.3.7)
- **License:** MIT (relicensed by author `ncheaz` from `spec-and-loop` for `multi-spec-and-loop`)
- **Included / Evolved Under `lib/mini-ralph/` and `docs/OPENSPEC-RALPH-BP.md`:**
  - Embedded Mini Ralph loop engine, supervisor self-heal loop, baseline gates, auto-commit hardening, idle watchdog, and Ralph-friendly OpenSpec task authoring rules, evolved with working-directory (`cwd`) isolation for parallel Git worktrees and 3-role pipeline orchestration.
