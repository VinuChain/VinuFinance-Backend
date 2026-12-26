// SPDX-License-Identifier: GPL-3.0
pragma solidity ^0.8.0;

import "forge-std/Test.sol";
import {BasePool} from "../../contracts/BasePool.sol";
import {IController} from "../../contracts/interfaces/IController.sol";
import {MockRewardController} from "./mocks/MockRewardController.sol";
import {PoolArgs, defaultPool, deployPool} from "./mocks/Pools.sol";
import {TestToken, ZeroDecimalTestToken} from "./mocks/TestTokens.sol";
import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "@openzeppelin/contracts/interfaces/IERC165.sol";

/// @notice Mints to or burns from one chosen account during every transfer.
contract SkewedToken is TestToken {
    address private skewedAccount;
    int256 private skewedBy;

    constructor() TestToken("Skewed loan", "SKL") {}

    function skew(address account, int256 change) external {
        skewedAccount = account;
        skewedBy = change;
    }

    function _transfer(address from, address to, uint256 amount) internal override {
        super._transfer(from, to, amount);
        if (skewedBy > 0) _mint(skewedAccount, uint256(skewedBy));
        if (skewedBy < 0) _burn(skewedAccount, uint256(-skewedBy));
    }
}

/// @notice Counts revenue deposits, and takes their tokens only while that is turned on.
contract CountingRevenueController is IController {
    bool public takesRevenue;
    uint256 public revenueDeposits;

    function setTakesRevenue(bool enabled) external {
        takesRevenue = enabled;
    }

    function supportsInterface(bytes4 interfaceId) external pure override returns (bool) {
        return interfaceId == type(IERC165).interfaceId || interfaceId == type(IController).interfaceId;
    }

    function poolWhitelisted(address) external pure returns (bool) {
        return true;
    }

    function depositRevenue(IERC20 token, uint256 amount) external payable override {
        revenueDeposits++;
        if (takesRevenue) token.transferFrom(msg.sender, address(this), amount);
    }

    function requestTokenDistribution(address, uint128, uint32, uint96) external pure override returns (uint256) {
        return 0;
    }

    function requestTokenDistributionExact(address, uint256) external pure override returns (uint256) {
        return 0;
    }
}

contract PoolRewardBoundariesTest is Test {
    uint256 constant START = 1_000_000;
    uint256 constant MIN_LPING_PERIOD = 120;
    // Mints one share per unit, and earns 1e18 reward units per second.
    uint128 constant DEPOSIT = 1e18;

    address constant LP = address(0xA11CE);
    address constant SMALL_LP = address(0xB0B);
    address constant BORROWER = address(0xD00D);

    SkewedToken loan;
    ZeroDecimalTestToken collateral;
    MockRewardController controller;
    BasePool pool;

    function setUp() public {
        vm.warp(START);
        loan = new SkewedToken();
        collateral = new ZeroDecimalTestToken("Collateral", "COLL");
        controller = new MockRewardController();
        pool = _fundedPool(controller);
    }

    function test_rewardsAreExactForOneSecondAndOneUnit() public {
        _add(SMALL_LP, 1);
        assertEq(pool.lastTrackedLiquidity(SMALL_LP), 1);
        vm.warp(block.timestamp + 1);
        _updateReward(LP);
        _updateReward(SMALL_LP);
        assertEq(pool.pendingRewardDebt(LP), 1e18);
        assertEq(pool.pendingRewardDebt(SMALL_LP), 1);

        controller.setRewardSupply(1);
        _updateReward(SMALL_LP);
        assertEq(pool.pendingRewardDebt(SMALL_LP), 0);
        assertEq(controller.rewardBalance(SMALL_LP), 1);
    }

    function test_rewardTimeStopsAtUint32() public {
        vm.warp(uint256(type(uint32).max) + 5);
        _updateReward(LP);
        assertEq(pool.lastRewardTimestamp(LP), type(uint32).max);
        assertEq(pool.pendingRewardDebt(LP), (uint256(type(uint32).max) - START) * 1e18);
    }

    function test_failedRewardRequestAddsTheWholeRewardToTheDebt() public {
        _accrueSmallDebt();

        vm.mockCallRevert(
            address(controller),
            abi.encodeWithSelector(controller.requestTokenDistribution.selector),
            bytes("Controller unavailable.")
        );
        vm.warp(block.timestamp + 7);
        _updateReward(SMALL_LP);
        assertEq(pool.pendingRewardDebt(SMALL_LP), 12);
    }

    function test_retryPendingRewardPaysTheRequestedPartOfTheDebt() public {
        _accrueSmallDebt();
        controller.setRewardSupply(9);

        assertEq(pool.retryPendingReward(SMALL_LP, 1), 1);
        assertEq(pool.pendingRewardDebt(SMALL_LP), 4);

        // A controller that reports more than it was asked for cannot clear more debt than that.
        vm.mockCall(
            address(controller),
            abi.encodeCall(controller.requestTokenDistributionExact, (SMALL_LP, 2)),
            abi.encode(uint256(3))
        );
        assertEq(pool.retryPendingReward(SMALL_LP, 2), 2);
        assertEq(pool.pendingRewardDebt(SMALL_LP), 2);
        vm.clearMockedCalls();

        assertEq(pool.retryPendingReward(SMALL_LP, 100), 2);
        assertEq(pool.pendingRewardDebt(SMALL_LP), 0);
        assertEq(controller.rewardBalance(SMALL_LP), 3);
    }

    // After the repayment, the unit of revenue is all the collateral the pool holds.
    function test_oneUnitOfRevenueIsKeptAndFlushed() public {
        CountingRevenueController revenueController = new CountingRevenueController();
        BasePool revenuePool = _fundedPool(revenueController);
        _borrow(revenuePool, 1_000);
        assertEq(revenuePool.pendingRevenue(collateral), 1);
        assertEq(revenueController.revenueDeposits(), 1);

        vm.warp(block.timestamp + 1);
        vm.prank(BORROWER);
        revenuePool.repay(1, BORROWER);
        assertEq(collateral.balanceOf(address(revenuePool)), 1);

        revenueController.setTakesRevenue(true);
        assertEq(revenuePool.flushPendingRevenue(collateral, 1), 1);
        assertEq(revenuePool.pendingRevenue(collateral), 0);
        assertEq(collateral.balanceOf(address(revenueController)), 1);
    }

    function test_flushesOnlyTheRequestedRevenue() public {
        CountingRevenueController revenueController = new CountingRevenueController();
        BasePool revenuePool = _fundedPool(revenueController);
        _borrow(revenuePool, 10_000);
        assertEq(revenuePool.pendingRevenue(collateral), 10);

        revenueController.setTakesRevenue(true);
        vm.expectEmit(true, true, true, true, address(collateral));
        emit IERC20.Approval(address(revenuePool), address(revenueController), 4);
        assertEq(revenuePool.flushPendingRevenue(collateral, 4), 4);
        assertEq(revenuePool.pendingRevenue(collateral), 6);

        // New revenue does not flush the older revenue with it.
        _borrow(revenuePool, 10_000);
        assertEq(revenuePool.pendingRevenue(collateral), 6);
        assertEq(collateral.balanceOf(address(revenueController)), 14);
    }

    function test_incomingTransferMustMoveExactlyTheAmount() public {
        // The sender pays one unit too much.
        _expectUnsupportedToken(LP, -1);
        pool.addLiquidity(LP, 1_000, block.timestamp, 0);

        // The sender ends up with one unit more than before.
        _expectUnsupportedToken(LP, 1_001);
        pool.addLiquidity(LP, 1_000, block.timestamp, 0);

        // The pool ends up with one unit less than before.
        _expectUnsupportedToken(address(pool), -1_001);
        pool.addLiquidity(LP, 1_000, block.timestamp, 0);
    }

    // The 1,000 shares are worth 999 units, because the pool keeps its minimum liquidity.
    function test_outgoingTransferMustMoveExactlyTheAmount() public {
        vm.warp(block.timestamp + MIN_LPING_PERIOD);

        // The pool pays one unit too much.
        _expectUnsupportedToken(address(pool), -1);
        pool.removeLiquidity(LP, 1_000);

        // The pool ends up with one unit more than before.
        _expectUnsupportedToken(address(pool), 1_000);
        pool.removeLiquidity(LP, 1_000);

        // The recipient ends up with one unit less than before.
        _expectUnsupportedToken(LP, -1_000);
        pool.removeLiquidity(LP, 1_000);

        loan.skew(LP, 0);
        uint256 balanceBefore = loan.balanceOf(LP);
        vm.prank(LP);
        pool.removeLiquidity(LP, 1_000);
        assertEq(loan.balanceOf(LP), balanceBefore + 999);
    }

    /// @dev The creator fee is 0.1%.
    function _fundedPool(IController poolController) internal returns (BasePool fundedPool) {
        PoolArgs memory args = defaultPool(loan, collateral, 0, poolController);
        args.minLiquidity = 1_000;
        args.creatorFee = 1e15;
        args.rewardCoefficient = 1e18;
        fundedPool = deployPool(args);
        loan.mintAndApprove(LP, 2 * DEPOSIT, address(fundedPool));
        loan.mintAndApprove(SMALL_LP, 1, address(fundedPool));
        loan.mintAndApprove(BORROWER, 2_000, address(fundedPool));
        collateral.mintAndApprove(BORROWER, 20_000, address(fundedPool));
        vm.prank(LP);
        fundedPool.addLiquidity(LP, DEPOSIT, block.timestamp, 0);
    }

    function _add(address lp, uint128 amount) internal {
        vm.prank(lp);
        pool.addLiquidity(lp, amount, block.timestamp, 0);
    }

    function _updateReward(address lp) internal {
        vm.prank(lp);
        pool.forceRewardUpdate(lp);
    }

    /// @dev Leaves SMALL_LP with 1 unit of liquidity and an unpaid reward of 5.
    function _accrueSmallDebt() internal {
        _add(SMALL_LP, 1);
        vm.warp(block.timestamp + 5);
        _updateReward(SMALL_LP);
        assertEq(pool.pendingRewardDebt(SMALL_LP), 5);
    }

    function _borrow(BasePool from, uint128 amount) internal {
        vm.warp(block.timestamp + 1);
        vm.prank(BORROWER);
        from.borrow(BORROWER, amount, 0, type(uint128).max, block.timestamp, 0);
    }

    /// @dev Changes `account` by `change` in the next call's transfer, which LP makes.
    function _expectUnsupportedToken(address account, int256 change) internal {
        loan.skew(account, change);
        vm.expectRevert(bytes("Unsupported token behavior."));
        vm.prank(LP);
    }
}
