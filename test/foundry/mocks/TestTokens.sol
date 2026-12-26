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

/// @notice Burns 10% of what the recipient gets while the fee is on.
contract RecipientFeeSafetyToken is TestToken {
    bool public feeEnabled;

    constructor(string memory name_, string memory symbol_) TestToken(name_, symbol_) {}

    function setFeeEnabled(bool enabled) external {
        feeEnabled = enabled;
    }

    function _transfer(address from, address to, uint256 amount) internal override {
        super._transfer(from, to, amount);
        if (feeEnabled) {
            uint256 fee = amount / 10;
            if (fee > 0) _burn(to, fee);
        }
    }
}

/// @notice Calls a target from inside each transfer while the callback is on.
contract CallbackSafetyToken is TestToken {
    address public callbackTarget;
    bytes public callbackData;
    bool public callbackEnabled;
    bool private entered;

    constructor(string memory name_, string memory symbol_) TestToken(name_, symbol_) {}

    function configureCallback(address target, bytes calldata data) external {
        callbackTarget = target;
        callbackData = data;
    }

    function setCallbackEnabled(bool enabled) external {
        callbackEnabled = enabled;
    }

    function _transfer(address from, address to, uint256 amount) internal override {
        super._transfer(from, to, amount);
        if (callbackEnabled && !entered) {
            entered = true;
            (bool success, ) = callbackTarget.call(callbackData);
            entered = false;
            require(success, "callback reentry");
        }
    }
}
