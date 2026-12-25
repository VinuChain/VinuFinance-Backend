const assert = require("node:assert/strict");
const { mkdtempSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { spawnSync } = require("node:child_process");
const { after, test } = require("node:test");

const directory = mkdtempSync(join(tmpdir(), "vinufinance-audit-gate-"));
after(() => rmSync(directory, { recursive: true, force: true }));

function run(vulnerabilities) {
  const input = join(directory, `${Math.random()}.jsonl`);
  writeFileSync(input, `${JSON.stringify({ type: "auditSummary", data: { vulnerabilities } })}\n`);
  return spawnSync(process.execPath, [join(__dirname, "audit_gate.js"), input], { encoding: "utf8" });
}

test("accepts a clean audit summary", () => {
  assert.equal(run({ high: 0, critical: 0 }).status, 0);
});

test("rejects summary-only high and critical advisories", () => {
  assert.equal(run({ high: 1, critical: 0 }).status, 1);
  assert.equal(run({ high: 0, critical: 1 }).status, 1);
});

test("rejects malformed audit summaries", () => {
  assert.equal(run({ high: 0 }).status, 1);
});

function runAdvisories(scope, summaryHigh, advisories) {
  const input = join(directory, `${Math.random()}.jsonl`);
  const lines = advisories.map((advisory) => ({ type: "auditAdvisory", data: { advisory } }));
  lines.push({ type: "auditSummary", data: { vulnerabilities: { high: summaryHigh, critical: 0 } } });
  writeFileSync(input, lines.map((line) => JSON.stringify(line)).join("\n") + "\n");
  return spawnSync(process.execPath, [join(__dirname, "audit_gate.js"), input, scope], { encoding: "utf8" });
}

// The shape a dev-only, unpatched advisory takes. It once had an exception.
function unpatchedDevHigh(overrides = {}) {
  return {
    module_name: "braces",
    severity: "high",
    github_advisory_id: "GHSA-vfj7-8cjw-p6xm",
    patched_versions: "<0.0.0",
    findings: [{ paths: ["solidity-coverage>mocha>chokidar>braces"] }],
    ...overrides,
  };
}

test("rejects an unpatched dev-only high advisory in both scopes", () => {
  assert.equal(runAdvisories("full", 1, [unpatchedDevHigh()]).status, 1);
  assert.equal(runAdvisories("production", 1, [unpatchedDevHigh()]).status, 1);
});

test("rejects a high advisory that has no dependency path", () => {
  assert.equal(runAdvisories("full", 1, [unpatchedDevHigh({ findings: [] })]).status, 1);
});

test("rejects a high advisory record that the summary does not count", () => {
  assert.equal(runAdvisories("full", 0, [unpatchedDevHigh()]).status, 1);
});

test("accepts moderate advisories and still reports the summary", () => {
  const result = runAdvisories("full", 0, [unpatchedDevHigh({ severity: "moderate" })]);
  assert.equal(result.status, 0);
  assert.equal(JSON.parse(result.stdout).pass, true);
});
