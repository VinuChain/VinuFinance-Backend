// SPDX-License-Identifier: GPL-3.0
pragma solidity ^0.8.0;

import "forge-std/Test.sol";
import {BasePool} from "../../contracts/BasePool.sol";
import {Controller} from "../../contracts/Controller.sol";
import {IController} from "../../contracts/interfaces/IController.sol";
import {IPausable} from "../../contracts/interfaces/IPausable.sol";
import {defaultPool, encodePool} from "./mocks/Pools.sol";
import {TestToken} from "./mocks/TestTokens.sol";
import "@openzeppelin/contracts/token/ERC20/IERC20.sol";

/// @notice Mints or burns extra tokens on both sides of each transfer while a drift is set.
contract DriftingToken is TestToken {
    int256 private senderDrift;
    int256 private recipientDrift;

    constructor() TestToken("Drifting revenue", "DRIFT") {}

    function setDrift(int256 senderDrift_, int256 recipientDrift_) external {
        senderDrift = senderDrift_;
        recipientDrift = recipientDrift_;
    }

    function _transfer(address from, address to, uint256 amount) internal override {
        super._transfer(from, to, amount);
        _drift(from, senderDrift);
        _drift(to, recipientDrift);
    }

    function _drift(address account, int256 amount) private {
        if (amount > 0) _mint(account, uint256(amount));
        else if (amount < 0) _burn(account, uint256(-amount));
    }
}

contract NoZeroTransferToken is TestToken {
    constructor() TestToken("No zero transfers", "NOZERO") {}

    function _transfer(address from, address to, uint256 amount) internal override {
        require(amount > 0, "Zero transfer.");
        super._transfer(from, to, amount);
    }
}

contract ControllerBoundariesTest is Test {
    address constant ALICE = address(0xA11CE);
    address constant BOB = address(0xB0B);
    address constant CAROL = address(0xC0FFEE);
    address constant DAVE = address(0xDA7E);
    address constant OTHER = address(0xDE1E);

    uint256 constant NOW = 1_000_000;
    uint256 constant DEADLINE = NOW + 100;
    uint256 constant SNAPSHOT_EVERY = 100;
    uint256 constant LONGEST_PERIOD = type(uint256).max - type(uint32).max;
    uint256 constant CLAIM_BATCH = 50;
    uint256 constant SUB_TIMESTAMP_COUNTER_SLOT = 19;

    uint256 constant ALICE_VOTES = 500_000;
    uint256 constant BOB_VOTES = 300_000;
    uint256 constant CAROL_VOTES = 200_000;
    uint256 constant TOTAL_VOTES = 1_000_000;
    // Some of the voters above meet each threshold exactly.
    uint256 constant PAUSE_THRESHOLD = 2_000;
    uint256 constant UNPAUSE_THRESHOLD = 3_000;
    uint256 constant WHITELIST_THRESHOLD = 5_000;
    uint256 constant DEWHITELIST_THRESHOLD = 8_000;

    TestToken vote;
    TestToken revenue;
    Controller controller;
    BasePool pool;
    bytes poolArgs;

    function setUp() public {
        vm.warp(NOW);
        vote = new TestToken("Vote", "VOTE");
        revenue = new TestToken("Revenue", "REV");
        controller = new Controller(
            vote,
            PAUSE_THRESHOLD,
            UNPAUSE_THRESHOLD,
            WHITELIST_THRESHOLD,
            DEWHITELIST_THRESHOLD,
            SNAPSHOT_EVERY,
            0,
            address(this)
        );
        poolArgs = encodePool(defaultPool(revenue, new TestToken("Collateral", "COLL"), 18, controller));
        pool = BasePool(controller.createPool(type(BasePool).creationCode, poolArgs));

        _depositVotes(ALICE, ALICE_VOTES);
        _depositVotes(BOB, BOB_VOTES);
        _depositVotes(CAROL, CAROL_VOTES);
        revenue.mintAndApprove(address(this), 10_000_000, address(controller));
    }

    function _depositVotes(address account, uint256 amount) internal {
        vote.mintAndApprove(account, amount, address(controller));
        vm.prank(account);
        controller.depositVoteToken(amount);
    }

    function _vote(address account, uint256 proposalIdx) internal {
        vm.prank(account);
        controller.vote(proposalIdx);
    }

    function _claim(address account, IERC20 token, uint256 tokenSnapshotIdx, uint256 accountSnapshotIdx) internal {
        vm.prank(account);
        controller.claimToken(token, tokenSnapshotIdx, accountSnapshotIdx);
    }

    function _whitelistPool(uint256 deadline) internal {
        controller.createProposal(pool, IController.Action.WHITELIST, deadline);
        _vote(ALICE, 0);
        controller.setVetoHolderApproval(0, true);
        assertTrue(controller.poolWhitelisted(address(pool)));
    }

    function _expectControllerEvent() internal {
        vm.expectEmit(true, true, true, true, address(controller));
    }

    function _expectDepositRejected(DriftingToken token, int256 senderDrift, int256 recipientDrift) internal {
        token.setDrift(senderDrift, recipientDrift);
        vm.expectRevert(bytes("Unsupported token behavior."));
        controller.depositRevenue(token, 100);
    }

    function _expectClaimRejected(DriftingToken token, int256 senderDrift, int256 recipientDrift) internal {
        token.setDrift(senderDrift, recipientDrift);
        vm.expectRevert(bytes("Unsupported token behavior."));
        _claim(ALICE, token, 0, 0);
    }

    function test_constructorAcceptsTheLowestAndHighestAllowedValues() public {
        Controller lowest = new Controller(vote, 1, 1, 1, 1, 1, 0, address(this));
        assertEq(lowest.pauseThreshold(), 1);
        assertEq(lowest.unpauseThreshold(), 1);
        assertEq(lowest.whitelistThreshold(), 1);
        assertEq(lowest.dewhitelistThreshold(), 1);
        assertEq(lowest.snapshotTokenEvery(), 1);

        Controller highest = new Controller(
            vote, 10_000, 10_000, 10_000, 10_000, LONGEST_PERIOD, LONGEST_PERIOD, address(this)
        );
        assertEq(highest.pauseThreshold(), 10_000);
        assertEq(highest.unpauseThreshold(), 10_000);
        assertEq(highest.whitelistThreshold(), 10_000);
        assertEq(highest.dewhitelistThreshold(), 10_000);
        assertEq(highest.snapshotTokenEvery(), LONGEST_PERIOD);
        assertEq(highest.lockPeriod(), LONGEST_PERIOD);
    }

    // One byte of code passes the code checks. As a vote token its STOP returns no decimals, which reverts without a
    // reason; as a pool it is stopped by the registry.
    function test_oneByteCountsAsCode() public {
        vm.etch(OTHER, hex"00");
        try new Controller(IERC20(OTHER), 1, 1, 1, 1, 1, 0, address(this)) {
            fail("The Controller must not deploy.");
        } catch (bytes memory reason) {
            assertEq(reason.length, 0);
        }

        controller.createProposal(IPausable(OTHER), IController.Action.WHITELIST, DEADLINE);
        _vote(ALICE, 0);
        vm.expectRevert(bytes("Pool not created by Controller."));
        controller.setVetoHolderApproval(0, true);
    }

    function test_createPoolLogsTheCreator() public {
        address nextPool = vm.computeCreateAddress(address(controller), vm.getNonce(address(controller)));
        _expectControllerEvent();
        emit Controller.PoolCreated(nextPool, address(this));
        controller.createPool(type(BasePool).creationCode, poolArgs);
    }

    function test_proposalCanBeCreatedVotedAndApprovedAtItsDeadline() public {
        _whitelistPool(NOW);
    }

    function test_eachActionPassesAtExactlyItsOwnThreshold() public {
        controller.createProposal(pool, IController.Action.PAUSE, DEADLINE);
        _vote(CAROL, 0);
        assertTrue(pool.paused());

        controller.createProposal(pool, IController.Action.UNPAUSE, DEADLINE);
        _vote(BOB, 1);
        assertFalse(pool.paused());

        controller.createProposal(pool, IController.Action.WHITELIST, DEADLINE);
        controller.setVetoHolderApproval(2, true);
        _vote(BOB, 2);
        assertFalse(controller.poolWhitelisted(address(pool)), "30% of the votes must not whitelist");
        _vote(CAROL, 2);
        assertTrue(controller.poolWhitelisted(address(pool)));

        controller.createProposal(pool, IController.Action.DEWHITELIST, DEADLINE);
        _vote(ALICE, 3);
        assertTrue(controller.poolWhitelisted(address(pool)), "50% of the votes must not dewhitelist");
        _vote(BOB, 3);
        assertFalse(controller.poolWhitelisted(address(pool)));
    }

    // 20% of 999,999 votes is 199,999.8, so Carol's 199,999 are not enough.
    function test_votesJustBelowTheThresholdDoNotPass() public {
        vm.prank(CAROL);
        controller.withdrawVoteToken(1);
        controller.createProposal(pool, IController.Action.PAUSE, DEADLINE);
        _vote(CAROL, 0);
        assertFalse(pool.paused());
    }

    function test_smallestVoteCanBeRemovedAndWithdrawn() public {
        _depositVotes(DAVE, 1);
        controller.createProposal(pool, IController.Action.PAUSE, DEADLINE);
        _vote(DAVE, 0);

        vm.startPrank(DAVE);
        controller.removeVote(0);
        controller.withdrawVoteToken(1);
        vm.stopPrank();
        assertEq(controller.getProposalVotes(0, DAVE), 0);
        assertEq(vote.balanceOf(DAVE), 1);
    }

    function test_governanceEventsNameTheirProposal() public {
        controller.createProposal(pool, IController.Action.PAUSE, DEADLINE);

        _expectControllerEvent();
        emit IController.ProposalCreated(1, address(this), pool, IController.Action.WHITELIST, DEADLINE);
        controller.createProposal(pool, IController.Action.WHITELIST, DEADLINE);

        _vote(ALICE, 1);
        _vote(BOB, 1);
        _expectControllerEvent();
        emit IController.Cancelled(1, BOB, BOB_VOTES, ALICE_VOTES);
        vm.prank(BOB);
        controller.removeVote(1);

        _expectControllerEvent();
        emit IController.VetoHolderApproval(1, true);
        controller.setVetoHolderApproval(1, true);
    }

    function test_voteDepositIsLogged() public {
        vote.mintAndApprove(ALICE, 7, address(controller));

        // The deposits in setUp took sub-timestamps 0 to 2.
        _expectControllerEvent();
        emit IController.DepositedVoteToken(ALICE, 7, ALICE_VOTES + 7, TOTAL_VOTES + 7, 3);
        vm.prank(ALICE);
        controller.depositVoteToken(7);
    }

    function test_secondSnapshotAndItsClaimAreLogged() public {
        controller.depositRevenue(revenue, 10);

        vm.warp(NOW + SNAPSHOT_EVERY);
        _expectControllerEvent();
        emit IController.TokenSnapshotPerformed(revenue, 1, TOTAL_VOTES, 20, 0);
        controller.depositRevenue(revenue, 20);

        _expectControllerEvent();
        emit IController.TokenClaimed(revenue, ALICE, 1, 0, 10, 10);
        _claim(ALICE, revenue, 1, 0);
    }

    // Records a known limit, not the wanted result: Bob should be able to claim. Change it when issue #50 is fixed.
    function test_snapshotOrderAroundOneMillionSubTimestamps() public {
        // Stands in for 999,996 more token checks in this second, which would take too many calls.
        vm.store(
            address(controller),
            keccak256(abi.encode(NOW, SUB_TIMESTAMP_COUNTER_SLOT)),
            bytes32(uint256(999_999))
        );
        assertEq(controller.subTimestampCounter(NOW), 999_999);
        _depositVotes(ALICE, 1);
        _depositVotes(BOB, 1);
        vm.warp(NOW + 1);
        controller.depositRevenue(revenue, 10);

        // Bob's second snapshot carries into the next second and ties with the token snapshot, so it is neither
        // before nor after it.
        for (uint256 i = 0; i < 2; i++) {
            vm.expectRevert(bytes("Incorrect account snapshot idx."));
            _claim(BOB, revenue, 0, i);
        }

        // Alice's has the last sub-timestamp that still sorts before the next second.
        _claim(ALICE, revenue, 0, 1);
        assertEq(controller.claimedVoteWeight(revenue, 0, ALICE), ALICE_VOTES + 1);
    }

    // The revenue is chosen so that a revenue or vote total that is off by 1 changes Alice's or Bob's share.
    function test_claimsPayTheExactShareOfEachVoter() public {
        controller.depositRevenue(revenue, 1_999_999);
        _claim(ALICE, revenue, 0, 0);
        _claim(BOB, revenue, 0, 0);
        _claim(CAROL, revenue, 0, 0);
        assertEq(revenue.balanceOf(ALICE), 999_999);
        assertEq(revenue.balanceOf(BOB), 600_000);
        assertEq(revenue.balanceOf(CAROL), 400_000);
    }

    function test_everyVoterCanClaimWithTheLargestVoteSupply() public {
        vote = new TestToken("Largest vote", "LVOTE");
        controller = new Controller(vote, 1, 1, 1, 1, SNAPSHOT_EVERY, 0, address(this));
        _depositVotes(ALICE, 1 << 255);
        _depositVotes(BOB, type(uint256).max - (1 << 255));
        revenue.mintAndApprove(address(this), 3, address(controller));
        controller.depositRevenue(revenue, 3);

        _claim(ALICE, revenue, 0, 0);
        _claim(BOB, revenue, 0, 0);
        assertEq(revenue.balanceOf(ALICE), 1);
        assertEq(revenue.balanceOf(BOB), 2);
    }

    // Alice's half of 1 rounds down to 0, and the token rejects transfers of 0.
    function test_claimOfNothingSkipsTheTransfer() public {
        NoZeroTransferToken token = new NoZeroTransferToken();
        token.mintAndApprove(address(this), 1, address(controller));
        controller.depositRevenue(token, 1);

        _claim(ALICE, token, 0, 0);
        assertTrue(controller.hasClaimedSnapshot(token, 0, ALICE));
        assertEq(token.balanceOf(ALICE), 0);
    }

    function test_claimMultipleAcceptsAFullBatch() public {
        IERC20[] memory tokens = new IERC20[](CLAIM_BATCH);
        uint256[] memory tokenSnapshotIdxs = new uint256[](CLAIM_BATCH);
        for (uint256 i = 0; i < CLAIM_BATCH; i++) {
            vm.warp(NOW + i * SNAPSHOT_EVERY);
            controller.depositRevenue(revenue, 2);
            tokens[i] = revenue;
            tokenSnapshotIdxs[i] = i;
        }

        assertEq(controller.MAX_CLAIM_BATCH(), CLAIM_BATCH);
        vm.prank(ALICE);
        controller.claimMultiple(tokens, tokenSnapshotIdxs, new uint256[](CLAIM_BATCH));
        assertEq(revenue.balanceOf(ALICE), CLAIM_BATCH);
    }

    function test_smallestRewardIsExactAndCollectible() public {
        _whitelistPool(DEADLINE);
        vote.mintAndApprove(address(this), 1_000, address(controller));
        controller.depositRewardSupply(1_000);

        vm.prank(address(pool));
        assertEq(controller.requestTokenDistribution(DAVE, 1e18, 1, 1), 1);

        vm.prank(DAVE);
        controller.collectReward(false);
        assertEq(vote.balanceOf(DAVE), 1);
    }

    function test_revenueDepositOfZeroTakesASnapshot() public {
        controller.depositRevenue(revenue, 0);
        assertEq(controller.numTokenSnapshots(revenue), 1);
    }

    function test_depositRejectsTokensThatMoveOtherAmounts() public {
        DriftingToken token = new DriftingToken();
        token.mintAndApprove(address(this), 1_000, address(controller));
        controller.depositRevenue(token, 100);

        // The sender pays 1 too much, then ends up with 1 more than before; the Controller ends up with 1 less.
        _expectDepositRejected(token, -1, 0);
        _expectDepositRejected(token, 101, 0);
        _expectDepositRejected(token, 0, -101);
    }

    function test_claimRejectsTokensThatMoveOtherAmounts() public {
        DriftingToken token = new DriftingToken();
        token.mintAndApprove(address(this), 200, address(controller));
        token.mintTo(ALICE, 1);
        controller.depositRevenue(token, 100);
        controller.depositRevenue(token, 100);

        // Alice's share is 50. The Controller pays 1 too much, then ends up with 1 more than before; Alice ends up
        // with 1 less.
        _expectClaimRejected(token, -1, 0);
        _expectClaimRejected(token, 51, 0);
        _expectClaimRejected(token, 0, -51);
    }
}
