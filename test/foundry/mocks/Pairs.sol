// SPDX-License-Identifier: GPL-3.0
pragma solidity ^0.8.0;

import "@openzeppelin/contracts/token/ERC20/IERC20.sol";

// Two-element arrays, which Solidity cannot write as literals. The BasePool constructor
// takes its tokens, rates and bounds this way.

function tokenPair(IERC20 first, IERC20 second) pure returns (IERC20[] memory pair) {
    pair = new IERC20[](2);
    pair[0] = first;
    pair[1] = second;
}

function uintPair(uint256 first, uint256 second) pure returns (uint256[] memory pair) {
    pair = new uint256[](2);
    pair[0] = first;
    pair[1] = second;
}
