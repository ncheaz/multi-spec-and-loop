'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { prescanTasks } = require('../../lib/openspec');

test('prescanTasks rejects [manual] checkboxes mid-loop and checkboxes inside operator section', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'msl-prescan-'));
  try {
    const tasksPath = path.join(dir, 'tasks.md');
    fs.writeFileSync(
      tasksPath,
      `## 1. Implementation

- [ ] **1.1 [manual] Operator opens Chrome to inspect H1**
  - Scope: manual check
  - Done when: operator captures screenshot
  - Stop and hand off if: manual verification required

## Manual verification (operator-only, post-loop)

- [ ] **2.1 Bad checkbox in operator section**
`
    );
    const res = prescanTasks(dir, tasksPath);
    assert.equal(res.ok, false);
    assert.ok(res.issues.some((i) => i.code === 'manual_step_mid_loop'));
    assert.ok(res.issues.some((i) => i.code === 'checkbox_in_operator_section'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('prescanTasks accepts clean Ralph-safe tasks.md with operator-only - [op] bullets', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'msl-prescan-clean-'));
  try {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'app.js'), 'module.exports = {};\n');
    const tasksPath = path.join(dir, 'tasks.md');
    fs.writeFileSync(
      tasksPath,
      `## 1. Implementation

- [ ] **1.1 Add greeting helper**
  - Scope: \`src/app.js\`
  - Change: Export \`greet(name)\`.
  - Done when:
    - \`node -e "require('./src/app')"\` exits 0
  - Stop and hand off if:
    - \`src/app.js\` exports conflict with existing consumers

## Manual verification (operator-only, post-loop)

- [op] Confirm visual layout matches brand guidelines
`
    );
    const res = prescanTasks(dir, tasksPath);
    assert.equal(res.ok, true);
    assert.equal(res.taskCount, 1);
    assert.equal(res.issues.length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
