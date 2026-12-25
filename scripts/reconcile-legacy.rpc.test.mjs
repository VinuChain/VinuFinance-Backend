// How the reconciler handles rate limits, retries and failed reads. Time is
// virtual, so the tests use the production limits.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { dirname, resolve } from "node:path";
import { test } from "node:test";
import timers from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
  BORROW_TX,
  EXPLORER_URL,
  FEE,
  HEAD,
  LATER_TX,
  OWNER,
  PENDING_TX,
  RPC_URL,
  controller,
  errorCodes,
  explorerPage,
  isExit,
  isReward,
  json,
  limited,
  ok,
  reconcile,
  replace,
  rpcError,
  same,
  selectorOf,
  status,
  virtualTime,
} from "./reconcile-legacy.fake.mjs";
import {
  ExplorerClient,
  RpcClient,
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
  replace(t, timers, "setTimeout", (_ms, _value, { signal }) => new Promise((_done, stop) => { signal.addEventListener("abort", () => stop(signal.reason)); }));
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
  const { rpc, calls } = client(virtualTime(t), [() => ok("0x1")]);
  await assert.rejects(rpc.request("eth_sendRawTransaction", ["0x"]), /not on the list of reads/);
  assert.equal(calls.length, 0);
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
  assert.equal(report.summary.analyticsAvailability, "AVAILABLE");
  assert.equal(report.lpPositions.pools[0].positions[0].fullExit.status, "SUCCESS");
  assert.equal(report.pools[0].loans.scanned, 1);
  assert.deepEqual(report.analytics.loans.borrowRecords.map((item) => [item.transactionHash, item.fee]), [[BORROW_TX, String(FEE)]]);
  assert.equal(report.analytics.inventory.totalTransactions, 2, "the later and the pending transaction are left out");
  assert.deepEqual([...new Set(requests.map((request) => request.method))].sort(), ["eth_blockNumber", "eth_call", "eth_chainId", "eth_getBlockByNumber", "eth_getCode", "eth_getLogs", "eth_getTransactionReceipt", "trace_transaction"]);
  assert.deepEqual(stderr, [`reconcile-legacy: RPC requests ${requests.length}, HTTP 429 answers 0, JSON-RPC rate limits 0, retries 0, total wait 0.0s; Explorer requests 16, retries 3, total wait 7.0s`]);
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
  assert.match(explorerWaits.report.analytics.reason, /budget exceeded 120000ms/);
});

test("the reward supply is derived only for a missing trie node", async (t) => {
  virtualTime(t);
  const at = (respond) => reconcile(t, { intercept: (_index, request) => (isReward(request) ? respond() : undefined) });
  const derived = await at(() => rpcError(-32000, `missing trie node ${"ab".repeat(32)} (path )`));
  assert.match(derived.report.analytics.rewards.rewardSupplySource, /^derived:/);
  const empty = await at(() => ok("0x"));
  assert.equal(empty.code, 1);
  assert.deepEqual(errorCodes(empty), ["ANALYTICS_UNAVAILABLE"]);
});

test("every EVM failure of go-vinu is a reverted exit", async (t) => {
  virtualTime(t);
  for (const message of ["execution reverted", "out of gas", "invalid jump destination", "invalid opcode: INVALID", "stack underflow (0 <=> 2)", "stack limit reached 1024 (1023)", "write protection"]) {
    const run = await reconcile(t, { intercept: (_index, request) => (isExit(request) ? rpcError(-32000, message) : undefined) });
    assert.equal(run.report?.lpPositions.pools[0].positions[0].fullExit.status, "REVERTED", message);
    assert.match(run.stderr[0], /^reconcile-legacy: error FULL_EXIT_SIMULATION_FAILED wvc-usdt-legacy-1\.0x(a1)+: expected successful owner full exit, got RPC -32000: /);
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

test("a later transaction is ignored only if its receipt is later too", async (t) => {
  virtualTime(t);
  for (const hash of [LATER_TX, PENDING_TX]) {
    for (const block of [HEAD, HEAD - 1]) {
      const run = await reconcile(t, { intercept: (_index, { params }) => (params[0] === hash ? ok({ transactionHash: hash, blockNumber: `0x${block.toString(16)}`, logs: [] }) : undefined) });
      assert.equal(run.code, 1);
      assert.deepEqual(errorCodes(run), ["ANALYTICS_UNAVAILABLE"]);
      assert.match(run.report.analytics.reason, new RegExp(`places transaction ${hash} after retrieval block ${HEAD}, but its receipt is in block ${block}`));
    }
  }
});

test("a head run without Explorer data fails with the reason, and a --block run does not", async (t) => {
  virtualTime(t);
  const explorer = () => status(503);
  const head = await reconcile(t, { explorer });
  assert.equal(head.code, 1);
  assert.equal(head.report.summary.status, "UNHEALTHY");
  assert.deepEqual(errorCodes(head), ["ANALYTICS_UNAVAILABLE"]);
  assert.equal(head.stderr[0], "reconcile-legacy: error ANALYTICS_UNAVAILABLE analytics: expected complete bounded Explorer/RPC reconciliation, got Explorer HTTP 503, after 4 attempts");
  assert.match(head.stderr[1], /; Explorer requests 4, retries 3, total wait 7\.0s$/);

  const historical = await reconcile(t, { explorer, args: ["--block", String(HEAD)] });
  assert.equal(historical.code, 2);
  assert.equal(historical.report.summary.analyticsAvailability, "UNAVAILABLE");
});

test("an unreadable Controller event scan fails a run, with --block too", async (t) => {
  virtualTime(t);
  const isScan = ({ method, params }) => method === "eth_getLogs" && same(String(params[0].address), controller.address);
  for (const args of [[], ["--block", String(HEAD)]]) {
    const refused = await reconcile(t, { args, intercept: (_index, request) => (isScan(request) ? rpcError(-32000, "query timeout") : undefined) });
    assert.match(refused.error.message, /RPC -32000: query timeout/);
    const malformed = await reconcile(t, { args, intercept: (_index, request) => (isScan(request) ? ok([{ address: OWNER }]) : undefined) });
    assert.equal(malformed.code, 1);
    assert.ok(errorCodes(malformed).includes("CONTROLLER_ANALYTICS_EVENTS_UNAVAILABLE"));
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
