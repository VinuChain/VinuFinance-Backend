// SPDX-License-Identifier: GPL-3.0
pragma solidity ^0.8.0;

import "forge-std/Test.sol";
import {BasePool} from "../../contracts/BasePool.sol";
import {MockRewardController} from "./mocks/MockRewardController.sol";
import {oneUint, uintPair} from "./mocks/Pairs.sol";
import {PoolArgs, defaultPool, deployPool} from "./mocks/Pools.sol";
import {TestToken} from "./mocks/TestTokens.sol";

/// @notice Rejects empty transfers, like some real tokens do.
contract NonZeroTransferToken is TestToken {
    constructor(string memory name_, string memory symbol_) TestToken(name_, symbol_) {}

    function _transfer(address from, address to, uint256 amount) internal override {
        require(amount > 0, "Empty transfer.");
        super._transfer(from, to, amount);
    }
}

contract PoolClaimBoundariesTest is Test {
    uint256 constant BASE = 1e18;
    uint256 constant COLLATERAL_DECIMALS = 18;
    uint256 constant LOAN_TENOR = 86_400;
    uint256 constant MIN_LPING_PERIOD = 120;
    // The pool mints 1000 shares per minimum liquidity, so the first deposit mints one share per unit.
    uint256 constant MIN_LIQUIDITY = 1_000;

    // With at least 10,100 available, this pledge borrows 100 and costs 102 to repay.
    uint128 constant PLEDGE = 101;
    uint256 constant REPAYMENT = 102;

    // BasePool storage slots
    uint256 constant LOAN_IDX_SLOT = 12;
    uint256 constant LP_INFO_SLOT = 18;

    address constant LP = address(0xA11CE);
    address constant LP2 = address(0xB0B);
    address constant LP3 = address(0xC0FFEE);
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

    function test_claimRejectsStrangersAndTheNextLoanIndex() public {
        BasePool pool = _pool(1, MIN_LIQUIDITY);
        _add(pool, LP, 100_000);

        vm.expectRevert(bytes("Invalid claim batch."));
        vm.prank(LP2);
        pool.claim(LP2, oneUint(1), false, block.timestamp);

        vm.expectRevert(bytes("Invalid claim range."));
        vm.prank(LP);
        pool.claim(LP, oneUint(1), false, block.timestamp);
    }

    function test_claimAcceptsAFullBatch() public {
        BasePool pool = _pool(1, MIN_LIQUIDITY);
        _add(pool, LP, 100_000);
        uint256[] memory loanIdxs = new uint256[](50);
        for (uint256 i = 0; i < 50; i++) {
            loanIdxs[i] = _borrowAndRepay(pool, PLEDGE);
        }

        (uint256 repayments, ) = _claim(pool, LP, loanIdxs);
        assertEq(repayments, 50 * REPAYMENT);
        assertEq(pool.MAX_CLAIM_BATCH(), 50);
        (uint32 fromLoanIdx, , , , ) = pool.getLpInfo(LP);
        assertEq(fromLoanIdx, 51);
    }

    function test_equalLpsSplitIndivisibleCollateral() public {
        BasePool pool = _pool(1, MIN_LIQUIDITY);
        _add(pool, LP, 30_000);
        _add(pool, LP2, 30_000);
        _add(pool, LP3, 30_000);
        _borrow(pool, PLEDGE);
        vm.warp(block.timestamp + LOAN_TENOR + 1);

        (, uint256 first) = _claim(pool, LP, oneUint(1));
        (, uint256 second) = _claim(pool, LP2, oneUint(1));
        (, uint256 third) = _claim(pool, LP3, oneUint(1));
        assertEq(first, 33);
        assertEq(second, 34);
        assertEq(third, 34);
    }

    // The LP held no shares during loan 2, which its only LP has already claimed in full.
    function test_claimBatchCrossesALoanWithoutShares() public {
        BasePool pool = _pool(1, MIN_LIQUIDITY);
        _add(pool, LP, 100_000);
        _add(pool, LP2, 100_000);
        _borrowAndRepay(pool, PLEDGE);
        vm.warp(block.timestamp + MIN_LPING_PERIOD);
        vm.prank(LP);
        pool.removeLiquidity(LP, 100_000);
        _borrowAndRepay(pool, PLEDGE);
        _add(pool, LP, 10_035);

        (uint256 repayments, ) = _claim(pool, LP2, uintPair(1, 2));
        assertEq(repayments, REPAYMENT / 2 + REPAYMENT);
        assertEq(pool.claimedLpShares(2), 100_000);

        (repayments, ) = _claim(pool, LP, uintPair(1, 2));
        assertEq(repayments, REPAYMENT / 2);
        assertEq(pool.claimedLpShares(2), 100_000);
        (uint32 fromLoanIdx, , uint32 currSharePtr, uint256[] memory shares, ) = pool.getLpInfo(LP);
        assertEq(fromLoanIdx, 3);
        assertEq(currSharePtr, 2);
        assertEq(shares[2], 10_000);
    }

    function test_addingAfterClaimingEveryLoanExtendsTheHistory() public {
        BasePool pool = _pool(1, MIN_LIQUIDITY);
        _add(pool, LP, 100_000);
        _borrowAndRepay(pool, PLEDGE);
        _add(pool, LP, 99_900);
        _borrowAndRepay(pool, PLEDGE);
        (uint256 repayments, ) = _claim(pool, LP, uintPair(1, 2));
        assertEq(repayments, 2 * REPAYMENT);

        _add(pool, LP, 199_700);
        (uint32 fromLoanIdx, , uint32 currSharePtr, uint256[] memory shares, uint256[] memory changes) =
            pool.getLpInfo(LP);
        assertEq(fromLoanIdx, 3);
        assertEq(currSharePtr, 2);
        assertEq(shares.length, 3);
        assertEq(shares[0], 100_000);
        assertEq(shares[1], 200_000);
        assertEq(shares[2], 400_000);
        assertEq(changes, uintPair(2, 3));
    }

    // Reading the whole history again would make claims cost more with every share change, until none fits in a block.
    function test_claimSkipsHistoryThatWasAlreadyClaimed() public {
        BasePool pool = _pool(1, MIN_LIQUIDITY);
        _add(pool, LP, 100_000);
        _borrowAndRepay(pool, PLEDGE);
        _add(pool, LP, 99_900);
        _borrowAndRepay(pool, PLEDGE);
        _add(pool, LP, 199_700);
        _claim(pool, LP, oneUint(1));

        uint256 changesSlot = uint256(keccak256(abi.encode(LP, LP_INFO_SLOT))) + 2;
        bytes32 claimedChange = keccak256(abi.encode(changesSlot));
        bytes32 nextChange = bytes32(uint256(claimedChange) + 1);
        assertEq(uint256(vm.load(address(pool), claimedChange)), 2);
        assertEq(uint256(vm.load(address(pool), nextChange)), 3);

        vm.record();
        _claim(pool, LP, oneUint(2));
        (bytes32[] memory reads, ) = vm.accesses(address(pool));
        assertFalse(_contains(reads, claimedChange));
        assertTrue(_contains(reads, nextChange));
    }

    function test_claimWorksWhenThePoolHadASingleShare() public {
        BasePool pool = _pool(1, 1e9);
        _add(pool, LP, 2e9);
        vm.warp(block.timestamp + MIN_LPING_PERIOD);
        vm.prank(LP);
        pool.removeLiquidity(LP, 1_999);
        _borrowAndRepay(pool, PLEDGE);

        (uint256 repayments, ) = _claim(pool, LP, oneUint(1));
        assertEq(repayments, REPAYMENT);
        assertEq(pool.claimedLpShares(1), 1);
    }

    function test_claimWorksWithTheMostShares() public {
        // Large enough that the limit of minLoan * BASE shares lies above uint128.
        BasePool pool = _pool(1e21, MIN_LIQUIDITY);
        _add(pool, LP, type(uint128).max);
        // The smallest pledge that borrows 1e21.
        _borrowAndRepay(pool, 1e21 + 2_939);

        (uint256 repayments, ) = _claim(pool, LP, oneUint(1));
        assertEq(repayments, 1.02e21);
        assertEq(pool.claimedLpShares(1), type(uint128).max);
    }

    // The small LP owns 1% of the pool, so it gets one unit of each loan.
    function test_claimReinvestsAndPaysOutASingleUnit() public {
        BasePool pool = _pool(1, MIN_LIQUIDITY);
        _add(pool, LP, 99_000);
        _add(pool, LP2, 1_000);
        _borrowAndRepay(pool, PLEDGE);
        _borrow(pool, PLEDGE);
        vm.warp(block.timestamp + LOAN_TENOR + 1);

        vm.prank(LP2);
        pool.claim(LP2, oneUint(1), true, block.timestamp);
        assertEq(loan.balanceOf(LP2), 0);
        assertEq(pool.getCurrentLpShares(LP2), 1_001);
        // One unit of the original loan went out and one unit of the repayment came in.
        assertEq(pool.lastTrackedLiquidity(LP2), 1_000);
        (, , , , , uint256 totalLiquidity, , , ) = pool.getPoolInfo();
        assertEq(totalLiquidity, 99_801);

        (uint256 repayments, uint256 pledges) = _claim(pool, LP2, oneUint(2));
        assertEq(repayments, 0);
        assertEq(pledges, 1);
    }

    function test_claimSkipsEmptyTransfers() public {
        loan = new NonZeroTransferToken("Loan", "LOAN");
        collateral = new NonZeroTransferToken("Collateral", "COLL");
        BasePool pool = _pool(1, MIN_LIQUIDITY);
        _add(pool, LP, 100_000);
        _borrowAndRepay(pool, PLEDGE);
        _borrow(pool, PLEDGE);
        vm.warp(block.timestamp + LOAN_TENOR + 1);

        (uint256 repayments, uint256 pledges) = _claim(pool, LP, oneUint(1));
        assertEq(repayments, REPAYMENT);
        assertEq(pledges, 0);

        (repayments, pledges) = _claim(pool, LP, oneUint(2));
        assertEq(repayments, 0);
        assertEq(pledges, PLEDGE);
    }

    function test_lastLoansCanBeClaimed() public {
        uint256 lastLoanIdx = type(uint32).max - 1;
        BasePool pool = _pool(1, MIN_LIQUIDITY);
        _add(pool, LP2, 100_000);
        // Getting here takes 2**32 - 4 loans.
        vm.store(address(pool), bytes32(LOAN_IDX_SLOT), bytes32(lastLoanIdx - 1));

        _add(pool, LP, 100_000);
        _borrowAndRepay(pool, PLEDGE);
        _add(pool, LP, 19_990);
        assertEq(_borrowAndRepay(pool, PLEDGE), lastLoanIdx);
        assertEq(pool.loanIdxToBorrower(lastLoanIdx), BORROWER);
        (, , , , , , , , uint256 nextLoanIdx) = pool.getPoolInfo();
        assertEq(nextLoanIdx, type(uint32).max);

        // Half of the first loan and 120,000 of 220,000 shares of the second.
        (uint256 repayments, ) = _claim(pool, LP, uintPair(lastLoanIdx - 1, lastLoanIdx));
        assertEq(repayments, 51 + 55);
        (uint32 fromLoanIdx, , uint32 currSharePtr, uint256[] memory shares, uint256[] memory changes) =
            pool.getLpInfo(LP);
        assertEq(fromLoanIdx, type(uint32).max);
        assertEq(currSharePtr, 1);
        assertEq(shares, uintPair(100_000, 120_000));
        assertEq(changes, oneUint(lastLoanIdx));
    }

    function test_fullHistoryReportsTheLoanIndexLimit() public {
        BasePool pool = _pool(1, MIN_LIQUIDITY);
        _add(pool, LP, 100_000);

        // An LP that changed its shares after every loan. Getting here takes 2**32 - 2 loans.
        uint256 loanIdx = type(uint32).max;
        uint256 sharesSlot = uint256(keccak256(abi.encode(LP, LP_INFO_SLOT))) + 1;
        assertEq(uint256(vm.load(address(pool), bytes32(sharesSlot))), 1);
        vm.store(address(pool), bytes32(LOAN_IDX_SLOT), bytes32(loanIdx));
        _storeArrayEnd(pool, sharesSlot, loanIdx - 1, 99_999);
        _storeArrayEnd(pool, sharesSlot + 1, loanIdx - 2, loanIdx - 1);
        assertEq(pool.getCurrentLpShares(LP), 99_999);

        loan.mintAndApprove(LP, 1_000, address(pool));
        vm.expectRevert(bytes("Loan index too large."));
        vm.prank(LP);
        pool.addLiquidity(LP, 1_000, block.timestamp, 0);
    }

    /// @dev Every loan costs 2% as long as more than 2 units stay available.
    function _pool(uint256 minLoan, uint256 minLiquidity) internal returns (BasePool) {
        PoolArgs memory args = defaultPool(loan, collateral, COLLATERAL_DECIMALS, controller);
        args.maxLoanPerColl = BASE;
        args.bnds = uintPair(1, 2);
        args.minLoan = minLoan;
        args.minLiquidity = minLiquidity;
        return deployPool(args);
    }

    function _contains(bytes32[] memory slots, bytes32 slot) internal pure returns (bool) {
        for (uint256 i = 0; i < slots.length; i++) {
            if (slots[i] == slot) return true;
        }
        return false;
    }

    /// @dev Sets the length and the last value of a storage array.
    function _storeArrayEnd(BasePool pool, uint256 slot, uint256 length, uint256 lastValue) internal {
        uint256 firstValueSlot = uint256(keccak256(abi.encode(slot)));
        vm.store(address(pool), bytes32(slot), bytes32(length));
        vm.store(address(pool), bytes32(firstValueSlot + length - 1), bytes32(lastValue));
    }

    function _add(BasePool pool, address lp, uint128 amount) internal {
        loan.mintAndApprove(lp, amount, address(pool));
        vm.prank(lp);
        pool.addLiquidity(lp, amount, block.timestamp, 0);
    }

    function _borrow(BasePool pool, uint128 pledge) internal returns (uint256 loanIdx) {
        collateral.mintAndApprove(BORROWER, pledge, address(pool));
        (, , , , , , , , loanIdx) = pool.getPoolInfo();
        vm.warp(block.timestamp + 1);
        vm.prank(BORROWER);
        pool.borrow(BORROWER, pledge, 0, type(uint128).max, block.timestamp, 0);
    }

    function _borrowAndRepay(BasePool pool, uint128 pledge) internal returns (uint256 loanIdx) {
        loanIdx = _borrow(pool, pledge);
        (uint128 repayment, , , , , ) = pool.loanIdxToLoanInfo(loanIdx);
        loan.mintAndApprove(BORROWER, repayment, address(pool));
        vm.warp(block.timestamp + 1);
        vm.prank(BORROWER);
        pool.repay(loanIdx, BORROWER);
    }

    function _claim(BasePool pool, address lp, uint256[] memory loanIdxs)
        internal
        returns (uint256 repayments, uint256 pledges)
    {
        uint256 loanBefore = loan.balanceOf(lp);
        uint256 collateralBefore = collateral.balanceOf(lp);
        vm.prank(lp);
        pool.claim(lp, loanIdxs, false, block.timestamp);
        repayments = loan.balanceOf(lp) - loanBefore;
        pledges = collateral.balanceOf(lp) - collateralBefore;
    }
}
