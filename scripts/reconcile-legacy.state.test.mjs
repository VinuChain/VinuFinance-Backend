// What a run reports when the chain differs from the manifest or does not add up.
import assert from "node:assert/strict";
import { test } from "node:test";
import ethers from "ethers";
import {
  BORROWER,
  BORROW_TX,
  HASH,
  OWNER,
  SHARES,
  controller,
  eventLog,
  hex,
  lpPool,
  manifest,
  newSubPoolLog,
  ok,
  poolLiquidity,
  reconcile,
  replace,
  same,
  selectorOf,
  virtualTime,
  words,
} from "./reconcile-legacy.fake.mjs";
import { ANALYTICS_POOL_INTERFACE } from "./reconcile-legacy.mjs";

const UNKNOWN = `0x${"c3".repeat(20)}`;
const LIQUIDITY = poolLiquidity(lpPool);
const { wvc } = manifest.tokens;
const finding = (code, scope, expected, actual) => ({ severity: "error", code, scope, expected, actual });
const mismatch = (scope, expected, actual) => finding("RECONCILIATION_MISMATCH", scope, expected, actual);
const errorsOf = (run) => run.report.findings.filter(({ severity }) => severity === "error");

// Replaces one 32-byte word in the answer to a call. change(old) returns the new value.
const editWord = ({ address }, signature, index, change, argument = "") => (_index, { method, params: [request] }, _init, answer) => {
  if (method !== "eth_call" || !same(request.to, address) || !request.data.startsWith(selectorOf(signature)) || !request.data.endsWith(argument)) return undefined;
  const result = answer();
  const start = 2 + index * 64;
  return ok(`${result.slice(0, start)}${words(change(BigInt(`0x${result.slice(start, start + 64)}`))).slice(2)}${result.slice(start + 64)}`);
};

async function failsWith(t, options, expected) {
  const run = await reconcile(t, options);
  assert.ifError(run.error);
  assert.deepEqual(errorsOf(run), expected);
  assert.equal(run.code, expected.length ? 1 : 2);
  return run.report;
}

test("only a run without errors, warnings and known risks is healthy", async (t) => {
  virtualTime(t);
  const outcome = async () => {
    const { code, report } = await reconcile(t);
    return [code, report.summary.status, report.findings];
  };
  // The two oldest USDT pools say that USDT has 18 decimals.
  const warnings = manifest.pools.slice(0, 2).map((pool) => ({ severity: "warning", code: "DECLARED_COLLATERAL_DECIMALS_MISMATCH", scope: `${pool.id}.collateralDecimals`, expected: 6, actual: 18 }));
  assert.deepEqual(await outcome(), [2, "DEGRADED", warnings]);
  for (const pool of manifest.pools) replace(t, pool, "declaredCollateralDecimals", manifest.tokens[pool.collateralToken].decimals);
  assert.deepEqual(await outcome(), [2, "DEGRADED", []]);
  replace(t, manifest, "knownRisks", []);
  assert.deepEqual(await outcome(), [0, "HEALTHY", []]);
});

test("another chain is an error", async (t) => {
  virtualTime(t);
  await failsWith(t, { intercept: (_index, { method }) => (method === "eth_chainId" ? ok("0x1") : undefined) }, [finding("WRONG_CHAIN", "rpc.chainId", 207, 1)]);
});

test("a head that is not a block number, or a receipt of the wrong shape, ends the run", async (t) => {
  virtualTime(t);
  const receipt = { transactionHash: BORROW_TX, blockNumber: hex(1), status: "0x1", logs: [] };
  const withAnswer = (method, result) => reconcile(t, {
    intercept: (_index, request) => (request.method === method && (method === "eth_blockNumber" || request.params[0] === BORROW_TX) ? ok(result) : undefined),
  });
  for (const [method, result] of [
    ["eth_blockNumber", "latest"],
    ["eth_getTransactionReceipt", {}],
    ["eth_getTransactionReceipt", { ...receipt, logs: undefined }],
    ["eth_getTransactionReceipt", { ...receipt, logs: {} }],
    ["eth_getTransactionReceipt", { ...receipt, blockNumber: undefined }],
    ["eth_getTransactionReceipt", { ...receipt, transactionHash: undefined }],
    ["eth_getTransactionReceipt", { ...receipt, transactionHash: HASH }],
  ]) {
    const run = await withAnswer(method, result);
    assert.match(run.error?.message ?? `exit ${run.code}`, new RegExp(`RPC ${method} returned an invalid answer`), JSON.stringify(result));
    assert.deepEqual(run.output, []);
  }
  const missing = await withAnswer("eth_getTransactionReceipt", null);
  assert.equal(missing.code, 1);
  assert.equal(missing.report.analytics.reason, `Receipt unavailable for ${BORROW_TX}`);
  assert.match((await reconcile(t, { args: ["--block", "latest"] })).error.message, /Block must be a non-negative decimal integer/);
});

test("changed or missing code is an error for a contract, a token and a pool", async (t) => {
  virtualTime(t);
  for (const [scope, { address }] of [["contracts.controller", controller], ["token.WVC", wvc], [lpPool.id, lpPool]]) {
    const withCode = (code, expected) => failsWith(t, { intercept: (_index, { method, params }) => (method === "eth_getCode" && same(params[0], address) ? ok(code) : undefined) }, expected);
    const hash = (code) => mismatch(`${scope}.runtimeKeccak`, lpPool.runtimeKeccak, ethers.utils.keccak256(code));
    await withCode("0x6002", [hash("0x6002")]);
    await withCode("0x600160", [mismatch(`${scope}.runtimeBytes`, 2, 3), hash("0x600160")]);
    await withCode("0x", [finding("MISSING_CODE", `${scope}.bytecode`, "deployed bytecode", "0x"), mismatch(`${scope}.runtimeBytes`, 2, 0), hash("0x")]);
  }
});

test("every value that differs from the manifest is an error", async (t) => {
  virtualTime(t);
  const { config } = lpPool;
  const settings = controller.constructor;
  const thresholds = ["pauseThreshold", "unpauseThreshold", "whitelistThreshold", "dewhitelistThreshold", "snapshotTokenEvery", "lockPeriod"];
  for (const [target, signature, index, scope, expected] of [
    [controller, "voteToken()", 0, "controller.voteToken", settings.voteToken],
    ...thresholds.map((key) => [controller, `${key}()`, 0, `controller.constructor.${key}`, settings[key]]),
    [controller, "vetoHolder()", 0, "controller.vetoHolder", settings.vetoHolder],
    [lpPool, "getPoolInfo()", 2, `${lpPool.id}.config.maxLoanPerColl`, config.maxLoanPerColl],
    [lpPool, "getPoolInfo()", 3, `${lpPool.id}.config.minLoan`, config.minLoan],
    [lpPool, "getPoolInfo()", 4, `${lpPool.id}.config.loanTenor`, config.loanTenor],
    [lpPool, "getPoolInfo()", 7, `${lpPool.id}.config.rewardCoefficient`, config.rewardCoefficient],
    [lpPool, "getRateParams()", 0, `${lpPool.id}.config.liquidityBnd1`, config.liquidityBnd1],
    [lpPool, "getRateParams()", 1, `${lpPool.id}.config.liquidityBnd2`, config.liquidityBnd2],
    [lpPool, "getRateParams()", 2, `${lpPool.id}.config.r1`, config.r1],
    [lpPool, "getRateParams()", 3, `${lpPool.id}.config.r2`, config.r2],
    [lpPool, "minLiquidity()", 0, `${lpPool.id}.config.minLiquidity`, config.minLiquidity],
    [lpPool, "collTokenDecimals()", 0, `${lpPool.id}.declaredCollateralDecimals`, lpPool.declaredCollateralDecimals],
    [lpPool, "poolController()", 0, `${lpPool.id}.poolController`, controller.address],
  ]) {
    const run = await reconcile(t, { intercept: editWord(target, signature, index, (value) => value + 1n) });
    const isAddress = String(expected).length === 42;
    const actual = isAddress ? hex(BigInt(expected) + 1n) : String(BigInt(expected) + 1n);
    assert.deepEqual([run.code, errorsOf(run)[0]], [1, mismatch(scope, expected, actual)]);
  }
  await failsWith(t, { intercept: editWord(wvc, "decimals()", 0, () => 17) }, [mismatch("token.WVC.decimals", wvc.decimals, 17)]);
});

test("the state of the observed block is compared at that block", async (t) => {
  virtualTime(t);
  const run = await reconcile(t, { args: ["--block", String(manifest.network.observedBlock)] });
  assert.equal(run.code, 1);
  const actual = { totalLiquidity: LIQUIDITY, loanTokenBalance: LIQUIDITY, totalLpShares: SHARES, nextLoanIdx: 2n };
  assert.deepEqual(errorsOf(run).slice(0, 4), Object.entries(actual).map(([key, value]) => mismatch(`${lpPool.id}.stateAtObservation.${key}`, lpPool.stateAtObservation[key], String(value))));
});

test("a pool with an unknown token, or not on the whitelist, is an error", async (t) => {
  virtualTime(t);
  await failsWith(t, { intercept: editWord(controller, "poolWhitelisted(address)", 0, () => 0, lpPool.address.slice(2).toLowerCase()) }, [finding("POOL_NOT_WHITELISTED", `${lpPool.id}.poolWhitelisted`, true, false)]);

  // The unknown token has the balance that the known one would have.
  const swapToken = (index, balance) => (...request) => (same(request[1].params[0]?.to ?? "", UNKNOWN) ? ok(words(balance)) : editWord(lpPool, "getPoolInfo()", index, () => UNKNOWN)(...request));
  const loanScope = `${lpPool.id}.loanToken`;
  await failsWith(t, { intercept: swapToken(0, LIQUIDITY) }, [
    mismatch(loanScope, manifest.tokens[lpPool.loanToken].address, UNKNOWN),
    finding("UNKNOWN_LOAN_TOKEN", loanScope, "manifest token", UNKNOWN),
    finding("ANALYTICS_UNAVAILABLE", "analytics", "complete RPC event reconciliation", `Liquidity token is not in manifest for ${lpPool.id}`),
  ]);
  const collateralScope = `${lpPool.id}.collateralToken`;
  await failsWith(t, { intercept: swapToken(1, 700n) }, [
    mismatch(collateralScope, manifest.tokens[lpPool.collateralToken].address, UNKNOWN),
    finding("UNKNOWN_COLLATERAL_TOKEN", collateralScope, "manifest token", UNKNOWN),
  ]);
});

test("the collateral in a pool is that of its open loans, and of defaulted ones until it is claimed", async (t) => {
  virtualTime(t);
  const time = manifest.network.observedBlockTimestamp;
  const scope = `${lpPool.id}.collateralBalance`;
  // Checks [active, defaulted, still in the pool, claimed] collateral.
  const check = async (chain, collateral, expected = []) => {
    const { pools: [{ settlement, loans }] } = await failsWith(t, { chain: () => chain }, expected);
    assert.deepEqual([settlement.activeCollateral, settlement.expiredCollateral, settlement.remainingDefaultCollateral, settlement.claimedDefaultCollateral].map(Number), collateral);
    assert.deepEqual([loans.defaultedCollateral, loans.expiredUnrepaid], [settlement.expiredCollateral, collateral[1] ? 1 : 0]);
  };
  await check({ expiry: time }, [700, 0, 0, 0]); // The last second to repay.
  await check({ expiry: time, claimedCollateral: 1n }, [700, 0, -1, 1], [finding("ACTIVE_COLLATERAL_UNFUNDED", scope, ">= 700", "699")]);
  await check({ expiry: time - 1 }, [0, 700, 700, 0]);
  await check({ expiry: time - 1, claimedCollateral: 300n }, [0, 700, 400, 300]);
  await check({ expiry: time - 1, claimedCollateral: 700n }, [0, 700, 0, 700]);
  await check({ expiry: time - 1, claimedCollateral: -1n }, [0, 700, 701, -1], [finding("COLLATERAL_BALANCE_EXCEEDS_LOAN_STATE", scope, "<= 700", "701")]);
});

test("a pool holds its liquidity and at most the repayments besides", async (t) => {
  virtualTime(t);
  const repay = eventLog(lpPool.address, ANALYTICS_POOL_INTERFACE, "Repay", { borrower: BORROWER, loanIdx: 1 }, `0x${"e1".repeat(32)}`);
  const open = () => ({});
  const repaid = ({ logs }) => ({ repaid: true, logs: [...logs, repay] });
  // Checks [repayments still in the pool, claimed or lent again, all repayments].
  const check = async (state, extraLoanTokens, repayments, expected = []) => {
    const { pools: [{ settlement, loans }] } = await failsWith(t, { chain: (chain) => ({ ...state(chain), extraLoanTokens }) }, expected);
    assert.deepEqual([settlement.remainingRepaymentReserve, settlement.claimedOrReinvestedRepayments, loans.settledRepayments].map(Number), repayments);
  };
  const excess = (most, actual) => [finding("REPAYMENT_RESERVE_EXCEEDS_SETTLEMENTS", `${lpPool.id}.loanBalanceMinusAvailable`, `<= ${most}`, actual)];
  await check(open, -1n, [-1, 1, 0], [finding("AVAILABLE_LIQUIDITY_UNFUNDED", `${lpPool.id}.loanBalance`, `>= ${LIQUIDITY}`, String(LIQUIDITY - 1n))]);
  await check(open, 1n, [1, -1, 0], excess(0, "1"));
  await check(repaid, 110n, [110, 0, 110]);
  await check(repaid, 100n, [100, 10, 110]);
  await check(repaid, 111n, [111, -1, 110], excess(110, "111"));
});

test("a loan scan that stops at its cap is an error, and settles nothing", async (t) => {
  virtualTime(t);
  await failsWith(t, { args: ["--max-loans", "1"] }, []);
  const run = await reconcile(t, { args: ["--max-loans", "2"], chain: () => ({ loans: 5 }) });
  const [cap, ...others] = errorsOf(run);
  assert.equal(run.code, 1);
  assert.deepEqual(cap, finding("LOAN_SCAN_CAP_EXCEEDED", `${lpPool.id}.loanCount`, "<= 2", "5"));
  // The pool holds the collateral of five loans, but no check uses the two that were read.
  assert.ok(others.every(({ code }) => code.startsWith("ANALYTICS_")), JSON.stringify(others));
  assert.deepEqual([run.report.pools[0].loans.scanned, run.report.pools[0].settlement.scanComplete], [2, false]);
});

test("an observed loan keeps its borrower", async (t) => {
  virtualTime(t);
  const observed = (borrower) => replace(t, manifest, "observedLoans", [{ pool: lpPool.address, loanIdx: 1, borrower }]);
  observed(BORROWER);
  await failsWith(t, {}, []);
  observed(OWNER);
  await failsWith(t, {}, [finding("OBSERVED_LOAN_BORROWER_MISMATCH", `${lpPool.id}.loan1.borrower`, OWNER, BORROWER)]);
});

test("the shares of the LPs add up to those of the pool", async (t) => {
  virtualTime(t);
  const { positions } = (await reconcile(t)).report.lpPositions.pools[0];
  assert.deepEqual(positions.map(({ owner, currentShares, entitlement }) => [owner, currentShares, entitlement]), [[OWNER, "1000", "1000"]]);
  await failsWith(t, { intercept: editWord(lpPool, "getPoolInfo()", 6, (shares) => shares - 1n) }, [
    finding("LP_ENTITLEMENT_INVALID", `${lpPool.id}.${OWNER}`, "valid pro-rata position", "LP shares are outside the pool total"),
    finding("LP_SHARE_RECONCILIATION_MISMATCH", `${lpPool.id}.lpPositions.currentShares`, "999", "1000"),
    finding("LP_ENTITLEMENT_RECONCILIATION_MISMATCH", `${lpPool.id}.lpPositions.entitlement`, "rounding residual 0..1", "1000"),
  ]);
});

test("every value of a pool's NewSubPool event is compared", async (t) => {
  virtualTime(t);
  const isPoolEvent = (log) => log.transactionHash === lpPool.creationTxHash;
  const withEvent = (event) => ({ chain: ({ logs }) => ({ logs: logs.map((log) => (isPoolEvent(log) ? event : log)) }) });
  const keys = ["loanTenor", "maxLoanPerColl", "r1", "r2", "liquidityBnd1", "liquidityBnd2", "minLoan", "creatorFee", "rewardCoefficient"];
  const config = Object.fromEntries(keys.map((key) => [key, String(BigInt(lpPool.config[key]) + 1n)]));
  const creationTxHash = `0x${"e1".repeat(32)}`;
  const { loanToken, collateralToken, creationBlock } = lpPool;
  const addressOf = (key) => manifest.tokens[key].address;
  const changed = newSubPoolLog({ ...lpPool, config, creationTxHash, creationBlock: creationBlock + 1, loanToken: collateralToken, collateralToken: loanToken });
  await failsWith(t, withEvent(changed), [
    ["block", creationBlock, creationBlock + 1],
    ["transactionHash", lpPool.creationTxHash, creationTxHash],
    ["loanToken", addressOf(loanToken), addressOf(collateralToken).toLowerCase()],
    ["collateralToken", addressOf(collateralToken), addressOf(loanToken).toLowerCase()],
    ...keys.map((key) => [key, lpPool.config[key], config[key]]),
  ].map(([key, expected, actual]) => finding("NEW_SUBPOOL_MISMATCH", `${lpPool.id}.event.${key}`, expected, actual)));

  // An event that names another controller does not count, so the pool has none.
  const noEvent = [finding("NEW_SUBPOOL_INVENTORY_MISMATCH", "events.count", 10, 9), finding("MISSING_NEW_SUBPOOL", `events.${lpPool.id}`, "one event", 0)];
  await failsWith(t, withEvent(newSubPoolLog(lpPool, UNKNOWN)), noEvent);

  const run = await reconcile(t, withEvent({ ...newSubPoolLog(lpPool), data: "0x" }));
  const [undecodable, ...others] = errorsOf(run);
  assert.deepEqual([run.code, undecodable.code, undecodable.scope, undecodable.expected], [1, "EVENT_DECODE_FAILED", "events.log", "NewSubPool ABI"]);
  assert.deepEqual(others, noEvent);
});
