// SPDX-License-Identifier: GPL-3.0
pragma solidity ^0.8.0;

import "forge-std/Test.sol";
import {BasePool} from "../../contracts/BasePool.sol";
import {MockRewardController} from "./mocks/MockRewardController.sol";
import {PoolArgs, defaultPool, deployPool} from "./mocks/Pools.sol";
import {TestToken} from "./mocks/TestTokens.sol";

contract PoolAccountingGuardsTest is Test {
    uint256 constant BASE = 1e18;
    uint256 constant COLLATERAL_DECIMALS = 18;
    uint256 constant LOAN_TENOR = 86_400;
    // The pool mints 1000 shares per minimum liquidity, so the first deposit mints one share per unit.
    uint256 constant MIN_LIQUIDITY = 1_000;
    uint256 constant MIN_LOAN = 200;
    // Large enough that the limit of minLoan * BASE shares lies above uint128.
    uint256 constant LARGE_MIN_LOAN = 1e21;

    // BasePool storage slots
    uint256 constant TOTAL_LP_SHARES_SLOT = 6;
    uint256 constant TOTAL_LIQUIDITY_SLOT = 11;
    uint256 constant LOAN_IDX_SLOT = 12;

    address constant LP = address(0xA11CE);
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

    function test_addLiquidityRejectsAmountBelowTheMinimum() public {
        BasePool pool = _pool(MIN_LOAN);
        vm.expectRevert(bytes("Invalid add amount."));
        _add(pool, 0);
    }

    // The depositor would pay and get no shares for it.
    function test_addLiquidityRejectsDepositThatMintsNoShares() public {
        BasePool pool = _pool(MIN_LOAN);
        _add(pool, 6_000);
        vm.warp(block.timestamp + 120);
        vm.prank(LP);
        pool.removeLiquidity(LP, 5_999);
        assertEq(pool.getCurrentLpShares(LP), 1);

        vm.expectRevert(bytes("Invalid add amount."));
        _add(pool, 1_000);
    }

    function test_addLiquidityRejectsShareTotalAboveUint128() public {
        BasePool pool = _pool(LARGE_MIN_LOAN);
        _add(pool, type(uint128).max);
        assertEq(pool.getCurrentLpShares(LP), type(uint128).max);

        vm.expectRevert(bytes("LP shares too large."));
        _add(pool, 1);
    }

    function test_addLiquidityKeepsSharesBelowMinLoanLimit() public {
        BasePool pool = _pool(1);
        _add(pool, uint128(BASE - 1));
        assertEq(pool.getCurrentLpShares(LP), BASE - 1);

        vm.expectRevert(bytes("Cannot add liquidity."));
        _add(pool, 1);
    }

    // Any more liquidity could overflow loanTerms and block every later borrow.
    function test_addLiquidityStopsAtLoanTermsRange() public {
        BasePool pool = _pool(LARGE_MIN_LOAN);
        uint256 maxLiquidity = type(uint256).max / (2 * 10 ** COLLATERAL_DECIMALS);
        uint128 room = 1e30;
        vm.store(address(pool), bytes32(TOTAL_LIQUIDITY_SLOT), bytes32(maxLiquidity - room));
        vm.store(address(pool), bytes32(TOTAL_LP_SHARES_SLOT), bytes32(uint256(1e30)));

        vm.expectRevert(bytes("Liquidity too large."));
        _add(pool, room + 1);

        _add(pool, room);
        (, , , , , uint256 totalLiquidity, , , ) = pool.getPoolInfo();
        assertEq(totalLiquidity, maxLiquidity);
    }

    function test_addLiquidityRejectsShareChangeAtLoanIndexCeiling() public {
        BasePool pool = _pool(MIN_LOAN);
        _add(pool, 6_000);
        vm.store(address(pool), bytes32(LOAN_IDX_SLOT), bytes32(uint256(type(uint32).max)));

        vm.expectRevert(bytes("Loan index too large."));
        _add(pool, 1_000);
    }

    function test_removingAnAddBeforeTheNextLoanUndoesItsHistoryEntry() public {
        BasePool pool = _pool(MIN_LOAN);
        _add(pool, 6_000);
        uint256 initialShares = pool.getCurrentLpShares(LP);

        vm.warp(block.timestamp + 1);
        _borrow(pool);

        _add(pool, 1_000);
        uint256 addedShares = pool.getCurrentLpShares(LP) - initialShares;
        vm.warp(block.timestamp + 120);
        vm.prank(LP);
        pool.removeLiquidity(LP, uint128(addedShares));

        (, , , uint256[] memory shares, uint256[] memory changes) = pool.getLpInfo(LP);
        assertEq(shares.length, 1);
        assertEq(shares[0], initialShares);
        assertEq(changes.length, 0);
    }

    function test_borrowRejectsExpiryAboveUint32() public {
        BasePool pool = _pool(MIN_LOAN);
        _add(pool, 6_000);
        uint256 lastBorrowTime = type(uint32).max - LOAN_TENOR;

        vm.warp(lastBorrowTime + 1);
        vm.expectRevert(bytes("Loan expiry too large."));
        _borrow(pool);

        vm.warp(lastBorrowTime);
        _borrow(pool);
        (, , , , uint32 expiry, ) = pool.loanIdxToLoanInfo(1);
        assertEq(expiry, type(uint32).max);
    }

    function _pool(uint256 minLoan) internal returns (BasePool pool) {
        PoolArgs memory args = defaultPool(loan, collateral, COLLATERAL_DECIMALS, controller);
        args.minLoan = minLoan;
        args.minLiquidity = MIN_LIQUIDITY;
        pool = deployPool(args);
        loan.mintAndApprove(LP, 1e40, address(pool));
        collateral.mintAndApprove(BORROWER, 10_000 * BASE, address(pool));
    }

    function _add(BasePool pool, uint128 amount) internal {
        vm.prank(LP);
        pool.addLiquidity(LP, amount, block.timestamp, 0);
    }

    function _borrow(BasePool pool) internal {
        vm.prank(BORROWER);
        pool.borrow(BORROWER, uint128(10_000 * BASE), 0, type(uint128).max, block.timestamp, 0);
    }
}
