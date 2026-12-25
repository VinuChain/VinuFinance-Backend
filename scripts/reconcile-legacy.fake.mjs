// A fake RPC and Explorer in memory, and a virtual clock, for the tests of
// reconcile-legacy.mjs.
import assert from "node:assert/strict";
import { test } from "node:test";
import timers from "node:timers/promises";
import {
  ADD_LIQUIDITY_TOPIC,
  ANALYTICS_CONTROLLER_INTERFACE,
  ANALYTICS_POOL_INTERFACE,
  LP_INTERFACE,
  NEW_SUB_POOL_INTERFACE,
  NEW_SUB_POOL_TOPIC,
  keccak256,
  loadManifest,
  main,
} from "./reconcile-legacy.mjs";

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
// - The Controller has one direct deposit, whose transfers need the trace fallback.
// - One transaction failed, one was mined after the pinned block, and one is still
//   pending. The Explorer marks the failed one as unfinished, as the real one does.
export const HEAD = 600_000;
const CODE = "0x6001";
export const OWNER = `0x${"a1".repeat(20)}`;
const BORROWER = `0x${"b2".repeat(20)}`;
export const HASH = `0x${"11".repeat(32)}`;
export const DEPOSIT_TX = `0x${"d1".repeat(32)}`;
export const BORROW_TX = `0x${"d2".repeat(32)}`;
export const LATER_TX = `0x${"d3".repeat(32)}`;
export const PENDING_TX = `0x${"d4".repeat(32)}`;
export const FAILED_TX = `0x${"d5".repeat(32)}`;
const DEPOSIT = 5n;
const SHARES = 1_000n;
const COLLATERAL = 700n;
export const FEE = 7n;
export const hex = (value) => `0x${BigInt(value).toString(16)}`;
const words = (...values) => `0x${values.map((value) => BigInt(value).toString(16).padStart(64, "0")).join("")}`;
const selectors = new Map();
export const selectorOf = (signature) => {
  if (!selectors.has(signature)) selectors.set(signature, keccak256(Buffer.from(signature)).slice(0, 10));
  return selectors.get(signature);
};
export const same = (left, right) => left.toLowerCase() === right.toLowerCase();

export const manifest = loadManifest();
for (const item of [...Object.values(manifest.contracts), ...Object.values(manifest.tokens), ...manifest.pools]) {
  item.runtimeBytes = 2;
  item.runtimeKeccak = keccak256(CODE);
}
export const controller = manifest.contracts.controller;
const wvc = manifest.tokens.wvc.address;
export const lpPool = manifest.pools[0];
const feeToken = manifest.tokens[lpPool.collateralToken];
const now = manifest.network.observedBlockTimestamp;
const poolLiquidity = (pool) => (pool === lpPool ? BigInt(pool.config.minLiquidity) + SHARES : 0n);

const log = (address, block, transactionHash, encoded) => ({ address, blockNumber: hex(block), transactionHash, blockHash: HASH, logIndex: "0x0", ...encoded });
function encodeEvent(iface, name, values) {
  const fragment = iface.getEvent(name);
  return iface.encodeEventLog(fragment, fragment.inputs.map((input) => values[input.name] ?? 1));
}

function eventLogs({ topics: [topic], fromBlock, toBlock }) {
  const logs = [];
  if (topic === NEW_SUB_POOL_TOPIC) {
    for (const pool of manifest.pools) {
      const values = { ...pool.config, loanCcyToken: manifest.tokens[pool.loanToken].address, collCcyToken: manifest.tokens[pool.collateralToken].address, poolController: controller.address };
      logs.push(log(pool.address, pool.creationBlock, pool.creationTxHash, encodeEvent(NEW_SUB_POOL_INTERFACE, "NewSubPool", values)));
    }
  } else if (topic === ADD_LIQUIDITY_TOPIC) {
    logs.push(log(lpPool.address, lpPool.creationBlock + 1, HASH, encodeEvent(LP_INTERFACE, "AddLiquidity", { lp: OWNER })));
  }
  return logs.filter((item) => BigInt(item.blockNumber) >= BigInt(fromBlock) && BigInt(item.blockNumber) <= BigInt(toBlock));
}

function revenue(token) {
  return same(token, wvc) ? DEPOSIT : same(token, feeToken.address) ? FEE : 0n;
}

function call({ to, data }) {
  const is = (signature) => data.startsWith(selectorOf(signature));
  const argument = `0x${data.slice(-40)}`;
  const token = Object.values(manifest.tokens).find((item) => same(item.address, to));
  if (token) {
    if (is("decimals()")) return words(token.decimals);
    const pool = manifest.pools.find((item) => same(item.address, argument));
    if (!pool) return words(revenue(to));
    if (manifest.tokens[pool.loanToken] === token) return words(poolLiquidity(pool));
    return words(pool === lpPool ? COLLATERAL : 0);
  }
  if (same(to, controller.address)) {
    for (const [key, value] of Object.entries(controller.constructor)) if (is(`${key}()`)) return words(value);
    if (is("poolWhitelisted(address)")) return words(1);
    if (is("currentRevenue(address)")) return words(revenue(argument));
    return words(0);
  }
  const pool = manifest.pools.find((item) => same(item.address, to));
  const { config } = pool;
  if (is("getPoolInfo()")) {
    return words(manifest.tokens[pool.loanToken].address, manifest.tokens[pool.collateralToken].address, config.maxLoanPerColl, config.minLoan, config.loanTenor, poolLiquidity(pool), pool === lpPool ? SHARES : 0, config.rewardCoefficient, pool === lpPool ? 2 : 1);
  }
  if (is("getRateParams()")) return words(config.liquidityBnd1, config.liquidityBnd2, config.r1, config.r2);
  if (is("minLiquidity()")) return words(config.minLiquidity);
  if (is("collTokenDecimals()")) return words(pool.declaredCollateralDecimals);
  if (is("poolController()")) return words(controller.address);
  if (is("loanIdxToLoanInfo(uint256)")) return words(110, COLLATERAL, 100, SHARES, now + 1_000, 0);
  if (is("loanIdxToBorrower(uint256)")) return words(BORROWER);
  if (is("getLpInfo(address)")) {
    const values = { fromLoanIdx: 1, sharesOverTime: [SHARES] };
    return LP_INTERFACE.encodeFunctionResult("getLpInfo", LP_INTERFACE.getFunction("getLpInfo").outputs.map((output) => values[output.name] ?? (output.baseType === "array" ? [] : 0)));
  }
  return words(0);
}

const EXIT_SELECTOR = selectorOf("removeLiquidity(address,uint128)");
const REWARD_SELECTOR = selectorOf("rewardSupply()");
export const borrowReceipt = (loanIdx = 1) => ({
  transactionHash: BORROW_TX, blockNumber: hex(HEAD - 1), status: "0x1", logs: [log(lpPool.address, HEAD - 1, BORROW_TX, encodeEvent(ANALYTICS_POOL_INTERFACE, "Borrow", { borrower: BORROWER, collateral: COLLATERAL, loanIdx }))],
});

const transferCall = (from, to, amount, token) => ({ type: "call", action: { from, to: token, input: `${selectorOf("transferFrom(address,address,uint256)")}${words(from, to, amount).slice(2)}` } });
export const BORROW_TRACE = [transferCall(BORROWER, lpPool.address, COLLATERAL + FEE, feeToken.address), transferCall(lpPool.address, controller.address, FEE, feeToken.address)];

function rpcResult(method, params) {
  switch (method) {
    case "eth_chainId": return hex(207);
    case "eth_blockNumber": return hex(HEAD);
    case "eth_getBlockByNumber": return { number: params[0], hash: HASH, timestamp: hex(now) };
    case "eth_getCode": return params[0] === OWNER ? "0x" : CODE;
    case "eth_getLogs": return eventLogs(params[0]);
    case "eth_call": return call(params[0]);
    case "eth_getTransactionReceipt":
      if (params[0] === PENDING_TX) return null;
      if (params[0] === BORROW_TX) return borrowReceipt();
      return { transactionHash: params[0], blockNumber: hex(params[0] === LATER_TX ? HEAD + 1 : HEAD - 1), status: params[0] === FAILED_TX ? "0x0" : "0x1", logs: [] };
    case "trace_transaction": return [transferCall(OWNER, controller.address, DEPOSIT, wvc)];
    default: throw new Error(`Unexpected RPC method ${method}`);
  }
}

export function explorerPage(url) {
  const tx = (hash, from, to, input, block = HEAD - 1, result = "success") => ({ hash, raw_input: input, block_number: block, from: { hash: from }, to: { hash: to }, result });
  const transfer = (index, from, to, value) => ({ transaction_hash: BORROW_TX, log_index: String(index), from: { hash: from }, to: { hash: to }, token: { address: feeToken.address }, total: { value: String(value), decimals: String(feeToken.decimals) } });
  const create = () => {
    const pool = manifest.pools.find((item) => url.includes(item.address));
    return { ...tx(pool.creationTxHash, OWNER, pool.address, "0x6001", pool.creationBlock), to: null };
  };
  let items;
  if (url.endsWith(`/blocks/${HEAD}`)) return json({ height: HEAD, hash: HASH });
  if (url.includes(`${DEPOSIT_TX}/token-transfers`)) return status(503);
  if (url.includes(`${BORROW_TX}/token-transfers`)) {
    items = [transfer(1, BORROWER, lpPool.address, COLLATERAL + FEE), transfer(2, lpPool.address, controller.address, FEE)];
  } else if (url.includes(controller.address)) {
    items = [tx(DEPOSIT_TX, OWNER, controller.address, ANALYTICS_CONTROLLER_INTERFACE.encodeFunctionData("depositRevenue", [wvc, DEPOSIT]))];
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

// intercept(index, request) may replace the answer to one RPC request.
export async function reconcile(t, { intercept = () => undefined, explorer = explorerPage, args = [] } = {}) {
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
    return intercept(requests.length - 1, request, init) ?? ok(rpcResult(request.method, request.params));
  };
  try {
    const code = await main(["--json", "--rpc-url", RPC_URL, ...args], { manifest, fetchImpl });
    return { code, requests, stderr, output, report: JSON.parse(output.join("")) };
  } catch (error) {
    return { error, requests, stderr, output };
  } finally {
    logged.mock.restore();
    warned.mock.restore();
  }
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
