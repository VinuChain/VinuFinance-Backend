// A JSON-RPC error at every read.
import { isExit, isReward, rpcError, testEveryRead } from "./reconcile-legacy.fake.mjs";

const LASTING = true;

testEveryRead({
  "JSON-RPC rate limit -32005": [() => rpcError(-32005, "rate limit exceeded"), /RPC -32005: rate limit exceeded: still rate limited after 8 attempts/, LASTING],
  "JSON-RPC rate limit 429": [() => rpcError(429, "Too Many Requests"), /RPC 429: Too Many Requests: still rate limited after 8 attempts/, LASTING],
  "node timeout": [() => rpcError(-32000, "execution aborted (timeout = 5s)"), /RPC -32000: execution aborted/],
  "missing trie node": [() => rpcError(-32000, `missing trie node ${"ab".repeat(32)} (path )`), /RPC -32000: missing trie node/],
  "internal error": [() => rpcError(-32603, "Internal error"), /RPC -32603: Internal error/],
  "method not found": [() => rpcError(-32601, "the method does not exist/is not available"), /RPC -32601/],
  "revert with data": [() => rpcError(3, "execution reverted: rate limit"), /RPC 3: execution reverted/],
  "revert without data": [() => rpcError(-32000, "execution reverted"), /RPC -32000: execution reverted/],
}, {
  "missing trie node": [1, (request) => isReward(request) && ["AVAILABLE", 2, []]],
  "revert with data": [1, (request) => isExit(request) && ["AVAILABLE", 1, ["FULL_EXIT_SIMULATION_FAILED"]]],
  "revert without data": [1, (request) => isExit(request) && ["AVAILABLE", 1, ["FULL_EXIT_SIMULATION_FAILED"]]],
});
