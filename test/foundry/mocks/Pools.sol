// SPDX-License-Identifier: GPL-3.0
pragma solidity ^0.8.0;

import {BasePool} from "../../../contracts/BasePool.sol";
import {IController} from "../../../contracts/interfaces/IController.sol";
import {tokenPair, uintPair} from "./Pairs.sol";
import "@openzeppelin/contracts/token/ERC20/IERC20.sol";

struct PoolArgs {
    IERC20[] tokens;
    uint256 collDecimals;
    uint256 tenor;
    uint256 maxLoanPerColl;
    uint256[] rs;
    uint256[] bnds;
    uint256 minLoan;
    uint256 creatorFee;
    uint256 minLiquidity;
    IController controller;
    uint96 rewardCoefficient;
}

/// @dev A small valid pool without creator fee or rewards. Tests change the fields they need.
function defaultPool(IERC20 loan, IERC20 collateral, uint256 collDecimals, IController controller)
    pure
    returns (PoolArgs memory args)
{
    args.tokens = tokenPair(loan, collateral);
    args.collDecimals = collDecimals;
    args.tenor = 86_400;
    args.maxLoanPerColl = 1;
    args.rs = uintPair(2e17, 2e16);
    args.bnds = uintPair(5_000, 10_000);
    args.minLoan = 200;
    args.minLiquidity = 5_000;
    args.controller = controller;
}

function deployPool(PoolArgs memory args) returns (BasePool) {
    return new BasePool(
        args.tokens,
        args.collDecimals,
        args.tenor,
        args.maxLoanPerColl,
        args.rs,
        args.bnds,
        args.minLoan,
        args.creatorFee,
        args.minLiquidity,
        args.controller,
        args.rewardCoefficient
    );
}

/// @dev The constructor arguments as Controller.createPool expects them.
function encodePool(PoolArgs memory args) pure returns (bytes memory) {
    return abi.encode(
        args.tokens,
        args.collDecimals,
        args.tenor,
        args.maxLoanPerColl,
        args.rs,
        args.bnds,
        args.minLoan,
        args.creatorFee,
        args.minLiquidity,
        args.controller,
        args.rewardCoefficient
    );
}
