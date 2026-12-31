# Dependency audit policy

CI audits the runtime dependency graph and the complete Hardhat/Foundry
toolchain separately. `scripts/audit_gate.js` rejects every critical or high
advisory, including a summary whose advisory records are incomplete, and any
audit that covered no dependencies. Lower severities are listed in the emitted
report.

As of 2026-12-29 both the production and full audits report 9 low, 0 moderate,
0 high and 0 critical findings. All nine are for `elliptic`.
To refresh this section:

1. Take the counts, advisories and patched releases from `summary` and
   `lowerSeverity` in the "Audit full dependency graph" step of the
   `dependency-audit` CI job.
2. Take the dependents from `yarn why <package>` after an install. `yarn audit`
   lists only some of the paths. For example, it omits `secp256k1` for `elliptic`.

| Package | Findings | Affected version: needed by | Patched release |
| --- | --- | --- | --- |
| `elliptic` | 9 low (GHSA-848j-6mx2-7j84) | 6.6.1: `@ethersproject/signing-key` (production, through `ethers`), `secp256k1` (dev only) | none |

`elliptic`'s advisory concerns a risky primitive implementation in signing. The
repository's runtime only reads chain state over HTTP RPC and signs through the
operator's own wallet, never with attacker-supplied inputs.

`yarn audit` sees only the GitHub/npm advisory database. axios (dev-only, through
`hardhat-gas-reporter`) also has GHSA-5gxj-9r28-x6r4, published only in its own
repository and not yet patched. It is not reachable here and is tracked in
[#24](https://github.com/VinuChain/VinuFinance-Backend/issues/24).

There are no approved exceptions: any high or critical advisory fails the gate
in both scopes.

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
| Ethers provider `ws` | 8.23.4 | Hardhat and reconciler suites |
| `hardhat>mocha>minimatch` | 11.0.30 | Mocha CLI file exclusion |
| `hardhat>mocha>glob` and `hardhat-gas-reporter>glob` | 15.0.19 | Mocha CLI discovery and gas report merging |

The three scoped resolutions for [#25](https://github.com/VinuChain/VinuFinance-Backend/issues/25)
replace `glob` 10 and `minimatch` 9 in the affected development tools. Mocha
and the gas reporter share `glob` 15.0.19, which uses `minimatch` 11.0.30.
The versions used by `solidity-coverage` stay within their original ranges.
Both patched packages exclude Node.js 21. Use Node.js 22 for development to
match CI. The production dependency graph and runtime requirement are unchanged.

Yarn warns because the overrides exceed the tools' declared ranges. When
upstream releases accept patched versions, remove the corresponding overrides
and their version assertions in `scripts/dependency_globs.test.js`. Keep the
CLI tests, check the paths with `yarn why glob` and `yarn why minimatch`, and
rerun the audits and compatibility tests.

The lockfile also pins patched `cookie`, `diff`, `uuid`, `pbkdf2` (3.1.7), and affected `bn.js`
paths. Runtime code uses HTTP RPC and does not expose WebSocket, ZIP, or compiler
temporary-file inputs to users. Operators must still inspect the complete audit
report whenever a dependency or advisory changes.

Run the local checks in a subshell so the error settings and cleanup trap
stay local to the audit. Yarn exits nonzero even for low findings. The gates
read both reports and apply the severity policy.

```bash
(
  set -e
  yarn install --frozen-lockfile
  yarn check --integrity
  node --test scripts/audit_gate.test.js scripts/dependency_globs.test.js

  audit_dir="$(mktemp -d)" || exit 1
  trap 'rm -f -- "$audit_dir/production.jsonl" "$audit_dir/full.jsonl"
        rmdir -- "$audit_dir"' EXIT
  set +e
  yarn audit --groups dependencies --json > "$audit_dir/production.jsonl"
  yarn audit --json > "$audit_dir/full.jsonl"
  set -e
  node scripts/audit_gate.js "$audit_dir/production.jsonl" production
  node scripts/audit_gate.js "$audit_dir/full.jsonl" full
)
```

The subshell removes its private reports on exit. Never commit audit output,
credentials, or explorer API keys.
