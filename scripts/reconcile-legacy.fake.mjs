// A fake RPC and Explorer in memory, and a virtual clock, for the tests of
// reconcile-legacy.mjs.
import assert from "node:assert/strict";
import { test } from "node:test";
import timers from "node:timers/promises";
import ethers from "ethers";
import {
  ANALYTICS_CONTROLLER_INTERFACE,
  ANALYTICS_POOL_INTERFACE,
  LP_INTERFACE,
  NEW_SUB_POOL_INTERFACE,
  loadManifest,
  main,
} from "./reconcile-legacy.mjs";

const { id, keccak256 } = ethers.utils;

export const RPC_URL = "https://rpc.invalid";
export const EXPLORER_URL = "https://mainnet.vinuexplorer.org/api/v2";

export const json = (body) => new Response(JSON.stringify(body));
export const ok = (result) => json({ jsonrpc: "2.0", id: 1, result });
export const rpcError = (code, message) => json({ jsonrpc: "2.0", id: 1, error: { code, message } });
export const status = (code, headers = {}) => new Response("not JSON", { status: code, headers });
export const limited = (retryAfter) => status(429, retryAfter === undefined ? {} : { "retry-after": retryAfter });

// Like t.mock.method, which is slow here because it records a stack for each call.
export function replace(t, object, name, implementation) {
  const original = object[name];
  object[name] = implementation;
  t.after(() => { object[name] = original; });
}

// Replaces Date.now and the script's waits. When nothing else can run, the clock
// jumps to the end of the next wait. The step limit stops a retry loop that has
// lost its own limit.
export function virtualTime(t, { random = 0 } = {}) {
  const clock = { now: 1_800_000_000_000, waits: [] };
  const sleeping = new Set();
  let scheduled = false;
  const wake = () => {
    scheduled = false;
    if (!sleeping.size) return;
    clock.now = Math.max(clock.now, Math.min(...[...sleeping].map((sleeper) => sleeper.at)));
    for (const sleeper of [...sleeping]) if (sleeper.at <= clock.now) sleeper.finish();
    schedule();
  };
  // Several turns of the event loop, so that parallel requests settle first.
  const schedule = (turns = 5) => {
    if (turns === 5 && scheduled) return;
    scheduled = true;
    setImmediate(() => (turns > 1 ? schedule(turns - 1) : wake()));
  };
  replace(t, Date, "now", () => clock.now);
  replace(t, Math, "random", () => random);
  replace(t, timers, "setTimeout", (ms, value, { signal } = {}) => {
    clock.waits.push(ms);
    if (clock.waits.length > 5_000) throw new Error("The test clock saw too many waits");
    return new Promise((done, stop) => {
      const sleeper = { at: clock.now + ms, finish: () => { sleeping.delete(sleeper); done(value); } };
      sleeping.add(sleeper);
      signal?.addEventListener("abort", () => { sleeping.delete(sleeper); stop(signal.reason); }, { once: true });
      schedule();
    });
  });
  return clock;
}

// A complete legacy deployment: every read matches the manifest.
// - lpPool has one current LP and one open loan, taken with a borrow.
// - The Controller has one direct deposit, which emits no event of its own.
// - One transaction failed, one was mined after the pinned block, and one is still
//   pending. The Explorer marks the failed one as unfinished, as the real one does.
export const HEAD = 600_000;
const CODE = "0x6001";
export const OWNER = `0x${"a1".repeat(20)}`;
export const BORROWER = `0x${"b2".repeat(20)}`;
export const HASH = `0x${"11".repeat(32)}`;
export const DEPOSIT_TX = `0x${"d1".repeat(32)}`;
export const BORROW_TX = `0x${"d2".repeat(32)}`;
export const LATER_TX = `0x${"d3".repeat(32)}`;
export const PENDING_TX = `0x${"d4".repeat(32)}`;
export const FAILED_TX = `0x${"d5".repeat(32)}`;
export const DEPOSIT = 5n;
export const SHARES = 1_000n;
export const COLLATERAL = 700n;
export const FEE = 7n;
export const hex = (value) => `0x${BigInt(value).toString(16)}`;
export const words = (...values) => `0x${values.map((value) => BigInt(value).toString(16).padStart(64, "0")).join("")}`;
const selectors = new Map();
export const selectorOf = (signature) => {
  if (!selectors.has(signature)) selectors.set(signature, id(signature).slice(0, 10));
  return selectors.get(signature);
};
export const same = (left, right) => left.toLowerCase() === right.toLowerCase();

export const manifest = loadManifest();
for (const item of [...Object.values(manifest.contracts), ...Object.values(manifest.tokens), ...manifest.pools]) {
  item.runtimeBytes = 2;
  item.runtimeKeccak = keccak256(CODE);
}
export const controller = manifest.contracts.controller;
export const wvc = manifest.tokens.wvc.address;
export const lpPool = manifest.pools[0];
export const feeToken = manifest.tokens[lpPool.collateralToken];
const now = manifest.network.observedBlockTimestamp;
export const poolLiquidity = (pool) => (pool === lpPool ? BigInt(pool.config.minLiquidity) + SHARES : 0n);

const log = (address, block, transactionHash, encoded) => ({ address, blockNumber: hex(block), transactionHash, blockHash: HASH, ...encoded });
export function eventLog(address, iface, name, values, transactionHash, block = HEAD - 1) {
  const fragment = iface.getEvent(name);
  return log(address, block, transactionHash, iface.encodeEventLog(fragment, fragment.inputs.map((input) => values[input.name] ?? 1)));
}
// The event of a new pool. Any contract can emit it, and name its own controller.
export const newSubPoolLog = (pool, poolController = controller.address) => eventLog(pool.address, NEW_SUB_POOL_INTERFACE, "NewSubPool", { ...pool.config, loanCcyToken: manifest.tokens[pool.loanToken].address, collCcyToken: manifest.tokens[pool.collateralToken].address, poolController }, pool.creationTxHash, pool.creationBlock);
const TRANSFERS = new ethers.utils.Interface(["event Transfer(address indexed from,address indexed to,uint256 value)"]);
export const transferLog = (token, from, to, value, transactionHash, block) => eventLog(token, TRANSFERS, "Transfer", { from, to, value }, transactionHash, block);
// What borrow() emits, in its order.
export const borrowLogs = (transactionHash, { loanIdx = 1, fee = FEE, sender = BORROWER } = {}) => [
  transferLog(feeToken.address, sender, lpPool.address, COLLATERAL + fee, transactionHash),
  transferLog(feeToken.address, lpPool.address, controller.address, fee, transactionHash),
  transferLog(manifest.tokens[lpPool.loanToken].address, lpPool.address, sender, 100, transactionHash),
  eventLog(lpPool.address, ANALYTICS_POOL_INTERFACE, "Borrow", { borrower: BORROWER, collateral: COLLATERAL, loanIdx }, transactionHash),
];

// The logs and the accounts that one run sees. Tests replace single fields.
const DEFAULT_CHAIN = {
  logs: [
    ...manifest.pools.map((pool) => newSubPoolLog(pool)),
    eventLog(lpPool.address, LP_INTERFACE, "AddLiquidity", { lp: OWNER }, HASH, lpPool.creationBlock + 1),
    ...borrowLogs(BORROW_TX),
    transferLog(wvc, OWNER, controller.address, DEPOSIT, DEPOSIT_TX),
  ],
  revenue: { [wvc]: DEPOSIT, [feeToken.address]: FEE },
  // The Controller's balances, where they differ from the revenue.
  balance: {},
  rewardSupply: 0n,
  // Rewards that were given out and not collected, per account.
  rewardBalance: {},
  // The logs that eth_getLogs leaves out, although they are part of the state.
  missing: () => false,
  loans: 1,
  repaid: false,
  expiry: now + 1_000,
  // Collateral of defaulted loans that LPs have already taken out of lpPool.
  claimedCollateral: 0n,
  // Loan tokens in lpPool besides its liquidity.
  extraLoanTokens: 0n,
};

function matchingLogs(logs, { address, topics, fromBlock, toBlock }) {
  const list = (wanted) => (Array.isArray(wanted) ? wanted : [wanted]).map((item) => item.toLowerCase());
  return logs.filter((item) => list(address).includes(item.address.toLowerCase())
    && topics.every((wanted, index) => wanted === null || list(wanted).includes(item.topics[index]?.toLowerCase()))
    && BigInt(item.blockNumber) >= BigInt(fromBlock) && BigInt(item.blockNumber) <= BigInt(toBlock));
}

// What the Controller counts for its own events.
function countedEvents(chain) {
  const counted = { votes: 0n, snapshots: {} };
  for (const item of chain.logs.filter(({ address }) => same(address, controller.address))) {
    const { name, args } = ANALYTICS_CONTROLLER_INTERFACE.parseLog(item);
    if (name === "DepositedVoteToken") counted.votes += args.amount.toBigInt();
    if (name === "WithdrawnVoteToken") counted.votes -= args.amount.toBigInt();
    if (name === "TokenSnapshotPerformed") counted.snapshots[args.tokenId] = (counted.snapshots[args.tokenId] ?? 0) + 1;
  }
  return counted;
}

function call(chain, { to, data }) {
  const is = (signature) => data.startsWith(selectorOf(signature));
  const argument = `0x${data.slice(-40)}`;
  const token = Object.values(manifest.tokens).find((item) => same(item.address, to));
  if (token) {
    if (is("decimals()")) return words(token.decimals);
    const pool = manifest.pools.find((item) => same(item.address, argument));
    if (!pool) return words(chain.balance[token.address] ?? chain.revenue[token.address] ?? 0n);
    if (manifest.tokens[pool.loanToken] === token) return words(poolLiquidity(pool) + (pool === lpPool ? chain.extraLoanTokens : 0n));
    return words(pool === lpPool && !chain.repaid ? COLLATERAL * BigInt(chain.loans) - chain.claimedCollateral : 0);
  }
  if (same(to, controller.address)) {
    for (const [key, value] of Object.entries(controller.constructor)) if (is(`${key}()`)) return words(value);
    if (is("poolWhitelisted(address)")) return words(1);
    if (is("currentRevenue(address)")) return words(Object.entries(chain.revenue).find(([address]) => same(address, argument))?.[1] ?? 0n);
    if (is("rewardSupply()")) return words(chain.rewardSupply);
    if (is("rewardBalance(address)")) return words(chain.rewardBalance[argument] ?? 0n);
    if (is("voteTokenTotalSupply()")) return words(countedEvents(chain).votes);
    if (is("numTokenSnapshots(address)")) return words(countedEvents(chain).snapshots[ethers.utils.getAddress(argument)] ?? 0);
    return words(0);
  }
  const pool = manifest.pools.find((item) => same(item.address, to));
  const { config } = pool;
  if (is("getPoolInfo()")) {
    return words(manifest.tokens[pool.loanToken].address, manifest.tokens[pool.collateralToken].address, config.maxLoanPerColl, config.minLoan, config.loanTenor, poolLiquidity(pool), pool === lpPool ? SHARES : 0, config.rewardCoefficient, pool === lpPool ? chain.loans + 1 : 1);
  }
  if (is("getRateParams()")) return words(config.liquidityBnd1, config.liquidityBnd2, config.r1, config.r2);
  if (is("minLiquidity()")) return words(config.minLiquidity);
  if (is("collTokenDecimals()")) return words(pool.declaredCollateralDecimals);
  if (is("poolController()")) return words(controller.address);
  if (is("loanIdxToLoanInfo(uint256)")) return words(110, COLLATERAL, 100, SHARES, chain.expiry, chain.repaid ? 1 : 0);
  if (is("loanIdxToBorrower(uint256)")) return words(BORROWER);
  if (is("getLpInfo(address)")) {
    const values = { fromLoanIdx: 1, sharesOverTime: [SHARES] };
    return LP_INTERFACE.encodeFunctionResult("getLpInfo", LP_INTERFACE.getFunction("getLpInfo").outputs.map((output) => values[output.name] ?? (output.baseType === "array" ? [] : 0)));
  }
  return words(0);
}

const EXIT_SELECTOR = selectorOf("removeLiquidity(address,uint128)");
const REWARD_SELECTOR = selectorOf("rewardSupply()");
function rpcResult(chain, method, params) {
  switch (method) {
    case "eth_chainId": return hex(207);
    case "eth_blockNumber": return hex(HEAD);
    case "eth_getBlockByNumber": return { number: params[0], hash: HASH, timestamp: hex(now) };
    case "eth_getCode": return params[0] === OWNER ? "0x" : CODE;
    case "eth_getLogs": return matchingLogs(chain.logs, params[0]).filter((item) => !chain.missing(item));
    case "eth_call": return call(chain, params[0]);
    case "eth_getTransactionReceipt":
      if (params[0] === PENDING_TX) return null;
      return { transactionHash: params[0], blockNumber: hex(params[0] === LATER_TX ? HEAD + 1 : HEAD - 1), status: params[0] === FAILED_TX ? "0x0" : "0x1", logs: chain.logs.filter((item) => item.transactionHash === params[0]) };
    default: throw new Error(`Unexpected RPC method ${method}`);
  }
}

export function explorerPage(url) {
  const tx = (hash, from, to, input, block = HEAD - 1, result = "success") => ({ hash, raw_input: input, block_number: block, from: { hash: from }, to: { hash: to }, result });
  const create = () => {
    const pool = manifest.pools.find((item) => url.includes(item.address));
    return { ...tx(pool.creationTxHash, OWNER, pool.address, "0x6001", pool.creationBlock), to: null };
  };
  let items;
  if (url.endsWith(`/blocks/${HEAD}`)) return json({ height: HEAD, hash: HASH });
  if (url.includes(controller.address)) {
    items = [tx(DEPOSIT_TX, OWNER, controller.address, `${selectorOf("depositRevenue(address,uint256)")}${words(wvc, DEPOSIT).slice(2)}`)];
  } else if (url.includes(lpPool.address)) {
    items = [
      tx(PENDING_TX, OWNER, lpPool.address, "0x", null, "pending"),
      tx(LATER_TX, OWNER, lpPool.address, "0x", HEAD + 1),
      tx(FAILED_TX, OWNER, lpPool.address, "0x", HEAD - 3, "awaiting_internal_transactions"),
      tx(BORROW_TX, BORROWER, lpPool.address, ANALYTICS_POOL_INTERFACE.encodeFunctionData("borrow", [BORROWER, COLLATERAL + FEE, 0, 0, 0, 0])),
      create(),
    ];
  } else {
    items = [create()];
  }
  return json({ items, next_page_params: null });
}

// An Explorer that changes the address lists: edit(items, url) returns the new list.
export const editedExplorer = (edit) => async (url) => {
  const response = explorerPage(url);
  if (!/\/addresses\/\w+\/transactions$/.test(url)) return response;
  const page = await response.json();
  return json({ ...page, items: edit(page.items, url) });
};

// chain(defaults) returns the fields of the chain to replace. intercept(index,
// request, init, answer) may replace the answer to one RPC request; answer()
// returns the result it would get.
export async function reconcile(t, { chain: change = () => ({}), intercept = () => undefined, explorer = explorerPage, args = [] } = {}) {
  const chain = { ...DEFAULT_CHAIN, ...change(DEFAULT_CHAIN) };
  chain.logs = chain.logs.map((item, index) => ({ logIndex: hex(index), ...item }));
  const requests = [];
  const output = [];
  const stderr = [];
  const logged = t.mock.method(console, "log", (text) => output.push(text));
  const warned = t.mock.method(console, "error", (text) => stderr.push(text));
  const fetchImpl = async (url, init) => {
    if (!url.startsWith(RPC_URL)) return explorer(url);
    const request = JSON.parse(init.body);
    requests.push(request);
    if (requests.length > 2_000) throw new Error("The fake RPC saw too many requests");
    const answer = () => rpcResult(chain, request.method, request.params);
    return intercept(requests.length - 1, request, init, answer) ?? ok(answer());
  };
  try {
    const code = await main(["--json", "--rpc-url", RPC_URL, ...args], { manifest, fetchImpl });
    return { code, requests, holdsLogs: ({ params }) => matchingLogs(chain.logs, params[0]).length > 0, stderr, output, report: JSON.parse(output.join("")) };
  } catch (error) {
    return { error, requests, stderr, output };
  } finally {
    logged.mock.restore();
    warned.mock.restore();
  }
}

// A report must describe one block, so every read of state names it.
export function assertReadsAtHead(requests) {
  const reads = requests.filter(({ method }) => ["eth_call", "eth_getCode"].includes(method));
  assert.ok(reads.length > 100);
  for (const { method, params } of reads) assert.equal(params[1], hex(HEAD), `${method} ${JSON.stringify(params[0])}`);
}

export const errorCodes = (run) => run.report.findings.filter((item) => item.severity === "error").map((item) => item.code);
export const isExit = ({ params }) => params[0]?.data?.startsWith(EXIT_SELECTOR) ?? false;
export const isReward = ({ params }) => params[0]?.data === REWARD_SELECTOR;

// Each failure starts at every read in turn. The run must end with the reason and
// no report. reported lists the exceptions: reads where a report is right, with
// [number of such reads, (request) => [analytics, exit code, error findings]].
export function testEveryRead(failures, reported = {}) {
  for (const [name, [respond, reason, lasting = false]] of Object.entries(failures)) {
    test(`at every read: ${name}`, async (t) => {
      virtualTime(t);
      const { requests } = await reconcile(t);
      const [reportedReads, expectation] = reported[name] ?? [0, () => false];
      let reports = 0;
      for (const [start, request] of requests.entries()) {
        const where = `${name} at request ${start}, ${request.method}`;
        const run = await reconcile(t, { intercept: (index) => (index === start || (lasting && index > start) ? respond() : undefined) });
        const expected = expectation(request);
        if (expected) {
          assert.ifError(run.error);
          assert.deepEqual([run.report.summary.analyticsAvailability, run.code, errorCodes(run)], expected, where);
          reports += 1;
        } else {
          assert.match(run.error?.message ?? `exit ${run.code}`, reason, where);
          assert.deepEqual(run.output, [], where);
        }
      }
      assert.equal(reports, reportedReads);
    });
  }
}
