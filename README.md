# VinuFinance-Backend

VinuChain port of [mysofinance/v1-core-protocol](https://github.com/mysofinance/v1-core-protocol), with extra features such as emergency stop support and LP rewards.

# Installing

```
git clone https://github.com/VinuChain/VinuFinance-Backend
cd VinuFinance-Backend
corepack enable
yarn install --frozen-lockfile
```

Use Node.js 22 to match CI. The repository pins Yarn 1.22.22 via
`package.json#packageManager`. [Local development](docs/guides/local-development.md)
covers tool compatibility, the pinned compiler settings, tests and Foundry.

# Running Tests

```
yarn test
```
