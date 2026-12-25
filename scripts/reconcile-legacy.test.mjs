import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ANALYTICS_CONTROLLER_INTERFACE,
  ANALYTICS_POOL_INTERFACE,
  createAnalyticsBudget,
  LP_INTERFACE,
  NEW_SUB_POOL_INTERFACE,
  buildLiquidityAnalytics,
  decodeControllerEvents,
  decodeLpOwners,
  decodeNewSubPoolEvents,
  keccak256,
  loadManifest,
  lpEntitlement,
  parseAnalyticsTransaction,
  readExplorerAddressTransactions,
  resolveReadTag,
  safeExplorerApiUrl,
  safeRpcOrigin,
  scanContractEvents,
  simulateLpExit,
  unavailableAnalytics,
  validateExplorerAddressTransactionPage,
  validateManifest,
} from "./reconcile-legacy.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const manifest = validateManifest(loadManifest(resolve(root, "deployments/vinuchain-legacy.json")));

assert.equal(keccak256(Buffer.alloc(0)), "0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470");
assert.equal(keccak256(Buffer.from("abc")), "0x4e03657aea45a94fc7d47ba826c8d667c0d1e6e33a64a036ec44f58fa12d6c45");
assert.equal(manifest.network.chainId, 207);
assert.equal(manifest.network.eventScanStartBlock, 100000);
assert.equal(manifest.network.observedBlock, 14707477);
assert.equal(manifest.network.observedBlockTimestamp, 1788069122);
assert.equal(resolveReadTag(undefined, "0xab"), "0xab");
assert.equal(resolveReadTag("42", "0x2a"), "0x2a");
assert.deepEqual(manifest.network.forkRulesAtLatest, {
  query: "vc_getRules latest",
  Shanghai: true,
  Cancun: true,
  Prague: true,
  VinuLatestEVM: true,
});
assert.equal(manifest.pools.length, 10);
assert.equal(new Set(manifest.pools.map((pool) => pool.address.toLowerCase())).size, 10);
assert.ok(manifest.pools.every((pool) => pool.sourceVerification === "NONE"));
assert.equal(manifest.tokens.usdt.decimals, 6);
const usdtPools = manifest.pools.filter((pool) => pool.collateralToken === "usdt");
assert.equal(usdtPools.length, 6);
const decimalMismatches = usdtPools.filter((pool) => pool.declaredCollateralDecimals !== manifest.tokens[pool.collateralToken].decimals);
assert.equal(decimalMismatches.length, 2);
const runtimeHashes = [
  ...Object.values(manifest.contracts),
  ...Object.values(manifest.tokens),
  ...manifest.pools,
].map((item) => item.runtimeKeccak);
assert.ok(runtimeHashes.every((hash) => /^0x[0-9a-f]{64}$/.test(hash)), "runtime hashes must be lowercase normalized hex");
assert.equal(manifest.contracts.controller.address.toLowerCase(), "0x17ba239f2815ba01152522521737275a2439216f");
assert.equal(manifest.observedLoans.find((loan) => loan.pool.toLowerCase() === "0xb8f54383b78fab60d2ecedc59b5cde9a6ae655d1" && loan.loanIdx === 1).borrower, "0x9ceaab056d465812c9e0edce6f0f24f4d99ee79a");
assert.equal(safeRpcOrigin("https://rpc-user:rpc-password@rpc.vinuchain.org/private/secret?api_key=query-secret#fragment-secret"), "https://rpc.vinuchain.org");
assert.throws(() => safeExplorerApiUrl("https://explorer-user:explorer-password@mainnet.vinuexplorer.org/api/v2?api_key=query-secret#fragment-secret"), /credentials/);
assert.equal(safeExplorerApiUrl("http://localhost:8545/api/v2"), "http://localhost:8545/api/v2");
assert.throws(() => safeExplorerApiUrl("http://mainnet.vinuexplorer.org/api/v2"), /pinned production origin/);
assert.equal(safeExplorerApiUrl("https://mainnet.vinuexplorer.org/api/v2"), "https://mainnet.vinuexplorer.org/api/v2");
assert.throws(() => safeExplorerApiUrl("https://example.com/api/v2"), /pinned production origin/);
const unavailableSource = unavailableAnalytics(
  { network: {}, contracts: { controller: { address: manifest.contracts.controller.address } }, pools: [] },
  { number: 1, hash: `0x${"55".repeat(32)}` },
  "2026-08-31T00:00:00.000Z",
  "Explorer URL missing",
);
assert.equal(unavailableSource.availability, "UNAVAILABLE");
assert.equal(unavailableSource.source.apiBaseUrl, null);
assert.throws(() => createAnalyticsBudget(0), /positive integer/);
assert.throws(() => createAnalyticsBudget(1, 0), /positive integer/);
assert.ok(readFileSync(resolve(root, "deployments/vinuchain-legacy.json"), "utf8").includes("Panic(0x11)"));
assert.equal(lpEntitlement(10_000n, 1_000n, 10n, 3n), 2_700n);
assert.equal(lpEntitlement(1_000n, 1_000n, 0n, 0n), 0n);
assert.equal(lpEntitlement(999n, 1_000n, 0n, 0n), 0n);
assert.throws(() => lpEntitlement(999n, 1_000n, 1n, 1n), /reserved minimum/);

const liquidityAnalytics = buildLiquidityAnalytics(
  { tokens: { loan: { address: manifest.tokens.wvc.address, symbol: "WVC", decimals: 18 } } },
  [{
    id: "pool",
    config: { loanToken: manifest.tokens.wvc.address, totalLiquidity: "500", minLiquidity: "100" },
    loans: { committedLoanAmount: "300" },
    settlement: { scanComplete: true },
  }],
);
assert.equal(liquidityAnalytics[0].availableLiquidity, "400");
assert.equal(liquidityAnalytics[0].committedLiquidity, "300");
assert.equal(liquidityAnalytics[0].utilizationBps, "4285");

const eventLogs = manifest.pools.map((pool, index) => {
  const encoded = NEW_SUB_POOL_INTERFACE.encodeEventLog(NEW_SUB_POOL_INTERFACE.getEvent("NewSubPool"), [
    manifest.tokens[pool.loanToken].address,
    manifest.tokens[pool.collateralToken].address,
    pool.config.loanTenor,
    pool.config.maxLoanPerColl,
    pool.config.r1,
    pool.config.r2,
    pool.config.liquidityBnd1,
    pool.config.liquidityBnd2,
    pool.config.minLoan,
    pool.config.creatorFee,
    manifest.contracts.controller.address,
    pool.config.rewardCoefficient,
  ]);
  return {
    address: pool.address,
    blockNumber: `0x${pool.creationBlock.toString(16)}`,
    blockHash: `0x${"22".repeat(32)}`,
    transactionHash: pool.creationTxHash,
    logIndex: `0x${index.toString(16)}`,
    topics: encoded.topics,
    data: encoded.data,
  };
});
const foreignEncoded = NEW_SUB_POOL_INTERFACE.encodeEventLog(NEW_SUB_POOL_INTERFACE.getEvent("NewSubPool"), [
  manifest.tokens[manifest.pools[0].loanToken].address,
  manifest.tokens[manifest.pools[0].collateralToken].address,
  manifest.pools[0].config.loanTenor,
  manifest.pools[0].config.maxLoanPerColl,
  manifest.pools[0].config.r1,
  manifest.pools[0].config.r2,
  manifest.pools[0].config.liquidityBnd1,
  manifest.pools[0].config.liquidityBnd2,
  manifest.pools[0].config.minLoan,
  manifest.pools[0].config.creatorFee,
  "0x00000000000000000000000000000000000000ff",
  manifest.pools[0].config.rewardCoefficient,
]);
// Another contract's pool that names its own controller is not one of ours.
const foreignControllerLog = { ...eventLogs[0], logIndex: "0x63", topics: foreignEncoded.topics, data: foreignEncoded.data };
const inRange = ({ blockNumber }, { fromBlock, toBlock }) => BigInt(blockNumber) >= BigInt(fromBlock) && BigInt(blockNumber) <= BigInt(toBlock);
const scanOf = (answer, requests = []) => scanContractEvents({
  async request(method, params) {
    assert.equal(method, "eth_getLogs");
    requests.push(params[0]);
    return answer(params[0]);
  },
  fail: (message) => new Error(message),
}, manifest, "0x80000");
const eventRequests = [];
const eventFindings = [];
const eventReport = decodeNewSubPoolEvents(await scanOf((filter) => [...eventLogs, foreignControllerLog].filter((log) => inRange(log, filter)), eventRequests), manifest, eventFindings);
assert.equal(eventFindings.length, 0);
assert.equal(eventReport.records.length, 10);
assert.equal(eventReport.chunks, 5);
assert.deepEqual(eventRequests.map((filter) => [Number(filter.fromBlock), Number(filter.toBlock)]), [[100_000, 199_999], [200_000, 299_999], [300_000, 399_999], [400_000, 499_999], [500_000, 524_288]]);
assert.deepEqual(eventRequests[0].address, [manifest.contracts.controller.address, ...manifest.pools.map((pool) => pool.address)]);
assert.equal(eventRequests[0].topics[0].length, 9);
const incompleteFindings = [];
decodeNewSubPoolEvents(await scanOf((filter) => [...eventLogs.slice(1), { ...eventLogs[1], logIndex: "0x62" }].filter((log) => inRange(log, filter))), manifest, incompleteFindings);
assert.deepEqual(incompleteFindings.map((finding) => finding.code), ["DUPLICATE_NEW_SUBPOOL", "MISSING_NEW_SUBPOOL"]);

const lpOwner = "0x00000000000000000000000000000000000000a1";
const controllerEventEncoded = ANALYTICS_CONTROLLER_INTERFACE.encodeEventLog(ANALYTICS_CONTROLLER_INTERFACE.getEvent("Reward"), [
  lpOwner,
  1,
  2,
  3,
  4,
]);
const controllerEventLog = {
  address: manifest.contracts.controller.address,
  blockNumber: "0x186a0",
  blockHash: `0x${"22".repeat(32)}`,
  transactionHash: `0x${"33".repeat(32)}`,
  logIndex: "0x0",
  topics: controllerEventEncoded.topics,
  data: controllerEventEncoded.data,
};
const controllerEvents = decodeControllerEvents(await scanOf(({ fromBlock }) => (fromBlock === "0x186a0" ? [controllerEventLog] : [])), manifest);
assert.equal(controllerEvents.rewards.length, 1);
const firstRange = (...logs) => ({ fromBlock }) => (fromBlock === "0x186a0" ? logs : []);
// A log that cannot be an answer to the request ends the run.
for (const [change, reason] of [
  [{ address: "0x0000000000000000000000000000000000000001" }, /Event log 0 is invalid: it has an unexpected emitter/],
  [{ transactionHash: "0x123" }, /transactionHash is invalid/],
  [{ blockHash: undefined }, /blockHash is invalid/],
  [{ logIndex: "1" }, /logIndex is invalid/],
  [{ blockNumber: "0x1869f" }, /outside the requested range/],
  [{ blockNumber: "0x30d40" }, /outside the requested range/],
  [{ blockNumber: 100_000 }, /blockNumber is invalid/],
  [{ removed: true }, /it was removed/],
  [{ removed: "true" }, /it was removed/],
  [{ data: "0x0" }, /ABI fields are invalid/],
  [{ topics: ["0x12"] }, /ABI fields are invalid/],
  [{ topics: [] }, /unexpected topics/],
  [{ topics: [`0x${"44".repeat(32)}`] }, /unexpected topics/],
]) await assert.rejects(scanOf(firstRange({ ...controllerEventLog, ...change })), reason);
await assert.rejects(scanOf(firstRange(controllerEventLog, controllerEventLog)), /Event log 1 is invalid: it was returned more than once/);

const addEncoded = LP_INTERFACE.encodeEventLog(LP_INTERFACE.getEvent("AddLiquidity"), [
  lpOwner,
  10_000,
  2_000,
  10_000,
  2_000,
  100,
  1,
  0,
]);
const addLog = {
  address: manifest.pools[0].address,
  blockNumber: "0x20000",
  transactionHash: `0x${"11".repeat(32)}`,
  topics: addEncoded.topics,
  data: addEncoded.data,
};
const lpDecodeFindings = [];
const decodedOwners = decodeLpOwners([addLog, addLog], manifest, lpDecodeFindings);
assert.equal(lpDecodeFindings.length, 0);
assert.equal(decodedOwners.records, 2);
assert.deepEqual([...decodedOwners.owners.get(manifest.pools[0].address.toLowerCase())], [lpOwner]);

const contractOwner = "0x00000000000000000000000000000000000000b2";
const contractExitRequests = [];
const contractExitFindings = [];
const contractExit = await simulateLpExit({
  async request(method, params) {
    contractExitRequests.push({ method, params });
    return "0x60006000";
  },
}, contractOwner, manifest.pools[0].address, 10n, 100n, 200n, "0xc8", "pool.contract-owner", contractExitFindings);
assert.equal(contractExit.status, "UNAVAILABLE");
assert.equal(contractExitRequests.length, 1);
assert.equal(contractExitRequests[0].method, "eth_getCode");
assert.equal(contractExitRequests[0].params[1], "0xc8");
assert.equal(contractExitFindings[0].code, "LP_CONTRACT_OWNER_EXIT_UNAVAILABLE");
assert.equal(contractExitFindings[0].actual, "non-empty bytecode");
const eoaExitRequests = [];
const eoaExit = await simulateLpExit({
  async request(method, params) {
    eoaExitRequests.push({ method, params });
    return "0x";
  },
}, lpOwner, manifest.pools[0].address, 10n, 100n, 200n, "0xc8", "pool.eoa-owner", []);
assert.equal(eoaExit.status, "SUCCESS");
assert.deepEqual(eoaExitRequests.map((request) => request.method), ["eth_getCode", "eth_call"]);

const txHash = `0x${"22".repeat(32)}`;
const explorerAddress = manifest.contracts.controller.address;
const decodedBorrow = parseAnalyticsTransaction(ANALYTICS_POOL_INTERFACE, {
  raw_input: ANALYTICS_POOL_INTERFACE.encodeFunctionData("borrow", [explorerAddress, 300, 200, 100, 7, 8]),
});
assert.equal(decodedBorrow.name, "borrow");
assert.equal(decodedBorrow.args[1].toString(), "300");
const validExplorerTransaction = {
  hash: txHash,
  block_number: 14700000,
  raw_input: "0x",
  result: "success",
  from: { hash: lpOwner },
  to: { hash: explorerAddress },
};
assert.deepEqual(validateExplorerAddressTransactionPage({ items: [validExplorerTransaction], next_page_params: null }).items, [validExplorerTransaction]);
assert.throws(() => validateExplorerAddressTransactionPage({ items: [{ ...validExplorerTransaction, raw_input: "0x0" }], next_page_params: null }), /raw_input/);
assert.throws(() => validateExplorerAddressTransactionPage({ items: [validExplorerTransaction], next_page_params: {} }), /next_page_params/);
assert.throws(() => validateExplorerAddressTransactionPage({ items: Array.from({ length: 101 }, () => validExplorerTransaction), next_page_params: null }), /exceeds/);

const pagedExplorer = {
  calls: 0,
  async addressTransactions() {
    this.calls += 1;
    return this.calls === 1
      ? { items: [validExplorerTransaction], next_page_params: { block_number: "14700000", index: "1" } }
      : { items: [], next_page_params: null };
  },
};
const pagedReport = await readExplorerAddressTransactions(pagedExplorer, explorerAddress);
assert.equal(pagedReport.pages, 2);
assert.equal(pagedReport.transactions.length, 1);
assert.equal(pagedReport.address, explorerAddress.toLowerCase());
await assert.rejects(
  () => readExplorerAddressTransactions({
    calls: 0,
    async addressTransactions() {
      this.calls += 1;
      return this.calls === 1
        ? { items: [validExplorerTransaction], next_page_params: { block_number: "14700000", index: "1" } }
        : { items: [], next_page_params: null };
    },
  }, explorerAddress, { budget: createAnalyticsBudget(1, 10_000) }),
  /request budget/,
);
await assert.rejects(
  () => readExplorerAddressTransactions({ addressTransactions: async () => ({ items: [validExplorerTransaction, validExplorerTransaction], next_page_params: null }) }, explorerAddress, { maxTransactions: 2 }),
  /returned more than once/,
);
await assert.rejects(
  () => readExplorerAddressTransactions({ addressTransactions: async () => ({ items: [validExplorerTransaction, validExplorerTransaction], next_page_params: null }) }, explorerAddress, { maxTransactions: 1 }),
  /transaction cap/,
);
await assert.rejects(
  () => readExplorerAddressTransactions({ addressTransactions: async () => ({ items: [validExplorerTransaction], next_page_params: { block_number: "1" } }) }, explorerAddress, { maxPages: 1 }),
  /page cap/,
);
await assert.rejects(
  () => readExplorerAddressTransactions({ addressTransactions: async () => { throw new Error("upstream unavailable"); } }, explorerAddress),
  /upstream unavailable/,
);

console.log(`reconcile-legacy self-test passed: ${manifest.pools.length} pools, ${usdtPools.length} USDT pools, ${decimalMismatches.length} declared/token decimal mismatches`);
