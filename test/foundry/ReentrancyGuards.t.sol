// SPDX-License-Identifier: GPL-3.0
pragma solidity ^0.8.0;

import "forge-std/Test.sol";
import {BasePool} from "../../contracts/BasePool.sol";
import {Controller} from "../../contracts/Controller.sol";
import {MultiClaim} from "../../contracts/MultiClaim.sol";
import {IBasePool} from "../../contracts/interfaces/IBasePool.sol";
import {MockRewardController} from "./mocks/MockRewardController.sol";
import {tokenPair, uintPair} from "./mocks/Pairs.sol";
import {TestToken, ZeroDecimalTestToken} from "./mocks/TestTokens.sol";
import "@openzeppelin/contracts/token/ERC20/IERC20.sol";

interface ITransferHook {
    function onTransfer() external;
}

/// @notice Calls a receiver back once, from inside the next transfer.
contract TransferHookToken is TestToken {
    address private armedReceiver;

    constructor() TestToken("Hook", "HOOK") {}

    function arm(address receiver) external {
        armedReceiver = receiver;
    }

    function _transfer(address from, address to, uint256 amount) internal override {
        super._transfer(from, to, amount);
        address receiver = armedReceiver;
        if (receiver != address(0)) {
            armedReceiver = address(0);
            ITransferHook(receiver).onTransfer();
        }
    }
}

/// @dev This contract is the LP, borrower and voter, and it receives the token callback, so
/// every reentrant call below would succeed if its guard were removed.
contract ReentrancyGuardsTest is Test, ITransferHook {
    using stdStorage for StdStorage;

    TransferHookToken hookToken;
    ZeroDecimalTestToken collateral;
    TestToken vote;
    BasePool pool;
    Controller controller;

    address private hookTarget;
    bytes private hookData;
    bytes private hookResult;

    function setUp() public {
        vm.warp(1_000_000);
        hookToken = new TransferHookToken();
        collateral = new ZeroDecimalTestToken("Collateral", "COLL");
        vote = new TestToken("Vote", "VOTE");
        _setUpPool();
        _setUpController();
    }

    // Loan 1 is repaid and claimable, loan 2 is open, and the creator fees are pending revenue.
    function _setUpPool() internal {
        pool = new BasePool(
            tokenPair(hookToken, collateral),
            0,
            86_400,
            1,
            uintPair(2e17, 2e16),
            uintPair(5_000, 10_000),
            200,
            1e16,
            5_000,
            new MockRewardController(),
            1e15
        );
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

    function onTransfer() external override {
        (bool success, bytes memory result) = hookTarget.call(hookData);
        hookResult = success ? bytes("reentrant call succeeded") : result;
    }

    function _armHook(address target, bytes memory data) internal {
        hookTarget = target;
        hookData = data;
        hookToken.arm(address(this));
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
        bytes memory params = abi.encode(
            tokenPair(vote, collateral),
            uint256(0),
            uint256(86_400),
            uint256(1),
            uintPair(2e17, 2e16),
            uintPair(5_000, 10_000),
            uint256(200),
            uint256(0),
            uint256(5_000),
            address(controller),
            uint96(1e15)
        );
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
}

/// @notice Pays a fixed amount of both tokens for every claim call.
contract FixedPayoutPool {
    IERC20 internal immutable loanCcy;
    IERC20 internal immutable collCcy;
    uint256 private immutable loanPayout;
    uint256 private immutable collPayout;

    constructor(IERC20 loanCcy_, IERC20 collCcy_, uint256 loanPayout_, uint256 collPayout_) {
        loanCcy = loanCcy_;
        collCcy = collCcy_;
        loanPayout = loanPayout_;
        collPayout = collPayout_;
    }

    function getPoolInfo()
        external
        view
        returns (IERC20, IERC20, uint256, uint256, uint256, uint256, uint256, uint96, uint256)
    {
        return (loanCcy, collCcy, 0, 0, 0, 0, 0, 0, 0);
    }

    function claim(address, uint256[] calldata, bool, uint256) external virtual {
        loanCcy.transfer(msg.sender, loanPayout);
        collCcy.transfer(msg.sender, collPayout);
    }
}

/// @notice Takes a loan token from the claimer instead of paying it.
contract PullingPool is FixedPayoutPool {
    constructor(IERC20 loanCcy_, IERC20 collCcy_) FixedPayoutPool(loanCcy_, collCcy_, 0, 0) {}

    function claim(address, uint256[] calldata, bool, uint256) external override {
        loanCcy.transferFrom(msg.sender, address(this), 1);
    }
}

contract BurnOnTransferToken is TestToken {
    constructor() TestToken("Burning", "BURN") {}

    function _transfer(address from, address to, uint256 amount) internal override {
        super._transfer(from, to, amount);
        _burn(to, amount / 10);
    }
}

contract MultiClaimGuardsTest is Test {
    MultiClaim multiClaim;
    TestToken loan;
    TestToken coll;

    function setUp() public {
        multiClaim = new MultiClaim();
        loan = new TestToken("Loan", "LOAN");
        coll = new TestToken("Collateral", "COLL");
    }

    function _payoutPool(TestToken collToken, uint256 loanPayout, uint256 collPayout) internal returns (IBasePool) {
        FixedPayoutPool payoutPool = new FixedPayoutPool(loan, collToken, loanPayout, collPayout);
        loan.mintTo(address(payoutPool), 1_000);
        collToken.mintTo(address(payoutPool), 1_000);
        return IBasePool(address(payoutPool));
    }

    function _groups(uint256 count, uint256 size) internal pure returns (uint256[][] memory groups) {
        groups = new uint256[][](count);
        for (uint256 i = 0; i < count; i++) {
            groups[i] = new uint256[](size);
            for (uint256 j = 0; j < size; j++) {
                groups[i][j] = i * size + j + 1;
            }
        }
    }

    function test_claimMultiple_capsTotalLoansAcrossGroups() public {
        IBasePool payoutPool = _payoutPool(coll, 30, 70);
        uint256[][] memory groups = _groups(2, 26);
        vm.expectRevert(bytes("MultiClaim: Claim batch too large."));
        multiClaim.claimMultiple(payoutPool, groups, new bool[](2), block.timestamp);

        multiClaim.claimMultiple(payoutPool, _groups(2, 25), new bool[](2), block.timestamp);
        assertEq(loan.balanceOf(address(this)), 60);
    }

    function test_claimMultiple_forwardsLoanAndCollateralToCaller() public {
        IBasePool payoutPool = _payoutPool(coll, 30, 70);
        multiClaim.claimMultiple(payoutPool, _groups(1, 1), new bool[](1), block.timestamp);
        assertEq(loan.balanceOf(address(this)), 30);
        assertEq(coll.balanceOf(address(this)), 70);
        assertEq(loan.balanceOf(address(multiClaim)), 0);
        assertEq(coll.balanceOf(address(multiClaim)), 0);
    }

    function test_claimMultiple_rejectsBalanceDropDuringClaim() public {
        IBasePool pullingPool = IBasePool(address(new PullingPool(loan, coll)));
        loan.mintAndApprove(address(multiClaim), 10, address(pullingPool));
        uint256[][] memory groups = _groups(1, 1);
        vm.expectRevert(bytes("Unsupported token behavior."));
        multiClaim.claimMultiple(pullingPool, groups, new bool[](1), block.timestamp);
    }

    function test_claimMultiple_rejectsShortDeliveryToCaller() public {
        IBasePool payoutPool = _payoutPool(new BurnOnTransferToken(), 0, 100);
        uint256[][] memory groups = _groups(1, 1);
        vm.expectRevert(bytes("Unsupported token behavior."));
        multiClaim.claimMultiple(payoutPool, groups, new bool[](1), block.timestamp);
    }
}
