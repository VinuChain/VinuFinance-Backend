// An HTTP 200 answer without a usable result, at every read.
import assert from "node:assert/strict";
import { test } from "node:test";
import { FAILED_TX, LATER_TX, OWNER, PENDING_TX, isExit, json, ok, reconcile, testEveryRead, virtualTime } from "./reconcile-legacy.fake.mjs";

testEveryRead({
  "body {}": [() => json({}), /returned an invalid answer/],
  "body null": [() => json(null), /returned an invalid answer/],
  "body []": [() => json([]), /returned an invalid answer/],
  "body [error]": [() => json([{ error: { code: 429 } }]), /returned an invalid answer/],
  "error without a code": [() => json({ result: "0x01", error: {} }), /returned an invalid answer/],
  "result null": [() => ok(null), /returned an invalid answer|Block not found/],
  "result of the wrong type": [() => ok(7), /returned an invalid answer/],
}, {
  // No receipt for a transaction that the Explorer lists: an error, unless the
  // Explorer itself places the transaction after the pinned block.
  "result null": [4, ({ method, params }) => method === "eth_getTransactionReceipt"
    && ([LATER_TX, PENDING_TX].includes(params[0]) ? ["AVAILABLE", 2, []]
      : params[0] === FAILED_TX ? ["AVAILABLE", 1, ["ANALYTICS_INVENTORY_UNAVAILABLE"]] : ["UNAVAILABLE", 1, ["ANALYTICS_UNAVAILABLE"]])],
});

// "0x" is a real answer for a call that returns nothing and for an address
// without code. Anywhere else it must not lead to a clean run.
test('at every read: result "0x"', async (t) => {
  virtualTime(t);
  const { requests } = await reconcile(t);
  let clean = 0;
  for (const [start, request] of requests.entries()) {
    const run = await reconcile(t, { intercept: (index) => (index === start ? ok("0x") : undefined) });
    if (isExit(request) || (request.method === "eth_getCode" && request.params[0] === OWNER)) {
      assert.equal(run.code, 2);
      clean += 1;
    } else {
      assert.ok(run.error || run.code === 1, `"0x" at request ${start}, ${request.method}: exit ${run.code}`);
    }
  }
  assert.equal(clean, 2);
});
