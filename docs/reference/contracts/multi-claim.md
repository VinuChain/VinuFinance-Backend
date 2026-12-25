# MultiClaim

A helper contract for claiming bounded consecutive loan groups in a single transaction.

**Source:** `contracts/MultiClaim.sol`

## Overview

The BasePool's `claim()` function requires a consecutive settled prefix beginning at the LP's current claim cursor. MultiClaim batches that one global prefix into multiple calls efficiently; it does not support sparse gaps.

## Use Case

One `BasePool.claim()` call already takes up to 50 consecutive settled loans, but
it applies a single reinvest choice to all of them. Use MultiClaim to reinvest
some and withdraw others in one transaction. The limit is still 50 loans in total.

## Functions

### claimMultiple

```solidity
function claimMultiple(
    IBasePool _pool,
    uint256[][] calldata _loanIdxs,
    bool[] calldata _isReinvested,
    uint256 _deadline
) external
```

Claims from multiple groups of loans in a single transaction.

**Parameters:**

| Name | Type | Description |
|------|------|-------------|
| `_pool` | `IBasePool` | Pool to claim from |
| `_loanIdxs` | `uint256[][]` | Array of arrays of loan indices |
| `_isReinvested` | `bool[]` | Whether to reinvest each group |
| `_deadline` | `uint256` | Transaction deadline |

**Requirements:**
- `_loanIdxs.length > 0`
- `_loanIdxs.length == _isReinvested.length`
- Each sub-array must be non-empty and strictly consecutive
- At most 50 loan indices across all groups
- The first index of each later group must immediately follow the previous group's last index

**Example:**

```javascript
const multiClaim = new ethers.Contract(multiClaimAddress, MultiClaimABI, signer);

// Claim one global prefix in two consecutive groups (reinvest first, withdraw second)
await multiClaim.claimMultiple(
    poolAddress,
    [
        [1, 2, 3],             // First group
        [4, 5, 6, 7, 8, 9, 10]  // Second group
    ],
    [true, false],           // Reinvest first, withdraw second
    Math.floor(Date.now() / 1000) + 3600
);
```

## How It Works

1. Fetches loan and collateral token addresses from pool
2. Records token balances before claiming
3. Iterates through each sub-array, calling `pool.claim()`
4. Calculates tokens received
5. Transfers any non-reinvested tokens to caller

```
┌─────────────────────────────────────────────────────────────────┐
│                     MultiClaim Contract                          │
├─────────────────────────────────────────────────────────────────┤
│                                                                 │
│  1. Get pool info (tokens)                                      │
│     ┌─────────────┐                                             │
│     │   Pool      │ ──► loanCcyToken, collCcyToken             │
│     └─────────────┘                                             │
│                                                                 │
│  2. Record balances before                                      │
│     balanceBefore[loanCcy] = balance                            │
│     balanceBefore[collCcy] = balance                            │
│                                                                 │
│  3. Process each claim group                                    │
│     for each (loanIdxs, isReinvested):                          │
│         pool.claim(caller, loanIdxs, isReinvested, deadline)    │
│                                                                 │
│  4. Transfer received tokens to caller                          │
│     if loanCcy balance increased: transfer to caller            │
│     if collCcy balance increased: transfer to caller            │
│                                                                 │
└─────────────────────────────────────────────────────────────────┘
```

## Setup Requirements

Before using MultiClaim, you must approve it to act on your behalf in the pool:

```javascript
// Approve MultiClaim for CLAIM permission (bit 3 = 8)
await pool.setApprovals(multiClaimAddress, 8);

// If reinvesting, also need ADD_LIQUIDITY (bit 1 = 2)
// CLAIM + ADD_LIQUIDITY = 8 + 2 = 10
await pool.setApprovals(multiClaimAddress, 10);
```

## Error Messages

| Error | Meaning |
|-------|---------|
| `MultiClaim: Empty loan index array.` | `_loanIdxs` is empty |
| `MultiClaim: Inconsistent lengths.` | Arrays have different lengths |
| `MultiClaim: Empty loan index sub-array.` | A sub-array is empty |
| `MultiClaim: Claim batch too large.` | More than 50 loan indices in total |
| `MultiClaim: Non-consecutive loan indices.` | There is a gap within a group or between groups |

## Related

- [BasePool Reference](base-pool.md)
- [Claiming Rewards Guide](../../guides/claiming.md)
