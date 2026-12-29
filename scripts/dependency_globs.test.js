const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { mkdtempSync, readFileSync, rmSync, writeFileSync } = require("node:fs");
const { createRequire } = require("node:module");
const { dirname, join } = require("node:path");
const { after, test } = require("node:test");

const directory = mkdtempSync(join(__dirname, ".dependency-globs-"));
after(() => rmSync(directory, { recursive: true, force: true }));

test("Hardhat's Mocha discovers specs by glob and excludes ignored files", () => {
  // The top-level Mocha belongs to solidity-coverage and uses different versions.
  const fromHardhat = createRequire(require.resolve("hardhat"));
  const mocha = fromHardhat.resolve("mocha/bin/mocha.js");
  writeFileSync(join(directory, "keep.spec.cjs"), 'it("selected", () => {});');
  writeFileSync(join(directory, "skip.spec.cjs"), 'throw Error("ignored spec loaded");');
  const output = execFileSync(process.execPath, [
    mocha, "*.spec.cjs", "--ignore", "skip.*", "--reporter", "json",
  ], { cwd: directory, encoding: "utf8", timeout: 30000 });
  assert.deepEqual(JSON.parse(output).passes.map((test) => test.title), ["selected"]);
});

test("the gas reporter merges both JSON reports selected by a wildcard", () => {
  // Select this config explicitly. Hardhat otherwise prefers the parent TypeScript config.
  writeFileSync(join(directory, "hardhat.config.cjs"), `
    require("hardhat-gas-reporter");
    module.exports = { networks: { hardhat: { accounts: [] } } };
  `);
  for (const gas of [21000, 42000]) {
    const report = {
      toolchain: "hardhat",
      options: { offline: true },
      data: { methods: {}, deployments: [{ name: "Pool", gasData: [gas], callData: [0] }] },
    };
    writeFileSync(join(directory, `report-${gas}.json`), JSON.stringify(report));
  }
  const output = join(directory, "merged.json");
  const manifest = require.resolve("hardhat/package.json");
  const hardhat = join(dirname(manifest), require(manifest).bin.hardhat);
  execFileSync(process.execPath, [
    hardhat, "--config", "hardhat.config.cjs", "--network", "hardhat",
    "hhgas:merge", "--output", output, "report-*.json",
  ], { cwd: directory, timeout: 60000 });
  const merged = JSON.parse(readFileSync(output, "utf8"));
  assert.deepEqual(merged.data.deployments[0].gasData, [21000, 42000]);
});
