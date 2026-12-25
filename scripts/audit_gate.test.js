const assert = require("node:assert/strict");
const { mkdtempSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { spawnSync } = require("node:child_process");
const { after, test } = require("node:test");

const gate = join(__dirname, "audit_gate.js");
const directory = mkdtempSync(join(tmpdir(), "vinufinance-audit-gate-"));
after(() => rmSync(directory, { recursive: true, force: true }));

function runFile(input, scope = "full") {
  return spawnSync(process.execPath, [gate, input, scope], { encoding: "utf8" });
}

function runText(text, scope) {
  const input = join(directory, `${Math.random()}.jsonl`);
  writeFileSync(input, text);
  return runFile(input, scope);
}

function summary(vulnerabilities = {}, data = {}) {
  return {
    type: "auditSummary",
    data: { vulnerabilities: { high: 0, critical: 0, ...vulnerabilities }, totalDependencies: 45, ...data },
  };
}

function advisory(overrides = {}) {
  return {
    type: "auditAdvisory",
    data: {
      advisory: {
        module_name: "example",
        severity: "high",
        github_advisory_id: "GHSA-test",
        vulnerable_versions: "<2.0.0",
        patched_versions: "<0.0.0",
        findings: [{ paths: ["dev-tool>example"] }],
        ...overrides,
      },
    },
  };
}

function runRecords(records, scope) {
  return runText(records.map((record) => `${JSON.stringify(record)}\n`).join(""), scope);
}

// Checks the reason as well as the exit code: a crash also exits 1.
function assertRejectedInput(result, reason) {
  assert.equal(result.status, 1);
  assert.match(result.stderr, reason);
  assert.equal(result.stdout, "");
}

function assertRejectedReport(result) {
  assert.equal(result.status, 1);
  const report = JSON.parse(result.stdout);
  assert.equal(report.pass, false);
  return report;
}

test("accepts a clean audit summary", () => {
  const result = runRecords([summary()]);
  assert.equal(result.status, 0);
  assert.equal(JSON.parse(result.stdout).pass, true);
});

test("reads stdin and defaults to the full scope without arguments", () => {
  const result = spawnSync(process.execPath, [gate], { encoding: "utf8", input: JSON.stringify(summary()) });
  assert.equal(result.status, 0);
  assert.equal(JSON.parse(result.stdout).scope, "full");
});

test("rejects summary-only high and critical advisories", () => {
  assertRejectedReport(runRecords([summary({ high: 1 })]));
  assertRejectedReport(runRecords([summary({ critical: 1 })]));
});

test("rejects high and critical records that the summary does not count", () => {
  const high = assertRejectedReport(runRecords([advisory(), summary()]));
  assert.equal(high.unapprovedHigh.length, 1);
  assert.deepEqual(high.lowerSeverity, []);
  const critical = assertRejectedReport(runRecords([advisory({ severity: "critical" }), summary()]));
  assert.equal(critical.critical.length, 1);
  assert.deepEqual(critical.lowerSeverity, []);
});

test("rejects an unpatched dev-only high advisory in both scopes", () => {
  for (const scope of ["full", "production"]) {
    const report = assertRejectedReport(runRecords([advisory(), summary({ high: 1 })], scope));
    assert.equal(report.scope, scope);
    assert.equal(report.unapprovedHigh[0].path, "dev-tool>example");
  }
});

test("rejects a high advisory that has no dependency path, even if the summary does not count it", () => {
  for (const findings of [undefined, [], [{}], [{ paths: [] }]]) {
    const report = assertRejectedReport(runRecords([advisory({ findings }), summary()]));
    assert.match(report.unapprovedHigh[0].reason, /no dependency path/);
  }
});

test("rejects missing or invalid severity counts", () => {
  const invalid = /missing or invalid high\/critical counts/;
  assertRejectedInput(runRecords([{ type: "auditSummary" }]), invalid);
  assertRejectedInput(runRecords([summary({}, { vulnerabilities: undefined })]), invalid);
  for (const count of [undefined, null, "0", 0.5, -1]) {
    assertRejectedInput(runRecords([summary({ high: count })]), invalid);
    assertRejectedInput(runRecords([summary({ critical: count })]), invalid);
  }
});

test("rejects an audit that covered no dependencies", () => {
  for (const totalDependencies of [undefined, null, "45", 0.5, 0, -1]) {
    assertRejectedInput(runRecords([summary({}, { totalDependencies })]), /covers no dependencies/);
  }
});

test("rejects missing, empty, cut-off and invalid input", () => {
  assertRejectedInput(runFile(join(directory, "missing.jsonl")), /\[audit-gate\] could not read/);
  assertRejectedInput(runText(""), /no auditSummary record found/);
  assertRejectedInput(runRecords([advisory({ severity: "low" })]), /no auditSummary record found/);
  assertRejectedInput(runText(JSON.stringify(summary()).slice(0, -5)), /\[audit-gate\] invalid JSONL at line 1/);
  assertRejectedInput(runText(`${JSON.stringify(summary())}\nnot json\n`), /\[audit-gate\] invalid JSONL at line 2/);
  assertRejectedInput(runRecords([{ type: "auditAdvisory" }, summary()]), /\[audit-gate\] auditAdvisory record has no advisory/);
  assertRejectedInput(
    runRecords([{ type: "auditAdvisory", data: {} }, summary()]),
    /\[audit-gate\] auditAdvisory record has no advisory/
  );
});

test("accepts lower severities and reports each advisory with its paths", () => {
  const moderate = { severity: "moderate", patched_versions: ">=2.0.0" };
  const result = runRecords([
    advisory({ ...moderate, findings: [{ paths: ["a>example"] }] }),
    advisory({ ...moderate, findings: [{ paths: ["a>example", "b>example"] }] }),
    // One advisory can cover several ranges of a package, and several packages.
    advisory({ ...moderate, vulnerable_versions: ">=3.0.0 <3.1.0", patched_versions: ">=3.1.0" }),
    advisory({ ...moderate, module_name: "example-fork", findings: [{ paths: ["c>example-fork"] }] }),
    advisory({ severity: "low", github_advisory_id: "GHSA-other", findings: undefined }),
    summary({ moderate: 4, low: 1 }),
  ]);
  assert.equal(result.status, 0);
  const report = JSON.parse(result.stdout);
  assert.equal(report.summary.vulnerabilities.moderate, 4);
  assert.deepEqual(report.lowerSeverity, [
    {
      module: "example",
      severity: "moderate",
      advisory: "GHSA-test",
      patched: ">=2.0.0",
      findings: 2,
      paths: ["a>example", "b>example"],
    },
    {
      module: "example",
      severity: "moderate",
      advisory: "GHSA-test",
      patched: ">=3.1.0",
      findings: 1,
      paths: ["dev-tool>example"],
    },
    {
      module: "example-fork",
      severity: "moderate",
      advisory: "GHSA-test",
      patched: ">=2.0.0",
      findings: 1,
      paths: ["c>example-fork"],
    },
    { module: "example", severity: "low", advisory: "GHSA-other", patched: "<0.0.0", findings: 1, paths: [] },
  ]);
});
