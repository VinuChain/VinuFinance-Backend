# Security

This page covers the current source. The live pools run older contracts, which [behave differently](../README.md#current-source-and-live-pools).

## Contract Security

### BasePool

#### Protected Functions

| Function | Protection |
|----------|------------|
| `pause()` | Only Controller |
| `unpause()` | Only Controller |

#### Safety Mechanisms

- **Withdrawals.** Adding liquidity or minting shares through reinvestment sets `earliestRemove` for the whole LP position to 120 seconds after that block's timestamp.
- **Repayment.** The minimum loan tenor is 86,400 seconds. Full repayment is possible after the borrowing timestamp through the expiry timestamp, inclusive.
- **Borrow limits.** The pool rejects a loan below `_minLoanLimit` or a repayment amount above `_maxRepayLimit`.
- **Deadlines.** Deposits, borrowing and claim reinvestment revert if the block timestamp exceeds `_deadline`.

### Controller

#### Protected Functions

| Function | Protection |
|----------|------------|
| `requestTokenDistribution()`, `requestTokenDistributionExact()` | Only whitelisted pools |
| `transferVetoPower()` | Only current veto holder |
| `setVetoHolderApproval()` | Only veto holder |

#### Governance Safeguards

Each action has its own [voting threshold](../reference/contracts/controller.md#governance-thresholds). The Controller rounds the required vote count up to the next whole unit when the calculation has a remainder.

To whitelist a pool, the Controller checks that it created the pool and that the pool still points to it. If `vetoHolder` is nonzero, the holder must also approve the proposal in the current veto epoch.

## Known Risks

### Economic Risks

#### Collateral Value Risk

If collateral value drops significantly below loan value when a borrower defaults, LPs receive collateral worth less than the loan amount.

**Mitigation:**
- Conservative maxLoanPerColl settings
- Liquid collateral tokens only
- Regular monitoring of collateral prices

#### Interest Rate Manipulation

Large deposits/withdrawals can affect interest rates.

**Mitigation:**
- Three-region rate model smooths changes
- Borrowers can cap what they repay with `_maxRepayLimit`
- The rate never falls below `r2`; below `liquidityBnd1` it rises above `r1`

#### Liquidity Risk

An LP can withdraw only their share of `totalLiquidity - minLiquidity`. Loans reduce this balance. LPs [claim](../guides/claiming.md) repayments or forfeited collateral separately.

### Technical Risks

#### Smart Contract Bugs

The contracts may contain undiscovered vulnerabilities.

#### Collateral Pricing

The pool uses a fixed `maxLoanPerColl` parameter. It does not track changes in the market price of the collateral.

#### Reentrancy

`BasePool.repay` and `BasePool.claim` both make external token calls and use `nonReentrant`.

## Security Best Practices

### For Users

#### General

1. **Verify contracts** - Always verify you're interacting with official contracts
2. **Check parameters** - Review transaction parameters before signing
3. **Use hardware wallet** - For significant funds
4. **Start small** - Test with small amounts first

#### For LPs

1. **Understand risks** - Know what collateral you may receive
2. **Monitor positions** - Track your LP shares and claimable amounts
3. **Diversify** - Don't put all funds in one pool

#### For Borrowers

1. **Calculate break-even** - Know when repaying makes sense
2. **Set reminders** - Track loan expiry dates
3. **Set borrow limits** using `_minLoanLimit` and `_maxRepayLimit`.

### For Operators

#### Deployment

1. **Multi-sig ownership** - Use multi-sig for veto holder
2. **Verify contracts** - Always verify on block explorer
3. **Test thoroughly** - Full testing before mainnet
4. **Document everything** - Keep deployment records

#### Operations

1. **Monitor events** - Track all contract events
2. **Regular audits** - Periodic security reviews
3. **Incident response plan** - Have procedures ready
4. **Communication channels** - Clear user communication

## Emergency Procedures

### Pausing a Pool

Create a PAUSE proposal targeting the pool. With vote tokens deposited, the Controller executes it when the total at a vote reaches at least `voteTokenTotalSupply × pauseThreshold / 10,000`, rounded up. Votes count through the proposal deadline. See [Governance](../guides/governance.md#execution).

A paused pool blocks new loans, deposits and claim reinvestment. Borrowers can still repay on time. LPs can remove eligible liquidity and claim without reinvesting.

On the live pools, a pause stops only borrowing, and votes must exceed the threshold.

### Emergency Withdrawal

EmergencyWithdrawal lets an escrow the user approved in advance remove their
liquidity and send it to the user's own wallet. It can't help if the pool's
`removeLiquidity` fails or the wallet is lost.

See [EmergencyWithdrawal Reference](../reference/contracts/emergency-withdrawal.md).

## Audit Status

### Test Coverage

The [coverage check](../../scripts/check_coverage.js) applies these minimums to **line and statement coverage separately** for each file.

| Contract tested | Minimum for each metric |
|-----------------|-------------------------|
| `BasePool_parsed.sol`, `Controller_parsed.sol` | 90% |
| `EmergencyWithdrawal.sol`, `MultiClaim.sol` | 85% |

The first two files are preprocessed test builds. See individual CI runs for measured coverage. These checks do not establish an independent audit.

### Known Issues

[SECURITY_FINDINGS.md](../../SECURITY_FINDINGS.md) records the reward-tracker
underflow, fixed in this source. The immutable legacy mainnet pools predate that
fix; see [Legacy VinuChain deployment](../deployment/legacy-vinuchain.md).

## Bug Bounty

### Scope

- BasePool.sol
- Controller.sol
- MultiClaim.sol
- EmergencyWithdrawal.sol
- All interface contracts

### Rewards

| Severity | Reward |
|----------|--------|
| Critical | Up to $50,000 |
| High | Up to $10,000 |
| Medium | Up to $2,000 |
| Low | Up to $500 |

### Reporting

Report vulnerabilities to: security@vinufinance.io

Include:
1. Detailed description
2. Steps to reproduce
3. Potential impact
4. Suggested fix (optional)

### Rules

- First reporter receives reward
- Public disclosure only after fix
- No exploitation of live contracts
- Good faith effort to report privately

## Related

- [Controller Reference](../reference/contracts/controller.md)
- [Emergency Withdrawal](../reference/contracts/emergency-withdrawal.md)
- [Governance Guide](../guides/governance.md)
