# Creating Pools

This guide explains how to create and configure new lending pools in VinuFinance.

## Overview

Each BasePool is a standalone lending market with specific:
- Token pair (loan currency + collateral currency)
- Interest rate parameters
- Loan terms (duration, LTV ratio)
- Fee structure

## Pool Parameters

### Token Parameters

| Parameter | Type | Description |
|-----------|------|-------------|
| `_tokens` | IERC20[] | Array of [loanCcyToken, collCcyToken] |
| `_collTokenDecimals` | uint256 | Decimals of the collateral token |

**Considerations:**
- Tokens passed as array: `[loanToken, collToken]`
- Loan token should have stable value (stablecoins preferred)
- Collateral token should have liquid markets for LPs to sell defaults
- Specify collateral token decimals explicitly

### Loan Parameters

| Parameter | Type | Description |
|-----------|------|-------------|
| `loanTenor` | uint256 | Loan duration in seconds |
| `maxLoanPerColl` | uint256 | Maximum loan per unit of collateral |
| `minLoan` | uint256 | Minimum loan amount |

#### Loan Tenor

Common durations:

| Duration | Seconds |
|----------|---------|
| 1 day | 86,400 |
| 7 days | 604,800 |
| 14 days | 1,209,600 |
| 30 days | 2,592,000 |
| 90 days | 7,776,000 |

**Minimum:** 86,400 seconds (1 day) - enforced by `MIN_TENOR`

#### Max Loan Per Collateral

This determines the effective LTV ratio:

```
                    Loan Amount Received
Effective LTV = ──────────────────────────────
                Collateral Value (at current price)
```

**Example:**
- If WVC price = $2.00
- maxLoanPerColl = 0.5 (in loan token units per collateral unit)
- For 100 WVC pledged: max loan = 100 × 0.5 = 50 USDT
- Effective LTV = 50 / (100 × 2) = 25%

**Setting maxLoanPerColl:**
```javascript
// For 50% LTV at current prices
const collateralPrice = 2.0;    // $2 per WVC
const desiredLTV = 0.5;         // 50%
const maxLoanPerColl = ethers.utils.parseUnits(
    (collateralPrice * desiredLTV).toFixed(6), // "1.000000"
    6                                          // USDT decimals
);
```

### Interest Rate Parameters

| Parameter | Type | Description |
|-----------|------|-------------|
| `r1` | uint256 | Rate at low available liquidity (start of target range) — the **higher** rate; must be > r2 |
| `r2` | uint256 | Minimum rate at high available liquidity (end of target range); must be > 0 |
| `liquidityBnd1` | uint256 | First boundary (start of linear region) |
| `liquidityBnd2` | uint256 | Second boundary (end of linear region) |

#### Interest Rate Model

```
rate
 ▲
 │\                       liquidity < bnd1 : hyperbolic, r = r1 × bnd1 / liquidity  (≥ r1)
 │ \
r1┤  \____                bnd1 ≤ liquidity ≤ bnd2 : linear, r1 down to r2
 │      \____
r2┤          \__________  liquidity > bnd2 : flat at r2 (minimum rate)
 │
 └────┬─────┬───────────► available liquidity (totalLiquidity − minLiquidity)
     bnd1  bnd2
```
Lower available liquidity ⇒ higher rate. r1 (the higher rate) applies at the
scarce-liquidity end; r2 (the minimum) applies when liquidity is abundant.

#### Example Configuration

For a pool with moderate risk tolerance:

```javascript
const BASE = ethers.utils.parseUnits("1", 18);

// Interest rates — per loan tenor (NOT annualized), denominated in BASE
const r1 = BASE.mul(15).div(100);  // 15% — rate at low available liquidity (must exceed r2)
const r2 = BASE.mul(2).div(100);   // 2%  — minimum rate at abundant liquidity

// Liquidity boundaries (in loan token units)
const liquidityBnd1 = ethers.utils.parseUnits("10000", 6);  // 10k USDT
const liquidityBnd2 = ethers.utils.parseUnits("100000", 6); // 100k USDT
```

**Rate behavior** (available liquidity = totalLiquidity − minLiquidity):
- Below 10k: rate rises hyperbolically above r1 as liquidity falls (`r1 × bnd1 / liquidity`)
- 10k–100k: rate interpolates linearly between r1 (at 10k) and r2 (at 100k)
- Above 100k: rate stays constant at the minimum, r2

The constructor rejects a rate domain whose low-liquidity peak could make the
minimum valid loan's repayment exceed the `uint128` loan accounting field.
With `U = 2^128 - 1`, the exact peak-rate ceiling is
`floor(((U - minLoan + 1) × BASE - 1) / minLoan)`; configure `r1 × bnd1`
at or below that ceiling.

### Fee Parameters

| Parameter | Type | Description | Max |
|-----------|------|-------------|-----|
| `creatorFee` | uint256 | Protocol fee (legacy ABI/config name) | 3% (MAX_FEE) |

`creatorFee` is taken from each loan’s collateral as a percentage and deposited
as Controller protocol revenue for vote-token snapshot distribution. Despite
the legacy name, it is not paid to the pool creator or a treasury; use
“protocol fee” in user-facing copy.

### Liquidity Parameters

| Parameter | Type | Description |
|-----------|------|-------------|
| `minLiquidity` | uint256 | Minimum liquidity (at least 1000) |

The minimum liquidity ensures LP shares can be minted based on 1/1000th discretization.

### Governance Parameters

| Parameter | Type | Description |
|-----------|------|-------------|
| `poolController` | address | Controller contract address |
| `rewardCoefficient` | uint96 | Multiplier for LP rewards |

#### Reward Coefficient

Higher coefficients = more LP rewards (if pool is whitelisted):

```javascript
// Standard reward coefficient
const rewardCoefficient = BASE;  // 1x rewards

// Premium pool with 2x rewards
const rewardCoefficient = BASE.mul(2);  // 2x rewards
```

## Complete Example

### Pool Configuration

```javascript
const config = {
    // Tokens (passed as array)
    tokens: ["0x...", "0x..."],  // [USDT, WVC]
    collTokenDecimals: 18,       // WVC decimals

    // Loan terms
    loanTenor: 2592000,          // 30 days
    maxLoanPerColl: ethers.utils.parseUnits("0.5", 6),   // 0.5 USDT per WVC (USDT has 6 decimals)
    minLoan: ethers.utils.parseUnits("100", 6),  // 100 USDT min

    // Interest rates (passed as array)
    rs: [
        ethers.utils.parseUnits("0.15", 18),  // r1 = 15% (rate at low liquidity; must exceed r2)
        ethers.utils.parseUnits("0.02", 18)   // r2 = 2%  (minimum rate)
    ],
    liquidityBnds: [
        ethers.utils.parseUnits("10000", 6),   // 10k USDT bnd1
        ethers.utils.parseUnits("100000", 6)   // 100k USDT bnd2
    ],

    // Fees and liquidity
    creatorFee: ethers.utils.parseUnits("0.01", 18),  // 1% protocol fee
    minLiquidity: ethers.utils.parseUnits("1000", 6), // 1000 USDT min

    // Governance
    controller: "0x...",
    rewardCoefficient: ethers.utils.parseUnits("1", 18)  // 1x
};
```

### Deployment Script

```javascript
async function deployPool(config) {
    // Controller.createPool is the only production creation path. The
    // Controller derives keccak256(type(BasePool).creationCode) internally,
    // then records construction provenance before governance can whitelist it.
    const controller = await ethers.getContractAt("Controller", config.controller);
    const BasePool = await ethers.getContractFactory("BasePool");
    const encoded = ethers.utils.defaultAbiCoder.encode([
        "address[]", "uint256", "uint256", "uint256", "uint256[]", "uint256[]",
        "uint256", "uint256", "uint256", "address", "uint96",
    ], [
        config.tokens, config.collTokenDecimals, config.loanTenor,
        config.maxLoanPerColl, config.rs, config.liquidityBnds, config.minLoan,
        config.creatorFee, config.minLiquidity, controller.address, config.rewardCoefficient,
    ]);
    const tx = await controller.createPool(BasePool.bytecode, encoded, { gasLimit: 8_000_000 });
    const receipt = await tx.wait();
    const event = receipt.events.find((item) => item.event === "PoolCreated");
    if (!event) throw new Error("PoolCreated event missing");
    const pool = BasePool.attach(event.args.pool);

    console.log("Pool deployed:", pool.address);
    return pool;
}
```

`Controller.createPool` rejects any creation bytecode whose hash does not match
the Controller's internal `keccak256(type(BasePool).creationCode)`. It then
checks the deployed pool's Controller binding and records it in `poolRegistered`;
only registered pools can be whitelisted.

## Parameter Validation

### Automatic Checks

The [`BasePool` constructor](../../contracts/BasePool.sol) rejects invalid
parameters. The checks most likely to matter when choosing values:

- the loan tenor is at least `MIN_TENOR` (1 day);
- `r1 > r2 > 0` and `liquidityBnd2 > liquidityBnd1 > 0`;
- the low-liquidity peak rate keeps the minimum repayment within `uint128`;
- `minLiquidity` is at least 1000 and `creatorFee` is at most `MAX_FEE`;
- `_collTokenDecimals` matches the collateral token's `decimals()`.

### Manual Verification

Before deploying, verify:

1. **Token decimals**: Ensure amounts match token decimals
2. **Rate reasonableness**: Compare to market rates
3. **LTV safety**: Consider collateral volatility
4. **Minimum viable liquidity**: liquidityBnd1 should be achievable
5. **Fee competitiveness**: Compare to other DeFi protocols

## Post-Deployment

### Whitelist the Pool

A pool accepts deposits and lends only once it is whitelisted. Create the
governance proposal:

```javascript
await controller.createProposal(
    pool.address,
    2,  // WHITELIST action
    deadline
);
```

### Seed Liquidity

After the vote passes, add initial liquidity. The first deposit must be larger
than `minLiquidity`. Removals never pay out that reserve, so an LP who is alone in
the pool can't withdraw all of the deposit:

```javascript
// Approve and add liquidity
await loanToken.approve(pool.address, seedAmount);
await pool.addLiquidity(
    myAddress,
    seedAmount,
    deadline,
    0  // No referral
);
```

### Monitor Initial Activity

Watch for:
- First loans
- Interest rate behavior
- Liquidity changes
- Any unexpected behavior

## Multiple Pools

You can deploy multiple pools with different configurations:

```javascript
// Deploy USDT/WVC 30-day pool
const pool30d = await deployPool({
    ...baseConfig,
    loanTenor: 2592000
});

// Deploy USDT/WVC 7-day pool (override rates — the helper reads config.rs)
const pool7d = await deployPool({
    ...baseConfig,
    loanTenor: 604800,
    rs: [
        ethers.utils.parseUnits("0.20", 18),  // r1 (must exceed r2)
        ethers.utils.parseUnits("0.03", 18)   // r2
    ]
});

// Deploy USDT/WBTC pool (override the collateral token and its decimals)
const poolBTC = await deployPool({
    ...baseConfig,
    tokens: [usdtAddress, wbtcAddress],   // [loanCcyToken, collCcyToken]
    collTokenDecimals: 8,                 // WBTC has 8 decimals
    maxLoanPerColl: ethers.utils.parseUnits("30000", 6)  // 30,000 USDT per WBTC, in USDT's 6 decimals
});
```

## Related

- [Deployment Overview](overview.md)
- [VinuChain Deployment](vinuchain.md)
- [Interest Rates](../overview/interest-rates.md)
- [BasePool Reference](../reference/contracts/base-pool.md)
