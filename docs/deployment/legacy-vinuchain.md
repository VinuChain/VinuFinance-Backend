# Legacy VinuChain deployment record

This document is the verification record for the immutable `legacy-mainnet-v1`
generation. The machine-readable source of truth is
[`deployments/vinuchain-legacy.json`](../../deployments/vinuchain-legacy.json).
Do not use the illustrative values in the generic deployment guide for this
generation.

## Network and release identity

| Field | Value |
| --- | --- |
| Network | VinuChain |
| Chain ID | `207` |
| RPC | `https://rpc.vinuchain.org` |
| Explorer | `https://mainnet.vinuexplorer.org` |
| Event scan lower bound | Block `100000` |
| Observation | Block `14707477`, timestamp `1788069122` (`2026-08-30T05:52:02Z`) |
| Generation | `legacy-mainnet-v1` |

The read-only reconciler checks the current head by default:

```bash
node scripts/reconcile-legacy.mjs --json
node scripts/reconcile-legacy.mjs --json --block 14707477
```

When no block is supplied it resolves the head once, then pins every code,
contract, balance, loan, and event read to that block tag. The report includes
the block number, hash, timestamp, ten-pool `NewSubPool` inventory, and creator
fee values.

The historical form requires an archive-capable RPC. A pruned endpoint may
return `missing trie node`; that is an unavailable historical read, not proof
that the state changed.

## Verification provenance

The current checkout is **not** bytecode-equivalent to the immutable legacy
BasePool deployment. Do not run a generic or current-checkout Hardhat
verification command against these mainnet addresses.

The source is commit `142a918c0be2f4107d28e24da37ed019ad3558ed` (short commit
`142a918`) of this repository. Compiled with the settings below, it gives the runtime
bytecode that `eth_getCode` returns for every contract of this generation, except for
the compiler metadata at the end. That metadata holds a hash of the original compiler
input, which is not available, so paths or comments of the original source may differ.
The code that runs does not.

| Setting | Value |
| --- | --- |
| Compiler | solc `0.8.21+commit.d9974bed` |
| OpenZeppelin Contracts | `4.8.2` |
| Optimizer | enabled, `200` runs, Yul enabled (the default) |
| EVM target | `paris` (`london` gives the same code) |

Compared on 2026-12-26 at the head of the chain:

| Contract | Address | Runtime bytes compared | Metadata bytes ignored | Result |
| --- | --- | ---: | ---: | --- |
| WVC/USDT 1 | `0xfeec5A79D8f6d0CcC9f55Ed96cf985501CC4Db37` | 13339 | 53 | Match |
| VINU/USDT 1 | `0x2Eb1970dc38AfF84735cf965126ec5044197285C` | 13339 | 53 | Match |
| VINU/WVC 1 | `0x68EA6F302e1bFDEbCC6336e7309463c97c100a05` | 13339 | 53 | Match |
| WVC/VINU 1 | `0xB8F54383b78FAb60D2eCedc59B5cde9a6ae655d1` | 13339 | 53 | Match |
| WVC/USDT 2 | `0xF0e98da5EF7CA6aD88E42cD3fc47546B10618F1b` | 13339 | 53 | Match |
| VINU/USDT 2 | `0x81FF52B811F13548782B4dfBff604045F4786dfb` | 13339 | 53 | Match |
| WVC/USDT 3 | `0x02C9888b942FC237f413d759663F4415FC8A80FB` | 13339 | 53 | Match |
| VINU/USDT 3 | `0x2111Bcd337dcbF62F02A93b758030673f0458fe9` | 13339 | 53 | Match |
| VINU/WVC 2 | `0xfE3BcC21F7a48F23C149a0730DA275f42dc8b1e0` | 13339 | 53 | Match |
| WVC/VINU 2 | `0x0e603483590134f31a67A9D43e7d04193E80e482` | 13339 | 53 | Match |
| Controller | `0x17bA239f2815BA01152522521737275a2439216f` | 11916 | 53 | Match |
| MultiClaim | `0xA260d19aEe266cC85F41f160271F9C72ea8E2837` | 2578 | 53 | Match |
| EmergencyWithdrawal | `0xeBC1C9Ae7FC761330929d682d97334513C1FcB4b` | 3075 | 53 | Match |

Runtime code does not include the constructor. The commit before `142a918` differs
only in an error message of the pool's constructor, so it gives the same result.

None of these contracts has immutables. As a control, changing one `<=` to `<` in
`BasePool.sol` changes 10,648 of the 13,339 bytes.

To repeat the comparison, run this from the repository root. It needs the full Git
history, and it only reads from the chain. It exits with an error if a contract does
not match:

```bash
manifest="$PWD/deployments/vinuchain-legacy.json"
dir="$(mktemp -d)"
git archive 142a918c0be2f4107d28e24da37ed019ad3558ed contracts | tar x -C "$dir"
cd "$dir"
npm init -y > /dev/null  # without a package.json, npm may install into a parent folder
npm install --ignore-scripts solc@0.8.21 @openzeppelin/contracts@4.8.2
cat > compare.cjs <<'EOF'
const { existsSync, readFileSync } = require("node:fs");
const solc = require("solc");
const { network, pools, contracts } = JSON.parse(readFileSync(process.argv[2], "utf8"));
const read = (path) => readFileSync(existsSync(path) ? path : `node_modules/${path}`, "utf8");
const input = {
  language: "Solidity",
  sources: Object.fromEntries(["BasePool", "Controller", "MultiClaim", "EmergencyWithdrawal"].map((name) => [`contracts/${name}.sol`, { content: read(`contracts/${name}.sol`) }])),
  settings: { evmVersion: "paris", optimizer: { enabled: true, runs: 200 }, outputSelection: { "*": { "*": ["evm.deployedBytecode"] } } },
};
const output = JSON.parse(solc.compile(JSON.stringify(input), { import: (path) => ({ contents: read(path) }) }));
const errors = (output.errors ?? []).filter((item) => item.severity === "error");
if (errors.length) throw new Error(errors.map((item) => item.formattedMessage).join("\n"));
// The last two bytes hold the length of the metadata before them.
const code = (hex) => hex.slice(0, -2 * (parseInt(hex.slice(-4), 16) + 2));
(async () => {
  for (const { id, name = "BasePool", address } of [...pools, ...Object.values(contracts)]) {
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_getCode", params: [address, "latest"] });
    const { result } = await (await fetch(network.rpcUrl, { method: "POST", headers: { "content-type": "application/json" }, body })).json();
    const built = code(output.contracts[`contracts/${name}.sol`][name].evm.deployedBytecode.object);
    const matches = built === code(result.slice(2));
    if (!matches) process.exitCode = 1;
    console.log(id ?? name, address, built.length / 2, matches ? "Match" : "MISMATCH");
  }
})();
EOF
node compare.cjs "$manifest"
```

The pools are not verified on the Explorer. That needs the original standard-JSON
compiler input and the constructor arguments.

## Core contracts and helpers

| Contract | Address | Creation block | Runtime bytes | Runtime Keccak-256 | Explorer source status |
| --- | --- | ---: | ---: | --- | --- |
| Controller | `0x17bA239f2815BA01152522521737275a2439216f` | 164725 | 11969 | `0xb2315e088506da1a6c8ff4d166ba30510fdff26c3f7a578264e6964bd66d49e8` | Partial |
| MultiClaim | `0xA260d19aEe266cC85F41f160271F9C72ea8E2837` | 118882 | 2631 | `0x7418c30808f2c917606cd9e1a8699c4fb339685b29c4569866ac9dad7daacf50` | Full |
| EmergencyWithdrawal | `0xeBC1C9Ae7FC761330929d682d97334513C1FcB4b` | 142906 | 3128 | `0xc8079b7196f9f8caea177ac091688377616c8ad3eb2a84f476738423f5c0424a` | Full |

The Controller constructor is eight arguments, in this exact order:

```text
voteToken, pauseThreshold, unpauseThreshold, whitelistThreshold,
dewhitelistThreshold, snapshotTokenEvery, lockPeriod, vetoHolder
```

The vote token is WVC. The effective veto holder and original pool deployer
are `0xe56e67774d965c10193375fd953d2e1e2f802d16`. MultiClaim and
EmergencyWithdrawal have no constructor arguments. Their explorer statuses
are recorded above. The comparison with the source does not depend on them.

## Tokens

| Token | Address | Decimals | Creation block | Runtime bytes | Explorer source status |
| --- | --- | ---: | ---: | ---: | --- |
| WVC (`Wrapped VC`) | `0xEd8c5530a0A086a12f57275728128a60DFf04230` | 18 | 115872 | 3249 | Partial |
| USDT (`USDT@VinuChain`) | `0xC0264277fcCa5FCfabd41a8bC01c1FcAF8383E41` | **6** | 5889 | 8822 | None |
| VINU (`Vita Inu`) | `0x00c1E515EA9579856304198EFb15f525A0bb50f6` | 18 | 5983 | 2570 | Partial |

## Pool constructor verification

Every pool exposes the deployed legacy `BasePool` constructor ABI with eleven
arguments; this does not assert that the current checkout is equivalent:

```text
[_loanToken, _collateralToken], _collTokenDecimals, _loanTenor,
_maxLoanPerColl, [_r1, _r2], [_liquidityBnd1, _liquidityBnd2], _minLoan,
_creatorFee, _minLiquidity, _poolController, _rewardCoefficient
```

All ten pools use `loanTenor=2592000`, `r1=50000000000000000`,
`r2=20000000000000000`, `liquidityBnd1=10000000000000000000`,
`liquidityBnd2=100000000000000000000`, `minLoan=200000000000000000`,
`creatorFee=15000000000000000`, `minLiquidity=1000000000000000000`,
Controller `0x17bA239f2815BA01152522521737275a2439216f`, and
`rewardCoefficient=0`. Use the exact per-pool values below for the remaining
arguments:

| Pool | Address | Tokens `[loan, collateral]` | `_collTokenDecimals` | `_maxLoanPerColl` |
| --- | --- | --- | ---: | ---: |
| WVC/USDT 1 | `0xfeec5A79D8f6d0CcC9f55Ed96cf985501CC4Db37` | `[WVC, USDT]` | 18 | `10743776284000000000` |
| VINU/USDT 1 | `0x2Eb1970dc38AfF84735cf965126ec5044197285C` | `[VINU, USDT]` | 18 | `46983018994563400000000000` |
| VINU/WVC 1 | `0x68EA6F302e1bFDEbCC6336e7309463c97c100a05` | `[VINU, WVC]` | 18 | `1749218068326733000000000` |
| WVC/VINU 1 | `0xB8F54383b78FAb60D2eCedc59B5cde9a6ae655d1` | `[WVC, VINU]` | 18 | `91000000000` |
| WVC/USDT 2 | `0xF0e98da5EF7CA6aD88E42cD3fc47546B10618F1b` | `[WVC, USDT]` | **6** | `12968726842000000000` |
| VINU/USDT 2 | `0x81FF52B811F13548782B4dfBff604045F4786dfb` | `[VINU, USDT]` | **6** | `54402735680422792000000000` |
| WVC/USDT 3 | `0x02C9888b942FC237f413d759663F4415FC8A80FB` | `[WVC, USDT]` | **6** | `13645224172000000000` |
| VINU/USDT 3 | `0x2111Bcd337dcbF62F02A93b758030673f0458fe9` | `[VINU, USDT]` | **6** | `27127577119826384000000000` |
| VINU/WVC 2 | `0xfE3BcC21F7a48F23C149a0730DA275f42dc8b1e0` | `[VINU, WVC]` | 18 | `795225546426911000000000` |
| WVC/VINU 2 | `0x0e603483590134f31a67A9D43e7d04193E80e482` | `[WVC, VINU]` | 18 | `201000000000` |

For a pool, the deployment owner must reconstruct the original constructor
arguments from this manifest and the original artifact; never hand-copy the
generic guide's decimals or loan units. The following is a documentation-only
shape, not a verification command for the current checkout:

```javascript
module.exports = [
  ["LOAN_TOKEN", "COLLATERAL_TOKEN"],
  COLLATERAL_DECIMALS,
  2592000,
  "MAX_LOAN_PER_COLL",
  ["50000000000000000", "20000000000000000"],
  ["10000000000000000000", "100000000000000000000"],
  "200000000000000000",
  "15000000000000000",
  "1000000000000000000",
  "0x17bA239f2815BA01152522521737275a2439216f",
  "0"
];
```

Submit the original deployment-era standard JSON compiler input and these
constructor values to the explorer’s verification workflow. All ten BasePool
addresses were unverified at the observation. Do not record a pool as
source-verified until the explorer reports full verification and the verified
compiler settings and constructor arguments match the manifest.
