// SPDX-License-Identifier: GPL-3.0
pragma solidity ^0.8.0;

import "forge-std/Test.sol";
import {BasePool} from "../../contracts/BasePool.sol";
import {Controller} from "../../contracts/Controller.sol";
import {IController} from "../../contracts/interfaces/IController.sol";
import {defaultPool, encodePool} from "./mocks/Pools.sol";
import {TestToken} from "./mocks/TestTokens.sol";

contract ControllerGuardsTest is Test {
    address constant ALICE = address(0xA11CE);
    address constant BOB = address(0xB0B);

    uint256 constant NOW = 1_000_000;
    uint256 constant DEADLINE = NOW + 100;
    uint256 constant ALICE_VOTES = 60;
    uint256 constant BOB_VOTES = 40;
    // Above BOB_VOTES, while every other threshold is below it.
    uint256 constant UNPAUSE_THRESHOLD = 5_000;
    uint256 constant REVENUE = 10;
    uint256 constant REWARDS = 1_000;
    uint256 constant SUB_TIMESTAMP_COUNTER_SLOT = 19;

    TestToken vote;
    TestToken revenue;
    Controller controller;
    BasePool pool;

    function setUp() public {
        vm.warp(NOW);
        vote = new TestToken("Vote", "VOTE");
        revenue = new TestToken("Revenue", "REV");
        controller = new Controller(vote, 3_000, UNPAUSE_THRESHOLD, 3_000, 3_000, 100, 0, address(this));

        bytes memory poolArgs = encodePool(defaultPool(revenue, new TestToken("Collateral", "COLL"), 18, controller));
        pool = BasePool(controller.createPool(type(BasePool).creationCode, poolArgs));

        _depositVotes(ALICE, ALICE_VOTES);
        _depositVotes(BOB, BOB_VOTES);
        revenue.mintAndApprove(address(this), REVENUE, address(controller));
        vote.mintAndApprove(address(this), REWARDS, address(controller));
    }

    function _depositVotes(address account, uint256 amount) internal {
        vote.mintAndApprove(account, amount, address(controller));
        vm.prank(account);
        controller.depositVoteToken(amount);
    }

    function _whitelistPoolAndFundRewards() internal {
        controller.createProposal(pool, IController.Action.WHITELIST, DEADLINE);
        vm.prank(ALICE);
        controller.vote(0);
        controller.setVetoHolderApproval(0, true);
        assertTrue(controller.poolWhitelisted(address(pool)));
        controller.depositRewardSupply(REWARDS);
    }

    function test_depositsRejectNativeValue() public {
        vm.expectRevert(bytes("Native value unsupported."));
        controller.depositRevenue{value: 1}(revenue, REVENUE);

        vm.expectRevert(bytes("Native value unsupported."));
        controller.depositVoteToken{value: 1}(1);

        vm.expectRevert(bytes("Native value unsupported."));
        controller.depositRewardSupply{value: 1}(1);
    }

    function test_voteAndRemoveVoteRejectUnknownProposal() public {
        vm.expectRevert(bytes("Invalid proposal idx."));
        vm.prank(ALICE);
        controller.vote(0);

        vm.expectRevert(bytes("Invalid proposal idx."));
        vm.prank(ALICE);
        controller.removeVote(0);
    }

    function test_unpauseNeedsTheUnpauseThreshold() public {
        vm.prank(address(controller));
        pool.pause();
        controller.createProposal(pool, IController.Action.UNPAUSE, DEADLINE);

        vm.prank(BOB);
        controller.vote(0);
        assertTrue(pool.paused(), "40% of the votes must not unpause");

        vm.prank(ALICE);
        controller.vote(0);
        assertFalse(pool.paused());
    }

    function test_snapshotViewsRejectUnknownIndexes() public {
        vm.expectRevert(bytes("Invalid account snapshot idx."));
        controller.getAccountSnapshot(ALICE, 1);

        vm.expectRevert(bytes("Invalid token snapshot idx."));
        controller.getTokenSnapshot(revenue, 0);

        vm.expectRevert(bytes("Invalid token snapshot idx."));
        controller.hasClaimedSnapshot(revenue, 0, ALICE);
    }

    function test_accountWithoutVotesAtSnapshotCannotClaim() public {
        vm.prank(BOB);
        controller.withdrawVoteToken(BOB_VOTES);
        controller.depositRevenue(revenue, REVENUE);

        vm.expectRevert(bytes("No vote tokens at snapshot."));
        vm.prank(BOB);
        controller.claimToken(revenue, 0, 1);
    }

    function test_claimRecordsTheWeightOfEachVoter() public {
        controller.depositRevenue(revenue, REVENUE);
        vm.prank(ALICE);
        controller.claimToken(revenue, 0, 0);
        vm.prank(BOB);
        controller.claimToken(revenue, 0, 0);

        assertEq(controller.claimedVoteWeight(revenue, 0, ALICE), ALICE_VOTES);
        assertEq(controller.claimedVoteWeight(revenue, 0, BOB), BOB_VOTES);
        assertEq(controller.claimedVoteWeight(revenue, 0, address(0)), ALICE_VOTES + BOB_VOTES);
    }

    function test_claimCannotExceedTheSnapshotVoteTotal() public {
        // Stands in for a million snapshots in one second: the sub-timestamp then carries into
        // the next second, so a later deposit sorts before the token snapshot.
        vm.store(
            address(controller),
            keccak256(abi.encode(NOW, SUB_TIMESTAMP_COUNTER_SLOT)),
            bytes32(uint256(1_000_001))
        );
        assertEq(controller.subTimestampCounter(NOW), 1_000_001);
        controller.depositRevenue(revenue, REVENUE);

        vm.warp(NOW + 1);
        _depositVotes(ALICE, 100);

        vm.expectRevert(bytes("Claimed votes exceed total."));
        vm.prank(ALICE);
        controller.claimToken(revenue, 0, 1);
    }

    function test_rewardRequestIsLogged() public {
        _whitelistPoolAndFundRewards();

        vm.expectEmit(true, true, true, true, address(controller));
        emit IController.Reward(BOB, 5_000, 100, 1e15, 500);
        vm.prank(address(pool));
        controller.requestTokenDistribution(BOB, 5_000, 100, 1e15);
    }

    function test_exactRewardRequestIsLoggedAndDebited() public {
        _whitelistPoolAndFundRewards();

        vm.expectEmit(true, true, true, true, address(controller));
        emit IController.Reward(BOB, 0, 0, 0, 200);
        vm.prank(address(pool));
        controller.requestTokenDistributionExact(BOB, 200);

        assertEq(controller.rewardBalance(BOB), 200);
        assertEq(controller.rewardSupply(), REWARDS - 200);
    }

    function test_exactRewardRequestNeedsWhitelistedPool() public {
        controller.depositRewardSupply(REWARDS);

        vm.expectRevert(bytes("Pool is not whitelisted."));
        vm.prank(BOB);
        controller.requestTokenDistributionExact(BOB, REWARDS);
    }

    // The threshold is a share of the deposited votes, so without votes it is 0.
    function test_vetoHolderCannotWhitelistAloneWithoutAnyVotes() public {
        vm.prank(ALICE);
        controller.withdrawVoteToken(ALICE_VOTES);
        vm.prank(BOB);
        controller.withdrawVoteToken(BOB_VOTES);
        controller.createProposal(pool, IController.Action.WHITELIST, DEADLINE);

        controller.setVetoHolderApproval(0, true);
        assertFalse(controller.poolWhitelisted(address(pool)));
    }

    function test_vetoHolderCannotApproveAfterDeadline() public {
        controller.createProposal(pool, IController.Action.WHITELIST, DEADLINE);
        vm.prank(ALICE);
        controller.vote(0);

        vm.warp(DEADLINE + 1);
        vm.expectRevert(bytes("Proposal expired."));
        controller.setVetoHolderApproval(0, true);
    }

    function test_vetoHolderCanTakeBackApproval() public {
        controller.createProposal(pool, IController.Action.WHITELIST, DEADLINE);
        controller.setVetoHolderApproval(0, true);
        (, , , address approver, , ) = controller.getProposal(0);
        assertEq(approver, address(this));
        assertEq(controller.vetoApprovalEpoch(0), 1);

        controller.setVetoHolderApproval(0, false);
        (, , , approver, , ) = controller.getProposal(0);
        assertEq(approver, address(0));
        assertEq(controller.vetoApprovalEpoch(0), 0);

        vm.prank(ALICE);
        controller.vote(0);
        assertFalse(controller.poolWhitelisted(address(pool)));
    }
}
