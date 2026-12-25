// SPDX-License-Identifier: GPL-3.0
pragma solidity ^0.8.0;

import "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// @notice Mintable ERC20 shared by the Foundry tests.
contract TestToken is ERC20 {
    constructor(string memory name_, string memory symbol_) ERC20(name_, symbol_) {}

    function mintTo(address to, uint256 amount) external {
        _mint(to, amount);
    }

    /// @notice Gives `account` tokens and lets `spender` spend any amount of them.
    function mintAndApprove(address account, uint256 amount, address spender) external {
        _mint(account, amount);
        _approve(account, spender, type(uint256).max);
    }
}

/// @notice Same token with 0 decimals, for pools whose collateral uses 0.
contract ZeroDecimalTestToken is TestToken {
    constructor(string memory name_, string memory symbol_) TestToken(name_, symbol_) {}

    function decimals() public pure override returns (uint8) {
        return 0;
    }
}
