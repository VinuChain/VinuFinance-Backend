#!/usr/bin/env node

const assert = require("assert");
const { vinuExplorerChain, vinuTestnetExplorerChain } = require("./vinuexplorer_config");

// A swapped or mistyped host would send a verification to the wrong explorer.
for (const [chain, chainId, network, host] of [
  [vinuExplorerChain, 207, "vinuchain", "mainnet"],
  [vinuTestnetExplorerChain, 206, "vinuchainTestnet", "testnet"],
]) {
  const browserURL = `https://${host}.vinuexplorer.org`;
  assert.deepStrictEqual(chain, { network, chainId, urls: { apiURL: `${browserURL}/api`, browserURL } });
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
