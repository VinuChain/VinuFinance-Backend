# FAQ

These answers describe the [current source](../README.md#current-source-and-live-pools). The live pools run an older version.

## General

### What is VinuFinance?

VinuFinance is a decentralized lending protocol on VinuChain that offers **Zero Liquidation Loans**. Unlike traditional DeFi lending, borrowers are never liquidated - they can either repay their loan to reclaim collateral, or forfeit the collateral if they choose not to repay.

### How is this different from Aave or Compound?

| Feature | Traditional Lending | VinuFinance |
|---------|---------------------|-------------|
| Liquidation | Yes, at any time | No, never |
| Interest | Variable, ongoing | Fixed, upfront |
| Loan Term | Indefinite | Fixed duration |
| Collateral Recovery | Depends on liquidation | Always possible if repaid |
| Oracle Dependency | Yes | No |

### Is VinuFinance audited?

This repository does not include an independent audit report. The checks listed under [Audit Status](security.md#audit-status) are not a substitute for one.

### What blockchain is VinuFinance on?

VinuFinance is deployed on **VinuChain** (Chain ID: 207). The live pools run an older version of the contracts, which [differs from these pages](../README.md#current-source-and-live-pools).

## For Borrowers

### How do Zero Liquidation Loans work?

1. You pledge collateral to the pool
2. You receive a fixed-term loan with predetermined repayment amount
3. Repay in full by expiry to reclaim your collateral
4. After expiry, LPs can claim the collateral on an unpaid loan

### What happens if I don't repay?

You keep the borrowed tokens. Once the expiry timestamp has passed, LPs can claim their shares of the collateral.

### Can I repay early?

Yes. The block timestamp must be later than the borrowing timestamp and can equal the expiry timestamp. Repaying early costs the same fixed amount.

### Can I repay partially?

No, VinuFinance requires full repayment to reclaim collateral. Partial repayments are not supported.

### What's the minimum loan amount?

Each pool has its own minimum loan amount (minLoan). Check the pool parameters before borrowing.

### How is the interest rate determined?

The pool fixes the repayment amount when you borrow. It uses [available liquidity](../guides/borrowing.md#interest-rate-dynamics) above the `minLiquidity` reserve both before and after the loan to calculate the rate.

### What if the pool is paused?

You cannot take new loans, deposit or reinvest claims. You can still repay loans, remove liquidity and claim without reinvesting.

## For Liquidity Providers

### How do I earn as an LP?

1. **Interest from repayments** - When borrowers repay, you get your share of principal + interest
2. **Collateral from defaults** - When borrowers don't repay, you get their collateral
3. **LP rewards** - If the pool is whitelisted, you earn additional token rewards

### How are my returns calculated?

Your returns are proportional to your share of the pool at the time each loan was made:

```
Your Return = (Your Shares / Total Shares) × Loan Returns
```

### What risks do LPs face?

1. **Smart contract risk** - Potential bugs in contracts
2. **Collateral value risk** - Defaulted collateral may be worth less than the loan
3. **Liquidity risk** - Your funds may be locked in active loans

### Can I withdraw anytime?

Once the waiting period ends, you can burn shares for your portion of the unlent liquidity above `minLiquidity`. The payout must be positive. You can still claim proceeds from loans made while you held shares once they settle.

### What's the minimum lock period?

Each deposit or claim that mints new shares resets `earliestRemove` for the entire LP position to the block timestamp plus 120 seconds.

### How do I claim my earnings?

Call the `claim` function with the loan indices you want to claim from. See [Claiming Guide](../guides/claiming.md).

### Should I reinvest my claims?

Set `_isReinvested` to `true` to add eligible repayments to your LP position. This requires an unpaused, whitelisted pool, permission to add liquidity and a valid deadline. If the pool cannot add a repayment, for example because it is below `minLiquidity / 1000`, the caller receives it instead and the withdrawal timer stays unchanged.

## For Governance Participants

### How do I vote on proposals?

1. Deposit governance tokens in the Controller
2. Call `vote(proposalIdx)` on any active proposal
3. Your vote weight equals your deposited balance

### What can governance control?

- **PAUSE/UNPAUSE** - Emergency stop for pools
- **WHITELIST/DEWHITELIST** - Allow or stop deposits, borrowing, claim reinvestment and LP rewards for pools

### How do I earn protocol revenue?

Deposit governance tokens and claim your share of accumulated fees via `claimToken()`. Revenue comes from protocol fees on all pools.

### What is the veto holder?

When `vetoHolder` is nonzero, a WHITELIST proposal also needs that holder's approval. [Transferring veto power](../guides/governance.md#transfer-veto-power) invalidates prior approvals.

## Technical

### Why no oracles?

VinuFinance intentionally avoids price oracles to eliminate oracle manipulation risks. The tradeoff is that loan-to-value ratios are fixed at pool creation rather than dynamically adjusted.

### What tokens can be used?

Any ERC20 token can be used for loan currency or collateral. However, tokens should be:
- Standard ERC20 (no fee-on-transfer, rebasing, etc.)
- Have sufficient liquidity for price discovery
- Be verified and trusted

### Is there a frontend?

VinuFinance is moving to [VinuSwap lending](https://vinuswap.org/lend). Existing loans and deposits stay in their current pool contracts. Loan expiry dates do not change. You can also interact directly with the contracts.

## Troubleshooting

### "Invalid add amount"

The deposit is below the pool minimum (`minLiquidity / 1000`) or otherwise invalid. Check:
- Amount is greater than zero
- Amount doesn't exceed your balance
- Amount meets pool minimum requirements

### "Insufficient liquidity"

The pool doesn't have enough liquidity for your loan request. Try:
- Requesting a smaller loan
- Waiting for more liquidity to be added
- Checking a different pool

### "Not the controller"

You're trying to call a controller-only function. Only the Controller contract can pause/unpause pools.

### "Past deadline."

Your transaction deadline has expired. Submit a new transaction with a future deadline.

### "Too early to remove"

Check `earliestRemove` in `getLpInfo(address)`. The wait ends when the block timestamp reaches that value.

### A claim fails

See [Claiming: Troubleshooting](../guides/claiming.md#troubleshooting) for what each message means.

### Transaction reverts without reason

- Check you have enough balance for the transaction
- Verify token approvals
- Ensure deadline hasn't passed
- Check the pool isn't paused (for new loans, deposits and reinvesting claims)

## Getting Help

### Where can I follow VinuFinance?

The project's account on X is @VinuFinance.

### How do I report a bug?

For security concerns, follow the [private reporting guidance](security.md#reporting-security-concerns).
For other bugs, open a [GitHub issue](https://github.com/VinuChain/VinuFinance-Backend/issues).

### Where can I see pool statistics?

Query the pool contract directly.

- `getPoolInfo()` - Pool parameters and totals
- `getRateParams()` - Interest rate settings
- `getLpInfo(address)` - Individual LP position

## Related

- [Core Concepts](../overview/concepts.md)
- [Providing Liquidity](../guides/providing-liquidity.md)
- [Borrowing](../guides/borrowing.md)
- [Security](security.md)
