// SPDX-License-Identifier: GPL-3.0
pragma solidity ^0.8.0;

import "forge-std/Test.sol";
import {BasePool} from "../../contracts/BasePool.sol";
import {IController} from "../../contracts/interfaces/IController.sol";
import {MockRewardController} from "./mocks/MockRewardController.sol";
import {TestToken, ZeroDecimalTestToken} from "./mocks/TestTokens.sol";
import "@openzeppelin/contracts/token/ERC20/IERC20.sol";

/**
 * @title RewardUnderflowReproTest
 * @notice Regression test for finding S1 (see SECURITY_FINDINGS.md): an LP whose
 *         share value has grown past its tracked deposit must still be able to exit.
 */
contract RewardUnderflowReproTest is Test {
    BasePool pool;
    MockRewardController controller;
    TestToken loanCcy;
    ZeroDecimalTestToken collCcy;

    // Mirror test/pool.spec.ts constants.
    uint256 constant LOAN_TENOR = 86400;
    uint256 constant MAX_LOAN_PER_COLL = 1;
    uint256 constant LIQUIDITY_BND_1 = 5000;
    uint256 constant LIQUIDITY_BND_2 = 10000;
    uint256 constant MIN_LOAN = 200;
    uint256 constant DECIMALS = 0;
    uint256 constant MIN_LIQUIDITY = 5000;
    uint256 constant CREATOR_FEE = 8;
    uint96 constant REWARD_COEFFICIENT = 1e15;
    uint256 constant R1 = 2 * 1e17;
    uint256 constant R2 = 2 * 1e16;

    address constant LP_SEED = address(0x5EED); // creator who seeds the pool
    address constant LP_SMALL = address(0x5A11); // early small LP that gets locked
    address constant LP_BIG = address(0xB16); // later LP that moves the share price

    function setUp() public {
        vm.warp(1_000_000);
        loanCcy = new TestToken("Loan", "LOAN");
        collCcy = new ZeroDecimalTestToken("Collateral", "COLL");
        controller = new MockRewardController();
        controller.setRewardSupply(type(uint128).max);

        IERC20[] memory tokens = new IERC20[](2);
        tokens[0] = IERC20(address(loanCcy));
        tokens[1] = IERC20(address(collCcy));
        uint256[] memory rs = new uint256[](2);
        rs[0] = R1;
        rs[1] = R2;
        uint256[] memory bnds = new uint256[](2);
        bnds[0] = LIQUIDITY_BND_1;
        bnds[1] = LIQUIDITY_BND_2;

        pool = new BasePool(
            tokens, DECIMALS, LOAN_TENOR, MAX_LOAN_PER_COLL, rs, bnds, MIN_LOAN,
            CREATOR_FEE, MIN_LIQUIDITY, IController(address(controller)), REWARD_COEFFICIENT
        );

        _fund(LP_SEED);
        _fund(LP_SMALL);
        _fund(LP_BIG);
    }

    function _fund(address who) internal {
        loanCcy.mintTo(who, type(uint128).max);
        vm.prank(who);
        loanCcy.approve(address(pool), type(uint256).max);
    }

    function test_S1_FIXED_removeLiquidity_succeeds_after_saturating_fix() public {
        // 1. Seed the pool above minLiquidity.
        vm.prank(LP_SEED);
        pool.addLiquidity(LP_SEED, 5002, block.timestamp, 0); // totalLiquidity=5002

        // 2. Early small LP adds a tiny amount. tracker := 31.
        vm.prank(LP_SMALL);
        pool.addLiquidity(LP_SMALL, 31, block.timestamp, 0);
        assertEq(pool.lastTrackedLiquidity(LP_SMALL), 31, "tracker = raw small deposit");

        // 3. The seed LP partially removes. Because the minLiquidity buffer must
        //    stay in the pool, a partial removal returns very little liquidity but
        //    burns many shares -> totalLpShares drops far more than totalLiquidity,
        //    so the per-share value JUMPS. (This is the share-concentration step
        //    the invariant fuzzer found.)
        vm.warp(block.timestamp + 200); // clear MIN_LPING_PERIOD for LP_SEED
        vm.prank(LP_SEED);
        pool.removeLiquidity(LP_SEED, 614);

        // 4. A larger LP adds at the now-elevated share price.
        vm.prank(LP_BIG);
        pool.addLiquidity(LP_BIG, 6338, block.timestamp, 0);

        // 5. Clear MIN_LPING_PERIOD for LP_SMALL.
        vm.warp(block.timestamp + 200);

        // Show the drift: liquidityRemoved for LP_SMALL's shares now exceeds tracker.
        (, , , uint256[] memory sharesOverTime, ) = pool.getLpInfo(LP_SMALL);
        uint128 smallShares = uint128(sharesOverTime[sharesOverTime.length - 1]);
        (, , , , , uint256 totalLiquidity, uint256 totalLpShares, , ) = pool.getPoolInfo();
        uint256 liquidityRemoved = (uint256(smallShares) * (totalLiquidity - MIN_LIQUIDITY)) / totalLpShares;
        uint256 tracked = pool.lastTrackedLiquidity(LP_SMALL);
        assertGt(liquidityRemoved, tracked, "precondition: decrement must exceed tracker");

        // 6. The saturating subtraction floors the tracker at 0, so the exit succeeds.
        uint256 balBefore = loanCcy.balanceOf(LP_SMALL);
        vm.prank(LP_SMALL);
        pool.removeLiquidity(LP_SMALL, smallShares); // must NOT revert
        uint256 balAfter = loanCcy.balanceOf(LP_SMALL);

        assertEq(balAfter - balBefore, liquidityRemoved, "LP_SMALL must receive its liquidity");
        assertEq(pool.lastTrackedLiquidity(LP_SMALL), 0, "tracker floors at 0 after saturating decrement");
    }
}
