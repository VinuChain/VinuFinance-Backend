// SPDX-License-Identifier: GPL-3.0
pragma solidity ^0.8.0;

import "forge-std/Test.sol";
import {BasePool} from "../../contracts/BasePool.sol";
import {IBasePool} from "../../contracts/interfaces/IBasePool.sol";
import {MockRewardController} from "./mocks/MockRewardController.sol";
import {uintPair} from "./mocks/Pairs.sol";
import {PoolArgs, defaultPool, deployPool} from "./mocks/Pools.sol";
import {TestToken, ZeroDecimalTestToken} from "./mocks/TestTokens.sol";

contract PoolBorrowGuardsTest is Test {
    uint256 constant BASE = 1e18;
    uint256 constant R1 = 2e17;
    uint256 constant R2 = 2e16;
    uint128 constant DEPOSIT = 6_001;
    uint128 constant COLLATERAL = 10_000;

    address constant LP1 = address(0xA11CE);
    address constant LP2 = address(0xB0B);
    address constant BORROWER = address(0xD00D);

    MockRewardController controller;
    TestToken loan;
    ZeroDecimalTestToken collateral;
    BasePool pool;

    function setUp() public {
        vm.warp(1_000_000);
        controller = new MockRewardController();
        loan = new TestToken("Loan", "LOAN");
        collateral = new ZeroDecimalTestToken("Collateral", "COLL");
        pool = deployPool(defaultPool(loan, collateral, 0, controller));

        loan.mintAndApprove(LP1, 1_000_000, address(pool));
        loan.mintAndApprove(LP2, 1_000_000, address(pool));
        loan.mintAndApprove(BORROWER, 1_000_000, address(pool));
        collateral.mintAndApprove(BORROWER, 1_000_000, address(pool));
        vm.deal(BORROWER, 1 ether);
        _add(LP1);
        _add(LP2);
        vm.warp(block.timestamp + 1);
    }

    function test_borrowRejectsPausedPool() public {
        vm.prank(address(controller));
        pool.pause();
        vm.expectRevert(bytes("Pausable: paused"));
        vm.prank(BORROWER);
        pool.borrow(BORROWER, COLLATERAL, 0, type(uint128).max, type(uint256).max, 0);
    }

    function test_borrowRejectsZeroBorrower() public {
        vm.expectRevert(bytes("Invalid operation."));
        vm.prank(BORROWER);
        pool.borrow(address(0), COLLATERAL, 0, type(uint128).max, type(uint256).max, 0);
    }

    function test_borrowAndRepayRejectNativeValue() public {
        vm.expectRevert(bytes("Native value unsupported."));
        vm.prank(BORROWER);
        pool.borrow{value: 1}(BORROWER, COLLATERAL, 0, type(uint128).max, type(uint256).max, 0);

        _borrow();
        vm.warp(block.timestamp + 1);
        vm.expectRevert(bytes("Native value unsupported."));
        vm.prank(BORROWER);
        pool.repay{value: 1}(1, BORROWER);
    }

    function test_setApprovalsEmitsTheMaskedApprovals() public {
        vm.expectEmit(true, true, true, true, address(pool));
        emit IBasePool.ApprovalUpdate(LP1, LP2, 0x1a);
        vm.prank(LP1);
        pool.setApprovals(LP2, 0x3a);
    }

    function test_setApprovalsIgnoresUnknownBits() public {
        vm.recordLogs();
        vm.prank(LP1);
        pool.setApprovals(LP2, 0x20);
        assertEq(vm.getRecordedLogs().length, 0);
    }

    function test_setApprovalsRejectsSelfAndZeroAddress() public {
        vm.expectRevert(bytes("Invalid approval address."));
        vm.prank(LP1);
        pool.setApprovals(LP1, 1);

        vm.expectRevert(bytes("Invalid approval address."));
        vm.prank(LP1);
        pool.setApprovals(address(0), 1);
    }

    // Loan 1 was issued while LP1 held no shares, so it must not hold up LP1's claim on loan 2.
    function test_claimSkipsUnsettledLoanIssuedWithoutShares() public {
        _removeAll(LP1);
        _borrow();
        _add(LP1);
        _borrow();
        _repay(2);

        uint256 balanceBefore = loan.balanceOf(LP1);
        _claim(2);
        assertEq(loan.balanceOf(LP1) - balanceBefore, _repaymentPart(2, pool.getCurrentLpShares(LP1)));
        _assertCursor(3, 1);
    }

    function test_claimBatchUsesTheSharesHeldAtEachLoan() public {
        uint256 firstShares = pool.getCurrentLpShares(LP1);
        _borrow();
        _add(LP1);
        uint256 secondShares = pool.getCurrentLpShares(LP1);
        assertGt(secondShares, firstShares);
        _borrow();
        _repay(1);
        _repay(2);

        uint256 balanceBefore = loan.balanceOf(LP1);
        vm.prank(LP1);
        pool.claim(LP1, uintPair(1, 2), false, type(uint256).max);
        assertEq(
            loan.balanceOf(LP1) - balanceBefore, _repaymentPart(1, firstShares) + _repaymentPart(2, secondShares)
        );
        _assertCursor(3, 1);
    }

    function test_claimMovesCursorPastZeroShareInterval() public {
        _borrow();
        _removeAll(LP1);
        _borrow();
        _add(LP1);
        _repay(1);

        _claim(1);
        _assertCursor(3, 2);
    }

    function test_loanTermsRejectsLoanWithoutInterest() public {
        PoolArgs memory args = defaultPool(loan, collateral, 0, controller);
        args.rs = uintPair(2, 1);
        BasePool freePool = deployPool(args);
        loan.mintAndApprove(LP1, 0, address(freePool));
        vm.prank(LP1);
        freePool.addLiquidity(LP1, DEPOSIT, type(uint256).max, 0);

        vm.expectRevert(bytes("Erroneous loan terms."));
        freePool.loanTerms(COLLATERAL);
    }

    function test_loanTermsRejectsLoanAboveUint128() public {
        BasePool hugePool = _hugePool(R1, R2);
        vm.expectRevert(bytes("Loan amount too large."));
        hugePool.loanTerms(uint128(1 << 127));
    }

    function test_loanTermsRejectsInterestAboveUint256() public {
        // The highest first rate the constructor accepts for a minimum loan and first bound of 1.
        uint256 topRate = uint256(type(uint128).max) * BASE - 1;
        BasePool hugePool = _hugePool(topRate, topRate - 1);
        vm.expectRevert(bytes("Repayment too large."));
        hugePool.loanTerms(uint128(1 << 127));
    }

    /// @dev Holds almost 2**129 of liquidity, so one loan can exceed uint128.
    function _hugePool(uint256 rate1, uint256 rate2) internal returns (BasePool hugePool) {
        PoolArgs memory args = defaultPool(loan, collateral, 0, controller);
        args.maxLoanPerColl = 1 << 126;
        args.rs = uintPair(rate1, rate2);
        args.bnds = uintPair(1, 2);
        args.minLoan = 1;
        args.minLiquidity = 1 << 120;
        hugePool = deployPool(args);
        loan.mintAndApprove(LP1, 1 << 129, address(hugePool));
        for (uint256 i = 0; i < 2; i++) {
            vm.prank(LP1);
            hugePool.addLiquidity(LP1, type(uint128).max, type(uint256).max, 0);
        }
    }

    function _add(address lp) internal {
        vm.prank(lp);
        pool.addLiquidity(lp, DEPOSIT, type(uint256).max, 0);
    }

    function _removeAll(address lp) internal {
        vm.warp(block.timestamp + 120);
        uint128 shares = uint128(pool.getCurrentLpShares(lp));
        vm.prank(lp);
        pool.removeLiquidity(lp, shares);
    }

    function _borrow() internal {
        vm.warp(block.timestamp + 1);
        vm.prank(BORROWER);
        pool.borrow(BORROWER, COLLATERAL, 0, type(uint128).max, type(uint256).max, 0);
    }

    function _repay(uint256 loanIdx) internal {
        vm.warp(block.timestamp + 1);
        vm.prank(BORROWER);
        pool.repay(loanIdx, BORROWER);
    }

    function _claim(uint256 loanIdx) internal {
        uint256[] memory loanIdxs = new uint256[](1);
        loanIdxs[0] = loanIdx;
        vm.prank(LP1);
        pool.claim(LP1, loanIdxs, false, type(uint256).max);
    }

    function _repaymentPart(uint256 loanIdx, uint256 shares) internal view returns (uint256) {
        (uint128 repayment, , , uint128 totalShares, , ) = pool.loanIdxToLoanInfo(loanIdx);
        return (uint256(repayment) * shares) / totalShares;
    }

    function _assertCursor(uint32 expectedFrom, uint32 expectedPtr) internal view {
        (uint32 fromLoanIdx, , uint32 currSharePtr, , ) = pool.getLpInfo(LP1);
        assertEq(fromLoanIdx, expectedFrom);
        assertEq(currSharePtr, expectedPtr);
    }
}
