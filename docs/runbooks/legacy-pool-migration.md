# Legacy pool migration, rollback, and monitoring

This runbook covers `legacy-mainnet-v1` only. The deployed BasePool bytecode is
immutable; changing source or frontend code does not repair an existing pool.
The read-only reconciler is the precondition for every step:

```bash
node scripts/reconcile-legacy.mjs --json
```

The script uses only `eth_chainId`, `eth_blockNumber`, `eth_getBlockByNumber`,
`eth_getCode`, `eth_getLogs` in ranges of at most 100,000 blocks, read-only `eth_call`, and
`eth_getTransactionReceipt`. It refuses any other method, and it uses no traces.
From the public VinuExplorer v2 API it reads one block and the transaction lists of
the Controller and the ten legacy pools. It has no signer, private-key,
token-transfer, governance, pause, or deployment capability. Production Explorer
requests are pinned to `https://mainnet.vinuexplorer.org`; HTTP is accepted only for
localhost test fixtures.

**What the analytics come from.** Everything except the inventory comes from the
chain, so it does not matter whether a call was made directly or through another
contract:

| Result | Source | Checked against |
| --- | --- | --- |
| Borrows, repays | `Borrow` and `Repay` events | Every loan in the pools' state |
| Borrow input and fee | Transfer logs in the borrow's receipt | `input - collateral` of the event |
| Votes | Controller events | `voteTokenTotalSupply()` |
| Snapshots | Controller events | `numTokenSnapshots(token)` |
| `Reward` total | Controller events | Collected rewards plus `rewardBalance(account)` of every LP and every account with a `Reward` |
| Claims | Controller events | The Controller's balances |
| Revenue without a borrow | Transfer logs to the Controller | Snapshots plus `currentRevenue` |
| Reward supply paid in | Transfer logs to the Controller | `rewardSupply()` plus `Reward` events |
| Collected rewards | Transfer logs from the Controller, `DepositedVoteToken` | `Reward` events |

All events are read in one scan. When borrow fees explain the revenue of each token,
fees, claims and votes explain each balance, and there is no reward supply and no
`Reward` above zero, the events explain the whole state, and the run stops there.
Otherwise it also scans the Transfer logs to and from the Controller, which adds two
scans. Those logs must add up to the Controller's balances.

An RPC node can leave out logs without an error, for example when it is behind. A
missing Controller event would then look like a plain transfer, so the events must match
the Controller's state at the block of the report. The state does not show every missing
event ([#41](https://github.com/VinuChain/VinuFinance-Backend/issues/41)).

These make only lists and counts too short, not the amounts:

- a `Reward` of zero
- events that cancel each other out, such as a vote deposit and its withdrawal
- liquidity events that no current position depends on

These can make an amount wrong, and the run does not notice it:

- **A claim, when the Transfer logs are not scanned.** A missing claim is then noticed
  only through the balance, so a plain transfer of the same amount to the Controller
  would hide it. `claimedByToken` would be too low.
- **A `Reward` above zero, when the whole reward supply was given out and collected.** If
  the Transfer logs are not scanned, the supply paid in, the rewards and the collections
  would all show zero. `rewards.proof` speaks only of what was read and found.
- **A `Reward` above zero for an account that never was an LP of these ten pools.**

Only another whitelisted pool could give a reward above zero: these ten have a
`rewardCoefficient` of zero, and the run checks that value.

The node refuses a range with too many logs for one answer (more than 10,000). The
script then halves the range and reads both halves, up to 1,000 requests per scan. If a
single block has too many logs, or the 1,000 requests are not enough, the run ends with
that reason and no report.

`depositRevenue` and `depositRewardSupply` emit no event of their own. The Controller's
accounts give the exact total of each, and what is left are plain transfers, which it
never counts. `controllerActions` names the method of a transfer when only one of the
three was used for that token. Otherwise the method is `unresolved`, and
`supplyDeposits.transactions` is `null`; the totals are still exact.

A pool sends the Controller its fees, and exactly its `minLiquidity` when liquidity
is added, or a claim reinvested, while it has no shares (`poolRemainders`). Any other
transfer from a pool counts as a plain transfer, for example collateral that a `repay`
sent there. If the Controller did count it as revenue, that is an error.

Anyone can deposit a token of their own as revenue. `fees.unlistedTokens` lists such
tokens with the revenue in their snapshots. They are not checked and cannot make a
run fail.

These findings are errors, and the analytics are then `UNAVAILABLE`:

- `ANALYTICS_BORROW_RECORDS_MISMATCH`, `ANALYTICS_REPAY_RECORDS_MISMATCH`: the events
  do not match the loans.
- `ANALYTICS_BORROW_INPUT_MISMATCH`, `ANALYTICS_BORROW_FEE_TRANSFER_MISMATCH`: the
  transfers of a borrow do not match its event.
- `ANALYTICS_VOTE_EVENTS_MISMATCH`, `ANALYTICS_SNAPSHOT_EVENTS_MISMATCH`: the vote or
  snapshot events do not match the Controller's state, so an event is missing.
- `ANALYTICS_CONTROLLER_TRANSFERS_MISMATCH`: the Transfer logs do not add up to a
  balance, or tokens left the Controller without a `TokenClaimed` event.
- `ANALYTICS_REVENUE_MISMATCH`: revenue or reward supply was counted without a matching
  transfer.
- `ANALYTICS_REWARD_EVENTS_MISMATCH`: the `Reward` events do not add up to the rewards
  that were collected and those that still can be. An event is missing.

`fees.*.unattributedRevenue` is always `"0"`: revenue without a known source is an error
instead. The field stays for readers of older reports.

**What the Explorer is still needed for.** Only `analytics.inventory` and the `other`
counts per pool: how many transactions were sent to each address, how many failed, and
how many were neither a borrow nor a repay. No log shows a failed transaction. If the
Explorer cannot give these, the finding is `ANALYTICS_INVENTORY_UNAVAILABLE` and the
rest of the analytics stays available. A call through another contract is not in these
counts, because the Explorer lists a transaction only under the address it was sent to.

The Explorer index is deliberately bounded (16 pages, 1,000 transactions per
address, 100 items per page, 2 MB response, and 64 KB calldata). The analytics part of
a run also has a 2,000-request and 120-second network budget. Missing metrics are
omitted and never converted to zero. On a head run, missing analytics or a missing
inventory is an error finding, and the command exits 1. With `--block` both are
warnings, and there is never an inventory, because the Explorer's lists always end at
the head. A failed RPC read, or an invalid log in any scan, ends every run with exit 1
and no report, with `--block` too.
Missing or invalid Explorer configuration is represented as `UNAVAILABLE`
without echoing the rejected URL.
The reconciler covers only the addresses in the manifest and the v2 API of
VinuExplorer. A new deployment generation needs its own manifest and
reviewed changes to the script, which expects exactly ten pools.

**RPC limits.** When the RPC answers HTTP 429 or a JSON-RPC rate-limit error, the
reconciler waits and sends the same request again, up to 8 attempts. It waits 1
to 75 seconds, or as long as `Retry-After` asks if that is longer. All RPC reads
together, waits included, have a limit of 15 minutes, inside the workflow's 30.
These waits do not count towards the 120-second analytics budget.

If the attempts or the time run out, or an RPC read fails in another way (other
HTTP errors, timeouts, malformed answers, other JSON-RPC errors), the command
prints the reason, writes no report and exits 1. Only three JSON-RPC errors are
answers: `query returned too many results` halves the range, an EVM failure in the full-exit simulation is reported as a reverted
exit, and `missing trie node` for `rewardSupply()` leads to a derived zero. That zero
needs a check: the run must have found nothing that could belong to the
reward supply. Otherwise the analytics are unavailable.

**Explorer limits.** HTTP 429, HTTP 5xx and timeouts are retried after about 1, 2
and 4 seconds, or after `Retry-After` up to 30 seconds. These waits count towards
the 120-second budget, and a wait that would pass it is not started.

**Explorer transactions.** The Explorer must have indexed the block of the report,
with the same hash; a missing block is retried like a timeout. For each
transaction that the Explorer does not list as a success up to that block, the
receipt decides. It is left out when the RPC places it in a later block, or has no
receipt for it and the Explorer does not place it in the report's range either. It
counts as failed when its receipt says so. Anything else is an error, such as a
successful transaction that the Explorer still lists as unfinished.

A head run is also an error when the Explorer lists no transactions for an address.

**Output on stderr.** Each error finding has its own line, with the expected and
the actual value. Every run, successful or not, also prints one line with the
number of requests, rate limits and retries, and the total wait. That line is not
an error. Use the exit code to tell whether a run failed: it is 1 unless the run
finished.

**RPC URL with a key.** This repository is public, and so are its job logs.
GitHub prints the workflow's `LEGACY_RPC_URL` in the log of each step. The
repository variable `VINUFINANCE_LEGACY_READONLY_RPC_URL` is not masked, so use it
only for a URL without a key. A URL that contains a key must be stored as a
repository secret, and the workflow changed to read that secret.

This is a current-deployment analytics ledger, not a generic historical
claims-liability engine. It reports the bounded `Reward` and `TokenClaimed`
event totals and the exact current LP positions known by the reconciler; a
future deployment, or an RPC that cannot serve its whole event history, requires an
independently reviewed archive/event source before declaring claimable residuals
settled.

For a mature current LP owner with non-empty `eth_getCode` at the pinned report
block, the reconciler does not forge a direct `from` address to prove an exit.
It reports exit reachability as unavailable and requires the owner contract's
actual executor path to be verified separately.

## Known legacy hazards

### USDT decimals

VinuChain USDT is `0xC0264277fcCa5FCfabd41a8bC01c1FcAF8383E41` with **6
decimals**. The six USDT-collateral pools are:

- `0xfeec5A79D8f6d0CcC9f55Ed96cf985501CC4Db37` (declares 18; mismatch)
- `0x2Eb1970dc38AfF84735cf965126ec5044197285C` (declares 18; mismatch)
- `0xF0e98da5EF7CA6aD88E42cD3fc47546B10618F1b` (declares 6)
- `0x81FF52B811F13548782B4dfBff604045F4786dfb` (declares 6)
- `0x02C9888b942FC237f413d759663F4415FC8A80FB` (declares 6)
- `0x2111Bcd337dcbF62F02A93b758030673f0458fe9` (declares 6)

The frontend and migration tooling must use the token's on-chain `decimals()`
and the pool's declared value independently. Never normalize all six pools to
18 decimals and never rewrite historical raw amounts in place.

### Historical reward-claim panic

Pool `0x68EA6F302e1bFDEbCC6336e7309463c97c100a05`, loan index `1`, is an expired
unrepaid loan. A historical claim simulation against the legacy runtime
returns Solidity `Panic(0x11)` (arithmetic underflow). Do not blind-retry this
claim, auto-reinvest it, or tell an LP that a failed simulation settled a
claim. Preserve the raw loan/LP state, record the failed calldata simulation,
and escalate to the migration owner.

## Migration plan

The following actions require the named external deployer/governance authority;
the repository scripts do not execute them.

1. **Freeze the release surface.** Keep legacy pools visible as legacy, disable
   new borrowing where governance policy requires, and show the decimal and
   claim-risk notices. Do not remove LP or borrower history.
2. **Snapshot before migration.** Run the reconciler at a head block and, when
   available, an archive RPC at the exact cutover block. Export each pool's
   config, bytecode hash, total liquidity, LP shares, next loan index, every
   loan state, claims, reward state, controller balances/revenue, whitelist,
   pause state, and the RPC block hash. Store raw integers and token decimals.
3. **Deploy the fixed generation on testnet.** Use the pinned source and exact
   constructor manifest. Verify bytecode, constructors, token decimals, pool
   registration, pause controls, reward coefficients, and the complete
   repay/default/claim/emergency paths. Rehearse LP exit and borrower repayment
   with realistic six-decimal USDT and non-standard-token rejection tests.
4. **Obtain governance approval.** The Controller veto holder and the required
   voting authority must approve any legacy pause/whitelist changes and the new
   pool generation. Record proposal IDs, receipts, post-state reads, and the
   authority responsible for each action.
5. **Settle or migrate positions deliberately.** There is no generic contract
   state-copy method. Process eligible repayments, default claims, and LP
   withdrawals with user-authorized, bounded transactions. For the known
   `Panic(0x11)` claim, use a reviewed migration procedure or an explicit
   governance-approved recovery contract; never fabricate a successful claim.
6. **Seed and verify the replacement pools.** Fund only after an independent
   audit of the pinned source, and after all constructor, bytecode, whitelist,
   decimals, pause, balance, and ownership checks pass.
   Reconcile post-state against the pre-migration snapshot and require an
   independent reviewer to sign the diff.
7. **Switch the frontend atomically.** Publish the new address/ABI registry and
   generation marker only after the replacement read-only health check passes.
   Keep legacy addresses available for history and rollback visibility.

## Rollback

Rollback is a release/configuration action, not a contract upgrade:

1. Stop new frontend submissions to the replacement generation and display a
   maintenance/settlement state.
2. Repoint the frontend to the last validated address registry, preserving the
   legacy generation marker and raw position history.
3. Do not destroy, self-destruct, or transfer funds from either generation as
   part of rollback. Re-run the reconciler and compare code hashes, whitelist,
   balances, loan states, and controller revenue before reopening any action.
4. If funds or claims do not reconcile, keep borrowing disabled and escalate to
   the governance/security authority. The emergency helper may be used only
   through its explicit user approval and approved escrow path.

## Monitoring

Run `reconcile-legacy.mjs --json` on a short fixed interval (for example, five
minutes) from an isolated read-only worker. The scheduled GitHub workflow
`legacy-reconciliation.yml` is an extra check and does not replace that worker: it asks
for a run every hour, but GitHub delays or drops many of them, so hours can pass between
two runs ([#44](https://github.com/VinuChain/VinuFinance-Backend/issues/44)). Alert on:

- RPC failure, wrong chain, missing code, runtime-byte or runtime-hash drift;
- a pool no longer whitelisted, unexpected pause state, config mismatch, or
  loan scan cap exhaustion;
- loan-token balance below `totalLiquidity`;
- changes to outstanding/repaid/expired loan counts, committed principal,
  settled repayments, default collateral, active/expired collateral, remaining
  default collateral, or claimed default collateral;
- controller revenue/balance changes, analytics becoming unavailable, non-zero
  reward supply, reward deposits/collections, non-zero Reward totals, or a
  fee/input/Controller-revenue mismatch. Also alert on repayment reserve or
  claimed/reinvested repayment changes;
- any USDT decimal mismatch beyond the two explicitly recorded legacy pools;
- frontend generation/address/ABI hash not matching the release registry.

Retain the JSON report, RPC endpoint identifier, block number/hash, and release
SHA for every alert. Never log RPC credentials, private keys, wallet seeds,
transaction signing material, or raw environment files.
