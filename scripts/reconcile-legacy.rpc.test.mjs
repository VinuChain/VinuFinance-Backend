// How the reconciler handles rate limits, retries and failed reads. Time is
// virtual, so the tests use the production limits.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { dirname, resolve } from "node:path";
import { test } from "node:test";
import timers from "node:timers/promises";
import { fileURLToPath } from "node:url";
import ethers from "ethers";
import {
  BORROW_TX,
  EXPLORER_URL,
  FAILED_TX,
  FEE,
  HASH,
  HEAD,
  LATER_TX,
  OWNER,
  PENDING_TX,
  RPC_URL,
  assertReadsAtHead,
  controller,
  editedExplorer,
  errorCodes,
  explorerPage,
  hex,
  isExit,
  isReward,
  json,
  limited,
  lpPool,
  manifest,
  ok,
  reconcile,
  replace,
  rpcError,
  same,
  selectorOf,
  status,
  transferLog,
  virtualTime,
  wvc,
} from "./reconcile-legacy.fake.mjs";
import {
  ExplorerClient,
  RpcClient,
  createAnalyticsBudget,
  oneLine,
  retryAfterMs,
  simulateLpExit,
} from "./reconcile-legacy.mjs";

const SCRIPT = resolve(dirname(fileURLToPath(import.meta.url)), "reconcile-legacy.mjs");
// Answers with each response in turn, then repeats the last one.
function client(clock, responses, options = {}) {
  const calls = [];
  const fetchImpl = async (_url, init) => {
    calls.push({ at: clock.now, body: init.body });
    if (calls.length > 1_000) throw new Error("The fake RPC saw too many requests");
    return responses[Math.min(calls.length, responses.length) - 1](init);
  };
  return { rpc: new RpcClient(RPC_URL, { ...options, fetchImpl }), calls };
}

// Never answers. The timeout signal alone does not keep the process alive, so a
// timer does, and it ends the test if the script sets no timeout.
const hang = ({ signal }) => new Promise((_done, stop) => {
  const alive = setTimeout(() => stop(new Error("The request was not stopped")), 5_000);
  signal?.addEventListener("abort", () => { clearTimeout(alive); stop(signal.reason); });
});

async function until(condition) {
  for (let turn = 0; turn < 1_000; turn += 1) {
    if (condition()) return;
    await new Promise(setImmediate);
  }
  assert.fail("The condition never became true");
}

test("production limits: 8 attempts, after 1, 2, 4, 8, 16, 32 and 60 seconds", async (t) => {
  const clock = virtualTime(t);
  const { rpc, calls } = client(clock, [() => limited()]);
  await assert.rejects(rpc.request("eth_chainId", []), /^Error: RPC HTTP 429: still rate limited after 8 attempts of eth_chainId$/);
  assert.equal(calls.length, 8);
  assert.deepEqual(clock.waits, [1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 60_000]);
  assert.equal(new Set(calls.map((call) => call.body)).size, 1, "a retry repeats the same request");
  assert.equal(rpc.summary(), "RPC requests 8, HTTP 429 answers 8, JSON-RPC rate limits 0, retries 7, total wait 123.0s");
});

test("production limits: up to 25% jitter", async (t) => {
  const clock = virtualTime(t, { random: 0.5 });
  const { rpc } = client(clock, [() => limited()]);
  await assert.rejects(rpc.request("eth_chainId", []));
  assert.deepEqual(clock.waits, [1_125, 2_250, 4_500, 9_000, 18_000, 36_000, 67_500]);
});

test("production limits: 15 minutes for all RPC reads, waits included", async (t) => {
  const clock = virtualTime(t);
  const { rpc, calls } = client(clock, [() => limited("300")]);
  await assert.rejects(rpc.request("eth_chainId", []), /RPC HTTP 429: the next retry of eth_chainId would exceed the total limit of 900000ms/);
  assert.equal(calls.length, 3, "sent at 0, 5 and 10 minutes");

  const late = client(clock, [() => ok("0x1")]);
  clock.now += 900_000;
  await assert.rejects(late.rpc.request("eth_chainId", []), /RPC reads exceeded the total limit of 900000ms/);
  assert.equal(late.calls.length, 0);
});

test("production limits: 20 seconds for a request, or the time that is left", async (t) => {
  const clock = virtualTime(t);
  const timeouts = [];
  t.mock.method(AbortSignal, "timeout", (ms) => { timeouts.push(ms); return new AbortController().signal; });
  const { rpc } = client(clock, [() => ok("0x1")]);
  await rpc.request("eth_chainId", []);
  clock.now += 895_000;
  await rpc.request("eth_chainId", []);
  assert.deepEqual(timeouts, [20_000, 5_000]);
});

test("retries HTTP 429 and JSON-RPC rate limits until a read succeeds", async (t) => {
  const clock = virtualTime(t);
  const { rpc, calls } = client(clock, [() => limited(), () => rpcError(-32005, "limit"), () => rpcError(429, "slow down"), () => rpcError(-32000, "Too Many Requests"), () => ok("0xcf")]);
  assert.equal(await rpc.request("eth_chainId", []), "0xcf");
  assert.equal(calls.length, 5);
  assert.equal(rpc.summary(), "RPC requests 5, HTTP 429 answers 1, JSON-RPC rate limits 3, retries 4, total wait 15.0s");
  rpc.assertReadable();
});

test("a 429 is retried even if its body cannot be discarded", async (t) => {
  const clock = virtualTime(t);
  const broken = () => ({ ok: false, status: 429, headers: new Headers(), body: { cancel: () => Promise.reject(new Error("broken body")) } });
  const { rpc } = client(clock, [broken, () => ok("0x1")]);
  assert.equal(await rpc.request("eth_chainId", []), "0x1");
});

test("reads Retry-After as seconds or as an HTTP date, and nothing else", () => {
  const now = Date.parse("2026-12-25T00:00:00Z");
  assert.equal(retryAfterMs("7", now), 7_000);
  assert.equal(retryAfterMs("Fri, 25 Dec 2026 00:00:30 GMT", now), 30_000);
  assert.equal(retryAfterMs("Thu, 24 Dec 2026 00:00:00 GMT", now), 0);
  for (const value of [null, "", "soon", "soon 2099", "2099-01-01", "-5", "1.5"]) assert.equal(retryAfterMs(value, now), 0, String(value));
});

test("no request, including parallel ones, is sent before Retry-After ends", async (t) => {
  const clock = virtualTime(t);
  const start = clock.now;
  const { rpc, calls } = client(clock, [() => limited("30"), () => ok("0x1")]);
  const first = rpc.request("eth_chainId", []);
  await until(() => rpc.resumeAt > 0);
  await Promise.all([first, rpc.request("eth_blockNumber", []), rpc.request("eth_blockNumber", [])]);
  assert.deepEqual(calls.map((call) => call.at - start), [0, 30_000, 30_000, 30_000]);
  assert.equal(rpc.waitedMs, 30_000, "a shared pause is counted once");
});

test("after a failed read, every later read fails without a request", async (t) => {
  const { rpc, calls } = client(virtualTime(t), [() => status(500)]);
  await assert.rejects(rpc.request("eth_chainId", []), /RPC HTTP 500/);
  await assert.rejects(rpc.request("eth_blockNumber", []), /RPC HTTP 500/);
  assert.throws(() => rpc.assertReadable(), /RPC HTTP 500/);
  assert.equal(calls.length, 1);
});

test("a failed read ends the waits of parallel requests", async (t) => {
  const clock = virtualTime(t);
  const start = clock.now;
  let failSecond;
  const { rpc, calls } = client(clock, [() => limited("600"), () => new Promise((done) => { failSecond = () => done(status(500)); })]);
  // Waits end only through the failure. If that breaks, they end after a second.
  replace(t, timers, "setTimeout", (ms, _value, { signal }) => new Promise((done, stop) => {
    const late = setTimeout(() => { clock.now += ms; done(); }, 1_000);
    signal.addEventListener("abort", () => { clearTimeout(late); stop(signal.reason); });
  }));
  const both = [rpc.request("eth_chainId", []), rpc.request("eth_blockNumber", [])].map((request) => assert.rejects(request, /RPC HTTP 500/));
  await until(() => rpc.resumeAt > 0);
  failSecond();
  await Promise.all(both);
  assert.equal(clock.now, start);
  assert.equal(calls.length, 2);
  assert.equal(rpc.waitedMs, 0, "only the time really waited is counted");
});

test("a request that never ends is stopped by its timeout", async () => {
  const rpc = new RpcClient(RPC_URL, { timeoutMs: 20, fetchImpl: (_url, init) => hang(init) });
  await assert.rejects(rpc.request("eth_chainId", []), /RPC eth_chainId could not be read: .*timeout/);
});

test("only listed read methods can be called", async (t) => {
  const clock = virtualTime(t);
  for (const method of ["eth_sendRawTransaction", "trace_transaction"]) {
    // A client of its own, because after one failure every request is refused.
    const { rpc, calls } = client(clock, [() => ok("0x1")]);
    await assert.rejects(rpc.request(method, ["0x"]), new RegExp(`${method} is not on the list of reads`));
    assert.equal(calls.length, 0);
  }
});

test("the Explorer is retried after 1, 2 and 4 seconds for HTTP 429, 5xx and timeouts", async (t) => {
  const clock = virtualTime(t);
  const address = controller.address;
  const page = { items: [], next_page_params: null };
  const run = async (responses, options = {}) => {
    clock.waits.length = 0;
    let calls = 0;
    const stats = { requests: 0, retries: 0, waitedMs: 0 };
    const fetchImpl = async (_url, init) => responses[Math.min(calls += 1, responses.length) - 1](init);
    const result = await new ExplorerClient(EXPLORER_URL, { ...options, fetchImpl, stats }).addressTransactions(address).catch((error) => error.message);
    return { result, calls, waits: [...clock.waits], stats };
  };
  assert.deepEqual(await run([() => limited(), () => status(503), () => status(500), () => json(page)]), { result: page, calls: 4, waits: [1_000, 2_000, 4_000], stats: { requests: 4, retries: 3, waitedMs: 7_000 } });
  const failed = await run([() => limited()]);
  assert.equal(failed.result, "Explorer HTTP 429, after 4 attempts");
  assert.equal(failed.calls, 4);
  assert.deepEqual((await run([() => limited("20"), () => json(page)])).waits, [20_000]);
  assert.deepEqual(await run([() => limited("31")]), { result: "Explorer HTTP 429, and the requested wait is over 30000ms", calls: 1, waits: [], stats: { requests: 1, retries: 0, waitedMs: 0 } });
  for (const [respond, message] of [[() => status(404), "Explorer HTTP 404"], [() => status(200), "Explorer response is not valid JSON"], [() => { throw new TypeError("fetch failed"); }, "fetch failed"]]) {
    const run404 = await run([respond]);
    assert.equal(run404.result, message);
    assert.equal(run404.calls, 1);
  }
  assert.equal((await run([hang, () => json(page)], { timeoutMs: 20 })).calls, 2);

  // No wait starts if it would pass the analytics time budget.
  clock.waits.length = 0;
  const budget = createAnalyticsBudget();
  clock.now += 119_500;
  const explorer = new ExplorerClient(EXPLORER_URL, { fetchImpl: async () => status(503) });
  await assert.rejects(explorer.block(HEAD, budget), /budget exceeded 120000ms/);
  await assert.rejects(explorer.addressTransactions(address, undefined, budget), /budget exceeded 120000ms/);
  assert.deepEqual(clock.waits, []);
});

test("remote text is printed on one line and cannot be a workflow command", () => {
  assert.equal(oneLine("bad\n::stop-commands::t\r\n##[add-mask]x\u2028y"), "bad : :stop-commands: :t ## [add-mask]x y");
  assert.equal(oneLine("x".repeat(9_999)).length, 500);
});

test("a complete run passes and only reads", async (t) => {
  virtualTime(t);
  const { code, error, report, requests, stderr } = await reconcile(t);
  assert.ifError(error);
  assert.equal(code, 2, JSON.stringify(report.findings));
  assert.equal(report.summary.errors, 0);
  assertReadsAtHead(requests);
  assert.equal(report.summary.analyticsAvailability, "AVAILABLE");
  assert.equal(report.lpPositions.pools[0].positions[0].fullExit.status, "SUCCESS");
  assert.equal(report.pools[0].loans.scanned, 1);
  assert.deepEqual(report.analytics.loans.borrowRecords.map((item) => [item.transactionHash, item.fee]), [[BORROW_TX, String(FEE)]]);
  assert.equal(report.analytics.inventory.totalTransactions, 13, "the later and the pending transaction are left out");
  assert.deepEqual([...new Set(requests.map((request) => request.method))].sort(), ["eth_blockNumber", "eth_call", "eth_chainId", "eth_getBlockByNumber", "eth_getCode", "eth_getLogs", "eth_getTransactionReceipt"]);
  assert.deepEqual(stderr, [`reconcile-legacy: RPC requests ${requests.length}, HTTP 429 answers 0, JSON-RPC rate limits 0, retries 0, total wait 0.0s; Explorer requests 12, retries 0, total wait 0.0s`]);
});

test("only a run without errors, warnings and known risks is healthy", async (t) => {
  virtualTime(t);
  for (const pool of manifest.pools) replace(t, pool, "declaredCollateralDecimals", manifest.tokens[pool.collateralToken].decimals);
  const degraded = await reconcile(t);
  assert.deepEqual([degraded.code, degraded.report.summary.status, degraded.report.findings], [2, "DEGRADED", []]);
  replace(t, manifest, "knownRisks", []);
  const healthy = await reconcile(t);
  assert.deepEqual([healthy.code, healthy.report.summary.status, healthy.report.findings], [0, "HEALTHY", []]);
});

test("changed or missing code is an error for a contract, a token and a pool", async (t) => {
  virtualTime(t);
  for (const [scope, { address }] of [["contracts.controller", controller], ["token.WVC", manifest.tokens.wvc], [lpPool.id, lpPool]]) {
    const errorsWith = async (code) => {
      const run = await reconcile(t, { intercept: (_index, { method, params }) => (method === "eth_getCode" && same(params[0], address) ? ok(code) : undefined) });
      assert.equal(run.code, 1);
      return run.report.findings.filter(({ severity }) => severity === "error");
    };
    const mismatch = (field, expected, actual) => ({ severity: "error", code: "RECONCILIATION_MISMATCH", scope: `${scope}.${field}`, expected, actual });
    const hash = (code) => mismatch("runtimeKeccak", lpPool.runtimeKeccak, ethers.utils.keccak256(code));
    assert.deepEqual(await errorsWith("0x6002"), [hash("0x6002")]);
    assert.deepEqual(await errorsWith("0x600160"), [mismatch("runtimeBytes", 2, 3), hash("0x600160")]);
    assert.deepEqual(await errorsWith("0x"), [{ severity: "error", code: "MISSING_CODE", scope: `${scope}.bytecode`, expected: "deployed bytecode", actual: "0x" }, mismatch("runtimeBytes", 2, 0), hash("0x")]);
  }
});

test("the collateral of a defaulted loan may stay or be claimed, but not grow", async (t) => {
  virtualTime(t);
  const time = manifest.network.observedBlockTimestamp;
  // Returns [active, defaulted, still in the pool, claimed] collateral.
  const settle = async (chain, code, errors) => {
    const run = await reconcile(t, { chain: () => chain });
    assert.equal(run.code, code);
    assert.deepEqual(run.report.findings.filter(({ severity }) => severity === "error"), errors);
    const { settlement, loans } = run.report.pools[0];
    assert.equal(loans.defaultedCollateral, settlement.expiredCollateral);
    assert.equal(loans.expiredUnrepaid, settlement.expiredCollateral === "0" ? 0 : 1);
    return [settlement.activeCollateral, settlement.expiredCollateral, settlement.remainingDefaultCollateral, settlement.claimedDefaultCollateral].map(Number);
  };
  assert.deepEqual(await settle({ expiry: time }, 2, []), [700, 0, 0, 0], "a loan can still be repaid in its last second");
  assert.deepEqual(await settle({ expiry: time - 1 }, 2, []), [0, 700, 700, 0]);
  assert.deepEqual(await settle({ expiry: time - 1, claimedCollateral: 300n }, 2, []), [0, 700, 400, 300]);
  assert.deepEqual(await settle({ expiry: time - 1, claimedCollateral: -1n }, 1, [
    { severity: "error", code: "COLLATERAL_BALANCE_EXCEEDS_LOAN_STATE", scope: `${lpPool.id}.collateralBalance`, expected: "<= 700", actual: "701" },
  ]), [0, 700, 701, -1]);
});

test("rate limits that end do not change the report, and the counts show them", async (t) => {
  virtualTime(t);
  const plain = await reconcile(t);
  const some = await reconcile(t, { intercept: (index) => ([0, 2, 4].includes(index) ? limited() : undefined) });
  assert.match(some.stderr.join("\n"), new RegExp(`^reconcile-legacy: RPC requests ${plain.requests.length + 3}, HTTP 429 answers 3, JSON-RPC rate limits 0, retries 3, total wait 3\\.0s;`));
  const seen = new Set();
  const all = await reconcile(t, { intercept: (_index, { id }) => (seen.has(id) ? undefined : (seen.add(id), id % 2 ? limited("1") : rpcError(-32005, "rate limit exceeded"))) });
  assert.equal(all.requests.length, plain.requests.length * 2);
  for (const run of [plain, some, all]) {
    assert.ifError(run.error);
    assert.equal(run.code, 2);
    run.report.analytics.source.retrievedAt = "";
  }
  assert.deepEqual(some.report, plain.report);
  assert.deepEqual(all.report, plain.report);
});

test("RPC waits do not use up the 120-second analytics budget, and Explorer waits do", async (t) => {
  virtualTime(t);
  let limits = 0;
  // An early read of the analytics part, so that more budget checks follow.
  const rpcWaits = await reconcile(t, { intercept: (_index, { params }) => (params[0] === LATER_TX && !limits++ ? limited("200") : undefined) });
  assert.equal(rpcWaits.code, 2);
  assert.match(rpcWaits.stderr[0], /total wait 200\.0s; Explorer/);

  const seen = new Set();
  const explorerWaits = await reconcile(t, { explorer: (url) => (seen.has(url) ? explorerPage(url) : (seen.add(url), limited("30"))) });
  assert.equal(explorerWaits.code, 1);
  assert.match(explorerWaits.report.analytics.inventory.reason, /budget exceeded 120000ms/);
  assert.match(explorerWaits.stderr[1], /total wait 90\.0s$/, "a wait that would pass the limit is not started");
});

test("the reward supply is derived only for a missing trie node", async (t) => {
  virtualTime(t);
  const at = (respond) => reconcile(t, { intercept: (_index, request) => (isReward(request) ? respond() : undefined) });
  const derived = await at(() => rpcError(-32000, `missing trie node ${"ab".repeat(32)} (path )`));
  assert.match(derived.report.analytics.rewards.rewardSupplySource, /^derived:/);
  const empty = await at(() => ok("0x"));
  assert.equal(empty.code, 1);
  assert.deepEqual(errorCodes(empty), ["ANALYTICS_UNAVAILABLE"]);
  // The derived zero needs a proof: nothing was received that could be a reward supply.
  const chain = ({ logs }) => ({ logs: [...logs, transferLog(wvc, OWNER, controller.address, 9n, HASH)], balance: { [wvc]: 14n } });
  const unknown = await reconcile(t, { chain, intercept: (_index, request) => (isReward(request) ? rpcError(-32000, "missing trie node") : undefined) });
  assert.equal(unknown.code, 1);
  assert.match(unknown.report.analytics.reason, /^rewardSupply\(\) is unavailable, and the Controller received vote tokens/);
});

test("every EVM failure of go-vinu is a reverted exit", async (t) => {
  virtualTime(t);
  for (const message of ["execution reverted", "out of gas", "invalid jump destination", "invalid opcode: INVALID", "stack underflow (0 <=> 2)", "stack limit reached 1024 (1023)", "write protection"]) {
    const run = await reconcile(t, { intercept: (_index, request) => (isExit(request) ? rpcError(-32000, message) : undefined) });
    assert.equal(run.report?.lpPositions.pools[0].positions[0].fullExit.status, "REVERTED", message);
    assert.match(run.stderr[0], /^reconcile-legacy: error FULL_EXIT_SIMULATION_FAILED wvc-usdt-legacy-1\.0x(a1)+: expected successful owner full exit, got RPC -32000: /);
  }
  const multiline = await reconcile(t, { intercept: (_index, request) => (isExit(request) ? rpcError(3, "execution reverted: two\nlines") : undefined) });
  assert.deepEqual(errorCodes(multiline), ["FULL_EXIT_SIMULATION_FAILED"]);
  for (const message of ["Too Many Requests", "rate limit exceeded", "Internal error"]) {
    const run = await reconcile(t, { intercept: (_index, request) => (isExit(request) ? rpcError(3, message) : undefined) });
    assert.ok(run.error?.message.startsWith(`RPC 3: ${message}`), message);
  }
  for (const message of ["err: intrinsic gas too low (supplied gas 1)", "header not found", "server is shutting down", "out of gas soon"]) {
    const run = await reconcile(t, { intercept: (_index, request) => (isExit(request) ? rpcError(-32000, message) : undefined) });
    assert.ok(run.error?.message.startsWith(`RPC -32000: ${message}`), message);
  }
});

test("an error that is not the RPC's answer is never a reverted exit", async () => {
  const findings = [];
  const rpc = { request: async (method) => { if (method === "eth_getCode") return "0x"; throw new TypeError("a bug"); } };
  await assert.rejects(simulateLpExit(rpc, OWNER, controller.address, 1n, 0n, 1n, "0x1", "scope", findings), /a bug/);
  assert.deepEqual(findings, []);
});

// Changes one transaction in the Explorer's lists.
const listedAs = (hash, change) => editedExplorer((items) => items.map((item) => (item.hash === hash ? { ...item, ...change } : item)));
const receiptOf = (hash, block, status) => ({ intercept: (_index, { method, params }) => (method === "eth_getTransactionReceipt" && params[0] === hash ? ok(block === null ? null : { transactionHash: hash, blockNumber: hex(block), status, logs: [] }) : undefined) });

test("the receipt decides about every transaction that the Explorer does not call a success", async (t) => {
  virtualTime(t);
  const RAW = ["pending", "awaiting_internal_transactions", "out of gas", "execution reverted", "Reverted", "error", "invalid opcode: INVALID", ""];
  // A failed transaction is counted, whatever text the Explorer gives.
  for (const result of RAW) {
    const run = await reconcile(t, { explorer: listedAs(FAILED_TX, { result }) });
    assert.equal(run.code, 2, result);
    const pool = run.report.analytics.inventory.addresses.find((item) => same(item.address, lpPool.address));
    assert.deepEqual([pool.transactions, pool.successful, pool.excludedFailed], [3, 2, 1], result);
  }
  // A successful one that is listed as unfinished or failed is an error.
  for (const result of RAW) {
    const run = await reconcile(t, { explorer: listedAs(BORROW_TX, { result }) });
    assert.equal(run.code, 1, result);
    assert.match(run.report.analytics.inventory.reason, new RegExp(`lists transaction ${BORROW_TX} as "${result}" in block ${HEAD - 1}, but its receipt has status 0x1 in block ${HEAD - 1}`));
  }
  // Without a block and without a receipt, it is not part of the report.
  for (const result of ["pending", "dropped/replaced", "success"]) assert.equal((await reconcile(t, { explorer: listedAs(PENDING_TX, { result }) })).code, 2);
  // The same transactions, listed as pending or later, but with other receipts.
  const cases = [
    [LATER_TX, HEAD + 1, "0x0", 2], [LATER_TX, null, undefined, 2], [LATER_TX, HEAD, "0x1", 1], [LATER_TX, HEAD - 1, "0x0", 1],
    [PENDING_TX, HEAD + 1, "0x1", 2], [PENDING_TX, HEAD, "0x1", 1], [PENDING_TX, HEAD, "0x0", 2], [PENDING_TX, HEAD, undefined, 1],
    [FAILED_TX, null, undefined, 1], [FAILED_TX, HEAD + 1, "0x1", 2], [FAILED_TX, HEAD, "0x0", 2],
  ];
  for (const [hash, block, status, code] of cases) {
    const run = await reconcile(t, receiptOf(hash, block, status));
    assert.equal(run.code, code, `${hash} ${block} ${status}`);
    assert.deepEqual(errorCodes(run), code === 1 ? ["ANALYTICS_INVENTORY_UNAVAILABLE"] : []);
  }
});

test("a run fails when the Explorer has not indexed the block of the report", async (t) => {
  const clock = virtualTime(t);
  const at = (respond) => reconcile(t, { explorer: (url) => (url.includes("/blocks/") ? respond() : explorerPage(url)) });
  const reason = async (respond) => {
    const run = await at(respond);
    assert.equal(run.code, 1);
    assert.deepEqual(errorCodes(run), ["ANALYTICS_INVENTORY_UNAVAILABLE"]);
    return run.report.analytics.inventory.reason;
  };
  assert.equal(await reason(() => status(404)), `Explorer block ${HEAD} could not be read: Explorer HTTP 404, after 4 attempts`);
  for (const body of [{ height: HEAD, hash: `0x${"22".repeat(32)}` }, { height: HEAD - 1, hash: HASH }, {}, null]) {
    assert.equal(await reason(() => json(body)), `Explorer block ${HEAD} does not match RPC block ${HASH}`);
  }
  let calls = 0;
  clock.waits.length = 0;
  assert.equal((await at(() => ((calls += 1) < 3 ? status(404) : json({ height: HEAD, hash: HASH })))).code, 2, "an index that catches up is enough");
  assert.deepEqual(clock.waits.slice(0, 2), [1_000, 2_000]);
});

test("a run fails when the Explorer lists nothing for an address", async (t) => {
  virtualTime(t);
  for (const address of [controller.address, lpPool.address, manifest.pools[9].address]) {
    const empty = await reconcile(t, { explorer: editedExplorer((items, url) => (url.includes(address) ? [] : items)) });
    assert.equal(empty.code, 1);
    assert.equal(empty.report.analytics.inventory.reason, `Explorer lists no transactions for ${address}`);
  }
});

test("without Explorer data only the inventory is missing: an error at the head, a warning with --block", async (t) => {
  virtualTime(t);
  const explorer = () => status(503);
  const head = await reconcile(t, { explorer });
  assert.equal(head.code, 1);
  assert.equal(head.report.summary.status, "UNHEALTHY");
  assert.equal(head.stderr[0], "reconcile-legacy: error ANALYTICS_INVENTORY_UNAVAILABLE analytics.inventory: expected complete Explorer transaction lists, got Explorer block 600000 could not be read: Explorer HTTP 503, after 4 attempts");
  assert.match(head.stderr[1], /; Explorer requests 4, retries 3, total wait 7\.0s$/);

  const historical = await reconcile(t, { args: ["--block", String(HEAD)] });
  assert.equal(historical.code, 2);
  assertReadsAtHead(historical.requests);
  assert.match(historical.stderr[0], /; Explorer requests 0,/);
  assert.equal(historical.report.analytics.inventory.status, "UNAVAILABLE");
  for (const { report } of [head, historical]) {
    assert.deepEqual([report.summary.analyticsAvailability, report.analytics.loans.historicalTransactions.borrow, report.analytics.fees.byToken.wvc.directRevenue], ["AVAILABLE", 1, "5"]);
  }
});

test("an unreadable or invalid event scan ends a run, with --block too", async (t) => {
  virtualTime(t);
  for (const args of [[], ["--block", String(HEAD)]]) {
    const { requests } = await reconcile(t, { args });
    const scans = requests.flatMap(({ method }, index) => (method === "eth_getLogs" ? [index] : []));
    // The events, and the transfers to and from the Controller.
    assert.equal(scans.length, 18);
    const at = (index, response) => reconcile(t, { args, intercept: (position) => (position === index ? response : undefined) });
    assert.match((await at(scans[0], rpcError(-32000, "query timeout"))).error.message, /RPC -32000: query timeout/);
    assert.match((await at(scans[0], ok([{ address: OWNER }]))).error.message, /^Event log 0 is invalid: it has an unexpected emitter$/);
    const transfers = await at(scans[6], ok([{ address: OWNER }]));
    assert.equal(transfers.error.message, "Event log 0 is invalid: it has an unexpected emitter");
    assert.deepEqual(transfers.output, []);
  }
});

test("when a run fails, parallel requests stop retrying", async (t) => {
  virtualTime(t);
  const { requests } = await reconcile(t);
  const first = requests.findIndex(({ params }) => params[0]?.data === selectorOf("voteToken()"));
  let sent = 0;
  const run = await reconcile(t, { intercept: (index) => {
    sent = index + 1;
    // The first of nine parallel reads gives a short word, the others a rate limit.
    return index === first ? ok("0x00") : index > first ? limited() : undefined;
  } });
  assert.match(run.error.message, /Short ABI response/);
  const atFailure = Number(run.stderr.at(-1).match(/RPC requests (\d+)/)[1]);
  for (let turn = 0; turn < 200; turn += 1) await new Promise(setImmediate);
  assert.equal(sent, atFailure);
});

const command = (args, env = {}) => new Promise((done) => {
  execFile(process.execPath, args, { env: { ...process.env, ...env }, timeout: 30_000 }, (error, stdout, stderr) => done({ code: error?.code ?? 0, stdout, stderr }));
});

test("the command exits 1 with the reason and no report", async () => {
  const server = createServer((_request, response) => response.writeHead(429, { "retry-after": "3600" }).end());
  await new Promise((ready) => server.listen(0, "127.0.0.1", ready));
  try {
    const run = await command([SCRIPT, "--json", "--rpc-url", `http://127.0.0.1:${server.address().port}`]);
    assert.equal(run.code, 1);
    assert.equal(run.stdout, "");
    assert.deepEqual(run.stderr.trim().split(/\r?\n/), [
      "reconcile-legacy: RPC requests 1, HTTP 429 answers 1, JSON-RPC rate limits 0, retries 0, total wait 0.0s; Explorer requests 0, retries 0, total wait 0.0s",
      "reconcile-legacy: RPC HTTP 429: the next retry of eth_chainId would exceed the total limit of 900000ms",
    ]);
  } finally {
    server.close();
  }
});

test("the command exits 1 if the process ends before the run does", async () => {
  const neverSettles = "data:text/javascript,globalThis.fetch=()=>new Promise(()=>{})";
  const run = await command(["--import", neverSettles, SCRIPT, "--json", "--rpc-url", RPC_URL]);
  assert.equal(run.code, 1);
  assert.equal(run.stdout, "");
});
