// SPDX-License-Identifier: GPL-3.0
pragma solidity ^0.8.0;

import "forge-std/Test.sol";
import {BasePool} from "../../contracts/BasePool.sol";
import {IBasePool} from "../../contracts/interfaces/IBasePool.sol";
import {MockRewardController} from "./mocks/MockRewardController.sol";
import {PoolArgs, defaultPool, deployPool} from "./mocks/Pools.sol";
import {TestToken, ZeroDecimalTestToken} from "./mocks/TestTokens.sol";

contract PoolRewardGuardsTest is Test {
    uint128 constant DEPOSIT = 50_000;
    uint128 constant COLLATERAL = 10_000;
    // 1% of COLLATERAL
    uint256 constant FEE_AMOUNT = 100;
    // DEPOSIT * 100 seconds * coefficient 1e15 / 1e18
    uint256 constant REWARD = 5_000;
    uint256 constant PENDING_REVENUE_SLOT = 27;

    address constant LP = address(0xA11CE);
    address constant DELEGATE = address(0xDE1E);
    address constant BORROWER = address(0xD00D);

    TestToken loan;
    ZeroDecimalTestToken collateral;
    // Its depositRevenue takes nothing, so the pool's revenue stays pending.
    MockRewardController controller;
    BasePool pool;

    function setUp() public {
        vm.warp(1_000_000);
        loan = new TestToken("Reward loan", "RWL");
        collateral = new ZeroDecimalTestToken("Reward collateral", "RWC");
        controller = new MockRewardController();
        PoolArgs memory args = defaultPool(loan, collateral, 0, controller);
        args.creatorFee = 1e16;
        args.rewardCoefficient = 1e15;
        pool = deployPool(args);
        loan.mintAndApprove(LP, DEPOSIT, address(pool));
        loan.mintAndApprove(BORROWER, DEPOSIT, address(pool));
        collateral.mintAndApprove(BORROWER, COLLATERAL, address(pool));
        vm.prank(LP);
        pool.addLiquidity(LP, DEPOSIT, block.timestamp, 0);
    }

    function test_reinvestingClaimRejectsPastDeadline() public {
        _borrowAndRepay();
        vm.expectRevert(bytes("Past deadline."));
        vm.prank(LP);
        pool.claim(LP, _loanOne(), true, block.timestamp - 1);
    }

    function test_reinvestingClaimNeedsAddLiquidityApproval() public {
        _borrowAndRepay();
        uint256 sharesBefore = pool.getCurrentLpShares(LP);

        vm.prank(LP);
        pool.setApprovals(DELEGATE, 8); // CLAIM
        vm.expectRevert(bytes("Sender not approved."));
        vm.prank(DELEGATE);
        pool.claim(LP, _loanOne(), true, block.timestamp);

        vm.prank(LP);
        pool.setApprovals(DELEGATE, 10); // CLAIM and ADD_LIQUIDITY
        vm.prank(DELEGATE);
        pool.claim(LP, _loanOne(), true, block.timestamp);
        assertGt(pool.getCurrentLpShares(LP), sharesBefore);
    }

    function test_unfundedRewardEmitsTheNewDebt() public {
        controller.setRewardSupply(1_000);
        vm.warp(block.timestamp + 100);
        vm.expectEmit(true, true, true, true, address(pool));
        emit IBasePool.RewardDebtUpdated(LP, REWARD, 1_000, REWARD - 1_000);
        vm.prank(LP);
        pool.forceRewardUpdate(LP);
    }

    function test_rewardUpdatePaysOutstandingDebt() public {
        _accrueRewardDebt();
        controller.setRewardSupply(3 * REWARD);
        vm.warp(block.timestamp + 100);
        vm.prank(LP);
        pool.forceRewardUpdate(LP);
        assertEq(pool.pendingRewardDebt(LP), 0);
        assertEq(controller.rewardBalance(LP), 2 * REWARD);
    }

    function test_retryPendingRewardEmitsTheRemainingDebt() public {
        _accrueRewardDebt();
        controller.setRewardSupply(1_500);
        vm.expectEmit(true, true, true, true, address(pool));
        emit IBasePool.RewardDebtUpdated(LP, 2_000, 1_500, REWARD - 1_500);
        pool.retryPendingReward(LP, 2_000);
    }

    function test_retryPendingRewardPaysNothingWhileNotWhitelisted() public {
        _accrueRewardDebt();
        controller.setRewardSupply(REWARD);
        vm.mockCall(address(controller), abi.encodeCall(controller.poolWhitelisted, (address(pool))), abi.encode(false));
        assertEq(pool.retryPendingReward(LP, REWARD), 0);
        assertEq(pool.pendingRewardDebt(LP), REWARD);
    }

    function test_retryPendingRewardDoesNothingWithoutDebt() public {
        vm.recordLogs();
        assertEq(pool.retryPendingReward(LP, REWARD), 0);
        assertEq(vm.getRecordedLogs().length, 0);
    }

    function test_poolWithoutRewardsNeverAsksTheController() public {
        BasePool plainPool = deployPool(defaultPool(loan, collateral, 0, controller));
        loan.mintAndApprove(LP, DEPOSIT, address(plainPool));
        vm.startPrank(LP);
        plainPool.addLiquidity(LP, DEPOSIT, block.timestamp, 0);
        vm.warp(block.timestamp + 100);
        plainPool.forceRewardUpdate(LP);
        assertEq(controller.maxLiquidityRequested(), 0);
    }

    function test_retryPendingRewardRejectsZeroAmount() public {
        vm.expectRevert(bytes("Invalid reward amount."));
        pool.retryPendingReward(LP, 0);
    }

    function test_flushPendingRevenueRejectsZeroAmountAndNothingPending() public {
        _borrow();
        assertEq(pool.pendingRevenue(collateral), FEE_AMOUNT);
        vm.expectRevert(bytes("Invalid revenue amount."));
        pool.flushPendingRevenue(collateral, 0);

        assertEq(pool.pendingRevenue(loan), 0);
        vm.expectRevert(bytes("No pending revenue."));
        pool.flushPendingRevenue(loan, 1);
    }

    function test_revenueAbovePendingLimitIsRejected() public {
        vm.store(
            address(pool),
            keccak256(abi.encode(address(collateral), PENDING_REVENUE_SLOT)),
            bytes32(type(uint256).max - FEE_AMOUNT + 1)
        );
        assertEq(pool.pendingRevenue(collateral), type(uint256).max - FEE_AMOUNT + 1);

        vm.warp(block.timestamp + 1);
        vm.expectRevert(bytes("Revenue too large."));
        vm.prank(BORROWER);
        pool.borrow(BORROWER, COLLATERAL, 0, type(uint128).max, block.timestamp, 0);
    }

    // Anyone who could call this directly could move LP principal to the controller as revenue.
    function test_attemptRevenueDepositIsSelfCallOnly() public {
        vm.expectRevert(bytes("Self call only."));
        vm.prank(DELEGATE);
        pool._attemptRevenueDeposit(loan, DEPOSIT);
    }

    function _borrow() internal {
        vm.warp(block.timestamp + 1);
        vm.prank(BORROWER);
        pool.borrow(BORROWER, COLLATERAL, 0, type(uint128).max, block.timestamp, 0);
    }

    function _borrowAndRepay() internal {
        _borrow();
        vm.warp(block.timestamp + 1);
        vm.prank(BORROWER);
        pool.repay(1, BORROWER);
    }

    function _accrueRewardDebt() internal {
        vm.warp(block.timestamp + 100);
        vm.prank(LP);
        pool.forceRewardUpdate(LP);
        assertEq(pool.pendingRewardDebt(LP), REWARD);
    }

    function _loanOne() internal pure returns (uint256[] memory loanIdxs) {
        loanIdxs = new uint256[](1);
        loanIdxs[0] = 1;
    }
}
