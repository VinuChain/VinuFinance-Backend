// SPDX-License-Identifier: GPL-3.0
pragma solidity ^0.8.0;

import "forge-std/Test.sol";
import {BasePool} from "../../contracts/BasePool.sol";
import {Controller} from "../../contracts/Controller.sol";
import {EmergencyWithdrawal} from "../../contracts/EmergencyWithdrawal.sol";
import {MockRewardController} from "./mocks/MockRewardController.sol";
import {PoolArgs, defaultPool, deployPool, encodePool} from "./mocks/Pools.sol";
import {CallbackSafetyToken, TestToken, ZeroDecimalTestToken} from "./mocks/TestTokens.sol";
import "@openzeppelin/contracts/token/ERC20/IERC20.sol";

/// @dev This contract is the LP, borrower and voter, and it receives the token callback, so
/// every reentrant call below would succeed if its guard were removed.
contract ReentrancyGuardsTest is Test {
    using stdStorage for StdStorage;

    CallbackSafetyToken hookToken;
    ZeroDecimalTestToken collateral;
    TestToken vote;
    BasePool pool;
    Controller controller;

    address private hookTarget;
    bytes private hookData;
    bytes private hookResult;

    function setUp() public {
        vm.warp(1_000_000);
        hookToken = new CallbackSafetyToken("Hook", "HOOK");
        hookToken.configureCallback(address(this), abi.encodeCall(this.onTransfer, ()));
        collateral = new ZeroDecimalTestToken("Collateral", "COLL");
        vote = new TestToken("Vote", "VOTE");
        _setUpPool();
        _setUpController();
    }

    // Loan 1 is repaid and claimable, loan 2 is open, and the creator fees are pending revenue.
    function _setUpPool() internal {
        PoolArgs memory args = defaultPool(hookToken, collateral, 0, new MockRewardController());
        args.creatorFee = 1e16;
        args.rewardCoefficient = 1e15;
        pool = deployPool(args);
        hookToken.mintAndApprove(address(this), 1_000_000, address(pool));
        collateral.mintAndApprove(address(this), 1_000_000, address(pool));
        pool.addLiquidity(address(this), 20_000, 1_000_000, 0);
        vm.warp(1_000_001);
        pool.borrow(address(this), 10_000, 0, type(uint128).max, 1_000_001, 0);
        pool.borrow(address(this), 10_000, 0, type(uint128).max, 1_000_001, 0);
        vm.warp(1_000_200);
        pool.repay(1, address(this));
        assertGt(pool.pendingRevenue(collateral), 0);
    }

    // One claimable revenue snapshot, a funded reward supply and an uncollected reward.
    function _setUpController() internal {
        controller = new Controller(vote, 5_000, 5_000, 5_000, 5_000, 100, 0, address(this));
        vote.mintAndApprove(address(this), 1_000, address(controller));
        controller.depositVoteToken(100);
        controller.depositRewardSupply(100);
        stdstore.target(address(controller)).sig("poolWhitelisted(address)").with_key(address(this)).checked_write(true);
        controller.requestTokenDistributionExact(address(this), 10);
        hookToken.mintAndApprove(address(this), 1_000, address(controller));
        controller.depositRevenue(hookToken, 10);
        assertEq(controller.numTokenSnapshots(hookToken), 1);
    }

    function onTransfer() external {
        hookToken.setCallbackEnabled(false);
        (bool success, bytes memory result) = hookTarget.call(hookData);
        hookResult = success ? bytes("reentrant call succeeded") : result;
    }

    function _armHook(address target, bytes memory data) internal {
        hookTarget = target;
        hookData = data;
        hookToken.setCallbackEnabled(true);
    }

    function _assertHookBlocked() internal view {
        assertEq(hookResult, abi.encodeWithSignature("Error(string)", "ReentrancyGuard: reentrant call"));
    }

    function _assertBlockedDuringAddLiquidity(bytes memory data) internal {
        _armHook(address(pool), data);
        pool.addLiquidity(address(this), 1_000, block.timestamp, 0);
        _assertHookBlocked();
    }

    function _assertBlockedDuringDepositRevenue(bytes memory data) internal {
        _armHook(address(controller), data);
        controller.depositRevenue(hookToken, 10);
        _assertHookBlocked();
    }

    function test_pool_addLiquidityCannotReenter() public {
        _armHook(address(pool), abi.encodeCall(BasePool.addLiquidity, (address(this), 1_000, block.timestamp, 0)));
        pool.removeLiquidity(address(this), 100);
        _assertHookBlocked();
    }

    function test_pool_removeLiquidityCannotReenter() public {
        _assertBlockedDuringAddLiquidity(abi.encodeCall(BasePool.removeLiquidity, (address(this), 100)));
    }

    function test_pool_borrowCannotReenter() public {
        _assertBlockedDuringAddLiquidity(
            abi.encodeCall(BasePool.borrow, (address(this), 10_000, 0, type(uint128).max, block.timestamp, 0))
        );
    }

    function test_pool_repayCannotReenter() public {
        _assertBlockedDuringAddLiquidity(abi.encodeCall(BasePool.repay, (2, address(this))));
    }

    function test_pool_claimCannotReenter() public {
        uint256[] memory loanIdxs = new uint256[](1);
        loanIdxs[0] = 1;
        _assertBlockedDuringAddLiquidity(
            abi.encodeCall(BasePool.claim, (address(this), loanIdxs, false, block.timestamp))
        );
    }

    function test_pool_retryPendingRewardCannotReenter() public {
        _assertBlockedDuringAddLiquidity(abi.encodeCall(BasePool.retryPendingReward, (address(this), 1)));
    }

    function test_pool_forceRewardUpdateCannotReenter() public {
        _assertBlockedDuringAddLiquidity(abi.encodeCall(BasePool.forceRewardUpdate, (address(this))));
    }

    function test_pool_flushPendingRevenueCannotReenter() public {
        _assertBlockedDuringAddLiquidity(abi.encodeCall(BasePool.flushPendingRevenue, (collateral, 1)));
    }

    function test_controller_createPoolCannotReenter() public {
        bytes memory params = encodePool(defaultPool(vote, collateral, 0, controller));
        _assertBlockedDuringDepositRevenue(
            abi.encodeCall(Controller.createPool, (type(BasePool).creationCode, params))
        );
    }

    function test_controller_depositVoteTokenCannotReenter() public {
        _assertBlockedDuringDepositRevenue(abi.encodeCall(Controller.depositVoteToken, (10)));
    }

    function test_controller_withdrawVoteTokenCannotReenter() public {
        _assertBlockedDuringDepositRevenue(abi.encodeCall(Controller.withdrawVoteToken, (10)));
    }

    function test_controller_claimTokenCannotReenter() public {
        _assertBlockedDuringDepositRevenue(abi.encodeCall(Controller.claimToken, (hookToken, 0, 0)));
    }

    function test_controller_claimMultipleCannotReenter() public {
        IERC20[] memory tokens = new IERC20[](1);
        tokens[0] = hookToken;
        uint256[] memory firstSnapshot = new uint256[](1);
        _assertBlockedDuringDepositRevenue(
            abi.encodeCall(Controller.claimMultiple, (tokens, firstSnapshot, firstSnapshot))
        );
    }

    function test_controller_depositRewardSupplyCannotReenter() public {
        _assertBlockedDuringDepositRevenue(abi.encodeCall(Controller.depositRewardSupply, (10)));
    }

    function test_controller_requestTokenDistributionCannotReenter() public {
        _assertBlockedDuringDepositRevenue(
            abi.encodeCall(Controller.requestTokenDistribution, (address(this), 10, 1, 1e18))
        );
    }

    function test_controller_requestTokenDistributionExactCannotReenter() public {
        _assertBlockedDuringDepositRevenue(
            abi.encodeCall(Controller.requestTokenDistributionExact, (address(this), 10))
        );
    }

    function test_controller_collectRewardCannotReenter() public {
        _assertBlockedDuringDepositRevenue(abi.encodeCall(Controller.collectReward, (false)));
    }
    // Uses two pools, because each pool also has its own guard.
    function test_emergencyWithdrawal_collectEmergencyCannotReenter() public {
        EmergencyWithdrawal emergency = new EmergencyWithdrawal();
        BasePool otherPool = deployPool(defaultPool(hookToken, collateral, 0, new MockRewardController()));
        hookToken.mintAndApprove(address(this), 20_000, address(otherPool));
        otherPool.addLiquidity(address(this), 20_000, block.timestamp, 0);
        vm.warp(block.timestamp + 120);
        BasePool[2] memory pools = [pool, otherPool];
        for (uint256 i = 0; i < 2; i++) {
            pools[i].setApprovals(address(emergency), 4); // REMOVE_LIQUIDITY
            emergency.approve(address(pools[i]), address(this));
        }

        _armHook(address(emergency), abi.encodeCall(EmergencyWithdrawal.collectEmergency, (pool, address(this))));
        emergency.collectEmergency(otherPool, address(this));
        _assertHookBlocked();
    }
}
