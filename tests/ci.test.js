const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// Playwright 1.56 does not support the Ubuntu 26.04 runner now used by latest.
function supportedRunner(workflow) {
  return /^\s*runs-on:\s*ubuntu-24\.04\s*$/m.test(workflow);
}
const workflow = fs.readFileSync(path.join(__dirname, '../.github/workflows/auth.yml'), 'utf8');
test('browser CI pins a runner supported by the locked Playwright version', () => {
  assert.equal(supportedRunner(workflow), true, 'Use ubuntu-24.04 rather than the moving ubuntu-latest image');
});
test('runner guard catches a return to the unsupported moving image', () => {
  assert.equal(supportedRunner(workflow.replace('ubuntu-24.04', 'ubuntu-latest')), false);
});
