# VinuChain Deployment

This guide covers VinuFinance deployment specifics for VinuChain.

> **Legacy mainnet warning:** The values below are example deployment
> inputs, not the immutable mainnet deployment. For exact legacy addresses,
> constructor arguments, decimals, runtime hashes, and verification status use
> [`legacy-vinuchain.md`](legacy-vinuchain.md) and
> [`deployments/vinuchain-legacy.json`](../../deployments/vinuchain-legacy.json).
> Never deploy or verify a legacy pool from a copied example.

## VinuChain Network

| Property | Value |
|----------|-------|
| Chain ID | 207 |
| Native Token | VC (VinuChain) |
| Wrapped Native | WVC (Wrapped VinuChain) |
| Block Time | ~3 seconds |
| Consensus | Proof of Stake (PoS) |

### VinuChain Testnet

| Property | Value |
|----------|-------|
| Chain ID | 206 |
| RPC URL | https://testnet-rpc.vinuchain.org |
| Explorer | https://testnet.vinuexplorer.org |

Hardhat registers this network as `vinuchainTestnet` and reads an optional
`VINUCHAIN_TESTNET_RPC_URL` override. The production script is guarded to
chain ID `207` and must never be used to deploy this mainnet configuration to
testnet. Run `yarn test:deployment` for the production-equivalent local
rehearsal; it deploys only mock tokens and real protocol contracts to the
ephemeral Hardhat chain and submits no testnet or mainnet transactions.

## Network Configuration

Both networks are defined in [`hardhat.config.ts`](../../hardhat.config.ts).
Before a release, run `yarn verify:compiler` to compare the Hardhat and Foundry
artifacts, which share the
[pinned compiler settings](../guides/local-development.md#2-install-dependencies).

### MetaMask Setup

Add VinuChain to MetaMask:

| Setting | Value |
|---------|-------|
| Network Name | VinuChain |
| RPC URL | https://rpc.vinuchain.org |
| Chain ID | 207 |
| Symbol | VC |
| Explorer | https://mainnet.vinuexplorer.org |

## Token Addresses

### Core Tokens

| Token | Address | Decimals |
|-------|---------|----------|
| WVC (Wrapped VC) | `0xEd8c5530a0A086a12f57275728128a60DFf04230` | 18 |
| USDT | `0xC0264277fcCa5FCfabd41a8bC01c1FcAF8383E41` | 6 |
| VINU (Governance) | `0x00c1E515EA9579856304198EFb15f525A0bb50f6` | 18 |

## Contract Verification

Verification is a release-recording step, not proof that the current checkout
matches an existing mainnet address. For the immutable `legacy-mainnet-v1`
generation, use [`legacy-vinuchain.md`](legacy-vinuchain.md). It
names the source commit and shows that the deployed bytecode matches it, except for the
compiler metadata. The original compiler input is not available, so the pools are not
verified on the Explorer.
Only the original operator, with that original compiler input and constructor
arguments, can submit a valid explorer verification request. Do not submit the
current checkout’s artifacts or copied illustrative values for those addresses.

### Current deployment verification

VinuExplorer exposes the Blockscout-compatible Etherscan API used by this
repository's `@nomicfoundation/hardhat-verify` configuration:

- Browser: `https://mainnet.vinuexplorer.org`
- API: `https://mainnet.vinuexplorer.org/api`
- Chain ID: `207` (`vinuchain`)
- API key: not required for the Blockscout provider

Validate the custom-chain registration and list-networks output without
submitting a verification request:

```bash
yarn verify:network
```

The endpoint can be checked read-only before any verification submission:

```bash
curl --fail --silent 'https://mainnet.vinuexplorer.org/api?module=block&action=eth_block_number'
curl --fail --silent 'https://mainnet.vinuexplorer.org/api?module=contract&action=getsourcecode&address=0x0000000000000000000000000000000000000000'
```

### Using Hardhat

For contracts with array parameters, create a constructor arguments file:

**1. Controller Verification**

```bash
# Controller has 8 parameters (no arrays)
npx hardhat verify --network vinuchain \
    CONTROLLER_ADDRESS \
    "VINU_ADDRESS" \
    5000 \
    5000 \
    5000 \
    5000 \
    86400 \
    604800 \
    "VETO_HOLDER_ADDRESS"
```

The Controller derives `basePoolCreationCodeHash` internally as
`keccak256(type(BasePool).creationCode)`. Confirm the deployed value matches
the `BasePool` artifact compiled from the release commit with the pinned
compiler settings (the equivalent Hardhat value is
`ethers.utils.keccak256(BasePool.bytecode)`).

**2. BasePool Verification**

Since BasePool uses array parameters, create a file `arguments.js`:

```javascript
// arguments.js
module.exports = [
    ["USDT_ADDRESS", "WVC_ADDRESS"],           // _tokens array
    18,                                         // _collTokenDecimals
    2592000,                                   // _loanTenor
    "500000",                                  // _maxLoanPerColl (0.5 USDT; USDT has 6 decimals)
    ["150000000000000000", "20000000000000000"], // _rs array [r1, r2] = [15%, 2%] (r1 > r2)
    ["10000000000", "100000000000"],           // _liquidityBnds array
    "100000000",                               // _minLoan
    "10000000000000000",                       // _creatorFee
    "1000000000",                              // _minLiquidity
    "CONTROLLER_ADDRESS",                      // _poolController
    "1000000000000000000"                      // _rewardCoefficient
];
```

Then verify:

```bash
npx hardhat verify --network vinuchain \
    --constructor-args arguments.js \
    POOL_ADDRESS
```

### Manual Verification

If automatic verification fails:

1. Go to [VinuExplorer](https://mainnet.vinuexplorer.org)
2. Navigate to contract address
3. Click "Verify Contract"
4. Select "Solidity (Standard JSON-Input)"
5. Upload the matching build input from `artifacts/build-info/`
6. Match solc `0.8.36`, EVM `cancun`, optimizer runs `200`, Yul enabled, and
   metadata bytecode hash `none`

## Gas Costs on VinuChain

| Operation | Estimated Gas | Cost (at 1 gwei) |
|-----------|---------------|------------------|
| Controller Deploy (measured) | ~4.06M | ~0.00406 VC |
| `Controller.createPool` (BasePool, measured) | ~5.00M | ~0.00500 VC |

## Rate Domain

For every pool, the production pre-flight and `BasePool` constructor enforce
the same cast-safe rate domain: with `U = 2^128 - 1`, the reciprocal peak
`r1 × liquidityBnd1` must not make the `minLoan` repayment exceed `U`.
The exact ceiling is `floor(((U - minLoan + 1) × BASE - 1) / minLoan)`;
all values are raw loan-token units where applicable.

## Production Deploy Runbook

The canonical production deploy uses **`scripts/deploy.prod.ts`** (env-driven, no
mocks, no hardcoded escrow). To try the same deployment locally with mock tokens,
run `yarn test:deployment`.

### Prerequisites

1. **Environment**: copy `.env.example` to `.env` and fill in:
   - `PRIVATE_KEY` — the funded deployer EOA (kept secret; `.env` is gitignored).
   - `VINUCHAIN_RPC_URL` — defaults to `https://rpc.vinuchain.org` if unset.
   - `LOAN_CCY_TOKEN`, `COLL_CCY_TOKEN`, `VOTE_TOKEN`, `VETO_HOLDER`,
     `EMERGENCY_ESCROW` — all required; the script aborts on any missing,
     zero, or placeholder address.
   - **Required economic params** (`MAX_LOAN_PER_COLL`, `LIQUIDITY_BND_1`,
     `LIQUIDITY_BND_2`, `MIN_LOAN`, `MIN_LIQUIDITY`) — these are
     loan-token-decimal-dependent and have **NO defaults**; the script aborts if
     any is unset (see the Decimals sanity check below).
   - Review the defaults for `LOAN_TENOR`, `R1`, `R2`, `CREATOR_FEE`, the four
     `*_THRESHOLD`s, `SNAPSHOT_TOKEN_EVERY` and `CONTROLLER_LOCK_PERIOD`.
   - Choose `REWARD_COEFFICIENT` for the loan token's decimals. The deploy script
     scales this decimal by `10^18`. At the default `1.0`, one whole loan token
     held for one second in a whitelisted pool requests one raw vote-token unit
     per raw loan-token unit. With an 18-decimal vote token, that is `10^-12`
     vote tokens for a 6-decimal loan token or `1` for an 18-decimal loan token,
     before the reward supply cap. The core Hardhat tests read the same variable
     as a raw integer. Override it for tests, for example with
     `REWARD_COEFFICIENT=1000000000000000 npm test` in a POSIX shell.
   - `COLL_TOKEN_DECIMALS` — optional check. The script reads the collateral
     token's `decimals()` itself and refuses to run if this is set to anything else.
2. **Decimals sanity check** (do this BEFORE filling in the economic params): the
   five required economic params are denominated in the LOAN TOKEN's raw base
   units, so each must be recomputed for the loan token's decimals. Confirm the
   loan token's `decimals()` on-chain, then derive each value, e.g.:
   ```
   MAX_LOAN_PER_COLL = price_in_loanCcy_per_whole_collateral * 10**loanCcyDecimals
   ```
   For the documented USDT(6) loan pool, "0.5 USDT lent per 1 WVC" =
   `0.5 * 10**6 = 500000`. Getting these wrong (e.g. an 18-decimal value against a
   6-decimal loan token) mis-collateralizes the pool — `BasePool.loanTerms`
   computes `loan ≈ pledge * maxLoanPerColl / 10**collTokenDecimals`, and
   `_maxLoanPerColl` is "denominated in loanCcy decimals"
   (the `_maxLoanPerColl` note in `contracts/BasePool.sol`). The `.env.example` carries a worked USDT(6)
   example for all five.
3. **Funded deployer**: the deployer must hold at least `0.1 VC` (checked by the
   script before any transaction).
4. **Compile**: `npx hardhat compile` must succeed.

The script validates every address (`^0x[0-9a-fA-F]{40}$`, non-zero,
non-placeholder), requires the five decimal-dependent economic params (no
defaults), asserts `LOAN_CCY_TOKEN != COLL_CCY_TOKEN`, `R1 > R2 > 0`,
`LIQUIDITY_BND_2 > LIQUIDITY_BND_1 > 0`, `MAX_LOAN_PER_COLL > 0`,
`MIN_LIQUIDITY >= 1000`, each governance threshold in `(0, 10000]`, and that the
connected chain is `207` (VinuChain mainnet). It refuses to run on any other chain.

### Deploy Command

```bash
npx hardhat run scripts/deploy.prod.ts --network vinuchain
```

The script deploys, in order: **Controller -> Controller-created BasePool ->
MultiClaim -> EmergencyWithdrawal**, writes `deployments/vinuchain.json` with
structured per-contract `address`, `txHash`, `blockNumber`, and
`verification: false` records plus parameters and the BasePool creation-code
hash, and prints a summary and post-deploy checklist. It does
**not** mutate pool state (no whitelist proposal, no approvals, no smoke test) —
those are the manual steps below.

### Post-Deploy Steps

1. **Record** `deployments/vinuchain.json` (commit it, archive it, share the
   structured addresses, transaction hashes, block numbers, and verification
   status).
2. **Verify each new contract** on the explorer using the exact deployment-era
   standard JSON compiler input and constructor arguments recorded with the
   release. For immutable `legacy-mainnet-v1` addresses, stop and follow
   [`legacy-vinuchain.md`](legacy-vinuchain.md); the current checkout and its
   illustrative artifacts are not valid proof for that generation.
3. **Update [vinuchain-lists](https://github.com/VinuChain/vinuchain-lists) and the
   frontend config** with the new contract addresses.
4. **Transfer the Controller veto holder to the multisig** if it was bootstrapped
   from an EOA (`VETO_HOLDER`).
5. **Governance bootstrap**: stake VINU in the Controller, create the whitelist
   proposal for the pool, vote, and have the veto holder approve it.
6. **Smoke test with small amounts**: `addLiquidity` -> `borrow` -> `repay` ->
   `claim`, then confirm the interest rate, balances and pool state. The first
   deposit must be larger than `minLiquidity`, and that reserve stays in the pool.
7. **Confirm governance**: fund rewards with `Controller.depositRewardSupply`,
   then check that LP rewards accrue and that the Controller can pause and unpause
   the pool.
8. **Seed initial liquidity** and check the frontend flows on mainnet.

## Monitoring

### Key Metrics

Monitor these on VinuChain:

1. **Pool Utilization**: totalLiquidity vs active loans
2. **Interest Rates**: Current rates vs boundaries
3. **Default Rate**: Percentage of loans not repaid
4. **TVL**: Total value locked across pools

### Event Monitoring

Set up event listeners:

```javascript
// Monitor new loans
pool.on("Borrow", (borrower, loanIdx, collateral, loanAmount) => {
    console.log(`New loan: ${loanIdx} for ${loanAmount}`);
});

// Monitor liquidity changes
pool.on("AddLiquidity", (lp, amount, shares) => {
    console.log(`LP ${lp} added ${amount}`);
});
```

## Emergency Procedures

### Pause Pool

```javascript
// Create PAUSE proposal
await controller.createProposal(
    poolAddress,
    0,  // PAUSE action
    Math.floor(Date.now() / 1000) + 86400
);

// This vote pauses the pool if total votes meet the configured pauseThreshold.
await controller.vote(proposalIdx);
```

## Related

- [Deployment Overview](overview.md)
- [Creating Pools](creating-pools.md)
- [Governance Guide](../guides/governance.md)
