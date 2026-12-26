// SPDX-License-Identifier: GPL-3.0
pragma solidity ^0.8.0;

import "@openzeppelin/contracts/token/ERC20/IERC20.sol";

/// @notice Reports only the tokens of a pool, for stubs that replace a BasePool.
contract PoolInfoStub {
    IERC20 internal immutable loanCcy;
    IERC20 internal immutable collCcy;

    constructor(IERC20 loanCcy_, IERC20 collCcy_) {
        loanCcy = loanCcy_;
        collCcy = collCcy_;
    }

    function getPoolInfo()
        external
        view
        returns (IERC20, IERC20, uint256, uint256, uint256, uint256, uint256, uint96, uint256)
    {
        return (loanCcy, collCcy, 0, 0, 0, 0, 0, 0, 0);
    }
}
