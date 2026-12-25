# Claiming

This guide explains how liquidity providers claim their share of loan repayments and defaulted collateral.

## Overview

As an LP, you're entitled to your pro-rata share of:

1. **Loan Repayments** - Principal + interest from repaid loans
2. **Defaulted Collateral** - Collateral from loans that weren't repaid

Claims are submitted as a contiguous settled prefix using loan indices, starting
at the LP's current claim cursor.

## How Claims Work

```
┌──────────────────────────────────────────────────────────────────┐
│                       Claim Calculation                           │
├──────────────────────────────────────────────────────────────────┤
│                                                                   │
│  For each settled loan you participated in:                      │
│                                                                   │
│                    Your LP Shares at Loan Time                    │
│  Your Share = ────────────────────────────────────                │
│                    Total LP Shares at Loan Time                   │
│                                                                   │
│  If Repaid:   You receive (Your Share × Repayment Amount)        │
│  If Default:  You receive (Your Share × Collateral Amount)       │
│                                                                   │
└──────────────────────────────────────────────────────────────────┘
```

## Eligibility

You can only claim from loans that:

1. **Started after your deposit** - Your `fromLoanIdx` determines the first eligible loan
2. **Have settled** - Either repaid or expired (defaulted)
3. **You haven't already claimed from**

## Step-by-Step Guide

### 1. Check Your Position

Get your LP info to understand claimable loans:

```solidity
(
    uint32 fromLoanIdx,        // First loan you can claim from
    uint32 earliestRemove,     // When you can remove liquidity
    uint32 currSharePtr,       // Current position in history
    uint256[] memory shares,   // Your share history
    uint256[] memory loanIdxs  // When shares changed
) = pool.getLpInfo(myAddress);
```

### 2. Find the Settled Prefix

Starting at `fromLoanIdx`, check loans in order and stop at the first
unsettled loan. Claims cannot submit settled IDs after an unsettled gap:

```javascript
// Get current loan index
const poolInfo = await pool.getPoolInfo();
const currentLoanIdx = poolInfo.loanIdx;

// Find one contiguous settled prefix
for (let i = lpInfo.fromLoanIdx; i < currentLoanIdx; i++) {
    const loan = await pool.loanIdxToLoanInfo(i);
    const now = Math.floor(Date.now() / 1000);

    if (loan.repaid || now > loan.expiry) {
        console.log(`Loan ${i} is settled - claimable!`);
    } else {
        break;
    }
}
```

### 3. Execute Claim

Call the `claim` function with the settled prefix beginning at `fromLoanIdx`.
Do not submit sparse settled IDs after an unsettled loan:

```solidity
function claim(
    address _onBehalfOf,         // LP whose loans are claimed; tokens go to the caller
    uint256[] calldata _loanIdxs, // Array of loan indices
    bool _isReinvested,          // Reinvest repayments?
    uint256 _deadline            // Transaction deadline
) external;
```

**Example:**
```javascript
const loansToClaim = [5, 6, 7, 8, 9, 10];
const deadline = Math.floor(Date.now() / 1000) + 3600;

await pool.claim(
    myAddress,          // Claim my own position
    loansToClaim,       // Claim from these loans
    false,              // Withdraw (don't reinvest)
    deadline
);
```

## Claim Options

### Withdraw Claims

Set `_isReinvested = false` to receive tokens directly:

- Repayments (loan tokens) sent to the caller
- Collateral (collateral tokens) sent to the caller

### Reinvest Claims

Set `_isReinvested = true` to automatically reinvest repayments:

- Repayments are added back to your LP position
- You receive additional LP shares
- Collateral is still sent to you (can't be reinvested)

```
┌─────────────────────────────────────────────────────────────────┐
│                    Reinvest Flow                                 │
├─────────────────────────────────────────────────────────────────┤
│                                                                  │
│  Claim with reinvest=true:                                       │
│                                                                  │
│  Repayments ──► Automatically added to pool ──► More LP shares  │
│  Collateral ──► Sent to your wallet                             │
│                                                                  │
│  Benefits:                                                       │
│  • Compound your returns                                         │
│  • Single transaction                                            │
│  • Saves gas vs claim + addLiquidity                            │
│                                                                  │
└─────────────────────────────────────────────────────────────────┘
```

## Batch Claiming with MultiClaim

`BasePool.claim` requires a non-empty, strictly consecutive prefix beginning at
your current `fromLoanIdx`. A batch may cross share-history changes; the pool
uses the shares applicable to each loan. MultiClaim splits one such global
prefix into multiple `claim` calls in a single transaction (for example, to use
different reinvestment choices per group):

```solidity
function claimMultiple(
    IBasePool _pool,
    uint256[][] calldata _loanIdxs,   // consecutive sub-arrays forming one global prefix
    bool[] calldata _isReinvested,    // reinvest flag per segment
    uint256 _deadline
) external;
```

```javascript
// e.g. claim one global prefix in two groups, in one tx
await multiClaim.claimMultiple(
    poolAddress,
    [[1, 2, 3, 4, 5], [6, 7, 8, 9, 10, 11, 12]],
    [true, false],
    Math.floor(Date.now() / 1000) + 3600
);
```

> **Cursor rule — claim only the settled prefix.** Each successful `claim` must start at
> the current `fromLoanIdx`, contain strictly consecutive indices, and stop before the
> first unsettled loan. A sparse list, a list that starts later, or a list that crosses
> an unsettled loan reverts atomically; the cursor and claim ledger do not advance.
> After a successful prefix, the pool automatically skips intervals where you held no
> shares before exposing the next cursor.

First approve MultiClaim on the pool for CLAIM (and ADD_LIQUIDITY if reinvesting):
`pool.setApprovals(multiClaimAddress, 10)` (CLAIM=8 + ADD_LIQUIDITY=2).

See [MultiClaim Reference](../reference/contracts/multi-claim.md) for details.

## What You Receive

### From Repaid Loans

```
Your Repayment = (Your Shares / Total Shares at Loan) × Loan Repayment
```

The repayment includes principal + interest. The protocol fee is taken from the collateral when the loan starts, not from the repayment.

### From Defaulted Loans

```
Your Collateral = (Your Shares / Total Shares at Loan) × Loan Collateral
```

You receive the collateral token instead of the loan token.

## Claim Events

Track claims via emitted events:

```solidity
event Claim(
    address indexed lp,
    uint256[] loanIdxs,      // Loans claimed from
    uint256 repayments,      // Total repayments received
    uint256 collateral       // Total collateral received
);
```

## Delegated Claiming

Authorize others to claim on your behalf. **The approved address receives the
tokens**, so approve only an address you trust with the funds:

```solidity
// Approve another address to claim for you
pool.setApprovals(trustedAddress, 8); // CLAIM flag

// Now they can call:
pool.claim(yourAddress, loanIdxs, reinvest, deadline);
```

## Share History

Your claim amounts depend on your share history:

```
┌──────────────────────────────────────────────────────────────────┐
│                    Share History Tracking                         │
├──────────────────────────────────────────────────────────────────┤
│                                                                   │
│  Loan 1  Loan 2  Loan 3  Loan 4  Loan 5  Loan 6  Loan 7         │
│    │       │       │       │       │       │       │             │
│    ▼       ▼       ▼       ▼       ▼       ▼       ▼             │
│  ────────────────────────────────────────────────────────        │
│  │ 100 │ 100 │ 150 │ 150 │ 150 │ 50  │ 50  │  Your Shares      │
│  ────────────────────────────────────────────────────────        │
│           │               │                                       │
│           ▲               ▲                                       │
│      Added 50        Removed 100                                 │
│      liquidity       liquidity                                    │
│                                                                   │
│  Your claim from each loan uses your shares AT THAT LOAN TIME    │
│                                                                   │
└──────────────────────────────────────────────────────────────────┘
```

## LP Rewards

When claiming (or any LP action), you may also receive LP rewards if:

1. Pool is whitelisted for rewards
2. You've held liquidity for some duration

Rewards are calculated as:

```
Reward = Liquidity × Duration × RewardCoefficient / ScalingFactor
```

## Example: Complete Claim Flow

```javascript
// 1. Get LP info
const lpInfo = await pool.getLpInfo(myAddress);
const fromLoanIdx = lpInfo.fromLoanIdx;

// 2. Get pool info for current loan index
const poolInfo = await pool.getPoolInfo();
const currentLoanIdx = poolInfo.loanIdx;

// 3. Find all claimable (settled) loans
const claimableLoans = [];
const now = Math.floor(Date.now() / 1000);

for (let i = fromLoanIdx; i < currentLoanIdx; i++) {
    const loan = await pool.loanIdxToLoanInfo(i);
    if (loan.repaid || now > loan.expiry) claimableLoans.push(i);
    else break; // claims must stop at the first unsettled loan
}

console.log(`Found ${claimableLoans.length} claimable loans`);

// 4. Claim in batches
const batchSize = 20;
for (let i = 0; i < claimableLoans.length; i += batchSize) {
    const batch = claimableLoans.slice(i, i + batchSize);
    const deadline = Math.floor(Date.now() / 1000) + 3600;

    const tx = await pool.claim(
        myAddress,
        batch,
        true,  // Reinvest
        deadline
    );

    const receipt = await tx.wait();
    const claimEvent = receipt.events.find(e => e.event === "Claim");

    console.log(`Claimed batch ${i/batchSize + 1}:`);
    console.log(`  Repayments: ${claimEvent.args.repayments}`);
    console.log(`  Collateral: ${claimEvent.args.collateral}`);
}
```

## Troubleshooting

### "Cannot claim with unsettled loan."

A loan in the batch hasn't expired and wasn't repaid yet. End the batch before it.

### "Invalid claim batch."

The batch is empty or has more than 50 loans, or the address never held shares
in this pool.

### "Invalid claim range."

The batch doesn't start at your `fromLoanIdx`, or runs past the current loan
count. Loans you already claimed are before `fromLoanIdx`.

### "Non-consecutive loan indices."

The batch skips a loan. List every index in order.

### Gas too high

Claim fewer loans per call.

## Related

- [Providing Liquidity](providing-liquidity.md)
- [MultiClaim Reference](../reference/contracts/multi-claim.md)
- [BasePool Reference](../reference/contracts/base-pool.md)
