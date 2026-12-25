// What the reconciler reads from chain events, and that the Explorer cannot change
// it. The Explorer lists a transaction only under the address it was sent to, so
// calls through another contract are missing from its lists.
import assert from "node:assert/strict";
import { test } from "node:test";
import ethers from "ethers";
import {
  BORROWER,
  BORROW_TX,
  COLLATERAL,
  DEPOSIT,
  DEPOSIT_TX,
  FEE,
  HEAD,
  OWNER,
  assertReadsAtHead,
  borrowLogs,
  controller,
  editedExplorer,
  errorCodes,
  eventLog,
  feeToken,
  hex,
  lpPool,
  manifest,
  ok,
  reconcile,
  rpcError,
  transferLog,
  virtualTime,
  wvc,
} from "./reconcile-legacy.fake.mjs";

const EVENTS = new ethers.utils.Interface([
  "event Repay(address indexed borrower,uint256 loanIdx,uint256 repaymentAmount)",
  "event TokenSnapshotPerformed(address indexed tokenId,uint256 tokenSnapshotIdx,uint256 voteTokenTotalSupply,uint256 collectedRevenue,uint256 subTimestamp)",
  "event TokenClaimed(address indexed tokenId,address indexed account,uint256 indexed tokenSnapshotIdx,uint256 accountSnapshotIdx,uint256 amount,uint256 totalClaimedRevenue)",
  "event Reward(address account,uint128 liquidity,uint32 duration,uint96 rewardCoefficient,uint256 amount)",
  "event DepositedVoteToken(address indexed account,uint256 amount,uint256 newBalance,uint256 newTotalSupply,uint256 subTimestamp)",
  "event WithdrawnVoteToken(address indexed account,uint256 amount,uint256 newBalance,uint256 newTotalSupply,uint256 subTimestamp)",
]);
const TX = `0x${"e1".repeat(32)}`;
const OTHER_CONTRACT = `0x${"c3".repeat(20)}`;
const ctrl = (name, values, hash = TX, block = undefined) => eventLog(controller.address, EVENTS, name, values, hash, block);
const received = (amount, { from = OWNER, token = wvc, hash = TX } = {}) => transferLog(token, from, controller.address, amount, hash);
const paid = (amount, { to = OWNER, token = wvc, hash = TX } = {}) => transferLog(token, controller.address, to, amount, hash);
const without = (hash) => editedExplorer((items) => items.filter((item) => item.hash !== hash));
// The Explorer shows DEPOSIT_TX, but not what it did.
const unknownDeposit = editedExplorer((items) => items.map((item) => (item.hash === DEPOSIT_TX ? { ...item, raw_input: "0x" } : item)));
const wvcPool = manifest.pools.find((pool) => pool !== lpPool && pool.loanToken === "wvc");
const LEFT = BigInt(wvcPool.config.minLiquidity);

async function passes(t, options) {
  const run = await reconcile(t, options);
  assert.ifError(run.error);
  assert.equal(run.code, 2, run.stderr[0]);
  assertReadsAtHead(run.requests);
  return run;
}
async function fails(t, options, code) {
  const run = await reconcile(t, options);
  assert.equal(run.code, 1);
  assert.deepEqual(errorCodes(run), code ? [code, "ANALYTICS_UNAVAILABLE"] : ["ANALYTICS_UNAVAILABLE"]);
  return run.report.analytics.reason;
}
const add = (...extra) => (chain) => [...chain.logs, ...extra];
// The time of a report is the real one, not the virtual one.
const timeless = (report) => ({ ...report, analytics: { ...report.analytics, source: { ...report.analytics.source, retrievedAt: undefined } } });
const wvcFees = (run) => run.report.analytics.fees.byToken.wvc;

test("a borrow through another contract is reported", async (t) => {
  virtualTime(t);
  const { report } = await passes(t, { explorer: without(BORROW_TX), chain: ({ logs }) => ({ logs: [...logs.filter((log) => log.transactionHash !== BORROW_TX), ...borrowLogs(BORROW_TX, { sender: OTHER_CONTRACT })] }) });
  assert.deepEqual(report.analytics.loans.borrowRecords.map((item) => [item.transactionHash, item.borrower, item.inputCollateral, item.fee]), [[BORROW_TX, BORROWER, String(COLLATERAL + FEE), String(FEE)]]);
  assert.equal(report.analytics.loans.historicalTransactions.borrow, 1);
});

test("a direct deposit through another contract is reported, whatever its size", async (t) => {
  virtualTime(t);
  const run = await passes(t, { explorer: unknownDeposit, chain: ({ logs, revenue }) => ({ logs: [...logs, received(1n, { from: OTHER_CONTRACT })], revenue: { ...revenue, [wvc]: DEPOSIT + 1n } }) });
  assert.deepEqual([wvcFees(run).directRevenue, wvcFees(run).unattributedRevenue], ["6", "0"]);
  assert.deepEqual(run.report.analytics.controllerActions, [[DEPOSIT_TX, "5"], [TX, "1"]].map(([transactionHash, amount]) => ({ transactionHash, block: HEAD - 1, method: "depositRevenue", token: wvc.toLowerCase(), amount })));

  // Many of them cost no further requests.
  const many = Array.from({ length: 3_000 }, (_, index) => received(1n, { from: OTHER_CONTRACT, hash: `0x${index.toString(16).padStart(64, "0")}` }));
  const flood = await passes(t, { chain: ({ logs, revenue }) => ({ logs: [...logs, ...many], revenue: { ...revenue, [wvc]: DEPOSIT + 3_000n } }) });
  assert.equal(flood.requests.length, run.requests.length);
  assert.equal(wvcFees(flood).directRevenue, "3005");
});

test("a repay that the Explorer does not list is reported", async (t) => {
  virtualTime(t);
  const repay = eventLog(lpPool.address, EVENTS, "Repay", { borrower: BORROWER, loanIdx: 1 }, TX);
  const { report } = await passes(t, { chain: (chain) => ({ repaid: true, logs: add(repay)(chain) }) });
  assert.equal(report.analytics.loans.historicalTransactions.repay, 1);
  assert.equal(report.analytics.loans.historicalTransactions.byPool[lpPool.address.toLowerCase()].repay, 1);
});

test("a depositRewardSupply that the Explorer does not list is reported", async (t) => {
  virtualTime(t);
  const { report } = await passes(t, { explorer: unknownDeposit, chain: ({ logs, revenue }) => ({ logs: [...logs.filter((log) => log.transactionHash !== DEPOSIT_TX), received(9n)], revenue: { ...revenue, [wvc]: 0n }, balance: { [wvc]: 9n }, rewardSupply: 9n }) });
  assert.deepEqual(report.analytics.rewards.supplyDeposits, { transactions: 1, total: "9", records: [{ transactionHash: TX, amount: "9" }] });
  assert.equal(report.analytics.rewards.proof, undefined);
});

test("a collectReward that the Explorer does not list is reported, in both modes", async (t) => {
  virtualTime(t);
  const reward = ctrl("Reward", { account: OWNER, amount: 4 });
  const COLLECT_TX = `0x${"e2".repeat(32)}`;
  // 9 supplied, 4 given out as a reward, 5 left.
  const uncollected = { [OWNER]: 4n };
  const at = (collect, balance) => passes(t, { chain: (chain) => ({ logs: add(received(9n), reward, ...collect)(chain), balance: { [wvc]: DEPOSIT + balance }, rewardSupply: 5n, rewardBalance: collect.length ? {} : uncollected }) });
  const records = (run) => run.report.analytics.rewards.collections;
  assert.deepEqual(records(await at([], 9n)), { transactions: 0, total: "0", records: [] });
  assert.deepEqual(records(await at([paid(4n, { hash: COLLECT_TX })], 5n)), { transactions: 1, total: "4", records: [{ transactionHash: COLLECT_TX, mode: "withdraw", amount: "4" }] });
  const vote = ctrl("DepositedVoteToken", { account: OWNER, amount: 4 }, COLLECT_TX);
  const deposited = await at([vote], 9n);
  assert.deepEqual(records(deposited), { transactions: 1, total: "4", records: [{ transactionHash: COLLECT_TX, mode: "deposit", amount: "4" }] });
  assert.deepEqual(deposited.report.analytics.controllerActions.filter((item) => item.method === "collectReward"), [{ transactionHash: COLLECT_TX, block: HEAD - 1, method: "collectReward", token: wvc.toLowerCase(), amount: "4" }]);
  // Both methods paid in, so only the totals are known.
  const { supplyDeposits } = deposited.report.analytics.rewards;
  assert.deepEqual([wvcFees(deposited).directRevenue, supplyDeposits], ["5", { transactions: null, total: "9", records: [] }]);
  assert.deepEqual(deposited.report.analytics.controllerActions.filter((item) => item.method === "unresolved").map((item) => item.amount), ["5", "9"]);

  // A transfer that differs from the event in one field is not its transfer.
  for (const [other, wvcBalance, usdtBalance] of [
    [received(5n, { hash: COLLECT_TX }), 5n, 0n],
    [received(4n, { hash: COLLECT_TX, from: OTHER_CONTRACT }), 4n, 0n],
    [received(4n, { hash: TX }), 4n, 0n],
    [received(4n, { hash: COLLECT_TX, token: feeToken.address }), 0n, 4n],
  ]) {
    const run = await passes(t, { chain: (chain) => ({ logs: add(received(9n), reward, other, vote)(chain), balance: { [wvc]: DEPOSIT + 9n + wvcBalance, [feeToken.address]: FEE + usdtBalance }, rewardSupply: 5n }) });
    assert.equal(records(run).transactions, 1);
    assert.equal(run.report.analytics.fees.byToken[lpPool.collateralToken].otherTransfers, String(usdtBalance));
    assert.equal(wvcFees(run).otherTransfers, String(wvcBalance));
  }

  const tooMuch = (chain) => ({ logs: add(received(9n), reward, paid(5n, { hash: COLLECT_TX }))(chain), balance: { [wvc]: DEPOSIT + 4n }, rewardSupply: 5n });
  assert.match(await fails(t, { chain: tooMuch }, "ANALYTICS_REWARD_EVENTS_MISMATCH"), /^Reward events do not match/);
});

test("the minimum liquidity that a pool without shares sends is known revenue, through any contract", async (t) => {
  virtualTime(t);
  // Liquidity added directly, or a claim reinvested through MultiClaim.
  const at = (amount, credited, options) => ({ chain: ({ logs, revenue }) => ({ logs: [...logs, received(amount, { from: wvcPool.address, ...options })], revenue: { ...revenue, [wvc]: DEPOSIT + credited }, balance: options ? {} : { [wvc]: DEPOSIT + amount } }) });
  const known = await passes(t, at(LEFT, LEFT));
  assert.deepEqual([wvcFees(known).poolRemainders, wvcFees(known).directRevenue, wvcFees(known).otherTransfers], [String(LEFT), "5", "0"]);
  // Another amount from a pool, or another token, is no revenue.
  for (const amount of [9n, LEFT - 1n, LEFT + 1n, 2n * LEFT]) await fails(t, at(amount, amount), "ANALYTICS_REVENUE_MISMATCH");
  const vinu = manifest.tokens.vinu.address;
  const credited = { chain: ({ logs, revenue }) => ({ logs: [...logs, received(LEFT, { from: wvcPool.address, token: vinu })], revenue: { ...revenue, [vinu]: LEFT } }) };
  await fails(t, credited, "ANALYTICS_REVENUE_MISMATCH");
  // A repay can send its collateral to the Controller, which does not count it.
  const plain = await passes(t, at(9n, 0n));
  assert.deepEqual([wvcFees(plain).poolRemainders, wvcFees(plain).directRevenue, wvcFees(plain).otherTransfers], ["0", "5", "9"]);
  await fails(t, at(LEFT, 0n), "ANALYTICS_REVENUE_MISMATCH");
});

test("a plain transfer to the Controller is not an error and not revenue", async (t) => {
  virtualTime(t);
  const run = await passes(t, { chain: (chain) => ({ logs: add(received(2n))(chain), balance: { [wvc]: DEPOSIT + 2n } }) });
  assert.deepEqual([wvcFees(run).directRevenue, wvcFees(run).otherTransfers], ["5", "2"]);
  assert.deepEqual(run.report.analytics.controllerActions.map((item) => item.method), ["unresolved", "unresolved"]);
  const usdt = manifest.tokens.usdt.address;
  const only = await passes(t, { chain: ({ logs, revenue }) => ({ logs: [...logs, received(2n, { token: usdt })], balance: { [usdt]: (revenue[usdt] ?? 0n) + 2n } }) });
  assert.equal(only.report.analytics.fees.byToken.usdt.otherTransfers, "2");
  assert.deepEqual(only.report.analytics.controllerActions.map((item) => item.transactionHash), [DEPOSIT_TX]);
});

test("revenue, rewards and transfers must add up to the Controller's accounts", async (t) => {
  virtualTime(t);
  for (const credited of [0n, 4n, 6n]) {
    const options = { chain: ({ revenue }) => ({ revenue: { ...revenue, [wvc]: credited }, balance: { [wvc]: DEPOSIT } }) };
    // Less revenue than was received is a plain transfer.
    if (credited < DEPOSIT) assert.equal(wvcFees(await passes(t, options)).otherTransfers, String(DEPOSIT - credited));
    else await fails(t, options, "ANALYTICS_REVENUE_MISMATCH");
  }
  await fails(t, { chain: ({ revenue }) => ({ revenue: { ...revenue, [feeToken.address]: FEE - 1n }, balance: { [feeToken.address]: FEE } }) }, "ANALYTICS_REVENUE_MISMATCH");
  await fails(t, { chain: () => ({ rewardSupply: 1n }) }, "ANALYTICS_REVENUE_MISMATCH");
  await fails(t, { chain: (chain) => ({ logs: add(ctrl("Reward", { account: OWNER, amount: 1 }))(chain) }) }, "ANALYTICS_REVENUE_MISMATCH");
  for (const balance of [DEPOSIT - 1n, DEPOSIT + 1n]) {
    assert.match(await fails(t, { chain: () => ({ balance: { [wvc]: balance } }) }, "ANALYTICS_CONTROLLER_TRANSFERS_MISMATCH"), /do not add up to the Controller's wvc balance/);
  }
});

test("claims and vote tokens are taken from events, and nothing else may leave", async (t) => {
  virtualTime(t);
  const logs = [
    ctrl("TokenSnapshotPerformed", { tokenId: wvc, collectedRevenue: 5 }, DEPOSIT_TX),
    ctrl("DepositedVoteToken", { account: OWNER, amount: 30 }), received(30n),
    ctrl("WithdrawnVoteToken", { account: OWNER, amount: 10 }), paid(10n),
    ctrl("TokenClaimed", { tokenId: wvc, account: OWNER, amount: 3 }), paid(3n),
  ];
  const run = await passes(t, { chain: (chain) => ({ logs: add(...logs)(chain), revenue: { ...chain.revenue, [wvc]: 0n }, balance: { [wvc]: 22n } }) });
  assert.deepEqual([wvcFees(run).grossRevenue, wvcFees(run).directRevenue, wvcFees(run).otherTransfers, run.report.analytics.fees.claimedByToken], ["5", "5", "0", { [wvc.toLowerCase()]: "3" }]);
  assert.equal(run.report.analytics.rewards.collections.transactions, 0);

  const drained = { chain: (chain) => ({ logs: add(paid(1n, { token: feeToken.address }))(chain), balance: { [feeToken.address]: FEE - 1n } }) };
  assert.match(await fails(t, drained, "ANALYTICS_CONTROLLER_TRANSFERS_MISMATCH"), /^Controller transfer 0x(e1)+:\d+ has no known reason$/);
});

test("a missing Controller event is an error, not a plain transfer", async (t) => {
  virtualTime(t);
  // One group of events per range of the scan.
  const at = (block, ...logs) => logs.map((log) => ({ ...log, blockNumber: hex(block) }));
  const events = {
    snapshot: [ctrl("TokenSnapshotPerformed", { tokenId: wvc, collectedRevenue: 5 }), "ANALYTICS_SNAPSHOT_EVENTS_MISMATCH"],
    vote: [ctrl("DepositedVoteToken", { account: OWNER, amount: 30 }), "ANALYTICS_VOTE_EVENTS_MISMATCH"],
    withdrawal: [ctrl("WithdrawnVoteToken", { account: OWNER, amount: 10 }), "ANALYTICS_VOTE_EVENTS_MISMATCH"],
    claim: [ctrl("TokenClaimed", { tokenId: wvc, account: OWNER, amount: 3 }), "ANALYTICS_REWARD_EVENTS_MISMATCH"],
    uncollected: [ctrl("Reward", { account: OWNER, amount: 4 }), "ANALYTICS_REWARD_EVENTS_MISMATCH"],
    collected: [ctrl("Reward", { account: OTHER_CONTRACT, amount: 2 }), "ANALYTICS_REWARD_EVENTS_MISMATCH"],
    collection: [ctrl("DepositedVoteToken", { account: OTHER_CONTRACT, amount: 2 }), "ANALYTICS_VOTE_EVENTS_MISMATCH"],
  };
  const log = (name) => events[name][0];
  const chain = ({ logs, revenue }) => ({
    logs: [
      ...logs,
      ...at(250_000, log("vote"), received(30n)),
      ...at(350_000, log("snapshot"), log("withdrawal"), paid(10n)),
      ...at(450_000, received(9n), log("uncollected"), log("collected"), ctrl("Reward", { account: BORROWER, amount: 1 })),
      ...at(550_000, log("collection"), log("claim"), paid(3n)),
    ],
    revenue: { ...revenue, [wvc]: 0n },
    // Revenue 5 - 3, votes 30 - 10 + 2, and 9 for rewards, of which 2 became votes.
    balance: { [wvc]: 31n },
    rewardSupply: 2n,
    // The second account never was an LP. Only its event tells that it exists.
    rewardBalance: { [OWNER]: 4n, [BORROWER]: 1n },
  });
  const { requests, holdsLogs } = await passes(t, { chain });
  for (const [name, [event, code]] of Object.entries(events)) {
    const isEvent = (item) => item.address === event.address && item.data === event.data && item.topics.join() === event.topics.join();
    for (const args of [[], ["--block", String(HEAD)]]) {
      const run = await reconcile(t, { args, chain: (defaults) => ({ ...chain(defaults), missing: isEvent }) });
      assert.deepEqual([run.code, errorCodes(run)[0]], [1, code], name);
      assert.equal(run.report.summary.analyticsAvailability, "UNAVAILABLE");
    }
  }

  // A node that is behind answers with an empty list and no error.
  let emptied = 0;
  for (const [index, request] of requests.entries()) {
    if (request.method !== "eth_getLogs") continue;
    if (!holdsLogs(request)) continue;
    emptied += 1;
    const run = await reconcile(t, { chain, intercept: (position) => (position === index ? ok([]) : undefined) });
    assert.equal(run.code, 1, `eth_getLogs ${JSON.stringify(request.params)}`);
  }
  // Events are in ranges 1 to 5, transfers to the Controller in 2, 4 and 5, and
  // transfers from it in 3 and 5. The borrow and the deposit are in range 5.
  assert.equal(emptied, 5 + 3 + 2);
});

test("transfers and vote deposits of zero change nothing", async (t) => {
  virtualTime(t);
  const zeros = [received(0n), received(0n, { from: wvcPool.address }), paid(0n), paid(0n, { token: feeToken.address }), ctrl("DepositedVoteToken", { account: OWNER, amount: 0 })];
  const analytics = async (chain) => {
    const { report } = await passes(t, { chain });
    return timeless(report).analytics;
  };
  assert.deepEqual(await analytics((chain) => ({ logs: add(...zeros)(chain) })), await analytics(() => ({})));
});

const tooMany = () => rpcError(-32000, "query returned too many results (10001), the limit is 10000");
const rangeOf = ({ params: [{ fromBlock, toBlock }] }) => [Number(fromBlock), Number(toBlock)];

test("a range with too many logs for one answer is halved, and each block is read once", async (t) => {
  virtualTime(t);
  const { report } = await passes(t);
  const answered = new Map();
  const run = await passes(t, { intercept: (_index, request) => {
    if (request.method !== "eth_getLogs") return undefined;
    const [from, to] = rangeOf(request);
    if (to - from >= 30_000) return tooMany();
    const filter = JSON.stringify(request.params[0].topics);
    answered.set(filter, [...(answered.get(filter) ?? []), [from, to]]);
    return undefined;
  } });
  assert.deepEqual(timeless(run.report), timeless(report));
  // The events, and the transfers to and from the Controller.
  assert.equal(answered.size, 3);
  for (const ranges of answered.values()) {
    let next = manifest.network.eventScanStartBlock;
    for (const [from, to] of ranges) {
      assert.equal(from, next);
      next = to + 1;
    }
    assert.equal(next, HEAD + 1);
  }
});

test("a scan that cannot be split far enough ends the run", async (t) => {
  virtualTime(t);
  const BLOCK = 250_000;
  for (const args of [[], ["--block", String(HEAD)]]) {
    // The scan of the events, then a scan of transfers.
    for (const topics of [1, 3]) {
      const at = (refused) => reconcile(t, { args, intercept: (_index, request) => (request.method === "eth_getLogs" && request.params[0].topics.length === topics && refused(...rangeOf(request)) ? tooMany() : undefined) });
      const single = await at((from, to) => from <= BLOCK && to >= BLOCK);
      assert.match(single.error.message, /^Block 250000 alone has too many logs for one answer: RPC -32000: query returned too many results/);
      const cap = await at((from, to) => to - from > 100);
      assert.equal(cap.error.message, "Event scan cap exceeded at 1001 requests");
      assert.deepEqual([single.output, cap.output], [[], []]);
    }
  }
});

test("the transfers of the Controller are read only when its events do not explain everything", async (t) => {
  virtualTime(t);
  const scans = (run) => run.requests.filter((request) => request.method === "eth_getLogs").length;
  const RANGES = 6;
  const quiet = ({ logs, revenue }) => ({ logs: logs.filter((log) => log.transactionHash !== DEPOSIT_TX), revenue: { ...revenue, [wvc]: 0n } });
  const run = await passes(t, { chain: quiet });
  assert.equal(scans(run), RANGES);
  assert.equal(run.report.analytics.rewards.proof, "The current reward supply, all Reward events and all uncollected rewards that were read are zero at the resolved block. No reward deposit or collection was found.");
  assert.equal(scans(await passes(t)), 3 * RANGES);
  // Claims and votes have events, so they need no transfers.
  const active = (chain) => ({
    logs: [...quiet(chain).logs, ctrl("TokenClaimed", { tokenId: feeToken.address, account: OWNER, amount: 3 }), ctrl("DepositedVoteToken", { account: OWNER, amount: 30 }), ctrl("WithdrawnVoteToken", { account: OWNER, amount: 10 })],
    revenue: quiet(chain).revenue,
    balance: { [feeToken.address]: FEE - 3n, [wvc]: 20n },
  });
  assert.equal(scans(await passes(t, { chain: active })), RANGES);
  // Each of these alone needs the transfers.
  const reasons = {
    balance: (chain) => ({ ...quiet(chain), balance: { [wvc]: 1n } }),
    revenue: (chain) => ({ ...quiet(chain), revenue: { ...chain.revenue, [wvc]: 1n } }),
    supply: (chain) => ({ ...quiet(chain), rewardSupply: 1n }),
    reward: (chain) => ({ ...quiet(chain), logs: [...quiet(chain).logs, ctrl("Reward", { account: OWNER, amount: 1 })] }),
  };
  for (const [name, chain] of Object.entries(reasons)) {
    const other = await reconcile(t, { chain });
    assert.deepEqual([scans(other), other.code], [3 * RANGES, 1], name);
  }
});

test("the transfer scans count towards the 120-second budget", async (t) => {
  const clock = virtualTime(t);
  let scans = 0;
  const slow = { intercept: (_index, { method }) => { if (method === "eth_getLogs" && (scans += 1) > 6) clock.now += 19_000; } };
  const run = await reconcile(t, slow);
  assert.equal(run.report.analytics.reason, "Analytics request budget exceeded 120000ms");
  // The inventory shares the budget.
  assert.deepEqual([run.code, errorCodes(run)], [1, ["ANALYTICS_UNAVAILABLE", "ANALYTICS_INVENTORY_UNAVAILABLE"]]);
  assert.equal(scans, 6 + 7);
});

test("a missing or extra Borrow or Repay event is an error", async (t) => {
  virtualTime(t);
  const drop = (hash) => ({ logs }) => ({ logs: logs.filter((log) => log.transactionHash !== hash) });
  assert.match(await fails(t, { chain: drop(BORROW_TX) }, "ANALYTICS_BORROW_RECORDS_MISMATCH"), /do not match the loans: wvc-usdt-legacy-1/);
  await fails(t, { chain: ({ logs }) => ({ logs: [...drop(BORROW_TX)({ logs }).logs, ...borrowLogs(BORROW_TX, { loanIdx: 2 })] }) }, "ANALYTICS_BORROW_RECORDS_MISMATCH");
  await fails(t, { chain: () => ({ repaid: true }) }, "ANALYTICS_REPAY_RECORDS_MISMATCH");
  const repay = eventLog(lpPool.address, EVENTS, "Repay", { borrower: BORROWER, loanIdx: 1 }, TX);
  await fails(t, { chain: (chain) => ({ logs: add(repay)(chain) }) }, "ANALYTICS_REPAY_RECORDS_MISMATCH");
});

test("one transaction can hold two borrows", async (t) => {
  virtualTime(t);
  const second = borrowLogs(BORROW_TX, { loanIdx: 2, fee: 3n, sender: OTHER_CONTRACT });
  const { report } = await passes(t, { chain: ({ logs, revenue }) => ({ loans: 2, logs: [...logs, ...second], revenue: { ...revenue, [feeToken.address]: FEE + 3n } }) });
  assert.deepEqual(report.analytics.loans.borrowRecords.map((item) => [item.loanIdx, item.inputCollateral, item.fee]), [["1", "707", "7"], ["2", "703", "3"]]);
});

test("a borrow whose transfers do not match its event is an error", async (t) => {
  virtualTime(t);
  // Replaces the first two logs of the borrow: the collateral sent, and the fee.
  const at = (sent, fee) => ({ chain: ({ logs }) => {
    const start = logs.findIndex((log) => log.transactionHash === BORROW_TX);
    return { logs: logs.toSpliced(start, 2, transferLog(feeToken.address, BORROWER, lpPool.address, sent, BORROW_TX), transferLog(feeToken.address, lpPool.address, controller.address, fee, BORROW_TX)) };
  } });
  await passes(t, at(COLLATERAL + FEE, FEE));
  // Only the collateral token counts, and only the Controller receives the fee.
  const insert = (offset, remove, log) => ({ chain: ({ logs }) => ({ logs: logs.toSpliced(logs.findIndex((item) => item.transactionHash === BORROW_TX) + offset, remove, log) }) });
  await passes(t, insert(1, 0, transferLog(manifest.tokens[lpPool.loanToken].address, BORROWER, lpPool.address, 1, BORROW_TX)));
  await fails(t, insert(1, 1, transferLog(feeToken.address, lpPool.address, OWNER, FEE, BORROW_TX)), "ANALYTICS_BORROW_FEE_TRANSFER_MISMATCH");
  await fails(t, at(COLLATERAL - 1n, FEE), "ANALYTICS_BORROW_INPUT_MISMATCH");
  await fails(t, at(COLLATERAL + FEE, FEE - 1n), "ANALYTICS_BORROW_FEE_TRANSFER_MISMATCH");
  const lost = await reconcile(t, { intercept: (_index, { method, params }) => (method === "eth_getTransactionReceipt" && params[0] === BORROW_TX ? new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { transactionHash: BORROW_TX, blockNumber: hex(HEAD - 1), status: "0x1", logs: [] } })) : undefined) });
  assert.match(lost.report.analytics.reason, /has no Borrow event with log index/);
});

test("a deposit of someone's own token cannot make a run fail", async (t) => {
  virtualTime(t);
  const empty = `0x${"e7".repeat(20)}`;
  const taxed = `0x${"e8".repeat(20)}`;
  // The Controller counts the amount of the call, whatever the token does with it.
  const deposit = (token, amount) => ctrl("TokenSnapshotPerformed", { tokenId: token, collectedRevenue: amount });
  const run = await passes(t, { chain: (chain) => ({
    // One token moves nothing, and the other keeps 1 of 100. The rest of a deposit
    // that is not in a snapshot yet stays in currentRevenue.
    logs: add(deposit(empty, 3), deposit(empty, 4), deposit(taxed, 100), received(99n, { token: taxed }))(chain),
    revenue: { ...chain.revenue, [empty]: 5n, [taxed]: 100n },
    balance: { [taxed]: 99n },
  }) });
  assert.deepEqual(run.report.analytics.fees.unlistedTokens, [{ tokenAddress: empty, snapshotCollectedRevenue: "7" }, { tokenAddress: taxed, snapshotCollectedRevenue: "100" }]);
  assert.deepEqual(Object.keys(run.report.analytics.fees.byToken), Object.keys(manifest.tokens));
  assert.deepEqual([wvcFees(run).directRevenue, wvcFees(run).unattributedRevenue], ["5", "0"]);
});
