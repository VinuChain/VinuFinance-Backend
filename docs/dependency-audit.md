# Dependency audit policy

CI audits the runtime dependency graph and the complete Hardhat/Foundry
toolchain separately. `scripts/audit_gate.js` rejects every critical or high
advisory, including a summary whose advisory records are incomplete, and any
audit that covered no dependencies. Lower severities are listed in the emitted
report.

As of 2026-12-25 the full-graph run reports 9 low, 10 moderate, 0 high and 0
critical findings. The production graph reports only the `elliptic` findings.
To refresh this section:

1. Take the counts, advisories and patched releases from `summary` and
   `lowerSeverity` in the "Audit full dependency graph" step of the
   `dependency-audit` CI job.
2. Take the dependents from `yarn why <package>` after an install. `yarn audit`
   lists only some of the paths. For example, it omits `hardhat-gas-reporter`.

| Package | Findings | Affected version: needed by | Patched release |
| --- | --- | --- | --- |
| `elliptic` | 9 low (GHSA-848j-6mx2-7j84) | 6.6.1: `@ethersproject/signing-key` (production, through `ethers`), `secp256k1` (dev only) | none |
| `minimatch` | 8 moderate (GHSA-g3hv-75wg-m249, GHSA-c859-jr93-m5j4) | 9.0.9: `mocha`, `glob` 10.5.0 | 11.0.8 |
| `glob` | 2 moderate (GHSA-3g3m-2fjr-6pw4) | 10.5.0: `mocha` (directly and through `hardhat`), `hardhat-gas-reporter` | 13.0.7 |

`elliptic`'s advisory concerns a risky primitive implementation in signing. The
repository's runtime only reads chain state over HTTP RPC and signs through the
operator's own wallet, never with attacker-supplied inputs.

`minimatch` and `glob` are absent from the production graph. `mocha` uses them
only in its command line (`test_legacy`), and `hardhat-gas-reporter` uses `glob`
only in its report-merge tasks. Both get only trusted globs, never user input.
`hardhat test` finds test files with its own code. The findings are reported, not
suppressed. The patched versions are outside the ranges that `mocha` 11 and
`hardhat-gas-reporter` declare, and CI does not run the code that uses them, so
it could not prove a forced upgrade. They wait for upstream releases, tracked in
[#25](https://github.com/VinuChain/VinuFinance-Backend/issues/25).

`yarn audit` sees only the GitHub/npm advisory database. axios (dev-only, through
`hardhat-gas-reporter`) also has GHSA-5gxj-9r28-x6r4, published only in its own
repository and not yet patched. It is not reachable here and is tracked in
[#24](https://github.com/VinuChain/VinuFinance-Backend/issues/24).

There are no approved exceptions: any high or critical advisory fails the gate
in both scopes. The former `braces` exception was removed after its advisory,
GHSA-vfj7-8cjw-p6xm, was withdrawn on 2026-10-23.

## Out-of-range security resolutions

Some upstream tools pin vulnerable versions too narrowly. Yarn resolutions pin
patched replacements, and the compile, test, coverage, deployment, compiler,
network, and reconciliation gates provide compatibility evidence. `yarn check
--integrity` verifies the installed lockfile; `--verify-tree` is intentionally
unsuitable because it rejects these audited overrides before compatibility
tests can run.

| Advisory path | Pinned replacement | Compatibility gate |
| --- | --- | --- |
| Mocha/Hardhat `serialize-javascript` | 7.1.3 | Hardhat tests and coverage |
| Hardhat `solc>tmp` | 0.2.7 | compile and compiler alignment |
| Hardhat `adm-zip` | 0.6.1 | compile and deployment rehearsal |
| Hardhat Verify `undici` | 6.29.1 | network registration check |
| Ethers provider `ws` | 8.23.3 | Hardhat and reconciler suites |

The lockfile also pins patched `cookie`, `diff`, `uuid`, `pbkdf2` (3.1.7), and affected `bn.js`
paths. Runtime code uses HTTP RPC and does not expose WebSocket, ZIP, or compiler
temporary-file inputs to users. Operators must still inspect the complete audit
report whenever a dependency or advisory changes.

For a reproducible local check:

```bash
yarn install --frozen-lockfile
yarn check --integrity
node --test scripts/audit_gate.test.js
audit_dir="$(mktemp -d)"
set +e
yarn audit --groups dependencies --json > "$audit_dir/production.jsonl"
yarn audit --json > "$audit_dir/full.jsonl"
set -e
node scripts/audit_gate.js "$audit_dir/production.jsonl" production
node scripts/audit_gate.js "$audit_dir/full.jsonl" full
```

Use a private temporary directory for the audit reports. Never commit audit
output, credentials, or explorer API keys.
