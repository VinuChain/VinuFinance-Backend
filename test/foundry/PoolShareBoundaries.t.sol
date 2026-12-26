// SPDX-License-Identifier: GPL-3.0
pragma solidity ^0.8.0;

import "forge-std/Test.sol";
import "@openzeppelin/contracts/utils/math/Math.sol";
import {BasePool} from "../../contracts/BasePool.sol";
import {MockRewardController} from "./mocks/MockRewardController.sol";
import {oneUint, uintPair} from "./mocks/Pairs.sol";
import {PoolArgs, defaultPool, deployPool} from "./mocks/Pools.sol";
import {TestToken} from "./mocks/TestTokens.sol";

contract PoolShareBoundariesTest is Test {
    uint256 constant BASE = 1e18;
    uint256 constant COLLATERAL_DECIMALS = 18;
    uint256 constant MIN_LPING_PERIOD = 120;
    // The pool mints 1000 shares per minimum liquidity, so the first deposit mints one share per unit.
    uint256 constant MIN_LIQUIDITY = 1_000;
    // Large enough that the limit of minLoan * BASE shares lies above uint128.
    uint256 constant LARGE_MIN_LOAN = 1e21;

    // BasePool storage slots
    uint256 constant TOTAL_LP_SHARES_SLOT = 6;
    uint256 constant TOTAL_LIQUIDITY_SLOT = 11;
    uint256 constant LOAN_IDX_SLOT = 12;

    address constant LP = address(0xA11CE);
    address constant NEW_LP = address(0xB0B);
    address constant BORROWER = address(0xD00D);

    MockRewardController controller;
    TestToken loan;
    TestToken collateral;

    function setUp() public {
        vm.warp(1_000_000);
        controller = new MockRewardController();
        loan = new TestToken("Loan", "LOAN");
        collateral = new TestToken("Collateral", "COLL");
    }

    function test_removeLiquidityRejectsStrangersAndZeroShares() public {
        BasePool pool = _pool(1, MIN_LIQUIDITY);
        _add(pool, 10_000);
        vm.warp(block.timestamp + MIN_LPING_PERIOD);

        vm.expectRevert(bytes("Invalid removal operation."));
        vm.prank(NEW_LP);
        pool.removeLiquidity(NEW_LP, 1);

        vm.expectRevert(bytes("Invalid removal operation."));
        vm.prank(LP);
        pool.removeLiquidity(LP, 0);
    }

    function test_addLiquidityAcceptsAThousandthOfTheMinimum() public {
        BasePool pool = _pool(1, 999_000);
        _add(pool, 1_998_000);
        assertEq(pool.getCurrentLpShares(LP), 2_000);

        _add(pool, 999);
        assertEq(pool.getCurrentLpShares(LP), 2_001);
    }

    // Lending out most of the liquidity makes shares cheap: 1,001,000 shares for 2,000 units.
    function test_addLiquidityRejectsDepositThatMintsMoreThanUint128() public {
        BasePool pool = _pool(1, MIN_LIQUIDITY);
        _add(pool, 1_001_000);
        _borrow(pool, 1_018_980);
        assertEq(_liquidity(pool), 2_000);

        vm.expectRevert(bytes("Invalid add amount."));
        _add(pool, type(uint128).max);
    }

    function test_newLpCanJoinAtTheLastLoanIndex() public {
        BasePool pool = _pool(1, MIN_LIQUIDITY);
        _add(pool, 10_000);
        // Getting here takes 2**32 - 2 loans.
        vm.store(address(pool), bytes32(LOAN_IDX_SLOT), bytes32(uint256(type(uint32).max)));

        loan.mintAndApprove(NEW_LP, 1_000, address(pool));
        vm.prank(NEW_LP);
        pool.addLiquidity(NEW_LP, 1_000, block.timestamp, 0);

        (uint32 fromLoanIdx, , , uint256[] memory shares, ) = pool.getLpInfo(NEW_LP);
        assertEq(fromLoanIdx, type(uint32).max);
        assertEq(shares.length, 1);
        assertEq(shares[0], 1_000);
    }

    function test_reinvestingClaimPaysOutOnceTheUnlockTimeNoLongerFits() public {
        BasePool pool = _pool(1, MIN_LIQUIDITY);
        _add(pool, 10_000);
        _borrowAndRepay(pool, 1_020);
        _borrowAndRepay(pool, 1_020);

        vm.warp(type(uint32).max - MIN_LPING_PERIOD);
        _claimExpectingReinvestment(pool, oneUint(1), 1_020, 1_275);

        vm.warp(block.timestamp + 1);
        _claimExpectingPayout(pool, oneUint(2), 1_020);
    }

    // The first loan lowers the share price below 999, so 999 would still mint a share.
    function test_reinvestingClaimPaysOutBelowAThousandthOfTheMinimum() public {
        BasePool pool = _pool(1, 1_000_000);
        _add(pool, 2_000_000);
        _borrowAndRepay(pool, 510_000);
        _borrowAndRepay(pool, 1_000);
        _borrowAndRepay(pool, 999);
        vm.prank(LP);
        pool.claim(LP, oneUint(1), false, block.timestamp);

        _claimExpectingReinvestment(pool, oneUint(2), 1_000, 1);
        _claimExpectingPayout(pool, oneUint(3), 999);
    }

    function test_reinvestingClaimPaysOutWhenItMintsNoShare() public {
        BasePool pool = _pool(1, MIN_LIQUIDITY);
        _add(pool, 10_000);
        _borrowAndRepay(pool, 1_001);
        _borrowAndRepay(pool, 1_000);
        vm.warp(block.timestamp + MIN_LPING_PERIOD);
        vm.prank(LP);
        pool.removeLiquidity(LP, 9_999);

        // One share is worth 1,001, before and after the first claim.
        assertEq(_liquidity(pool), 1_001);
        _claimExpectingReinvestment(pool, oneUint(1), 1_001, 1);
        _claimExpectingPayout(pool, oneUint(2), 1_000);
    }

    // With a minimum loan of 1, the pool must stay below BASE shares.
    function test_reinvestingClaimKeepsSharesBelowMinLoanLimit() public {
        BasePool pool = _pool(1, MIN_LIQUIDITY);
        _add(pool, uint128(BASE - 1 - 1_020));
        _borrowAndRepay(pool, 1_020);
        _claimExpectingReinvestment(pool, oneUint(1), 1_020, 1_020);
        assertEq(pool.getCurrentLpShares(LP), BASE - 1);

        pool = _pool(1, MIN_LIQUIDITY);
        _add(pool, uint128(BASE - 1_020));
        _borrowAndRepay(pool, 1_020);
        _claimExpectingPayout(pool, oneUint(1), 1_020);
    }

    function test_reinvestingClaimKeepsSharesWithinUint128() public {
        uint256 repayment = 1.02e21;
        // The loan lowered the share price a little, so the repayment mints more shares than units.
        uint128 newShares = 1.02e21 + 2_997;

        BasePool pool = _pool(LARGE_MIN_LOAN, MIN_LIQUIDITY);
        _add(pool, type(uint128).max - newShares);
        _borrowAndRepay(pool, repayment);
        _claimExpectingReinvestment(pool, oneUint(1), repayment, newShares);
        assertEq(pool.getCurrentLpShares(LP), type(uint128).max);

        pool = _pool(LARGE_MIN_LOAN, MIN_LIQUIDITY);
        _add(pool, type(uint128).max - newShares + 1);
        _borrowAndRepay(pool, repayment);
        _claimExpectingPayout(pool, oneUint(1), repayment);
    }

    function test_reinvestingClaimStopsAtLoanTermsRange() public {
        uint256 repayment = 1.02e30;
        _claimExpectingReinvestment(_nearlyFullPool(repayment, repayment), oneUint(1), repayment, 1_020);
        _claimExpectingPayout(_nearlyFullPool(repayment, repayment - 1), oneUint(1), repayment);
    }

    function test_reinvestingClaimOfDefaultedLoanPaysOnlyCollateral() public {
        BasePool pool = _pool(1, MIN_LIQUIDITY);
        _add(pool, 10_000);
        _borrow(pool, 1_020);
        vm.warp(block.timestamp + 86_401);

        _claimExpectingPayout(pool, oneUint(1), 0);
        assertEq(collateral.balanceOf(LP), 1_125);
    }

    // The share calculation gives up once shares * repayments no longer fits uint256.
    function test_reinvestingClaimPaysOutWhenTheShareProductOverflows() public {
        uint256 shares = type(uint128).max / 3;
        // shares divides type(uint256).max, so this is the largest repayment that still fits.
        uint256 repayments = type(uint256).max / shares;

        (BasePool pool, uint256[] memory loanIdxs) = _poolWithFiveRepaidLoans(repayments);
        assertEq(pool.getCurrentLpShares(LP), shares);
        _claimExpectingReinvestment(pool, loanIdxs, repayments, type(uint256).max / _liquidity(pool));

        (pool, loanIdxs) = _poolWithFiveRepaidLoans(repayments + 1);
        _claimExpectingPayout(pool, loanIdxs, repayments + 1);
    }

    function test_loanTermsSeparatesInterestAboveUint256FromRepaymentAboveUint128() public {
        uint256 rate = (BASE - 1) * (2 ** 128 + 1);
        PoolArgs memory args = _poolArgs(1, 1 << 120);
        args.maxLoanPerColl = 2 * BASE;
        args.rs = uintPair(rate + 1, rate);
        BasePool pool = _deploy(args);
        for (uint256 i = 0; i < 3; i++) {
            _add(pool, type(uint128).max);
        }

        // loan * rate is (BASE - 1) * (2**256 - 1), so the interest is just below 2**256.
        uint128 pledge = _pledgeFor(pool, type(uint128).max);
        vm.expectRevert(bytes("Repayment amount too large."));
        pool.loanTerms(pledge);

        // loan * rate lies between BASE * 2**256 and (BASE + 1) * 2**256, so the interest just stops fitting.
        pledge = _pledgeFor(pool, 2 ** 128 + 5e20);
        vm.expectRevert(bytes("Repayment too large."));
        pool.loanTerms(pledge);
    }

    /// @dev Every loan costs 2% as long as more than 2 units stay available.
    function _poolArgs(uint256 minLoan, uint256 minLiquidity) internal view returns (PoolArgs memory args) {
        args = defaultPool(loan, collateral, COLLATERAL_DECIMALS, controller);
        args.maxLoanPerColl = BASE;
        args.bnds = uintPair(1, 2);
        args.minLoan = minLoan;
        args.minLiquidity = minLiquidity;
    }

    function _deploy(PoolArgs memory args) internal returns (BasePool pool) {
        pool = deployPool(args);
        loan.mintAndApprove(LP, 1e40, address(pool));
        loan.mintAndApprove(BORROWER, 1e40, address(pool));
        collateral.mintAndApprove(BORROWER, 1e40, address(pool));
    }

    function _pool(uint256 minLoan, uint256 minLiquidity) internal returns (BasePool) {
        return _deploy(_poolArgs(minLoan, minLiquidity));
    }

    /// @dev Has one repaid loan and room for `room` more liquidity before loanTerms could overflow.
    function _nearlyFullPool(uint256 repayment, uint256 room) internal returns (BasePool pool) {
        pool = _pool(LARGE_MIN_LOAN, 1e30);
        _add(pool, 3e30);
        _borrowAndRepay(pool, repayment);

        // Filling the pool takes about 1.7e20 deposits of type(uint128).max, at 1e27 units per share.
        uint256 maxLiquidity = type(uint256).max / (2 * 10 ** COLLATERAL_DECIMALS);
        vm.store(address(pool), bytes32(TOTAL_LIQUIDITY_SLOT), bytes32(maxLiquidity - room));
        vm.store(address(pool), bytes32(TOTAL_LP_SHARES_SLOT), bytes32(maxLiquidity / 1e27));
    }

    /// @dev The deposits mint type(uint128).max / 3 shares at 15 units per share.
    function _poolWithFiveRepaidLoans(uint256 repayments)
        internal
        returns (BasePool pool, uint256[] memory loanIdxs)
    {
        pool = _pool(LARGE_MIN_LOAN, 15_000);
        for (uint256 i = 0; i < 5; i++) {
            _add(pool, type(uint128).max);
        }
        loanIdxs = new uint256[](5);
        for (uint256 i = 0; i < 5; i++) {
            uint256 part = repayments / 5;
            _borrowAndRepay(pool, i < 4 ? part : repayments - 4 * part);
            loanIdxs[i] = i + 1;
        }
    }

    function _add(BasePool pool, uint128 amount) internal {
        vm.prank(LP);
        pool.addLiquidity(LP, amount, block.timestamp, 0);
    }

    /// @dev Takes the loan that costs `repayment`, including 2% interest rounded down.
    function _borrow(BasePool pool, uint256 repayment) internal returns (uint256 loanIdx) {
        uint128 pledge = _pledgeFor(pool, repayment - repayment / 51);
        (, , , , , , , , loanIdx) = pool.getPoolInfo();
        vm.warp(block.timestamp + 1);
        vm.prank(BORROWER);
        pool.borrow(BORROWER, pledge, 0, type(uint128).max, block.timestamp, 0);
        (uint128 due, , , , , ) = pool.loanIdxToLoanInfo(loanIdx);
        assertEq(due, repayment);
    }

    function _borrowAndRepay(BasePool pool, uint256 repayment) internal {
        uint256 loanIdx = _borrow(pool, repayment);
        vm.warp(block.timestamp + 1);
        vm.prank(BORROWER);
        pool.repay(loanIdx, BORROWER);
    }

    /// @dev The smallest pledge whose loan is `amount`.
    function _pledgeFor(BasePool pool, uint256 amount) internal view returns (uint128) {
        (, , uint256 maxLoanPerColl, , , , , , ) = pool.getPoolInfo();
        uint256 available = _liquidity(pool) - pool.minLiquidity();
        return uint128(
            Math.mulDiv(amount * BASE, available, maxLoanPerColl * (available - amount), Math.Rounding.Up)
        );
    }

    function _claimExpectingReinvestment(
        BasePool pool,
        uint256[] memory loanIdxs,
        uint256 repayments,
        uint256 newShares
    ) internal {
        uint256 balanceBefore = loan.balanceOf(LP);
        uint256 sharesBefore = pool.getCurrentLpShares(LP);
        uint256 liquidityBefore = _liquidity(pool);
        _claimReinvesting(pool, loanIdxs);
        assertEq(loan.balanceOf(LP), balanceBefore);
        assertEq(pool.getCurrentLpShares(LP), sharesBefore + newShares);
        assertEq(_liquidity(pool), liquidityBefore + repayments);
    }

    function _claimExpectingPayout(BasePool pool, uint256[] memory loanIdxs, uint256 repayments) internal {
        uint256 balanceBefore = loan.balanceOf(LP);
        uint256 sharesBefore = pool.getCurrentLpShares(LP);
        uint256 liquidityBefore = _liquidity(pool);
        _claimReinvesting(pool, loanIdxs);
        assertEq(loan.balanceOf(LP), balanceBefore + repayments);
        assertEq(pool.getCurrentLpShares(LP), sharesBefore);
        assertEq(_liquidity(pool), liquidityBefore);
    }

    function _claimReinvesting(BasePool pool, uint256[] memory loanIdxs) internal {
        vm.prank(LP);
        pool.claim(LP, loanIdxs, true, block.timestamp);
    }

    function _liquidity(BasePool pool) internal view returns (uint256 totalLiquidity) {
        (, , , , , totalLiquidity, , , ) = pool.getPoolInfo();
    }
}
