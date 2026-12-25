// An HTTP failure at every read.
import { limited, status, testEveryRead } from "./reconcile-legacy.fake.mjs";

const LASTING = true;

testEveryRead({
  "HTTP 429": [() => limited(), /RPC HTTP 429: still rate limited after 8 attempts/, LASTING],
  "HTTP 500": [() => status(500), /RPC HTTP 500/],
  "HTTP 403": [() => status(403), /RPC HTTP 403/],
  "network error": [() => { throw new TypeError("fetch failed"); }, /could not be read: fetch failed/],
  "not JSON": [() => status(200), /could not be read: .*JSON/],
});
