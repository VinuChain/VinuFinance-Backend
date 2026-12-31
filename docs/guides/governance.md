# Governance

This guide explains how to participate in VinuFinance protocol governance through the Controller contract.

## Overview

VinuFinance governance allows token holders to:

1. **Vote on proposals** - Pause/unpause pools, whitelist/dewhitelist them for deposits, borrowing and rewards
2. **Earn protocol revenue** - Share of fees from all pools
3. **Stake governance tokens** - Deposit tokens to gain voting power

## Governance Actions

| Action | Effect |
|--------|--------|
| `PAUSE` | Stop borrowing, new deposits and claim reinvestment in a pool |
| `UNPAUSE` | Resume them |
| `WHITELIST` | Allow deposits, borrowing, claim reinvestment and LP rewards for a pool |
| `DEWHITELIST` | Stop them; repayments, removals and plain claims still work |

## Staking (Depositing Vote Tokens)

### Deposit Tokens

To participate in governance, deposit your governance tokens:

```solidity
// Approve controller to spend tokens
voteToken.approve(controllerAddress, amount);

// Deposit tokens
controller.depositVoteToken(amount);
```

### Benefits of Staking

1. **Voting Power** - Vote on proposals proportional to your stake
2. **Revenue Sharing** - Earn share of protocol fees

### Withdraw Tokens

```solidity
controller.withdrawVoteToken(amount);
```

## Proposals

### Creating a Proposal

Anyone can create a proposal:

```solidity
controller.createProposal(
    poolAddress,    // Target pool (IPausable)
    Action.PAUSE,   // Action to take
    deadline        // Voting deadline timestamp
);
```

Use the pool as the proposal target. The deadline must be at least the current block timestamp.

### Voting

Cast your vote by calling:

```solidity
controller.vote(proposalIdx);
```

Your vote weight equals your deposited token balance at the time of voting.

### Cancelling Vote

Change your mind? Cancel your vote:

```solidity
controller.removeVote(proposalIdx);
```

This withdraws your votes from the proposal.

### Execution

When a vote or veto decision triggers a check, the Controller compares the votes with the [configured threshold](../reference/contracts/controller.md#governance-thresholds) using the current deposited supply. It rounds fractional requirements up. Execution requires a nonzero supply and can happen only once, up to and including the deadline.

For WHITELIST, the pool must be registered with and bound to the Controller. If the veto holder is set, it must approve in the current veto epoch.

## Governance Flow

```
┌─────────────────────────────────────────────────────────────────┐
│                    Proposal Lifecycle                           │
├─────────────────────────────────────────────────────────────────┤
│                                                                 │
│  1. CREATE                                                      │
│     └─► Proposer creates proposal with target, action, deadline │
│                                                                 │
│  2. VOTE                                                        │
│     └─► Token holders vote with their stake                     │
│     └─► Votes accumulate toward threshold                       │
│                                                                 │
│  3. CHECK EXECUTION on each vote or veto decision               │
│     └─► The vote total must meet the current threshold          │
│     └─► WHITELIST also checks the pool and any veto approval    │
│                                                                 │
│  4. EXPIRED (deadline passes before execution)                  │
│     └─► Proposal becomes inactive                               │
│                                                                 │
└─────────────────────────────────────────────────────────────────┘
```

## Revenue Sharing

### How It Works

Protocol fees are collected from pools and distributed to stakers:

1. Pools call `depositRevenue()` when collecting fees
2. Stakers can trigger snapshots to lock in distribution
3. Stakers claim their share based on balance at snapshot time

### Claiming Revenue

```solidity
// Claim revenue for a specific token and snapshot
controller.claimToken(
    tokenAddress,        // Token to claim
    tokenSnapshotIdx,    // Token snapshot index
    accountSnapshotIdx   // Your account snapshot index
);
```

Your share is calculated as:

```
                    Your Balance at Snapshot
Your Revenue = ──────────────────────────────── × Collected Revenue
                Total Supply at Snapshot
```

### Revenue Tokens

Revenue can be in multiple tokens:
- Native token (VC/WVC)
- Stablecoins (USDT)
- Any ERC20 that pools collect fees in

## Veto Power

### Veto Holder Role

A nonzero veto holder must approve WHITELIST proposals. Transferring veto power invalidates existing approvals. Transfer to the zero address removes the approval requirement. The transfer itself does not check pending proposals. After a transfer to the zero address, only another vote triggers the check. A token holder who already voted can call `removeVote` and vote again by the deadline. After any other transfer, the new holder's approval can also trigger it.

### Veto Approval

Choose one call for a pending WHITELIST proposal.

```solidity
controller.setVetoHolderApproval(proposalIdx, true);  // Approve
controller.setVetoHolderApproval(proposalIdx, false); // Withdraw approval
```

### Transfer Veto Power

```solidity
controller.transferVetoPower(
    newVetoHolder,  // New veto holder address
    false           // Set true only to transfer to zero address
);
```

## Snapshots

### Account Snapshots

Your balance is snapshotted when you:
- Deposit tokens
- Withdraw tokens

### Token Snapshots

Protocol revenue snapshots are created when:
- `depositRevenue()` is called
- Anyone triggers a snapshot

## Example: Complete Governance Flow

### 1. Stake Tokens

```javascript
// Approve and stake 1000 tokens
const amount = ethers.utils.parseEther("1000");
await voteToken.approve(controllerAddress, amount);
await controller.depositVoteToken(amount);
```

### 2. Create Proposal

```javascript
// Create proposal to pause a pool
const deadline = Math.floor(Date.now() / 1000) + 86400 * 7; // 7 days
await controller.createProposal(poolAddress, 0, deadline); // 0 = PAUSE
```

### 3. Vote on Proposal

```javascript
// Vote on proposal index 0
await controller.vote(0);
```

### 4. Claim Revenue

```javascript
// Claim accumulated USDT revenue from a specific snapshot
// First get snapshot indices from contract state
await controller.claimToken(usdtAddress, tokenSnapshotIdx, accountSnapshotIdx);
```

## LP Reward Distribution

### Whitelisted Pools

Pools whitelisted by governance can distribute rewards:

```solidity
// Called by whitelisted pool
controller.requestTokenDistribution(
    lpAddress,
    liquidity,
    duration,
    rewardCoefficient
);
```

### Reward Calculation

```
Reward = Liquidity × Duration × RewardCoefficient / ScalingFactor
```

This incentivizes:
- Larger liquidity deposits
- Longer holding periods
- Pools with higher reward coefficients

## Events

Track governance activity via events:

| Event | When Emitted |
|-------|--------------|
| `ProposalCreated` | New proposal created |
| `Voted` | Someone votes |
| `Cancelled` | Someone cancels vote |
| `Executed` | Proposal executes |
| `DepositedVoteToken` | Tokens staked |
| `WithdrawnVoteToken` | Tokens withdrawn |
| `TokenClaimed` | Revenue claimed |
| `VetoPowerTransfer` | Veto holder changed |
| `VetoHolderApproval` | WHITELIST approval given or withdrawn |

## Security Considerations

### Voting Power

- Larger stakes = more influence
- Whale addresses can significantly impact outcomes
- There is no vote delegation

### Snapshot Gaming

- Balance at snapshot determines share
- Gaming attempts (deposit before, withdraw after) are tracked
- Sub-timestamp system prevents same-block manipulation

### Veto Protection

- Veto holder provides safety for reward distribution
- Can prevent malicious whitelist attempts
- Should be a trusted/decentralized entity

## Related

- [Controller Reference](../reference/contracts/controller.md)
- [Core Concepts](../overview/concepts.md)
- [Protocol Architecture](../overview/architecture.md)
