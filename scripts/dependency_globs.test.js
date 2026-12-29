const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { mkdtempSync, readFileSync, rmSync, writeFileSync } = require("node:fs");
const { createRequire } = require("node:module");
const { dirname, join } = require("node:path");
const { test } = require("node:test");
const { resolutions } = require("../package.json");

function fixtureDirectory(t) {
  const directory = mkdtempSync(join(__dirname, ".dependency-globs-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

test("the Mocha CLI bundled with Hardhat discovers specs by glob and excludes ignored files", (t) => {
  const directory = fixtureDirectory(t);
  // Resolve from Hardhat, since solidity-coverage installs a different Mocha.
  const fromHardhat = createRequire(require.resolve("hardhat"));
  const mocha = fromHardhat.resolve("mocha/bin/mocha.js");
  const fromMocha = createRequire(mocha);
  assert.equal(fromMocha("minimatch/package.json").version, resolutions["hardhat/mocha/minimatch"]);
  assert.equal(fromMocha("glob/package.json").version, resolutions["hardhat/mocha/glob"]);
  writeFileSync(join(directory, "keep.spec.cjs"), 'it("selected", () => {});');
  writeFileSync(join(directory, "skip.spec.cjs"), 'throw Error("ignored spec loaded");');
  const output = execFileSync(process.execPath, [
    mocha, "--no-config", "--no-package", "*.spec.cjs", "--ignore", "skip.*", "--reporter", "json",
  ], { cwd: directory, encoding: "utf8", timeout: 30000 });
  assert.deepEqual(JSON.parse(output).passes.map((entry) => entry.title), ["selected"]);
});

test("the gas reporter merges both JSON reports selected by a wildcard", (t) => {
  const directory = fixtureDirectory(t);
  const fromReporter = createRequire(require.resolve("hardhat-gas-reporter"));
  assert.equal(fromReporter("glob/package.json").version, resolutions["hardhat-gas-reporter/glob"]);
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
  ], { cwd: directory, encoding: "utf8", timeout: 60000 });
  const merged = JSON.parse(readFileSync(output, "utf8"));
  assert.deepEqual(merged.data.deployments[0].gasData, [21000, 42000]);
});
