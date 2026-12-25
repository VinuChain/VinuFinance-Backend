#!/usr/bin/env node

/*
 * Read-only reconciliation for the immutable VinuChain legacy deployment.
 *
 * This file intentionally has no signer dependency. It uses the existing
 * ethers runtime dependency and read-only JSON-RPC calls, without a wallet or
 * frontend runtime.
 */

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import timers from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { utils: ethersUtils } = require("ethers");

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_MANIFEST = resolve(SCRIPT_DIR, "../deployments/vinuchain-legacy.json");
const ADDRESS_RE = /^0x[0-9a-f]{40}$/i;
const EVENT_CHUNK_SIZE = 100_000;
const MAX_EVENT_CHUNKS = 1_000;
// The Explorer is used only as a bounded transaction index.  These limits are
// deliberately small for the fixed legacy deployment (11 addresses) and are
// part of the report's completeness contract.
const EXPLORER_PAGE_SIZE_CAP = 100;
const EXPLORER_MAX_PAGES = 16;
const EXPLORER_MAX_TRANSACTIONS = 1_000;
const EXPLORER_TIMEOUT_MS = 10_000;
// HTTP 429, 5xx and timeouts are retried after 1, 2 and 4 seconds plus jitter, or
// after Retry-After. These waits count against the analytics time budget.
const EXPLORER_MAX_ATTEMPTS = 4;
const EXPLORER_BACKOFF_MS = 1_000;
const EXPLORER_MAX_WAIT_MS = 30_000;
const EXPLORER_MAX_RESPONSE_BYTES = 2_000_000;
// Pool/controller calls are short, but the fixed address inventory includes
// one contract-creation transaction whose init code is ~26 KB.
const EXPLORER_MAX_RAW_INPUT_BYTES = 64 * 1024;
const ANALYTICS_MAX_REQUESTS = 2_000;
const ANALYTICS_TIMEOUT_MS = 120_000;
const RPC_TIMEOUT_MS = 20_000;
// Total time for all RPC reads, waits included. It must stay well inside the
// workflow's 30-minute job timeout, so the script can report its own failure.
const RPC_TOTAL_MS = 15 * 60_000;
// The public RPC answers HTTP 429 when it limits requests. Without Retry-After
// the waits are 1, 2, 4, 8, 16, 32 and 60 seconds, plus up to 25% jitter.
const RPC_MAX_ATTEMPTS = 8;
const RPC_BACKOFF_MS = 1_000;
const RPC_MAX_BACKOFF_MS = 60_000;
const PRODUCTION_EXPLORER_ORIGIN = "https://mainnet.vinuexplorer.org";
const NEW_SUB_POOL_INTERFACE = new ethersUtils.Interface([
  "event NewSubPool(address loanCcyToken,address collCcyToken,uint256 loanTenor,uint256 maxLoanPerColl,uint256 r1,uint256 r2,uint256 liquidityBnd1,uint256 liquidityBnd2,uint256 minLoan,uint256 creatorFee,address poolController,uint96 rewardCoefficient)",
]);
const NEW_SUB_POOL_TOPIC = NEW_SUB_POOL_INTERFACE.getEventTopic("NewSubPool");
const LP_INTERFACE = new ethersUtils.Interface([
  "event AddLiquidity(address indexed lp,uint256 amount,uint256 newLpShares,uint256 totalLiquidity,uint256 totalLpShares,uint256 earliestRemove,uint256 indexed loanIdx,uint256 indexed referralCode)",
  "function getLpInfo(address) view returns (uint32 fromLoanIdx,uint32 earliestRemove,uint32 currSharePtr,uint256[] sharesOverTime,uint256[] loanIdxsWhereSharesChanged)",
]);
const ADD_LIQUIDITY_TOPIC = LP_INTERFACE.getEventTopic("AddLiquidity");
const TRANSFER_INTERFACE = new ethersUtils.Interface(["event Transfer(address indexed from,address indexed to,uint256 value)"]);
const TRANSFER_TOPIC = TRANSFER_INTERFACE.getEventTopic("Transfer");
const ANALYTICS_POOL_INTERFACE = new ethersUtils.Interface([
  "function borrow(address,uint128,uint128,uint128,uint256,uint256)",
  "function repay(uint256,address)",
  "event Repay(address indexed borrower,uint256 loanIdx,uint256 repaymentAmount)",
  "event Borrow(address indexed borrower,uint256 loanIdx,uint256 collateral,uint256 loanAmount,uint256 repaymentAmount,uint256 totalLpShares,uint256 indexed expiry,uint256 indexed referralCode)",
]);
const ANALYTICS_CONTROLLER_INTERFACE = new ethersUtils.Interface([
  "event TokenSnapshotPerformed(address indexed tokenId,uint256 tokenSnapshotIdx,uint256 voteTokenTotalSupply,uint256 collectedRevenue,uint256 subTimestamp)",
  "event TokenClaimed(address indexed tokenId,address indexed account,uint256 indexed tokenSnapshotIdx,uint256 accountSnapshotIdx,uint256 amount,uint256 totalClaimedRevenue)",
  "event Reward(address account,uint128 liquidity,uint32 duration,uint96 rewardCoefficient,uint256 amount)",
  "event DepositedVoteToken(address indexed account,uint256 amount,uint256 newBalance,uint256 newTotalSupply,uint256 subTimestamp)",
  "event WithdrawnVoteToken(address indexed account,uint256 amount,uint256 newBalance,uint256 newTotalSupply,uint256 subTimestamp)",
]);
const ANALYTICS_CONTROLLER_TOPICS = [
  "TokenSnapshotPerformed",
  "TokenClaimed",
  "Reward",
  "DepositedVoteToken",
  "WithdrawnVoteToken",
].map((name) => ANALYTICS_CONTROLLER_INTERFACE.getEventTopic(name));
const BORROW_TOPIC = ANALYTICS_POOL_INTERFACE.getEventTopic("Borrow");
const REPAY_TOPIC = ANALYTICS_POOL_INTERFACE.getEventTopic("Repay");

function keccak256(input) {
  return ethersUtils.keccak256(input);
}

function stripHex(value) {
  if (typeof value !== "string" || !/^0x[0-9a-f]*$/i.test(value) || value.length % 2 !== 0) {
    throw new Error(`Expected an even-length 0x hex value, received ${String(value).slice(0, 80)}`);
  }
  return value.slice(2).toLowerCase();
}

function hexBytes(value) {
  return ethersUtils.arrayify(value);
}

function word(value) {
  const number = BigInt(value);
  if (number < 0n || number >= (1n << 256n)) throw new Error("ABI uint256 out of range");
  return number.toString(16).padStart(64, "0");
}

function addressWord(value) {
  if (!ADDRESS_RE.test(value)) throw new Error(`Invalid address: ${value}`);
  return `${"0".repeat(24)}${value.slice(2).toLowerCase()}`;
}

function selector(signature) {
  return keccak256(Buffer.from(signature, "ascii")).slice(2, 10);
}

function callData(signature, args = []) {
  return `0x${selector(signature)}${args.map((arg) => (arg.type === "address" ? addressWord(arg.value) : word(arg.value))).join("")}`;
}

function decodeWord(data, index = 0) {
  const value = stripHex(data);
  const start = index * 64;
  if (value.length < start + 64) throw new Error(`Short ABI response for word ${index}`);
  return BigInt(`0x${value.slice(start, start + 64)}`);
}

function decodeAddress(data, index = 0) {
  const value = decodeWord(data, index).toString(16).padStart(64, "0");
  return `0x${value.slice(-40)}`;
}

function decodeBool(data, index = 0) {
  return decodeWord(data, index) !== 0n;
}

function blockTag(value) {
  if (value === undefined) return "latest";
  if (!/^\d+$/.test(value)) throw new Error(`Block must be a non-negative decimal integer: ${value}`);
  return `0x${BigInt(value).toString(16)}`;
}

function resolveReadTag(requestedBlock, resolvedBlock) {
  const selected = requestedBlock === undefined ? resolvedBlock : blockTag(requestedBlock);
  if (selected === "latest") throw new Error("Read tag must be a resolved block number");
  return selected;
}

function safeRpcOrigin(url) {
  return (url instanceof URL ? url : new URL(url)).origin;
}

function safeExplorerApiUrl(url) {
  const parsed = url instanceof URL ? new URL(url.toString()) : new URL(url);
  const localHttp = parsed.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname);
  if ((parsed.protocol !== "https:" && !localHttp) || (parsed.protocol === "https:" && parsed.origin !== PRODUCTION_EXPLORER_ORIGIN) || parsed.username || parsed.password) {
    throw new Error("Explorer API URL must use the pinned production origin (HTTP is allowed only for localhost) without credentials");
  }
  parsed.search = "";
  parsed.hash = "";
  parsed.pathname = parsed.pathname.replace(/\/+$/, "");
  return parsed.toString();
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validHash(value) {
  return typeof value === "string" && /^0x[0-9a-f]{64}$/i.test(value);
}

function validHex(value) {
  return typeof value === "string" && /^0x[0-9a-f]*$/i.test(value) && value.length % 2 === 0;
}

// waitedMs reports the time spent waiting out RPC rate limits. The RPC client
// limits those waits itself, so they do not count against this budget.
function createAnalyticsBudget(maxRequests = ANALYTICS_MAX_REQUESTS, timeoutMs = ANALYTICS_TIMEOUT_MS, waitedMs = () => 0) {
  if (!Number.isSafeInteger(maxRequests) || maxRequests < 1) throw new Error("Analytics request budget must be a positive integer");
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) throw new Error("Analytics time budget must be a positive integer");
  return { startedAt: Date.now() - waitedMs(), requests: 0, maxRequests, timeoutMs, waitedMs };
}

function assertAnalyticsTime(budget, nextWaitMs = 0) {
  if (budget && Date.now() + nextWaitMs - budget.waitedMs() - budget.startedAt >= budget.timeoutMs) throw new Error(`Analytics request budget exceeded ${budget.timeoutMs}ms`);
}

function consumeAnalyticsBudget(budget) {
  if (!budget) return;
  assertAnalyticsTime(budget);
  budget.requests += 1;
  if (budget.requests > budget.maxRequests) throw new Error(`Analytics request budget exceeded ${budget.maxRequests} requests`);
}

function validateNextPageParams(value, label) {
  if (value === null || value === undefined) return null;
  if (!isPlainObject(value) || Object.keys(value).length === 0) throw new Error(`${label}.next_page_params must be null or a non-empty object`);
  if (Object.keys(value).length > 12 || Object.entries(value).some(([key, item]) => !/^[A-Za-z0-9_]{1,64}$/.test(key) || (typeof item !== "string" && typeof item !== "number") || (typeof item === "string" && item.length > 256) || (typeof item === "number" && (!Number.isSafeInteger(item) || item < 0)))) {
    throw new Error(`${label}.next_page_params has an invalid schema`);
  }
  return value;
}

function validateExplorerAddressTransaction(item, index) {
  const label = `Explorer transaction ${index}`;
  if (!isPlainObject(item)) throw new Error(`${label} must be an object`);
  if (!validHash(item.hash)) throw new Error(`${label}.hash is invalid`);
  if (!validHex(item.raw_input) || Buffer.byteLength(item.raw_input, "utf8") > EXPLORER_MAX_RAW_INPUT_BYTES) throw new Error(`${label}.raw_input is invalid or oversized`);
  // A pending or dropped transaction has no block. Its receipt decides.
  if (item.block_number !== null && (!Number.isSafeInteger(item.block_number) || item.block_number < 0)) throw new Error(`${label}.block_number is invalid`);
  if (!isPlainObject(item.from) || !ADDRESS_RE.test(item.from.hash)) throw new Error(`${label}.from.hash is invalid`);
  if (item.to !== null && item.to !== undefined && (!isPlainObject(item.to) || !ADDRESS_RE.test(item.to.hash))) throw new Error(`${label}.to.hash is invalid`);
  if (typeof item.result !== "string") throw new Error(`${label}.result is invalid`);
  return item;
}

function validateExplorerAddressTransactionPage(payload) {
  if (!isPlainObject(payload) || !Array.isArray(payload.items)) throw new Error("Explorer transaction page must contain an items array");
  if (payload.items.length > EXPLORER_PAGE_SIZE_CAP) throw new Error(`Explorer transaction page exceeds ${EXPLORER_PAGE_SIZE_CAP} items`);
  const nextPageParams = validateNextPageParams(payload.next_page_params, "Explorer transaction page");
  const items = payload.items.map(validateExplorerAddressTransaction);
  return { items, nextPageParams };
}

class ExplorerClient {
  constructor(url, { timeoutMs = EXPLORER_TIMEOUT_MS, fetchImpl = globalThis.fetch, stats = { requests: 0, retries: 0, waitedMs: 0 } } = {}) {
    this.baseUrl = safeExplorerApiUrl(url);
    this.timeoutMs = timeoutMs;
    if (typeof fetchImpl !== "function") throw new Error("Explorer API fetch is unavailable");
    this.fetchImpl = fetchImpl;
    this.stats = stats;
  }

  // Returns { value }, or { problem } when a retry may help.
  async attempt(url, retryNotFound) {
    const signal = AbortSignal.timeout(this.timeoutMs);
    try {
      const response = await this.fetchImpl(url, { headers: { accept: "application/json" }, signal });
      if (!response?.ok) {
        response?.body?.cancel().catch(() => {});
        const problem = `Explorer HTTP ${response?.status ?? "unknown"}`;
        if (response?.status !== 429 && !(response?.status >= 500) && !(retryNotFound && response?.status === 404)) throw new Error(problem);
        return { problem, waitMs: retryAfterMs(response.headers.get("retry-after")) };
      }
      const body = await response.text();
      if (Buffer.byteLength(body, "utf8") > EXPLORER_MAX_RESPONSE_BYTES) throw new Error(`Explorer response exceeds ${EXPLORER_MAX_RESPONSE_BYTES} bytes`);
      try {
        return { value: JSON.parse(body) };
      } catch (_error) {
        throw new Error("Explorer response is not valid JSON");
      }
    } catch (error) {
      if (signal.aborted) return { problem: `Explorer API timeout after ${this.timeoutMs}ms`, waitMs: 0 };
      throw error;
    }
  }

  async request(path, query = {}, { retryNotFound = false, budget } = {}) {
    if (typeof path !== "string" || !path.startsWith("/")) throw new Error("Explorer API path must be absolute");
    const url = new URL(`${this.baseUrl}${path}`);
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined && value !== null) url.searchParams.set(key, String(value));
    }
    for (let attempt = 1; ; attempt += 1) {
      this.stats.requests += 1;
      if (attempt > 1) this.stats.retries += 1;
      const { value, problem, waitMs } = await this.attempt(url.toString(), retryNotFound);
      if (problem === undefined) return value;
      if (attempt >= EXPLORER_MAX_ATTEMPTS) throw new Error(`${problem}, after ${attempt} attempts`);
      const pauseMs = Math.max(waitMs, backoffWithJitter(attempt, EXPLORER_BACKOFF_MS, EXPLORER_MAX_WAIT_MS));
      if (pauseMs > EXPLORER_MAX_WAIT_MS) throw new Error(`${problem}, and the requested wait is over ${EXPLORER_MAX_WAIT_MS}ms`);
      assertAnalyticsTime(budget, pauseMs);
      this.stats.waitedMs += pauseMs;
      await timers.setTimeout(pauseMs);
    }
  }

  // The index can be a little behind the RPC, so a missing block is retried.
  block(number, budget) {
    return this.request(`/blocks/${number}`, {}, { retryNotFound: true, budget });
  }

  addressTransactions(address, pageParams = undefined, budget = undefined) {
    if (!ADDRESS_RE.test(address)) throw new Error(`Invalid Explorer address: ${address}`);
    return this.request(`/addresses/${address}/transactions`, pageParams, { budget });
  }
}

async function readExplorerAddressTransactions(client, address, {
  maxPages = EXPLORER_MAX_PAGES,
  maxTransactions = EXPLORER_MAX_TRANSACTIONS,
  budget,
} = {}) {
  if (!client || typeof client.addressTransactions !== "function") throw new Error("Explorer transaction client is invalid");
  if (!ADDRESS_RE.test(address)) throw new Error(`Invalid Explorer address: ${address}`);
  if (!Number.isInteger(maxPages) || maxPages < 1) throw new Error("Explorer page cap must be positive");
  if (!Number.isInteger(maxTransactions) || maxTransactions < 1) throw new Error("Explorer transaction cap must be positive");
  const transactions = [];
  const transactionHashes = new Set();
  let pageParams;
  let pages = 0;
  while (true) {
    pages += 1;
    if (pages > maxPages) throw new Error(`Explorer page cap exceeded for ${address}`);
    consumeAnalyticsBudget(budget);
    const page = validateExplorerAddressTransactionPage(await client.addressTransactions(address, pageParams, budget));
    if (transactions.length + page.items.length > maxTransactions) throw new Error(`Explorer transaction cap exceeded for ${address}`);
    for (const item of page.items) {
      const hash = item.hash.toLowerCase();
      if (transactionHashes.has(hash)) throw new Error(`Explorer transaction ${item.hash} was returned more than once for ${address}`);
      transactionHashes.add(hash);
      transactions.push(item);
    }
    if (!page.nextPageParams) return { address: address.toLowerCase(), pages, transactions };
    pageParams = page.nextPageParams;
  }
}

function parseArgs(argv) {
  const args = { json: false, manifest: DEFAULT_MANIFEST };
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index];
    if (value === "--json") args.json = true;
    else if (value === "--self-check") args.selfCheck = true;
    else if (value === "--help" || value === "-h") args.help = true;
    else if (value === "--rpc-url" || value === "--block" || value === "--manifest" || value === "--max-loans") {
      const next = argv[index + 1];
      if (!next || next.startsWith("--")) throw new Error(`${value} needs a value`);
      index += 1;
      if (value === "--rpc-url") args.rpcUrl = next;
      if (value === "--block") args.block = next;
      if (value === "--manifest") args.manifest = resolve(process.cwd(), next);
      if (value === "--max-loans") args.maxLoans = next;
    } else {
      throw new Error(`Unknown argument: ${value}`);
    }
  }
  return args;
}

function loadManifest(path = DEFAULT_MANIFEST) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function validateManifest(manifest) {
  if (manifest?.schemaVersion !== 1) throw new Error("Unsupported manifest schemaVersion");
  if (manifest.network?.chainId !== 207) throw new Error("Manifest chainId must be 207");
  if (!Number.isInteger(manifest.network?.observedBlock) || manifest.network.observedBlock <= 0) throw new Error("Manifest observedBlock must be a positive integer");
  if (!Number.isInteger(manifest.network?.observedBlockTimestamp) || manifest.network.observedBlockTimestamp <= 0) throw new Error("Manifest observedBlockTimestamp must be a positive integer");
  if (!Number.isInteger(manifest.network?.eventScanStartBlock) || manifest.network.eventScanStartBlock < 0) throw new Error("Manifest eventScanStartBlock must be a non-negative integer");
  if (!Array.isArray(manifest.pools) || manifest.pools.length !== 10) throw new Error("Manifest must list exactly ten pools");
  const addresses = [
    ...Object.values(manifest.contracts ?? {}).map((item) => item.address),
    ...Object.values(manifest.tokens ?? {}).map((item) => item.address),
    ...manifest.pools.map((item) => item.address),
  ];
  if (addresses.some((address) => !ADDRESS_RE.test(address))) throw new Error("Manifest contains an invalid address");
  if (new Set(addresses.map((address) => address.toLowerCase())).size !== addresses.length) throw new Error("Manifest contains duplicate addresses");
  for (const pool of manifest.pools) {
    if (!pool.id || !pool.config || !pool.loanToken || !pool.collateralToken) throw new Error(`Incomplete pool manifest: ${pool.id ?? "unknown"}`);
    for (const key of ["loanTenor", "maxLoanPerColl", "r1", "r2", "liquidityBnd1", "liquidityBnd2", "minLoan", "creatorFee", "minLiquidity", "rewardCoefficient"]) {
      if (pool.config[key] === undefined) throw new Error(`Pool ${pool.id} is missing config.${key}`);
    }
  }
  return manifest;
}

// Retry-After is either a number of seconds or an HTTP date.
const HTTP_DATE_RE = /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d{2}:\d{2}:\d{2} GMT$/;

function retryAfterMs(value, now = Date.now()) {
  const text = String(value ?? "").trim();
  if (/^\d+$/.test(text)) return Number(text) * 1_000;
  const date = HTTP_DATE_RE.test(text) ? Date.parse(text) : NaN;
  return Number.isNaN(date) ? 0 : Math.max(0, date - now);
}

function backoffWithJitter(attempt, baseMs, maxMs) {
  return Math.ceil(Math.min(baseMs * 2 ** (attempt - 1), maxMs) * (1 + Math.random() / 4));
}

// Remote text can end up in a public job log. Keep it on one line, and break the
// markers that GitHub Actions reads as commands.
function oneLine(value) {
  return String(value).replace(/[\s\p{Cc}\p{Zl}\p{Zp}]+/gu, " ").replaceAll("::", ": :").replaceAll("##[", "## [").trim().slice(0, 500);
}

const isQuantity = (value) => typeof value === "string" && /^0x[0-9a-f]+$/i.test(value);

// Every RPC method this script may use, all of them reads, with a check that the
// result can be an answer to the request. Only a receipt or a block may be null.
const RPC_RESULT_CHECKS = {
  eth_blockNumber: isQuantity,
  eth_call: validHex,
  eth_chainId: isQuantity,
  eth_getBlockByNumber: (result, [number]) => result === null
    || (isPlainObject(result) && isQuantity(result.number) && BigInt(result.number) === BigInt(number) && isQuantity(result.timestamp) && validHash(result.hash)),
  eth_getCode: validHex,
  eth_getLogs: (result) => Array.isArray(result) && result.every(isPlainObject),
  eth_getTransactionReceipt: (result, [hash]) => result === null
    || (isPlainObject(result) && Array.isArray(result.logs) && isQuantity(result.blockNumber) && validHash(result.transactionHash) && result.transactionHash.toLowerCase() === hash.toLowerCase()),
};

// A JSON-RPC error that the caller said it can handle.
class RpcError extends Error {
  constructor(code, message) {
    super(`RPC ${code}: ${message}`);
    this.code = code;
    this.rpcMessage = message;
  }
}

// go-vinu sends code 3 only for a revert that returned data, and its text always
// starts with "execution reverted". Other EVM failures, a revert without data
// included, use its default code -32000, and so do timeouts and database errors.
// So match the texts in its core/vm/errors.go.
const EVM_FAILURE_RE = /^(execution reverted(: .*)?|out of gas|contract creation code storage out of gas|max call depth exceeded|insufficient balance for transfer|contract address collision|max (code|initcode) size exceeded|invalid jump destination|write protection|return data out of bounds|gas uint64 overflow|invalid code: must not begin with 0xef|stack underflow \(.*\)|stack limit reached .*|invalid opcode: .*)$/s;
const isEvmFailure = ({ code, rpcMessage }) => (code === 3 && rpcMessage.startsWith("execution reverted")) || (code === -32000 && EVM_FAILURE_RE.test(rpcMessage));
// trie/errors.go: the node does not hold the state for the requested block.
const isMissingTrieNode = ({ code, rpcMessage }) => code === -32000 && /^missing trie node\b/.test(rpcMessage);
// The node refuses a range with more matching logs than its limit.
const isTooManyResults = ({ code, rpcMessage }) => code === -32000 && /^query returned too many results\b/.test(rpcMessage);
// go-vinu has no such error. Gateways in front of a node use these.
const isRateLimit = (error) => !isEvmFailure(error) && (error.code === -32005 || error.code === 429 || /rate.?limit|too many requests/i.test(error.rpcMessage));

class RpcClient {
  constructor(url, {
    timeoutMs = RPC_TIMEOUT_MS,
    totalMs = RPC_TOTAL_MS,
    maxAttempts = RPC_MAX_ATTEMPTS,
    backoffMs = RPC_BACKOFF_MS,
    fetchImpl = globalThis.fetch,
  } = {}) {
    const parsed = new URL(url);
    if (!/^https?:$/.test(parsed.protocol) || parsed.username || parsed.password) throw new Error("RPC URL must be an https/http URL without credentials");
    this.requestUrl = parsed.toString();
    this.url = safeRpcOrigin(parsed);
    this.timeoutMs = timeoutMs;
    this.totalMs = totalMs;
    this.deadline = Date.now() + totalMs;
    this.maxAttempts = maxAttempts;
    this.backoffMs = backoffMs;
    this.fetchImpl = fetchImpl;
    this.nextId = 1;
    this.resumeAt = 0;
    this.waitedMs = 0;
    this.requestsSent = 0;
    this.http429s = 0;
    this.rpcRateLimits = 0;
    this.retries = 0;
    this.failure = undefined;
    this.stop = new AbortController();
  }

  // The first failed read ends the run. Callers that catch request errors cannot
  // hide it, because later requests and assertReadable() throw it again.
  fail(message) {
    this.failure ??= new Error(message);
    // The rest of a pause that ends early was not waited.
    this.waitedMs -= Math.max(0, this.resumeAt - Date.now());
    this.resumeAt = 0;
    this.stop.abort();
    return this.failure;
  }

  // Counts only: this line goes to public logs.
  summary() {
    return `RPC requests ${this.requestsSent}, HTTP 429 answers ${this.http429s}, JSON-RPC rate limits ${this.rpcRateLimits}, retries ${this.retries}, total wait ${(this.waitedMs / 1_000).toFixed(1)}s`;
  }

  assertReadable() {
    if (this.failure) throw this.failure;
  }

  // Requests that run in parallel share one pause, so none of them calls the
  // endpoint before the time it asked for.
  pauseUntil(time) {
    if (time <= this.resumeAt) return;
    this.waitedMs += time - Math.max(Date.now(), this.resumeAt);
    this.resumeAt = time;
  }

  async waitForRateLimit() {
    while (!this.failure && Date.now() < this.resumeAt) {
      // fail() ends the wait early, and assertReadable() then reports why.
      await timers.setTimeout(this.resumeAt - Date.now(), undefined, { signal: this.stop.signal }).catch(() => {});
    }
    this.assertReadable();
  }

  async post(method, body, timeoutMs) {
    try {
      const response = await this.fetchImpl(this.requestUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (response.ok) return { response, payload: await response.json() };
      // The body is not needed, and failing to discard it changes nothing.
      response.body?.cancel().catch(() => {});
      return { response };
    } catch (error) {
      throw this.fail(`RPC ${method} could not be read: ${error.message}`);
    }
  }

  // Returns a checked result, or throws and ends the run. The one exception is a
  // JSON-RPC error that isExpected accepts: that is thrown for the caller.
  async request(method, params, isExpected = () => false) {
    const isValidResult = RPC_RESULT_CHECKS[method];
    if (!isValidResult) throw this.fail(`RPC method ${method} is not on the list of reads`);
    const body = JSON.stringify({ jsonrpc: "2.0", id: this.nextId++, method, params });
    for (let attempt = 1; ; attempt += 1) {
      await this.waitForRateLimit();
      const remainingMs = this.deadline - Date.now();
      if (remainingMs <= 0) throw this.fail(`RPC reads exceeded the total limit of ${this.totalMs}ms`);
      this.requestsSent += 1;
      if (attempt > 1) this.retries += 1;
      const { response, payload } = await this.post(method, body, Math.min(this.timeoutMs, remainingMs));
      let limit;
      if (response.status === 429) {
        this.http429s += 1;
        limit = "RPC HTTP 429";
      } else if (!response.ok) {
        throw this.fail(`RPC HTTP ${response.status}`);
      } else if (isPlainObject(payload) && Number.isInteger(payload.error?.code)) {
        const error = new RpcError(payload.error.code, String(payload.error.message ?? ""));
        if (!isRateLimit(error)) throw isExpected(error) ? error : this.fail(`${error.message} (${method})`);
        this.rpcRateLimits += 1;
        limit = error.message;
      } else if (isPlainObject(payload) && (payload.error ?? null) === null && isValidResult(payload.result, params)) {
        return payload.result;
      } else {
        throw this.fail(`RPC ${method} returned an invalid answer`);
      }
      if (attempt >= this.maxAttempts) throw this.fail(`${limit}: still rate limited after ${attempt} attempts of ${method}`);
      const resumeAt = Date.now() + Math.max(backoffWithJitter(attempt, this.backoffMs, RPC_MAX_BACKOFF_MS), retryAfterMs(response.headers.get("retry-after")));
      if (resumeAt >= this.deadline) throw this.fail(`${limit}: the next retry of ${method} would exceed the total limit of ${this.totalMs}ms`);
      this.pauseUntil(resumeAt);
    }
  }

  call(address, signature, args, tag, isExpected) {
    return this.request("eth_call", [{ to: address, data: callData(signature, args) }, tag], isExpected);
  }
}

async function readCall(rpc, address, signature, args, tag) {
  return rpc.call(address, signature, args, tag);
}

async function readUint(rpc, address, signature, args, tag) {
  return decodeWord(await readCall(rpc, address, signature, args, tag));
}

async function readAddress(rpc, address, signature, args, tag) {
  return decodeAddress(await readCall(rpc, address, signature, args, tag));
}

async function readBool(rpc, address, signature, args, tag) {
  return decodeBool(await readCall(rpc, address, signature, args, tag));
}

function sameAddress(left, right) {
  return String(left).toLowerCase() === String(right).toLowerCase();
}

function addFinding(findings, severity, code, scope, expected, actual) {
  findings.push({ severity, code, scope, expected, actual });
}

function compare(findings, scope, expected, actual, code = "RECONCILIATION_MISMATCH") {
  const expectedText = typeof expected === "bigint" ? expected.toString() : expected;
  const actualText = typeof actual === "bigint" ? actual.toString() : actual;
  const matches = typeof expected === "string" && ADDRESS_RE.test(expected) && typeof actual === "string" && ADDRESS_RE.test(actual)
    ? sameAddress(expected, actual)
    : String(expectedText) === String(actualText);
  if (!matches) addFinding(findings, "error", code, scope, expectedText, actualText);
}

async function readToken(rpc, token, tag, findings) {
  const code = await rpc.request("eth_getCode", [token.address, tag]);
  if (code === "0x") addFinding(findings, "error", "MISSING_CODE", `token.${token.symbol}.bytecode`, "deployed bytecode", "0x");
  const decimalsData = await readCall(rpc, token.address, "decimals()", [], tag);
  if (stripHex(decimalsData).length < 64) throw new Error(`Empty decimals() response for ${token.symbol} at ${token.address}`);
  const actual = {
    address: token.address,
    runtimeBytes: hexBytes(code).length,
    runtimeKeccak: keccak256(hexBytes(code)),
    decimals: Number(decodeWord(decimalsData)),
  };
  compare(findings, `token.${token.symbol}.runtimeBytes`, token.runtimeBytes, actual.runtimeBytes);
  compare(findings, `token.${token.symbol}.runtimeKeccak`, token.runtimeKeccak.toLowerCase(), actual.runtimeKeccak);
  compare(findings, `token.${token.symbol}.decimals`, token.decimals, actual.decimals);
  return actual;
}

async function readRuntime(rpc, item, scope, tag, findings) {
  const code = await rpc.request("eth_getCode", [item.address, tag]);
  const actual = { runtimeBytes: hexBytes(code).length, runtimeKeccak: keccak256(hexBytes(code)) };
  if (code === "0x") addFinding(findings, "error", "MISSING_CODE", `${scope}.bytecode`, "deployed bytecode", "0x");
  compare(findings, `${scope}.runtimeBytes`, item.runtimeBytes, actual.runtimeBytes);
  compare(findings, `${scope}.runtimeKeccak`, item.runtimeKeccak.toLowerCase(), actual.runtimeKeccak);
  return actual;
}

function textValue(value) {
  return typeof value === "string" ? value : value.toString();
}

function validateLog(log, filter, fromBlock, toBlock) {
  if (!isPlainObject(log)) throw new Error("it is not an object");
  if (!filter.address.some((address) => sameAddress(address, log.address))) throw new Error("it has an unexpected emitter");
  if (!isQuantity(log.blockNumber)) throw new Error("blockNumber is invalid");
  if (BigInt(log.blockNumber) < fromBlock || BigInt(log.blockNumber) > toBlock) throw new Error("blockNumber is outside the requested range");
  if (!validHash(log.blockHash)) throw new Error("blockHash is invalid");
  if (!validHash(log.transactionHash)) throw new Error("transactionHash is invalid");
  if (!isQuantity(log.logIndex)) throw new Error("logIndex is invalid");
  if (log.removed !== undefined && log.removed !== false) throw new Error("it was removed");
  if (!validHex(log.data) || !Array.isArray(log.topics) || !log.topics.every(validHash)) throw new Error("ABI fields are invalid");
  if (!filter.topics.every((wanted, index) => wanted === null || wanted.some((topic) => topic.toLowerCase() === log.topics[index]?.toLowerCase()))) throw new Error("it has unexpected topics");
}

const logId = ({ transactionHash, logIndex }) => `${transactionHash.toLowerCase()}:${BigInt(logIndex)}`;

// Reads all logs of a filter up to a block, in ranges that the public RPC accepts. A
// range with too many logs for one answer is halved. An invalid log ends the run: the
// read did not give valid data.
async function scanLogs(rpc, manifest, toBlockHex, filter, budget) {
  const firstBlock = BigInt(manifest.network.eventScanStartBlock);
  const lastBlock = BigInt(toBlockHex);
  const size = BigInt(EVENT_CHUNK_SIZE);
  if (firstBlock > lastBlock) throw new Error(`Event range starts after block ${lastBlock}`);
  const chunks = Number((lastBlock - firstBlock) / size) + 1;
  if (chunks > MAX_EVENT_CHUNKS) throw new Error(`Event scan cap exceeded at ${chunks} chunks`);
  const logs = [];
  const seen = new Set();
  let requests = 0;
  const readRange = async (start, end) => {
    consumeAnalyticsBudget(budget);
    requests += 1;
    if (requests > MAX_EVENT_CHUNKS) throw rpc.fail(`Event scan cap exceeded at ${requests} requests`);
    let answer;
    try {
      answer = await rpc.request("eth_getLogs", [{ ...filter, fromBlock: blockTag(start.toString()), toBlock: blockTag(end.toString()) }], isTooManyResults);
    } catch (error) {
      if (!(error instanceof RpcError)) throw error;
      if (start === end) throw rpc.fail(`Block ${start} alone has too many logs for one answer: ${error.message}`);
      const middle = (start + end) / 2n;
      await readRange(start, middle);
      await readRange(middle + 1n, end);
      return;
    }
    for (const log of answer) {
      try {
        validateLog(log, filter, start, end);
        if (seen.has(logId(log))) throw new Error("it was returned more than once");
      } catch (error) {
        throw rpc.fail(`Event log ${logs.length} is invalid: ${error.message}`);
      }
      seen.add(logId(log));
      logs.push(log);
    }
  };
  for (let start = firstBlock; start <= lastBlock; start += size) {
    await readRange(start, start + size - 1n < lastBlock ? start + size - 1n : lastBlock);
  }
  return { range: { fromBlock: Number(firstBlock), toBlock: Number(lastBlock), chunkSize: EVENT_CHUNK_SIZE, chunks }, logs };
}

// Every event the report uses, in one scan.
function scanContractEvents(rpc, manifest, toBlockHex) {
  return scanLogs(rpc, manifest, toBlockHex, {
    address: [manifest.contracts.controller.address, ...manifest.pools.map((pool) => pool.address)],
    topics: [[NEW_SUB_POOL_TOPIC, ADD_LIQUIDITY_TOPIC, BORROW_TOPIC, REPAY_TOPIC, ...ANALYTICS_CONTROLLER_TOPICS]],
  });
}

const logsWithTopic = (scan, topic) => scan.logs.filter((log) => log.topics[0].toLowerCase() === topic);

function decodeNewSubPoolEvents(scan, manifest, findings) {
  const expected = new Map(manifest.pools.map((pool) => [pool.address.toLowerCase(), pool]));
  const controllerAddress = manifest.contracts.controller.address;
  const seen = new Map();
  const records = [];
  for (const log of logsWithTopic(scan, NEW_SUB_POOL_TOPIC)) {
    const address = String(log.address).toLowerCase();
    if (!expected.has(address)) continue;
    let parsed;
    try {
      parsed = NEW_SUB_POOL_INTERFACE.parseLog({ topics: log.topics, data: log.data });
    } catch (error) {
      addFinding(findings, "error", "EVENT_DECODE_FAILED", "events.log", "NewSubPool ABI", error.message);
      continue;
    }
    const args = parsed.args;
    const event = {
      pool: String(log.address).toLowerCase(),
      block: Number(BigInt(log.blockNumber)),
      transactionHash: String(log.transactionHash).toLowerCase(),
      loanToken: String(args.loanCcyToken).toLowerCase(),
      collateralToken: String(args.collCcyToken).toLowerCase(),
      loanTenor: textValue(args.loanTenor),
      maxLoanPerColl: textValue(args.maxLoanPerColl),
      r1: textValue(args.r1),
      r2: textValue(args.r2),
      liquidityBnd1: textValue(args.liquidityBnd1),
      liquidityBnd2: textValue(args.liquidityBnd2),
      minLoan: textValue(args.minLoan),
      creatorFee: textValue(args.creatorFee),
      poolController: String(args.poolController).toLowerCase(),
      rewardCoefficient: textValue(args.rewardCoefficient),
    };
    if (!sameAddress(event.poolController, controllerAddress)) continue;
    const pool = expected.get(address);
    const count = (seen.get(address) ?? 0) + 1;
    seen.set(address, count);
    if (count > 1) addFinding(findings, "error", "DUPLICATE_NEW_SUBPOOL", `events.${pool.id}`, 1, count);

    compare(findings, `${pool.id}.event.block`, pool.creationBlock, event.block, "NEW_SUBPOOL_MISMATCH");
    compare(findings, `${pool.id}.event.transactionHash`, pool.creationTxHash.toLowerCase(), event.transactionHash, "NEW_SUBPOOL_MISMATCH");
    compare(findings, `${pool.id}.event.loanToken`, manifest.tokens[pool.loanToken].address, event.loanToken, "NEW_SUBPOOL_MISMATCH");
    compare(findings, `${pool.id}.event.collateralToken`, manifest.tokens[pool.collateralToken].address, event.collateralToken, "NEW_SUBPOOL_MISMATCH");
    for (const key of ["loanTenor", "maxLoanPerColl", "r1", "r2", "liquidityBnd1", "liquidityBnd2", "minLoan", "creatorFee", "rewardCoefficient"]) {
      compare(findings, `${pool.id}.event.${key}`, pool.config[key], event[key], "NEW_SUBPOOL_MISMATCH");
    }
    compare(findings, `${pool.id}.event.poolController`, controllerAddress, event.poolController, "NEW_SUBPOOL_MISMATCH");
    records.push(event);
  }

  if (records.length !== manifest.pools.length) addFinding(findings, "error", "NEW_SUBPOOL_INVENTORY_MISMATCH", "events.count", manifest.pools.length, records.length);
  for (const pool of manifest.pools) {
    if (!seen.has(pool.address.toLowerCase())) addFinding(findings, "error", "MISSING_NEW_SUBPOOL", `events.${pool.id}`, "one event", 0);
  }
  return { ...scan.range, topic: NEW_SUB_POOL_TOPIC, records };
}

function decodeControllerEvents(scan, manifest) {
  const snapshots = [];
  const claims = [];
  const rewards = [];
  const depositedVoteTokens = [];
  const withdrawnVoteTokens = [];
  for (const log of scan.logs) {
    if (!sameAddress(log.address, manifest.contracts.controller.address) || !ANALYTICS_CONTROLLER_TOPICS.includes(log.topics[0].toLowerCase())) continue;
    const parsed = ANALYTICS_CONTROLLER_INTERFACE.parseLog(log);
    const base = {
      block: Number(BigInt(log.blockNumber)),
      transactionHash: String(log.transactionHash).toLowerCase(),
    };
    if (parsed.name === "TokenSnapshotPerformed") {
      snapshots.push({
        ...base,
        token: String(parsed.args.tokenId).toLowerCase(),
        snapshotIndex: textValue(parsed.args.tokenSnapshotIdx),
        collectedRevenue: textValue(parsed.args.collectedRevenue),
      });
    } else if (parsed.name === "TokenClaimed") {
      claims.push({
        ...base,
        token: String(parsed.args.tokenId).toLowerCase(),
        account: String(parsed.args.account).toLowerCase(),
        amount: textValue(parsed.args.amount),
        totalClaimedRevenue: textValue(parsed.args.totalClaimedRevenue),
      });
    } else if (parsed.name === "Reward") {
      rewards.push({
        ...base,
        account: String(parsed.args.account).toLowerCase(),
        amount: textValue(parsed.args.amount),
      });
    } else if (parsed.name === "DepositedVoteToken") {
      depositedVoteTokens.push({
        ...base,
        account: String(parsed.args.account).toLowerCase(),
        amount: textValue(parsed.args.amount),
        newBalance: textValue(parsed.args.newBalance),
        newTotalSupply: textValue(parsed.args.newTotalSupply),
      });
    } else if (parsed.name === "WithdrawnVoteToken") {
      withdrawnVoteTokens.push({
        ...base,
        account: String(parsed.args.account).toLowerCase(),
        amount: textValue(parsed.args.amount),
      });
    }
  }
  return {
    ...scan.range,
    topics: ANALYTICS_CONTROLLER_TOPICS,
    snapshots,
    claims,
    rewards,
    depositedVoteTokens,
    withdrawnVoteTokens,
  };
}

function decodeLoanEvents(scan, manifest) {
  const decode = (topic) => logsWithTopic(scan, topic).flatMap((log) => {
    const pool = manifest.pools.find((item) => sameAddress(item.address, log.address));
    if (!pool) return [];
    const { args } = ANALYTICS_POOL_INTERFACE.parseLog(log);
    return [{ pool, log, transactionHash: log.transactionHash.toLowerCase(), block: Number(BigInt(log.blockNumber)), borrower: String(args.borrower).toLowerCase(), loanIdx: textValue(args.loanIdx), collateral: args.collateral === undefined ? undefined : BigInt(args.collateral.toString()) }];
  });
  return { borrows: decode(BORROW_TOPIC), repays: decode(REPAY_TOPIC) };
}

function parseAnalyticsTransaction(iface, item) {
  try {
    return iface.parseTransaction({ data: item.raw_input });
  } catch (_error) {
    return undefined;
  }
}

function decodeLpOwners(logs, manifest, findings) {
  const expectedPools = new Map(manifest.pools.map((pool) => [pool.address.toLowerCase(), pool]));
  const owners = new Map(manifest.pools.map((pool) => [pool.address.toLowerCase(), new Set()]));
  let records = 0;
  for (const log of logs) {
    const poolAddress = String(log.address).toLowerCase();
    const pool = expectedPools.get(poolAddress);
    if (!pool) {
      addFinding(findings, "error", "UNEXPECTED_LP_EVENT_POOL", `lpEvents.${poolAddress}`, "manifest pool", poolAddress);
      continue;
    }
    try {
      const parsed = LP_INTERFACE.parseLog({ topics: log.topics, data: log.data });
      const owner = String(parsed.args.lp).toLowerCase();
      if (!ADDRESS_RE.test(owner)) throw new Error("invalid LP address");
      owners.get(poolAddress).add(owner);
      records += 1;
    } catch (error) {
      addFinding(findings, "error", "LP_EVENT_DECODE_FAILED", `lpEvents.${pool.id}`, "AddLiquidity ABI", error.message);
    }
  }
  return { owners, records };
}

function lpEntitlement(totalLiquidity, minLiquidity, totalLpShares, currentShares) {
  if (currentShares < 0n || totalLpShares < 0n || currentShares > totalLpShares) throw new Error("LP shares are outside the pool total");
  if (totalLpShares === 0n) {
    if (currentShares !== 0n) throw new Error("nonzero LP shares with zero pool share supply");
    return 0n;
  }
  if (totalLiquidity < minLiquidity) throw new Error("pool liquidity is below its reserved minimum");
  return ((totalLiquidity - minLiquidity) * currentShares) / totalLpShares;
}

async function simulateLpExit(rpc, owner, poolAddress, currentShares, earliestRemove, blockTimestamp, tag, scope, findings) {
  if (blockTimestamp < earliestRemove) return { status: "TIMELOCKED", error: undefined };
  const ownerCode = await rpc.request("eth_getCode", [owner, tag]);
  if (String(ownerCode).toLowerCase() !== "0x") {
    addFinding(findings, "warning", "LP_CONTRACT_OWNER_EXIT_UNAVAILABLE", scope, "EOA owner with empty code", "non-empty bytecode");
    return { status: "UNAVAILABLE", error: "LP owner is a contract; execution reachability is unavailable" };
  }
  try {
    await rpc.request("eth_call", [{
      from: owner,
      to: poolAddress,
      data: callData("removeLiquidity(address,uint128)", [
        { type: "address", value: owner },
        { type: "uint128", value: currentShares },
      ]),
    }, tag], isEvmFailure);
    return { status: "SUCCESS", error: undefined };
  } catch (error) {
    if (!(error instanceof RpcError)) throw error;
    addFinding(findings, "error", "FULL_EXIT_SIMULATION_FAILED", scope, "successful owner full exit", error.message);
    return { status: "REVERTED", error: error.message };
  }
}

async function readLpPositions(rpc, manifest, poolReports, tag, blockTimestamp, scan, findings) {
  const eventReport = { ...scan.range, topic: ADD_LIQUIDITY_TOPIC, ...decodeLpOwners(logsWithTopic(scan, ADD_LIQUIDITY_TOPIC), manifest, findings) };
  const reportsByAddress = new Map(poolReports.map((pool) => [pool.address.toLowerCase(), pool]));
  const byPool = [];
  const historicalOwnerSet = new Set();
  let currentPositions = 0;

  for (const pool of manifest.pools) {
    const address = pool.address.toLowerCase();
    const poolReport = reportsByAddress.get(address);
    const historicalOwners = [...(eventReport.owners.get(address) ?? [])].sort();
    historicalOwners.forEach((owner) => historicalOwnerSet.add(owner));
    const positions = [];
    let observedShares = 0n;
    let observedEntitlement = 0n;

    for (const owner of historicalOwners) {
      const data = await readCall(rpc, pool.address, "getLpInfo(address)", [{ type: "address", value: owner }], tag);
      const decoded = LP_INTERFACE.decodeFunctionResult("getLpInfo", data);
      const sharesOverTime = decoded.sharesOverTime.map((value) => BigInt(value.toString()));
      const currentShares = sharesOverTime.length ? sharesOverTime[sharesOverTime.length - 1] : 0n;
      if (currentShares === 0n) continue;

      const fromLoanIdx = BigInt(decoded.fromLoanIdx.toString());
      const earliestRemove = BigInt(decoded.earliestRemove.toString());
      const lastTrackedLiquidity = await readUint(rpc, pool.address, "lastTrackedLiquidity(address)", [{ type: "address", value: owner }], tag);
      let entitlement = 0n;
      try {
        entitlement = lpEntitlement(
          BigInt(poolReport.config.totalLiquidity),
          BigInt(poolReport.config.minLiquidity),
          BigInt(poolReport.config.totalLpShares),
          currentShares,
        );
      } catch (error) {
        addFinding(findings, "error", "LP_ENTITLEMENT_INVALID", `${pool.id}.${owner}`, "valid pro-rata position", error.message);
      }

      const fullExit = await simulateLpExit(rpc, owner, pool.address, currentShares, earliestRemove, blockTimestamp, tag, `${pool.id}.${owner}`, findings);

      observedShares += currentShares;
      observedEntitlement += entitlement;
      currentPositions += 1;
      positions.push({
        owner,
        currentShares: currentShares.toString(),
        lastTrackedLiquidity: lastTrackedLiquidity.toString(),
        entitlement: entitlement.toString(),
        fromLoanIdx: fromLoanIdx.toString(),
        nextLoanIdx: String(poolReport.config.nextLoanIdx),
        claimPrefixEmpty: fromLoanIdx === BigInt(poolReport.config.nextLoanIdx),
        earliestRemove: earliestRemove.toString(),
        fullExit,
      });
    }

    const totalLpShares = BigInt(poolReport.config.totalLpShares);
    compare(findings, `${pool.id}.lpPositions.currentShares`, totalLpShares, observedShares, "LP_SHARE_RECONCILIATION_MISMATCH");
    const availableLiquidity = totalLpShares === 0n
      ? 0n
      : BigInt(poolReport.config.totalLiquidity) - BigInt(poolReport.config.minLiquidity);
    const roundingResidual = availableLiquidity - observedEntitlement;
    if (roundingResidual < 0n || roundingResidual > BigInt(positions.length)) {
      addFinding(findings, "error", "LP_ENTITLEMENT_RECONCILIATION_MISMATCH", `${pool.id}.lpPositions.entitlement`, `rounding residual 0..${positions.length}`, roundingResidual);
    }
    byPool.push({
      id: pool.id,
      address: pool.address,
      historicalOwners: historicalOwners.length,
      currentPositions: positions.length,
      observedShares: observedShares.toString(),
      totalLpShares: totalLpShares.toString(),
      observedEntitlement: observedEntitlement.toString(),
      availableLiquidity: availableLiquidity.toString(),
      roundingResidual: roundingResidual.toString(),
      positions,
    });
  }

  const lpPositions = {
    events: {
      fromBlock: eventReport.fromBlock,
      toBlock: eventReport.toBlock,
      chunkSize: eventReport.chunkSize,
      chunks: eventReport.chunks,
      topic: eventReport.topic,
      records: eventReport.records,
    },
    historicalOwners: historicalOwnerSet.size,
    currentPositions,
    pools: byPool,
  };
  return { lpPositions, lpOwners: [...historicalOwnerSet] };
}

async function readPool(rpc, pool, manifest, tag, blockTimestamp, maxLoans, findings) {
  const [poolInfoData, rateData, minLiquidity, collateralDecimals, paused, loanCode] = await Promise.all([
    readCall(rpc, pool.address, "getPoolInfo()", [], tag),
    readCall(rpc, pool.address, "getRateParams()", [], tag),
    readUint(rpc, pool.address, "minLiquidity()", [], tag),
    readUint(rpc, pool.address, "collTokenDecimals()", [], tag),
    readBool(rpc, pool.address, "paused()", [], tag),
    rpc.request("eth_getCode", [pool.address, tag]),
  ]);
  const poolInfo = {
    loanToken: decodeAddress(poolInfoData, 0),
    collateralToken: decodeAddress(poolInfoData, 1),
    maxLoanPerColl: decodeWord(poolInfoData, 2),
    minLoan: decodeWord(poolInfoData, 3),
    loanTenor: decodeWord(poolInfoData, 4),
    totalLiquidity: decodeWord(poolInfoData, 5),
    totalLpShares: decodeWord(poolInfoData, 6),
    rewardCoefficient: decodeWord(poolInfoData, 7),
    nextLoanIdx: decodeWord(poolInfoData, 8),
  };
  const rate = {
    liquidityBnd1: decodeWord(rateData, 0),
    liquidityBnd2: decodeWord(rateData, 1),
    r1: decodeWord(rateData, 2),
    r2: decodeWord(rateData, 3),
  };
  const expectedLoan = manifest.tokens[pool.loanToken].address;
  const expectedCollateral = manifest.tokens[pool.collateralToken].address;
  compare(findings, `${pool.id}.loanToken`, expectedLoan, poolInfo.loanToken);
  compare(findings, `${pool.id}.collateralToken`, expectedCollateral, poolInfo.collateralToken);
  for (const key of ["maxLoanPerColl", "minLoan", "loanTenor", "rewardCoefficient"]) compare(findings, `${pool.id}.config.${key}`, pool.config[key], poolInfo[key]);
  for (const key of ["liquidityBnd1", "liquidityBnd2", "r1", "r2"]) compare(findings, `${pool.id}.config.${key}`, pool.config[key], rate[key]);
  compare(findings, `${pool.id}.config.minLiquidity`, pool.config.minLiquidity, minLiquidity);
  compare(findings, `${pool.id}.declaredCollateralDecimals`, pool.declaredCollateralDecimals, collateralDecimals);

  const expectedController = manifest.contracts.controller.address;
  const actualController = await readAddress(rpc, pool.address, "poolController()", [], tag);
  compare(findings, `${pool.id}.poolController`, expectedController, actualController);
  const whitelisted = await readBool(rpc, expectedController, "poolWhitelisted(address)", [{ type: "address", value: pool.address }], tag);
  if (!whitelisted) addFinding(findings, "error", "POOL_NOT_WHITELISTED", `${pool.id}.poolWhitelisted`, true, false);

  const actualLoanToken = Object.values(manifest.tokens).find((token) => sameAddress(token.address, poolInfo.loanToken));
  const actualCollateralToken = Object.values(manifest.tokens).find((token) => sameAddress(token.address, poolInfo.collateralToken));
  if (!actualLoanToken) addFinding(findings, "error", "UNKNOWN_LOAN_TOKEN", `${pool.id}.loanToken`, "manifest token", poolInfo.loanToken);
  if (!actualCollateralToken) addFinding(findings, "error", "UNKNOWN_COLLATERAL_TOKEN", `${pool.id}.collateralToken`, "manifest token", poolInfo.collateralToken);
  const loanBalance = await readUint(rpc, poolInfo.loanToken, "balanceOf(address)", [{ type: "address", value: pool.address }], tag);
  const collateralBalance = await readUint(rpc, poolInfo.collateralToken, "balanceOf(address)", [{ type: "address", value: pool.address }], tag);
  const tokenDecimals = actualCollateralToken?.decimals;
  if (tokenDecimals !== undefined && Number(collateralDecimals) !== tokenDecimals) {
    addFinding(findings, "warning", "DECLARED_COLLATERAL_DECIMALS_MISMATCH", `${pool.id}.collateralDecimals`, tokenDecimals, Number(collateralDecimals));
  }
  const runtimeBytes = hexBytes(loanCode).length;
  const runtimeKeccak = keccak256(hexBytes(loanCode));
  if (loanCode === "0x") addFinding(findings, "error", "MISSING_CODE", `${pool.id}.bytecode`, "deployed bytecode", "0x");
  compare(findings, `${pool.id}.runtimeBytes`, pool.runtimeBytes, runtimeBytes);
  compare(findings, `${pool.id}.runtimeKeccak`, pool.runtimeKeccak.toLowerCase(), runtimeKeccak);
  const loanCount = poolInfo.nextLoanIdx > 0n ? poolInfo.nextLoanIdx - 1n : 0n;
  if (loanCount > BigInt(maxLoans)) {
    addFinding(findings, "error", "LOAN_SCAN_CAP_EXCEEDED", `${pool.id}.loanCount`, `<= ${maxLoans}`, loanCount);
  }
  const loans = [];
  const limit = loanCount > BigInt(maxLoans) ? BigInt(maxLoans) : loanCount;
  for (let index = 1n; index <= limit; index += 1n) {
    const data = await readCall(rpc, pool.address, "loanIdxToLoanInfo(uint256)", [{ type: "uint256", value: index }], tag);
    const loan = {
      loanIdx: index.toString(),
      repayment: decodeWord(data, 0).toString(),
      collateral: decodeWord(data, 1).toString(),
      loanAmount: decodeWord(data, 2).toString(),
      totalLpShares: decodeWord(data, 3).toString(),
      expiry: Number(decodeWord(data, 4)),
      repaid: decodeBool(data, 5),
    };
    loan.borrower = await readAddress(rpc, pool.address, "loanIdxToBorrower(uint256)", [{ type: "uint256", value: index }], tag);
    const observedLoan = manifest.observedLoans?.find((item) => sameAddress(item.pool, pool.address) && String(item.loanIdx) === index.toString());
    if (observedLoan?.borrower) compare(findings, `${pool.id}.loan${index}.borrower`, observedLoan.borrower, loan.borrower, "OBSERVED_LOAN_BORROWER_MISMATCH");
    loans.push(loan);
  }
  const outstanding = loans.filter((loan) => !loan.repaid);
  const repaid = loans.filter((loan) => loan.repaid);
  const expiredUnrepaid = outstanding.filter((loan) => BigInt(loan.expiry) < blockTimestamp);
  const committedLoanAmount = outstanding.reduce((sum, loan) => sum + BigInt(loan.loanAmount), 0n);
  const settledRepayments = repaid.reduce((sum, loan) => sum + BigInt(loan.repayment), 0n);
  const defaultedCollateral = expiredUnrepaid.reduce((sum, loan) => sum + BigInt(loan.collateral), 0n);
  const activeUnrepaid = outstanding.filter((loan) => BigInt(loan.expiry) >= blockTimestamp);
  const activeCollateral = activeUnrepaid.reduce((sum, loan) => sum + BigInt(loan.collateral), 0n);
  const expiredCollateral = defaultedCollateral;
  const loanBalanceMinusAvailable = loanBalance - poolInfo.totalLiquidity;
  const scanComplete = loanCount <= BigInt(maxLoans);
  const remainingDefaultCollateral = collateralBalance - activeCollateral;
  const claimedDefaultCollateral = expiredCollateral - remainingDefaultCollateral;
  const remainingRepaymentReserve = loanBalanceMinusAvailable;
  const claimedOrReinvestedRepayments = settledRepayments - remainingRepaymentReserve;
  if (scanComplete) {
    if (collateralBalance < activeCollateral) addFinding(findings, "error", "ACTIVE_COLLATERAL_UNFUNDED", `${pool.id}.collateralBalance`, `>= ${activeCollateral}`, collateralBalance);
    if (collateralBalance > activeCollateral + expiredCollateral) addFinding(findings, "error", "COLLATERAL_BALANCE_EXCEEDS_LOAN_STATE", `${pool.id}.collateralBalance`, `<= ${activeCollateral + expiredCollateral}`, collateralBalance);
    if (loanBalanceMinusAvailable < 0n) addFinding(findings, "error", "AVAILABLE_LIQUIDITY_UNFUNDED", `${pool.id}.loanBalance`, `>= ${poolInfo.totalLiquidity}`, loanBalance);
    if (loanBalanceMinusAvailable > settledRepayments) addFinding(findings, "error", "REPAYMENT_RESERVE_EXCEEDS_SETTLEMENTS", `${pool.id}.loanBalanceMinusAvailable`, `<= ${settledRepayments}`, loanBalanceMinusAvailable);
  }
  if (tag === `0x${BigInt(manifest.network.observedBlock).toString(16)}` && pool.stateAtObservation) {
    for (const key of ["totalLiquidity", "loanTokenBalance", "totalLpShares", "nextLoanIdx"]) {
      const actual = key === "loanTokenBalance" ? loanBalance : poolInfo[key];
      compare(findings, `${pool.id}.stateAtObservation.${key}`, pool.stateAtObservation[key], actual);
    }
  }
  return {
    id: pool.id,
    address: pool.address,
    runtimeBytes,
    runtimeKeccak,
    config: { ...poolInfo, ...rate, minLiquidity, collateralDecimals, poolController: actualController, whitelisted, paused },
    balances: { loanTokenAddress: poolInfo.loanToken, collateralTokenAddress: poolInfo.collateralToken, loanToken: loanBalance.toString(), collateralToken: collateralBalance.toString(), totalLiquidity: poolInfo.totalLiquidity.toString(), loanBalanceMinusAvailable: loanBalanceMinusAvailable.toString() },
    settlement: {
      activeCollateral: activeCollateral.toString(),
      expiredCollateral: expiredCollateral.toString(),
      remainingDefaultCollateral: remainingDefaultCollateral.toString(),
      claimedDefaultCollateral: claimedDefaultCollateral.toString(),
      remainingRepaymentReserve: remainingRepaymentReserve.toString(),
      claimedOrReinvestedRepayments: claimedOrReinvestedRepayments.toString(),
      scanComplete,
    },
    loans: {
      scanned: loans.length,
      outstanding: outstanding.length,
      repaid: repaid.length,
      expiredUnrepaid: expiredUnrepaid.length,
      committedLoanAmount: committedLoanAmount.toString(),
      settledRepayments: settledRepayments.toString(),
      defaultedCollateral: defaultedCollateral.toString(),
      records: loans,
    },
  };
}

function addBigInt(map, key, amount) {
  map.set(key, (map.get(key) ?? 0n) + amount);
}

function stringMap(map) {
  return Object.fromEntries([...map.entries()].map(([key, value]) => [key, value.toString()]));
}

// The sum of the amounts, of one token or of all.
function total(items, token) {
  return items.reduce((sum, item) => (token === undefined || sameAddress(item.token, token) ? sum + BigInt(item.amount) : sum), 0n);
}

function analyticsSource(manifest, block, retrievedAt) {
  const retrievalBlock = typeof block.number === "number" ? block.number : Number(BigInt(block.number));
  let apiBaseUrl = null;
  try {
    apiBaseUrl = safeExplorerApiUrl(manifest.network.explorerApiUrl);
  } catch (_error) {
    // Keep an unavailable report serializable without echoing an invalid URL.
  }
  return {
    api: "VinuChain RPC logs and state, VinuExplorer v2 transaction lists",
    apiBaseUrl,
    endpoints: [
      "/blocks/{number}",
      "/addresses/{address}/transactions",
    ],
    retrievedAt,
    retrievalBlock,
    retrievalBlockHash: block.hash,
    fixedAddresses: [manifest.contracts.controller.address, ...manifest.pools.map((pool) => pool.address)],
    assumptions: [
      "Borrows, repayments, revenue and rewards come from RPC logs and state up to the retrieval block, and are checked against each other.",
      "The Explorer is used only for the inventory: the number of transactions per address, failed ones, and calls other than borrow and repay.",
      "Integer token amounts retain the token contract decimals from the RPC manifest; no cross-token TVL conversion is implied.",
    ],
    bounds: {
      maxPagesPerAddress: EXPLORER_MAX_PAGES,
      maxTransactionsPerAddress: EXPLORER_MAX_TRANSACTIONS,
      maxPageSize: EXPLORER_PAGE_SIZE_CAP,
      eventChunkSize: EVENT_CHUNK_SIZE,
      maxAnalyticsRequests: ANALYTICS_MAX_REQUESTS,
      maxAnalyticsDurationMs: ANALYTICS_TIMEOUT_MS,
    },
  };
}

function unavailableAnalytics(manifest, block, retrievedAt, reason) {
  return {
    status: "UNAVAILABLE",
    availability: "UNAVAILABLE",
    source: analyticsSource(manifest, block, retrievedAt),
    reason,
    metrics: "No unavailable metric is represented as zero.",
  };
}

async function readReceipt(rpc, hash, budget) {
  consumeAnalyticsBudget(budget);
  const receipt = await rpc.request("eth_getTransactionReceipt", [hash]);
  if (!isPlainObject(receipt) || !Array.isArray(receipt.logs)) throw new Error(`Receipt unavailable for ${hash}`);
  if (receipt.status !== undefined && receipt.status !== "0x1") throw new Error(`Transaction ${hash} did not succeed (status ${receipt.status})`);
  return receipt;
}

function decodeTransfers(logs) {
  return logs.filter((log) => String(log.topics?.[0]).toLowerCase() === TRANSFER_TOPIC && log.topics.length === 3).map((log) => {
    const { from, to, value } = TRANSFER_INTERFACE.parseLog(log).args;
    return { id: logId(log), transactionHash: log.transactionHash.toLowerCase(), block: Number(BigInt(log.blockNumber)), token: log.address.toLowerCase(), from: from.toLowerCase(), to: to.toLowerCase(), amount: BigInt(value.toString()) };
  });
}

// Loans in the contract's state show whether any event is missing.
function checkLoanRecords(findings, code, scope, loans, events) {
  const list = (items) => items.map((item) => item.loanIdx).sort((left, right) => Number(left) - Number(right)).join(",") || "none";
  if (list(events) === list(loans)) return;
  addFinding(findings, "error", code, scope, `loans ${list(loans)}`, `loans ${list(events)}`);
  throw new Error(`Events do not match the loans: ${scope}`);
}

// borrow() emits, in this order: the collateral sent to the pool, the fee sent to
// the Controller, the loan, and then its Borrow event. So the last collateral sent to
// the pool before the event belongs to it, also when a transaction has more borrows.
function borrowTransfers(receipt, borrow, collateralToken, controller) {
  const end = receipt.logs.findIndex((log) => logId(log) === logId(borrow.log));
  if (end < 0) throw new Error(`Receipt of ${borrow.transactionHash} has no Borrow event with log index ${borrow.log.logIndex}`);
  const transfers = decodeTransfers(receipt.logs.slice(0, end).filter((log) => sameAddress(log.address, collateralToken)));
  const inputIndex = transfers.findLastIndex((item) => sameAddress(item.to, borrow.pool.address));
  const fees = transfers.slice(inputIndex + 1).filter((item) => sameAddress(item.from, borrow.pool.address) && sameAddress(item.to, controller));
  return { input: transfers[inputIndex]?.amount ?? 0n, fees };
}

async function readBorrowRecords(rpc, manifest, borrows, findings, budget) {
  const receipts = new Map();
  const records = [];
  const feeTransfers = [];
  for (const borrow of borrows) {
    const { pool, transactionHash } = borrow;
    if (!receipts.has(transactionHash)) receipts.set(transactionHash, await readReceipt(rpc, transactionHash, budget));
    const { input, fees } = borrowTransfers(receipts.get(transactionHash), borrow, manifest.tokens[pool.collateralToken].address, manifest.contracts.controller.address);
    const fee = input - borrow.collateral;
    const sent = fees.reduce((sum, item) => sum + item.amount, 0n);
    if (fee < 0n) {
      addFinding(findings, "error", "ANALYTICS_BORROW_INPUT_MISMATCH", `${pool.id}.${transactionHash}.input`, `>= ${borrow.collateral}`, input);
      throw new Error(`Borrow collateral input transfer mismatch for ${transactionHash}`);
    }
    if (sent !== fee) {
      addFinding(findings, "error", "ANALYTICS_BORROW_FEE_TRANSFER_MISMATCH", `${pool.id}.${transactionHash}.fee`, fee, sent);
      throw new Error(`Borrow fee transfer mismatch for ${transactionHash}`);
    }
    feeTransfers.push(...fees);
    records.push({
      pool: pool.id,
      transactionHash,
      block: borrow.block,
      borrower: borrow.borrower,
      loanIdx: borrow.loanIdx,
      inputCollateral: input.toString(),
      collateralPledge: borrow.collateral.toString(),
      fee: fee.toString(),
      controllerTransfer: sent.toString(),
      transferSource: "rpc-receipt",
    });
  }
  return { records, feeTransfers };
}

// A missing event looks like a plain transfer, which is no error. So the Controller's
// events must match what its state counts. checkRewards does the same for rewards.
async function checkControllerEvents(rpc, manifest, callTag, controllerEvents, findings) {
  const controller = manifest.contracts.controller.address;
  const mismatches = [];
  const check = (code, scope, expected, actual) => {
    if (expected === actual) return;
    addFinding(findings, "error", code, scope, expected, actual);
    mismatches.push(scope);
  };
  const votes = total(controllerEvents.depositedVoteTokens) - total(controllerEvents.withdrawnVoteTokens);
  check("ANALYTICS_VOTE_EVENTS_MISMATCH", "controller.voteTokenTotalSupply", await readUint(rpc, controller, "voteTokenTotalSupply()", [], callTag), votes);
  for (const [key, { address }] of Object.entries(manifest.tokens)) {
    const events = controllerEvents.snapshots.filter((item) => sameAddress(item.token, address));
    check("ANALYTICS_SNAPSHOT_EVENTS_MISMATCH", `controller.${key}.numTokenSnapshots`, await readUint(rpc, controller, "numTokenSnapshots(address)", [{ type: "address", value: address }], callTag), BigInt(events.length));
  }
  if (mismatches.length) throw new Error(`Controller events do not match its state: ${mismatches.join(", ")}`);
}

// Every reward that was given out is either collected or still in a rewardBalance.
async function checkRewards(rpc, manifest, callTag, lpOwners, controllerEvents, collected, findings) {
  const accounts = new Set([...lpOwners, ...controllerEvents.rewards.map((item) => item.account)]);
  let uncollected = 0n;
  for (const account of accounts) uncollected += await readUint(rpc, manifest.contracts.controller.address, "rewardBalance(address)", [{ type: "address", value: account }], callTag);
  const given = total(controllerEvents.rewards);
  if (given !== collected + uncollected) {
    addFinding(findings, "error", "ANALYTICS_REWARD_EVENTS_MISMATCH", "rewards.rewardEvents", `${collected + uncollected} (${collected} collected, ${uncollected} uncollected)`, given);
    throw new Error("Reward events do not match the collected and uncollected rewards");
  }
}

async function readRewardSupply(rpc, controller, callTag) {
  try {
    return { value: decodeWord(await rpc.call(controller, "rewardSupply()", [], callTag, isMissingTrieNode)), source: `eth_call:${callTag}` };
  } catch (error) {
    // Some RPC nodes cannot serve a historical trie node for this one getter, even
    // while the other reads succeed. The caller then derives the value.
    if (!(error instanceof RpcError)) throw error;
    return { unavailable: error.message };
  }
}

// Finds the source of every token transfer to and from the Controller. depositRevenue
// and depositRewardSupply emit no event, but the Controller's own accounts give the
// total of each. What is left are plain transfers, which it never counts.
async function readControllerFlows(rpc, manifest, toBlockHex, { voteToken, accounts, rewardSupply, rewardEventTotal }, controllerEvents, feeTransfers, findings, budget) {
  const controller = manifest.contracts.controller.address;
  const address = accounts.map((account) => account.address);
  const topic = `0x${controller.slice(2).toLowerCase().padStart(64, "0")}`;
  const scan = async (topics) => decodeTransfers((await scanLogs(rpc, manifest, toBlockHex, { address, topics }, budget)).logs).filter((item) => item.amount > 0n);
  const incoming = await scan([[TRANSFER_TOPIC], null, [topic]]);
  const outgoing = await scan([[TRANSFER_TOPIC], [topic]]);
  for (const { key, address: token, balance } of accounts) {
    const net = total(incoming, token) - total(outgoing, token);
    if (net !== balance) {
      addFinding(findings, "error", "ANALYTICS_CONTROLLER_TRANSFERS_MISMATCH", `controller.${key}.balance`, balance, net);
      throw new Error(`Transfer logs do not add up to the Controller's ${key} balance`);
    }
  }

  // Removes and returns the transfer of a call that emitted an event.
  const take = (transfers, { transactionHash, token, account, amount }, side) => {
    const index = transfers.findIndex((item) => item.transactionHash === transactionHash && sameAddress(item.token, token) && sameAddress(item[side], account) && item.amount === BigInt(amount));
    return index < 0 ? undefined : transfers.splice(index, 1)[0];
  };
  const fees = new Set(feeTransfers.map((item) => item.id));
  const rest = incoming.filter((item) => !fees.has(item.id));
  const collections = [];
  for (const event of controllerEvents.depositedVoteTokens) {
    // collectReward(true) credits vote tokens that the Controller already holds.
    if (BigInt(event.amount) > 0n && !take(rest, { ...event, token: voteToken }, "from")) collections.push({ ...event, mode: "deposit" });
  }
  for (const claim of controllerEvents.claims) take(outgoing, claim, "to");
  for (const event of controllerEvents.withdrawnVoteTokens) take(outgoing, { ...event, token: voteToken }, "to");
  for (const item of outgoing) {
    if (!sameAddress(item.token, voteToken)) {
      addFinding(findings, "error", "ANALYTICS_CONTROLLER_TRANSFERS_MISMATCH", `controller.transfers.${item.id}`, "a TokenClaimed event", "none");
      throw new Error(`Controller transfer ${item.id} has no known reason`);
    }
    collections.push({ ...item, mode: "withdraw" });
  }

  const flows = { byToken: new Map(), collections, deposits: [], supplied: 0n };
  for (const account of accounts) {
    const transfers = rest.filter((item) => sameAddress(item.token, account.address));
    // When liquidity is added to a pool without shares, the pool sends what was left
    // in it to the Controller as revenue: exactly its minimum liquidity. Any other
    // transfer from a pool is no revenue. A repay can send collateral to any address.
    const poolOf = (item) => manifest.pools.find((pool) => sameAddress(pool.address, item.from));
    const isRemainder = (item) => sameAddress(manifest.tokens[poolOf(item).loanToken].address, item.token) && item.amount === BigInt(poolOf(item).config.minLiquidity);
    const fromPools = transfers.filter(poolOf);
    const poolRemainders = total(fromPools.filter(isRemainder));
    const open = transfers.filter((item) => !poolOf(item));
    const received = total(open);
    const directRevenue = account.grossRevenue - account.borrowFees - poolRemainders;
    let supplied = 0n;
    if (sameAddress(account.address, voteToken)) {
      supplied = (rewardSupply ?? 0n) + rewardEventTotal;
      if (rewardSupply === undefined && received !== directRevenue) throw new Error("rewardSupply() is unavailable, and the Controller received vote tokens that may belong to it");
      flows.supplied = supplied;
    }
    const plain = received - directRevenue - supplied;
    if (directRevenue < 0n || plain < 0n) {
      addFinding(findings, "error", "ANALYTICS_REVENUE_MISMATCH", `fees.${account.key}.grossRevenue`, `${account.borrowFees + poolRemainders} to ${account.borrowFees + poolRemainders + received - supplied}`, account.grossRevenue);
      throw new Error(`Controller revenue does not match the transfers it received in ${account.key}`);
    }
    // The totals are certain. A single transfer is, when only one method was used.
    const used = Object.entries({ depositRevenue: directRevenue, depositRewardSupply: supplied, transfer: plain }).filter(([, amount]) => amount > 0n);
    const method = used.length === 1 ? used[0][0] : "unresolved";
    flows.deposits.push(...open.map((item) => ({ ...item, method })), ...fromPools.map((item) => ({ ...item, method: isRemainder(item) ? "poolRemainder" : "transfer" })));
    flows.byToken.set(account.address, { directRevenue, poolRemainders, otherTransfers: plain + total(fromPools) - poolRemainders });
  }
  return flows;
}

function buildLiquidityAnalytics(manifest, poolReports) {
  const groups = new Map();
  for (const pool of poolReports) {
    if (!pool.settlement.scanComplete) throw new Error(`Liquidity committed amount is incomplete for ${pool.id}`);
    const loanToken = String(pool.config.loanToken).toLowerCase();
    const token = Object.values(manifest.tokens).find((item) => sameAddress(item.address, loanToken));
    if (!token) throw new Error(`Liquidity token is not in manifest for ${pool.id}`);
    const key = `${loanToken}:${token.decimals}`;
    const totalLiquidity = BigInt(pool.config.totalLiquidity);
    const reservedLiquidity = BigInt(pool.config.minLiquidity);
    // Empty legacy pools are intentionally at zero while the configured
    // minimum remains one token unit. They contribute zero available
    // liquidity; a non-zero pool below its reserve is an invariant failure.
    if (totalLiquidity !== 0n && totalLiquidity < reservedLiquidity) throw new Error(`Pool liquidity is below reserve for ${pool.id}`);
    const group = groups.get(key) ?? {
      token: token.symbol,
      tokenAddress: loanToken,
      decimals: token.decimals,
      pools: 0,
      totalLiquidity: 0n,
      availableLiquidity: 0n,
      committedLiquidity: 0n,
    };
    group.pools += 1;
    group.totalLiquidity += totalLiquidity;
    group.availableLiquidity += totalLiquidity === 0n ? 0n : totalLiquidity - reservedLiquidity;
    group.committedLiquidity += BigInt(pool.loans.committedLoanAmount);
    groups.set(key, group);
  }
  return [...groups.values()].map((group) => ({
    ...group,
    totalLiquidity: group.totalLiquidity.toString(),
    availableLiquidity: group.availableLiquidity.toString(),
    committedLiquidity: group.committedLiquidity.toString(),
    utilizationBps: group.availableLiquidity + group.committedLiquidity === 0n
      ? null
      : ((group.committedLiquidity * 10_000n) / (group.availableLiquidity + group.committedLiquidity)).toString(),
  }));
}

// The address pages are complete only if the Explorer has indexed the block of this
// report. Check that before the pages are read.
async function assertExplorerIndexed(explorer, block, retrievalBlock, budget) {
  consumeAnalyticsBudget(budget);
  let indexed;
  try {
    indexed = await explorer.block(retrievalBlock, budget);
  } catch (error) {
    throw new Error(`Explorer block ${retrievalBlock} could not be read: ${error.message}`);
  }
  if (indexed?.height !== retrievalBlock || String(indexed.hash).toLowerCase() !== block.hash.toLowerCase()) {
    throw new Error(`Explorer block ${retrievalBlock} does not match RPC block ${block.hash}`);
  }
}

// Only the Explorer's "success" up to the block of this report is used as it is.
// For every other transaction the receipt decides: the Explorer also lists later
// and pending ones, and for failed ones it passes on any error text. Returns the
// transactions up to that block, where all that are not "success" have failed.
async function settleTransactions(rpc, transactions, retrievalBlock, budget) {
  const settled = [];
  for (const item of transactions) {
    const inRange = item.block_number !== null && item.block_number <= retrievalBlock;
    const succeeded = item.result.toLowerCase() === "success";
    if (inRange && succeeded) {
      settled.push(item);
      continue;
    }
    consumeAnalyticsBudget(budget);
    const receipt = await rpc.request("eth_getTransactionReceipt", [item.hash]);
    if (receipt === null ? !inRange : BigInt(receipt.blockNumber) > BigInt(retrievalBlock)) continue;
    if (receipt === null || succeeded || receipt.status !== "0x0") {
      const actual = receipt === null ? "it has no receipt" : `its receipt has status ${receipt.status} in block ${BigInt(receipt.blockNumber)}`;
      throw new Error(`Explorer lists transaction ${item.hash} as "${item.result}" in block ${item.block_number}, but ${actual}`);
    }
    settled.push(item);
  }
  return settled;
}

async function readAnalytics(rpc, manifest, block, callTag, poolReports, controllerState, controllerEvents, loanEvents, lpPositions, lpOwners, findings, budget = createAnalyticsBudget()) {
  const retrievedAt = new Date().toISOString();
  const source = analyticsSource(manifest, block, retrievedAt);
  const controller = manifest.contracts.controller.address;
  for (const pool of poolReports) {
    const inPool = (items) => items.filter((item) => item.pool.id === pool.id);
    checkLoanRecords(findings, "ANALYTICS_BORROW_RECORDS_MISMATCH", `${pool.id}.borrowRecords`, pool.loans.records, inPool(loanEvents.borrows));
    checkLoanRecords(findings, "ANALYTICS_REPAY_RECORDS_MISMATCH", `${pool.id}.repayRecords`, pool.loans.records.filter((loan) => loan.repaid), inPool(loanEvents.repays));
  }
  const { records: borrowRecords, feeTransfers } = await readBorrowRecords(rpc, manifest, loanEvents.borrows, findings, budget);

  const { voteToken } = controllerState.constructor;
  await checkControllerEvents(rpc, manifest, callTag, controllerEvents, findings);
  const rewardEventTotal = total(controllerEvents.rewards);
  const rewardSupplyRead = await readRewardSupply(rpc, controller, callTag);
  const snapshotRevenue = controllerEvents.snapshots.map((item) => ({ token: item.token, amount: item.collectedRevenue }));
  const accounts = Object.entries(manifest.tokens).map(([key, token]) => {
    const snapshots = total(snapshotRevenue, token.address);
    const currentRevenue = BigInt(controllerState.revenue[key].currentRevenue);
    return {
      key,
      address: token.address.toLowerCase(),
      balance: BigInt(controllerState.revenue[key].balance),
      snapshots,
      currentRevenue,
      grossRevenue: snapshots + currentRevenue,
      borrowFees: total(feeTransfers, token.address),
      claimed: total(controllerEvents.claims, token.address),
      votes: sameAddress(token.address, voteToken) ? total(controllerEvents.depositedVoteTokens) - total(controllerEvents.withdrawnVoteTokens) : 0n,
    };
  });
  // Borrow fees and vote deposits have events. When they explain the revenue and the
  // balance of every token, and there is no reward supply and no Reward above zero,
  // the events explain the whole state. Only otherwise are the transfers of the
  // Controller read.
  const explained = rewardEventTotal === 0n && (rewardSupplyRead.value ?? 0n) === 0n
    && accounts.every((item) => item.grossRevenue === item.borrowFees && item.balance === item.grossRevenue - item.claimed + item.votes);
  const flows = explained
    ? { byToken: new Map(), collections: [], deposits: [], supplied: 0n }
    : await readControllerFlows(rpc, manifest, block.number, { voteToken, accounts, rewardSupply: rewardSupplyRead.value, rewardEventTotal }, controllerEvents, feeTransfers, findings, budget);

  // Without rewardSupply(), both cases above found nothing that could belong to it.
  const rewardSupply = rewardSupplyRead.value ?? 0n;
  const { supplied } = flows;
  const collected = total(flows.collections);
  await checkRewards(rpc, manifest, callTag, lpOwners, controllerEvents, collected, findings);
  const deposits = (...methods) => flows.deposits.filter((item) => methods.includes(item.method));
  const supplyUnresolved = supplied > 0n && deposits("depositRewardSupply").length === 0;
  const rewards = {
    status: "AVAILABLE",
    rewardSupply: rewardSupply.toString(),
    rewardSupplySource: rewardSupplyRead.source ?? "derived:nothing that could belong to it was found in the Controller's accounts",
    ...(rewardSupplyRead.unavailable ? { rewardSupplyReadNote: rewardSupplyRead.unavailable } : {}),
    supplyDeposits: { transactions: supplyUnresolved ? null : deposits("depositRewardSupply").length, total: supplied.toString(), records: deposits("depositRewardSupply").map((item) => ({ transactionHash: item.transactionHash, amount: item.amount.toString() })) },
    collections: { transactions: flows.collections.length, total: collected.toString(), records: flows.collections.map((item) => ({ transactionHash: item.transactionHash, mode: item.mode, amount: item.amount.toString() })) },
    rewardEvents: { transactions: controllerEvents.rewards.length, total: rewardEventTotal.toString() },
    proof: rewardSupply === 0n && supplied === 0n && collected === 0n && rewardEventTotal === 0n
      ? "The current reward supply, all Reward events and all uncollected rewards that were read are zero at the resolved block. No reward deposit or collection was found."
      : undefined,
  };
  // "unresolved" transfers are deposits of revenue or of rewards, or plain transfers.
  // Only their totals are known, from the Controller's accounts.
  const controllerActions = [
    ...flows.collections.map((item) => ({ ...item, method: "collectReward", token: voteToken.toLowerCase() })),
    ...deposits("depositRevenue", "depositRewardSupply", "unresolved"),
  ].sort((left, right) => left.block - right.block).map(({ transactionHash, block: actionBlock, method, token, amount }) => ({ transactionHash, block: actionBlock, method, token, amount: amount.toString() }));

  const fees = {};
  for (const { key, address, grossRevenue, borrowFees, snapshots, currentRevenue } of accounts) {
    const { directRevenue, poolRemainders, otherTransfers } = flows.byToken.get(address) ?? { directRevenue: 0n, poolRemainders: 0n, otherTransfers: 0n };
    fees[key] = {
      token: key,
      tokenAddress: address,
      borrowFees: borrowFees.toString(),
      controllerFeeTransfers: borrowFees.toString(),
      directRevenue: directRevenue.toString(),
      poolRemainders: poolRemainders.toString(),
      otherTransfers: otherTransfers.toString(),
      snapshotCollectedRevenue: snapshots.toString(),
      currentRevenue: currentRevenue.toString(),
      grossRevenue: grossRevenue.toString(),
      knownRevenue: grossRevenue.toString(),
      unattributedRevenue: "0",
      status: "AVAILABLE",
    };
  }
  // Anyone can deposit a token of their own, which proves nothing. Such tokens are
  // listed, but not read or checked, so they cannot make a run fail.
  const unlistedTokens = [...new Set(controllerEvents.snapshots.map((item) => item.token))].filter((token) => !accounts.some((account) => account.address === token));
  const claimedByToken = new Map();
  for (const claim of controllerEvents.claims) addBigInt(claimedByToken, claim.token, BigInt(claim.amount));

  const portfolioByToken = new Map();
  for (const poolPosition of lpPositions.pools) {
    const pool = manifest.pools.find((item) => item.id === poolPosition.id);
    if (!pool) throw new Error(`LP position references unknown pool ${poolPosition.id}`);
    const token = manifest.tokens[pool.loanToken];
    const key = pool.loanToken;
    const existing = portfolioByToken.get(key) ?? { token: token.symbol, tokenAddress: token.address, decimals: token.decimals, currentPositions: 0, currentShares: 0n, redeemableLiquidity: 0n };
    existing.currentPositions += poolPosition.currentPositions;
    existing.currentShares += BigInt(poolPosition.observedShares);
    existing.redeemableLiquidity += BigInt(poolPosition.observedEntitlement);
    portfolioByToken.set(key, existing);
  }
  const portfolio = [...portfolioByToken.entries()].map(([key, value]) => ({ ...value, token: key, currentShares: value.currentShares.toString(), redeemableLiquidity: value.redeemableLiquidity.toString() }));
  const portfolioByOwner = new Map();
  for (const poolPosition of lpPositions.pools) {
    const pool = manifest.pools.find((item) => item.id === poolPosition.id);
    const token = manifest.tokens[pool.loanToken];
    for (const position of poolPosition.positions) {
      const owner = position.owner.toLowerCase();
      const existing = portfolioByOwner.get(owner) ?? { owner, currentPositions: 0, positions: [], redeemableByToken: new Map() };
      existing.currentPositions += 1;
      existing.positions.push({
        pool: pool.id,
        token: pool.loanToken,
        tokenAddress: token.address,
        currentShares: position.currentShares,
        redeemableLiquidity: position.entitlement,
        fullExit: position.fullExit,
      });
      addBigInt(existing.redeemableByToken, pool.loanToken, BigInt(position.entitlement));
      portfolioByOwner.set(owner, existing);
    }
  }
  const users = [...portfolioByOwner.values()].map((user) => ({
    owner: user.owner,
    currentPositions: user.currentPositions,
    redeemableByToken: stringMap(user.redeemableByToken),
    positions: user.positions,
  }));
  return {
    status: "AVAILABLE",
    availability: "AVAILABLE",
    source,
    liquidity: { status: "AVAILABLE", byLoanToken: buildLiquidityAnalytics(manifest, poolReports) },
    loans: {
      status: "AVAILABLE",
      current: {
        pools: poolReports.length,
        scanned: poolReports.reduce((sum, pool) => sum + pool.loans.scanned, 0),
        outstanding: poolReports.reduce((sum, pool) => sum + pool.loans.outstanding, 0),
        repaid: poolReports.reduce((sum, pool) => sum + pool.loans.repaid, 0),
        expiredUnrepaid: poolReports.reduce((sum, pool) => sum + pool.loans.expiredUnrepaid, 0),
        committedLoanAmountByPool: Object.fromEntries(poolReports.map((pool) => [pool.id, pool.loans.committedLoanAmount])),
        settledRepaymentsByPool: Object.fromEntries(poolReports.map((pool) => [pool.id, pool.loans.settledRepayments])),
        defaultedCollateralByPool: Object.fromEntries(poolReports.map((pool) => [pool.id, pool.loans.defaultedCollateral])),
      },
      historicalTransactions: {
        borrow: loanEvents.borrows.length,
        repay: loanEvents.repays.length,
        byPool: Object.fromEntries(manifest.pools.map((pool) => [pool.address.toLowerCase(), {
          borrow: loanEvents.borrows.filter((item) => item.pool === pool).length,
          repay: loanEvents.repays.filter((item) => item.pool === pool).length,
        }])),
      },
      borrowRecords,
    },
    fees: { status: "AVAILABLE", byToken: fees, claimedByToken: stringMap(claimedByToken), unlistedTokens: unlistedTokens.map((token) => ({ tokenAddress: token, snapshotCollectedRevenue: total(snapshotRevenue, token).toString() })) },
    rewards,
    portfolio: { status: "AVAILABLE", historicalOwners: lpPositions.historicalOwners, currentPositions: lpPositions.currentPositions, byLoanToken: portfolio, users },
    controllerActions,
  };
}

// The number of transactions per address, failed ones and other calls included. No
// log shows these, so they come from the Explorer.
async function readInventory(rpc, explorer, manifest, block, budget) {
  const retrievalBlock = Number(BigInt(block.number));
  await assertExplorerIndexed(explorer, block, retrievalBlock, budget);
  const addresses = [];
  const otherByPool = {};
  for (const address of [manifest.contracts.controller.address, ...manifest.pools.map((pool) => pool.address)]) {
    const { pages, transactions } = await readExplorerAddressTransactions(explorer, address, { budget });
    const settled = await settleTransactions(rpc, transactions, retrievalBlock, budget);
    // Every address is a contract, so at least its creation must be listed.
    if (!settled.length) throw new Error(`Explorer lists no transactions for ${address}`);
    const successful = settled.filter((item) => item.result.toLowerCase() === "success");
    addresses.push({ address: address.toLowerCase(), pages, transactions: settled.length, successful: successful.length, excludedFailed: settled.length - successful.length });
    otherByPool[address.toLowerCase()] = successful.filter((item) => !["borrow", "repay"].includes(parseAnalyticsTransaction(ANALYTICS_POOL_INTERFACE, item)?.name)).length;
  }
  return { otherByPool, inventory: { status: "AVAILABLE", addresses, totalTransactions: addresses.reduce((sum, item) => sum + item.transactions, 0) } };
}

function display(report) {
  const { summary } = report;
  console.log(`VinuChain legacy reconciliation: ${summary.status} at block ${report.block.number}`);
  console.log(`RPC chain ${report.rpc.chainId}; pools ${summary.pools}/${report.pools.length}; errors ${summary.errors}; warnings ${summary.warnings}`);
  console.log(`LP inventory ${report.lpPositions.historicalOwners} historical owners; ${report.lpPositions.currentPositions} current positions`);
  console.log(`Analytics ${report.analytics.availability} via ${report.analytics.source.api} at block ${report.analytics.source.retrievalBlock}`);
  for (const finding of report.findings) console.log(`${finding.severity.toUpperCase()} ${finding.code} ${finding.scope}`);
  console.log(jsonStringify(report, 2));
}

function jsonStringify(value, spacing = undefined) {
  return JSON.stringify(value, (_key, item) => (typeof item === "bigint" ? item.toString() : item), spacing);
}

function printHelp() {
  console.log(`Usage: node scripts/reconcile-legacy.mjs [options]

Options:
  --rpc-url URL       Read-only JSON-RPC endpoint (default: manifest URL)
  --block NUMBER      Historical block (default: latest)
  --max-loans NUMBER  Per-pool loan scan cap (default: 1000)
  --manifest PATH     Manifest path (default: deployments/vinuchain-legacy.json)
  --json              Emit machine-readable JSON only
  --self-check        Validate manifest and Keccak implementation without RPC
  --help              Show this help

Exit codes: 0 healthy, 2 reconciled but degraded by known legacy risks, 1 accounting mismatch or data that could not be read.`);
}

export {
  ADD_LIQUIDITY_TOPIC,
  ANALYTICS_MAX_REQUESTS,
  ANALYTICS_TIMEOUT_MS,
  ANALYTICS_CONTROLLER_INTERFACE,
  ANALYTICS_POOL_INTERFACE,
  createAnalyticsBudget,
  EXPLORER_MAX_PAGES,
  EXPLORER_MAX_TRANSACTIONS,
  LP_INTERFACE,
  NEW_SUB_POOL_INTERFACE,
  NEW_SUB_POOL_TOPIC,
  buildLiquidityAnalytics,
  decodeControllerEvents,
  decodeLpOwners,
  decodeNewSubPoolEvents,
  scanContractEvents,
  keccak256,
  loadManifest,
  lpEntitlement,
  parseAnalyticsTransaction,
  readExplorerAddressTransactions,
  resolveReadTag,
  safeExplorerApiUrl,
  ExplorerClient,
  oneLine,
  retryAfterMs,
  RpcClient,
  safeRpcOrigin,
  simulateLpExit,
  unavailableAnalytics,
  validateExplorerAddressTransactionPage,
  validateManifest,
};

// The options replace the manifest, fetch and the RPC limits in tests.
export async function main(argv = process.argv.slice(2), { manifest: testManifest, fetchImpl, rpcOptions } = {}) {
  const args = parseArgs(argv);
  if (args.help) {
    printHelp();
    return 0;
  }
  const manifest = validateManifest(testManifest ?? loadManifest(args.manifest));
  if (args.selfCheck) {
    if (keccak256(Buffer.alloc(0)) !== "0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470") throw new Error("Keccak self-check failed");
    const poolHashes = new Set(manifest.pools.map((pool) => pool.runtimeKeccak.toLowerCase()));
    if (poolHashes.size !== 1) throw new Error("Pool runtime hashes are not uniform in the manifest");
    if (manifest.network.observedBlock !== 14707477) throw new Error("Manifest observation block changed without evidence");
    if (manifest.network.observedBlockTimestamp !== 1788069122) throw new Error("Manifest observation timestamp changed without evidence");
    for (const fork of ["Shanghai", "Cancun", "Prague", "VinuLatestEVM"]) {
      if (manifest.network.forkRulesAtLatest?.[fork] !== true) throw new Error(`Manifest fork rule ${fork} is not pinned true`);
    }
    const usdtPools = manifest.pools.filter((pool) => pool.collateralToken === "usdt");
    if (usdtPools.length !== 6) throw new Error("Manifest must identify six USDT-collateral pools");
    if (usdtPools.filter((pool) => pool.declaredCollateralDecimals !== manifest.tokens[pool.collateralToken].decimals).length !== 2) throw new Error("Manifest must identify two declared/token decimal mismatches");
    if (manifest.pools.some((pool) => pool.sourceVerification !== "NONE")) throw new Error("Legacy pool source verification must not be claimed");
    if (manifest.network.eventScanStartBlock !== 100000) throw new Error("Manifest eventScanStartBlock must remain 100000");
    const observedLoan = manifest.observedLoans?.find((item) => sameAddress(item.pool, "0xB8F54383b78FAb60D2eCedc59B5cde9a6ae655d1") && String(item.loanIdx) === "1");
    if (observedLoan?.borrower !== "0x9ceaab056d465812c9e0edce6f0f24f4d99ee79a") throw new Error("Manifest wvc-vinu-legacy-1 loan 1 borrower changed without evidence");
    if (safeRpcOrigin("https://rpc-user:rpc-password@rpc.vinuchain.org/private/secret?api_key=query-secret#fragment-secret") !== "https://rpc.vinuchain.org") throw new Error("RPC URL redaction self-check failed");
    if (!(() => { try { safeExplorerApiUrl("https://explorer-user:explorer-password@mainnet.vinuexplorer.org/api/v2?api_key=query-secret#fragment-secret"); return false; } catch (_error) { return true; } })()) throw new Error("Explorer credential URL was accepted");
    if (safeExplorerApiUrl("http://localhost:8545/api/v2") !== "http://localhost:8545/api/v2") throw new Error("Local Explorer URL self-check failed");
    if (!(() => { try { safeExplorerApiUrl("http://mainnet.vinuexplorer.org/api/v2"); return false; } catch (_error) { return true; } })()) throw new Error("Non-TLS Explorer URL was accepted");
    const result = { status: "PASS", manifest: args.manifest, observedBlock: manifest.network.observedBlock, observedBlockTimestamp: manifest.network.observedBlockTimestamp, pools: manifest.pools.length, usdtPools: usdtPools.length, decimalMismatches: 2, sourceVerification: "NONE_FOR_POOLS", keccak: "PASS" };
    if (args.json) console.log(jsonStringify(result));
    else console.log(`Legacy reconciliation self-check passed (${manifest.pools.length} pools; ${usdtPools.length} USDT pools; 2 declared/token decimal mismatches; Keccak-256 verified).`);
    return 0;
  }

  const rpc = new RpcClient(args.rpcUrl ?? manifest.network.rpcUrl, { fetchImpl, ...rpcOptions });
  const explorerOptions = { fetchImpl, stats: { requests: 0, retries: 0, waitedMs: 0 } };
  try {
    return await reconcile(args, manifest, rpc, explorerOptions);
  } catch (error) {
    // Stop parallel requests that still wait for a retry.
    rpc.fail(error.message);
    throw error;
  } finally {
    // On stderr, so stdout stays pure JSON.
    const { requests, retries, waitedMs } = explorerOptions.stats;
    console.error(`reconcile-legacy: ${rpc.summary()}; Explorer requests ${requests}, retries ${retries}, total wait ${(waitedMs / 1_000).toFixed(1)}s`);
  }
}

async function reconcile(args, manifest, rpc, explorerOptions) {
  const tag = blockTag(args.block);
  const maxLoans = Number(args.maxLoans ?? 1000);
  if (!Number.isInteger(maxLoans) || maxLoans < 0 || maxLoans > 100_000) throw new Error("--max-loans must be an integer from 0 to 100000");
  const findings = [];
  const chainId = Number(await rpc.request("eth_chainId", []));
  compare(findings, "rpc.chainId", manifest.network.chainId, chainId, "WRONG_CHAIN");
  const blockNumberHex = tag === "latest" ? await rpc.request("eth_blockNumber", []) : tag;
  const block = await rpc.request("eth_getBlockByNumber", [blockNumberHex, false]);
  if (!block) throw new Error(`Block not found: ${blockNumberHex}`);
  const blockNumber = Number(BigInt(block.number));
  const blockTimestamp = BigInt(block.timestamp);
  // Resolve the head once so all reads in this report describe one chain state.
  const callTag = resolveReadTag(args.block, blockNumberHex);
  const runtime = {};
  for (const [key, item] of Object.entries(manifest.contracts)) runtime[key] = await readRuntime(rpc, item, `contracts.${key}`, callTag, findings);
  const tokens = {};
  for (const [key, item] of Object.entries(manifest.tokens)) tokens[key] = await readToken(rpc, item, callTag, findings);
  const controller = manifest.contracts.controller.address;
  const [voteToken, pauseThreshold, unpauseThreshold, whitelistThreshold, dewhitelistThreshold, snapshotTokenEvery, lockPeriod, vetoHolder, numProposals] = await Promise.all([
    readAddress(rpc, controller, "voteToken()", [], callTag),
    readUint(rpc, controller, "pauseThreshold()", [], callTag),
    readUint(rpc, controller, "unpauseThreshold()", [], callTag),
    readUint(rpc, controller, "whitelistThreshold()", [], callTag),
    readUint(rpc, controller, "dewhitelistThreshold()", [], callTag),
    readUint(rpc, controller, "snapshotTokenEvery()", [], callTag),
    readUint(rpc, controller, "lockPeriod()", [], callTag),
    readAddress(rpc, controller, "vetoHolder()", [], callTag),
    readUint(rpc, controller, "numProposals()", [], callTag),
  ]);
  const expectedController = manifest.contracts.controller.constructor;
  compare(findings, "controller.voteToken", expectedController.voteToken, voteToken);
  for (const key of ["pauseThreshold", "unpauseThreshold", "whitelistThreshold", "dewhitelistThreshold", "snapshotTokenEvery", "lockPeriod"]) {
    compare(findings, `controller.constructor.${key}`, expectedController[key], { pauseThreshold, unpauseThreshold, whitelistThreshold, dewhitelistThreshold, snapshotTokenEvery, lockPeriod }[key]);
  }
  compare(findings, "controller.vetoHolder", expectedController.vetoHolder, vetoHolder);
  const controllerState = {
    constructor: { voteToken, pauseThreshold, unpauseThreshold, whitelistThreshold, dewhitelistThreshold, snapshotTokenEvery, lockPeriod, vetoHolder },
    numProposals: numProposals.toString(),
    revenue: {},
  };
  for (const [key, token] of Object.entries(manifest.tokens)) {
    const currentRevenue = await readUint(rpc, controller, "currentRevenue(address)", [{ type: "address", value: token.address }], callTag);
    const balance = await readUint(rpc, token.address, "balanceOf(address)", [{ type: "address", value: controller }], callTag);
    controllerState.revenue[key] = { currentRevenue: currentRevenue.toString(), balance: balance.toString() };
  }
  const pools = [];
  for (const pool of manifest.pools) pools.push(await readPool(rpc, pool, manifest, callTag, blockTimestamp, maxLoans, findings));
  const scan = await scanContractEvents(rpc, manifest, blockNumberHex);
  const events = decodeNewSubPoolEvents(scan, manifest, findings);
  const { lpPositions, lpOwners } = await readLpPositions(rpc, manifest, pools, callTag, blockTimestamp, scan, findings);
  const controllerAnalyticsEvents = decodeControllerEvents(scan, manifest);
  const analyticsBudget = createAnalyticsBudget(undefined, undefined, () => rpc.waitedMs);
  let analytics;
  // A head run that did not read all of its data must not exit like a complete one.
  const severity = args.block === undefined ? "error" : "warning";
  try {
    analytics = await readAnalytics(rpc, manifest, block, callTag, pools, controllerState, controllerAnalyticsEvents, decodeLoanEvents(scan, manifest), lpPositions, lpOwners, findings, analyticsBudget);
  } catch (error) {
    analytics = unavailableAnalytics(manifest, block, new Date().toISOString(), error.message);
    addFinding(findings, severity, "ANALYTICS_UNAVAILABLE", "analytics", "complete RPC event reconciliation", error.message);
  }
  try {
    if (args.block !== undefined) throw new Error("Explorer transaction lists are head-indexed, so a --block run has no inventory");
    if (!manifest.network.explorerApiUrl) throw new Error("Manifest does not provide network.explorerApiUrl");
    const { inventory, otherByPool } = await readInventory(rpc, new ExplorerClient(manifest.network.explorerApiUrl, explorerOptions), manifest, block, analyticsBudget);
    analytics.inventory = inventory;
    for (const [address, counts] of Object.entries(analytics.loans?.historicalTransactions.byPool ?? {})) counts.other = otherByPool[address];
  } catch (error) {
    analytics.inventory = { status: "UNAVAILABLE", reason: error.message };
    addFinding(findings, severity, "ANALYTICS_INVENTORY_UNAVAILABLE", "analytics.inventory", "complete Explorer transaction lists", error.message);
  }
  rpc.assertReadable();
  const knownRiskCodes = new Set(findings.filter((finding) => finding.severity === "warning").map((finding) => finding.code));
  const errors = findings.filter((finding) => finding.severity === "error").length;
  const warnings = findings.filter((finding) => finding.severity === "warning").length;
  const status = errors > 0 ? "UNHEALTHY" : warnings > 0 || manifest.knownRisks?.length ? "DEGRADED" : "HEALTHY";
  const report = {
    manifest: { path: args.manifest, generation: manifest.network.generation, observedBlock: manifest.network.observedBlock },
    rpc: { url: rpc.url, chainId },
    block: { number: blockNumber, hash: block.hash, timestamp: Number(blockTimestamp) },
    contracts: runtime,
    tokens,
    controller: controllerState,
    pools,
    events,
    lpPositions,
    controllerAnalyticsEvents,
    analytics,
    findings,
    knownRisks: manifest.knownRisks,
    summary: { status, analyticsStatus: analytics.status, analyticsAvailability: analytics.availability, pools: pools.length, currentLpPositions: lpPositions.currentPositions, errors, warnings, knownRiskCodes: [...knownRiskCodes] },
  };
  if (args.json) console.log(jsonStringify(report));
  else display(report);
  for (const { severity, code, scope, expected, actual } of findings) {
    if (severity === "error") console.error(`reconcile-legacy: error ${oneLine(`${code} ${scope}: expected ${expected}, got ${actual}`)}`);
  }
  return errors > 0 ? 1 : warnings > 0 || manifest.knownRisks?.length ? 2 : 0;
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  // Success needs a finished run. If the process ends early, this code stays.
  process.exitCode = 1;
  main().then((code) => process.exitCode = code).catch((error) => {
    console.error(`reconcile-legacy: ${oneLine(error.message)}`);
    process.exitCode = 1;
  });
}
