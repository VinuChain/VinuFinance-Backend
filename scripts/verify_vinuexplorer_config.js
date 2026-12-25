#!/usr/bin/env node

const assert = require("assert");
const { vinuExplorerChain, vinuTestnetExplorerChain } = require("./vinuexplorer_config");

assert.strictEqual(vinuExplorerChain.chainId, 207);
assert.strictEqual(vinuTestnetExplorerChain.chainId, 206);
for (const { network, urls } of [vinuExplorerChain, vinuTestnetExplorerChain]) {
  assert.match(urls.browserURL, /^https:\/\/[a-z]+\.vinuexplorer\.org$/, network);
  assert.strictEqual(urls.apiURL, `${urls.browserURL}/api`, network);
}

console.log(JSON.stringify({
  pass: true,
  networks: [vinuExplorerChain, vinuTestnetExplorerChain].map((chain) => ({
    network: chain.network,
    chainId: chain.chainId,
    apiURL: chain.urls.apiURL,
    browserURL: chain.urls.browserURL,
  })),
  submission: "not attempted",
}, null, 2));
