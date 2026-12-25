// How the reconciler reads its data: rate limits, retries and failed reads.
// Everything runs against a fake RPC and Explorer built from the manifest.
// No test uses the network, apart from one local server.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  ADD_LIQUIDITY_TOPIC,
  ANALYTICS_CONTROLLER_INTERFACE,
  LP_INTERFACE,
  NEW_SUB_POOL_INTERFACE,
  NEW_SUB_POOL_TOPIC,
  RpcClient,
  createAnalyticsBudget,
  keccak256,
  loadManifest,
  main,
  readExplorerAddressTransactions,
  retryAfterMs,
} from "./reconcile-legacy.mjs";

const URL_UNDER_TEST = "https://rpc.invalid";
const READ_METHODS = ["eth_blockNumber", "eth_call", "eth_chainId", "eth_getBlockByNumber", "eth_getCode", "eth_getLogs", "eth_getTransactionReceipt", "trace_transaction"];
const FAST = { backoffMs: 1 };

const ok = (result) => Response.json({ jsonrpc: "2.0", id: 1, result });
const limited = (retryAfter) => new Response("slow down", { status: 429, headers: retryAfter === undefined ? {} : { "retry-after": retryAfter } });

// Answers with each response in turn, then repeats the last one.
function client(responses, options = FAST) {
  const calls = [];
  const fetchImpl = async (_url, init) => {
    calls.push({ at: performance.now(), body: init.body });
    return responses[Math.min(calls.length, responses.length) - 1](init);
  };
  return { rpc: new RpcClient(URL_UNDER_TEST, { ...options, fetchImpl }), calls };
}

test("retries HTTP 429 with the same request until it succeeds", async () => {
  const { rpc, calls } = client([() => limited(), () => limited(), () => ok("0xcf")]);
  assert.equal(await rpc.request("eth_chainId", []), "0xcf");
  assert.equal(calls.length, 3);
  assert.equal(new Set(calls.map((call) => call.body)).size, 1);
  rpc.assertReadable();
});

test("waits longer after each HTTP 429", async () => {
  const { rpc, calls } = client([() => limited(), () => limited(), () => limited(), () => ok("0x1")], { backoffMs: 40 });
  await rpc.request("eth_chainId", []);
  const waits = calls.slice(1).map((call, index) => call.at - calls[index].at);
  [40, 80, 160].forEach((least, index) => assert.ok(waits[index] >= least - 2, `wait ${index + 1}: ${waits[index]}ms`));
});

test("reads Retry-After as seconds or as a date", () => {
  const now = Date.parse("2026-12-25T00:00:00Z");
  assert.equal(retryAfterMs("7", now), 7_000);
  assert.equal(retryAfterMs("Fri, 25 Dec 2026 00:00:30 GMT", now), 30_000);
  assert.equal(retryAfterMs("Thu, 24 Dec 2026 00:00:00 GMT", now), 0);
  for (const value of [null, "", "soon"]) assert.equal(retryAfterMs(value, now), 0);
});

test("no request, including parallel ones, is sent before Retry-After ends", async () => {
  const { rpc, calls } = client([() => limited("1"), () => ok("0x1")]);
  const first = rpc.request("eth_chainId", []);
  while (rpc.resumeAt === 0) await new Promise(setImmediate);
  await Promise.all([first, rpc.request("eth_blockNumber", []), rpc.request("eth_blockNumber", [])]);
  assert.equal(calls.length, 4);
  for (const call of calls.slice(1)) assert.ok(call.at - calls[0].at >= 998, `${call.at - calls[0].at}ms`);
});

test("fails after the last attempt, and every later read fails without a request", async () => {
  const { rpc, calls } = client([() => limited()], { ...FAST, maxAttempts: 4 });
  await assert.rejects(rpc.request("eth_call", []), /RPC HTTP 429: still rate limited after 4 attempts of eth_call/);
  assert.equal(calls.length, 4);
  await assert.rejects(rpc.request("eth_chainId", []), /RPC HTTP 429/);
  assert.throws(() => rpc.assertReadable(), /RPC HTTP 429/);
  assert.equal(calls.length, 4);
});

test("fails at once when Retry-After ends after the total time limit", async () => {
  const { rpc, calls } = client([() => limited("3600")]);
  const startedAt = performance.now();
  await assert.rejects(rpc.request("eth_chainId", []), /RPC HTTP 429: the next retry of eth_chainId would exceed the total limit of 900000ms/);
  assert.equal(calls.length, 1);
  assert.ok(performance.now() - startedAt < 1_000);
});

test("the total time limit ends retries and later reads", async () => {
  const limitedRun = client([() => limited()], { backoffMs: 10, maxAttempts: 1_000, totalMs: 200 });
  const startedAt = performance.now();
  await assert.rejects(limitedRun.rpc.request("eth_chainId", []), /total limit of 200ms/);
  assert.ok(performance.now() - startedAt < 1_000);

  const late = client([() => ok("0x1")], { totalMs: 0 });
  await assert.rejects(late.rpc.request("eth_chainId", []), /RPC reads exceeded the total limit of 0ms/);
  assert.equal(late.calls.length, 0);
});

test("other transport failures are not retried and end the run", async () => {
  const hang = (init) => new Promise((_resolve, reject) => {
    // The interval keeps the process alive: the timeout signal alone does not.
    const alive = setInterval(() => {}, 1_000);
    init.signal.addEventListener("abort", () => { clearInterval(alive); reject(init.signal.reason); });
  });
  for (const [respond, message] of [
    [() => new Response("", { status: 500 }), /RPC HTTP 500/],
    [() => new Response("", { status: 403 }), /RPC HTTP 403/],
    [() => { throw new TypeError("fetch failed"); }, /eth_chainId could not be read: fetch failed/],
    [() => new Response("<html>"), /eth_chainId could not be read/],
    [hang, /eth_chainId could not be read: .*timeout/],
  ]) {
    const { rpc, calls } = client([respond], { ...FAST, timeoutMs: 20 });
    await assert.rejects(rpc.request("eth_chainId", []), message);
    assert.equal(calls.length, 1);
    assert.throws(() => rpc.assertReadable(), message);
  }
});

test("a JSON-RPC error is an answer from the node, not a failed read", async () => {
  const { rpc } = client([() => Response.json({ error: { code: 3, message: "execution reverted" } }), () => ok("0x1")]);
  await assert.rejects(rpc.request("eth_call", []), /RPC 3: execution reverted/);
  rpc.assertReadable();
  assert.equal(await rpc.request("eth_chainId", []), "0x1");
});

test("a failed read ends the waits of parallel requests", async () => {
  let failSecond;
  const { rpc } = client([() => limited("600"), () => new Promise((done) => { failSecond = () => done(new Response("", { status: 500 })); })]);
  const both = [rpc.request("eth_chainId", []), rpc.request("eth_blockNumber", [])].map((request) => assert.rejects(request, /RPC HTTP 500/));
  while (rpc.resumeAt === 0) await new Promise(setImmediate);
  const startedAt = performance.now();
  failSecond();
  await Promise.all(both);
  assert.ok(performance.now() - startedAt < 1_000);
  assert.ok(rpc.waitedMs < 1_000, "only the time really waited is counted");
});

test("waits for the RPC do not use up the analytics time budget", async () => {
  const explorer = { addressTransactions: async () => ({ items: [], next_page_params: null }) };
  const address = loadManifest().contracts.controller.address;
  const { rpc } = client([() => limited(), () => ok("0x1")], { backoffMs: 300 });
  const adjusted = createAnalyticsBudget(10, 200, () => rpc.waitedMs);
  const plain = createAnalyticsBudget(10, 200);
  await rpc.request("eth_chainId", []);
  await readExplorerAddressTransactions(explorer, address, { budget: adjusted });
  await assert.rejects(readExplorerAddressTransactions(explorer, address, { budget: plain }), /budget exceeded 200ms/);
});

// A complete legacy deployment: every read matches the manifest. One pool has a
// current LP, and one deposit has a receipt and needs the trace fallback.
const HEAD = 600_000;
const CODE = "0x6001";
const OWNER = `0x${"a1".repeat(20)}`;
const DEPOSIT_HASH = `0x${"d1".repeat(32)}`;
const HASH = `0x${"b1".repeat(32)}`;
const DEPOSIT = 5n;
const SHARES = 1_000n;
const hex = (value) => `0x${BigInt(value).toString(16)}`;
const words = (...values) => `0x${values.map((value) => BigInt(value).toString(16).padStart(64, "0")).join("")}`;
const selectorOf = (signature) => keccak256(Buffer.from(signature)).slice(0, 10);

const manifest = loadManifest();
for (const item of [...Object.values(manifest.contracts), ...Object.values(manifest.tokens), ...manifest.pools]) {
  item.runtimeBytes = 2;
  item.runtimeKeccak = keccak256(CODE);
}
const folder = mkdtempSync(join(tmpdir(), "reconcile-legacy-"));
after(() => rmSync(folder, { recursive: true, force: true }));
const manifestPath = join(folder, "manifest.json");
writeFileSync(manifestPath, JSON.stringify(manifest));

const controller = manifest.contracts.controller;
const wvc = manifest.tokens.wvc.address;
const lpPool = manifest.pools[0];
const same = (left, right) => left.toLowerCase() === right.toLowerCase();
const poolLiquidity = (pool) => (pool === lpPool ? BigInt(pool.config.minLiquidity) + SHARES : 0n);
const lpFragment = LP_INTERFACE.getEvent("AddLiquidity");

function log(address, block, transactionHash, encoded) {
  return { address, blockNumber: hex(block), transactionHash, blockHash: HASH, logIndex: "0x0", ...encoded };
}

function eventLogs({ topics: [topic], fromBlock, toBlock }) {
  const logs = [];
  if (topic === NEW_SUB_POOL_TOPIC) {
    for (const pool of manifest.pools) {
      const values = { ...pool.config, loanCcyToken: manifest.tokens[pool.loanToken].address, collCcyToken: manifest.tokens[pool.collateralToken].address, poolController: controller.address };
      const fragment = NEW_SUB_POOL_INTERFACE.getEvent("NewSubPool");
      logs.push(log(pool.address, pool.creationBlock, pool.creationTxHash, NEW_SUB_POOL_INTERFACE.encodeEventLog(fragment, fragment.inputs.map((input) => values[input.name]))));
    }
  } else if (topic === ADD_LIQUIDITY_TOPIC) {
    logs.push(log(lpPool.address, lpPool.creationBlock + 1, HASH, LP_INTERFACE.encodeEventLog(lpFragment, lpFragment.inputs.map((input) => (input.type === "address" ? OWNER : 1)))));
  }
  return logs.filter((item) => BigInt(item.blockNumber) >= BigInt(fromBlock) && BigInt(item.blockNumber) <= BigInt(toBlock));
}

function call({ to, data }) {
  const is = (signature) => data.startsWith(selectorOf(signature));
  const token = Object.values(manifest.tokens).find((item) => same(item.address, to));
  if (token) {
    if (is("decimals()")) return words(token.decimals);
    const pool = manifest.pools.find((item) => data.toLowerCase().endsWith(item.address.slice(2).toLowerCase()));
    if (!pool) return words(token.address === wvc ? DEPOSIT : 0);
    return words(manifest.tokens[pool.loanToken] === token ? poolLiquidity(pool) : 0);
  }
  if (same(to, controller.address)) {
    for (const [key, value] of Object.entries(controller.constructor)) if (is(`${key}()`)) return words(value);
    if (is("poolWhitelisted(address)")) return words(1);
    if (is("currentRevenue(address)")) return words(data.toLowerCase().endsWith(wvc.slice(2).toLowerCase()) ? DEPOSIT : 0);
    return words(0);
  }
  const pool = manifest.pools.find((item) => same(item.address, to));
  const { config } = pool;
  if (is("getPoolInfo()")) {
    return words(manifest.tokens[pool.loanToken].address, manifest.tokens[pool.collateralToken].address, config.maxLoanPerColl, config.minLoan, config.loanTenor, poolLiquidity(pool), pool === lpPool ? SHARES : 0, config.rewardCoefficient, 1);
  }
  if (is("getRateParams()")) return words(config.liquidityBnd1, config.liquidityBnd2, config.r1, config.r2);
  if (is("minLiquidity()")) return words(config.minLiquidity);
  if (is("collTokenDecimals()")) return words(pool.declaredCollateralDecimals);
  if (is("poolController()")) return words(controller.address);
  if (is("getLpInfo(address)")) {
    const values = { fromLoanIdx: 1, earliestRemove: 0, sharesOverTime: [SHARES] };
    return LP_INTERFACE.encodeFunctionResult("getLpInfo", LP_INTERFACE.getFunction("getLpInfo").outputs.map((output) => values[output.name] ?? (output.baseType === "array" ? [] : 0)));
  }
  return words(0);
}

const depositInput = ANALYTICS_CONTROLLER_INTERFACE.encodeFunctionData("depositRevenue", [wvc, DEPOSIT]);

function rpcResult(method, params) {
  switch (method) {
    case "eth_chainId": return hex(207);
    case "eth_blockNumber": return hex(HEAD);
    case "eth_getBlockByNumber": return { number: params[0], hash: HASH, timestamp: hex(manifest.network.observedBlockTimestamp) };
    case "eth_getCode": return params[0] === OWNER ? "0x" : CODE;
    case "eth_getLogs": return eventLogs(params[0]);
    case "eth_call": return call(params[0]);
    case "eth_getTransactionReceipt": return { status: "0x1", logs: [] };
    case "trace_transaction": return [{ type: "call", action: { from: OWNER, to: wvc, input: `${selectorOf("transferFrom(address,address,uint256)")}${words(OWNER, controller.address, DEPOSIT).slice(2)}` } }];
    default: throw new Error(`Unexpected RPC method ${method}`);
  }
}

function explorerResult(url) {
  if (url.includes("/token-transfers")) return new Response("", { status: 503 });
  const items = url.toLowerCase().includes(controller.address.toLowerCase())
    ? [{ hash: DEPOSIT_HASH, raw_input: depositInput, block_number: HEAD - 1, from: { hash: OWNER }, to: { hash: controller.address }, result: "success" }]
    : [];
  return Response.json({ items, next_page_params: null });
}

// intercept(index, method) may replace the answer to one RPC request.
async function reconcile(t, { intercept = () => undefined, explorer = explorerResult, args = [], maxAttempts = 2, backoffMs = FAST.backoffMs } = {}) {
  const requests = [];
  const output = [];
  const stderr = [];
  const logged = t.mock.method(console, "log", (text) => output.push(text));
  const warned = t.mock.method(console, "error", (text) => stderr.push(text));
  const fetchImpl = async (url, init) => {
    if (!url.startsWith(URL_UNDER_TEST)) return explorer(url);
    const { method, params } = JSON.parse(init.body);
    requests.push(method);
    return intercept(requests.length - 1, init.body) ?? ok(rpcResult(method, params));
  };
  try {
    const code = await main(["--json", "--rpc-url", URL_UNDER_TEST, "--manifest", manifestPath, ...args], { fetchImpl, rpcOptions: { backoffMs, maxAttempts } });
    return { code, requests, stderr, report: JSON.parse(output.join("")) };
  } catch (error) {
    return { error, requests, stderr, output };
  } finally {
    logged.mock.restore();
    warned.mock.restore();
  }
}

test("a complete run passes and only reads", async (t) => {
  const { code, error, report, requests } = await reconcile(t);
  assert.ifError(error);
  assert.equal(code, 2, JSON.stringify(report.findings));
  assert.equal(report.summary.errors, 0);
  assert.equal(report.summary.analyticsAvailability, "AVAILABLE");
  assert.equal(report.lpPositions.pools[0].positions[0].fullExit.status, "SUCCESS");
  assert.deepEqual([...new Set(requests)].sort(), READ_METHODS);
});

test("every run prints its RPC counts to stderr", async (t) => {
  const plain = await reconcile(t);
  const sent = plain.requests.length;
  assert.deepEqual(plain.stderr, [`reconcile-legacy: RPC requests ${sent}, HTTP 429 answers 0, retries 0, total wait 0.0s`]);

  // Sequential reads, so each of the three answers starts its own pause.
  const some = await reconcile(t, { intercept: (index) => ([0, 2, 4].includes(index) ? limited() : undefined), backoffMs: 100 });
  assert.equal(some.code, plain.code);
  const [, wait] = some.stderr.join("\n").match(new RegExp(`^reconcile-legacy: RPC requests ${sent + 3}, HTTP 429 answers 3, retries 3, total wait (\\d+\\.\\d)s$`)) ?? [];
  assert.ok(wait >= 0.3 && wait <= 0.4, some.stderr.join("\n"));

  const failed = await reconcile(t, { intercept: () => limited() });
  assert.match(failed.error.message, /RPC HTTP 429/);
  assert.deepEqual(failed.stderr, ["reconcile-legacy: RPC requests 2, HTTP 429 answers 2, retries 1, total wait 0.0s"]);
});

test("rate limits that end do not change the report", async (t) => {
  const plain = await reconcile(t);
  const seen = new Set();
  const retried = await reconcile(t, { intercept: (_index, body) => (seen.has(body) ? undefined : (seen.add(body), limited())) });
  assert.ifError(retried.error);
  assert.equal(retried.requests.length, plain.requests.length * 2);
  assert.equal(retried.code, plain.code);
  for (const run of [plain, retried]) run.report.analytics.source.retrievedAt = "";
  assert.deepEqual(retried.report, plain.report);
});

test("a rate limit that never ends fails the run, whichever read it hits", async (t) => {
  const { requests } = await reconcile(t);
  for (const start of requests.keys()) {
    const run = await reconcile(t, { intercept: (index) => (index >= start ? limited() : undefined), maxAttempts: 1 });
    assert.match(run.error?.message ?? `exit ${run.code}`, /RPC HTTP 429/, `from request ${start} (${requests[start]})`);
    assert.deepEqual(run.output, []);
  }
});

test("a head run without Explorer data fails, and a historical run does not", async (t) => {
  const explorer = () => new Response("", { status: 503 });
  const head = await reconcile(t, { explorer });
  assert.equal(head.code, 1);
  assert.equal(head.report.summary.status, "UNHEALTHY");
  assert.deepEqual(head.report.findings.filter((item) => item.severity === "error").map((item) => item.code), ["ANALYTICS_UNAVAILABLE"]);

  const historical = await reconcile(t, { explorer, args: ["--block", String(HEAD)] });
  assert.equal(historical.code, 2);
  assert.equal(historical.report.summary.analyticsAvailability, "UNAVAILABLE");
});

test("the command exits 1 with the reason and no report", async () => {
  const server = createServer((_request, response) => response.writeHead(429, { "retry-after": "3600" }).end());
  await new Promise((ready) => server.listen(0, "127.0.0.1", ready));
  try {
    const script = resolve(dirname(fileURLToPath(import.meta.url)), "reconcile-legacy.mjs");
    const run = await new Promise((done) => execFile(process.execPath, [script, "--json", "--rpc-url", `http://127.0.0.1:${server.address().port}`], (error, stdout, stderr) => done({ code: error?.code, stdout, stderr })));
    assert.equal(run.code, 1);
    assert.equal(run.stdout, "");
    assert.deepEqual(run.stderr.trim().split(/\r?\n/), [
      "reconcile-legacy: RPC requests 1, HTTP 429 answers 1, retries 0, total wait 0.0s",
      "reconcile-legacy: RPC HTTP 429: the next retry of eth_chainId would exceed the total limit of 900000ms",
    ]);
  } finally {
    server.close();
  }
});
