// SPDX-License-Identifier: GPL-3.0
pragma solidity ^0.8.0;

import "forge-std/Test.sol";
import {BasePool} from "../../contracts/BasePool.sol";
import {IBasePool} from "../../contracts/interfaces/IBasePool.sol";
import {IController} from "../../contracts/interfaces/IController.sol";
import {MockRewardController} from "./mocks/MockRewardController.sol";
import {uintPair} from "./mocks/Pairs.sol";
import {PoolArgs, defaultPool, deployPool} from "./mocks/Pools.sol";
import {TestToken, ZeroDecimalTestToken} from "./mocks/TestTokens.sol";
import "@openzeppelin/contracts/token/ERC20/IERC20.sol";

contract PoolTermsBoundariesTest is Test {
    uint256 constant BASE = 1e18;
    uint256 constant LOAN_TENOR = 86_400;
    uint256 constant MAX_CREATOR_FEE = 3e16;
    uint256 constant LOAN_IDX_SLOT = 12;
    // Leaves 1000 to lend in the default pool and mints 1200 shares.
    uint128 constant DEPOSIT = 6_000;
    // Borrows exactly the minimum loan of 200 from those 1000: 250 * 1000 / (250 + 1000).
    uint128 constant PLEDGE = 250;
    // Borrows exactly type(uint128).max from the huge pool; every further unit adds 1 to the loan.
    uint128 constant UINT128_LOAN_PLEDGE = 0x80404040404040404040404040404040;

    address constant LP = address(0xA11CE);
    address constant SMALL_LP = address(0xB0B);
    address constant LATE_LP = address(0xCA401);
    address constant BORROWER = address(0xD00D);
    address constant OTHER = address(0xDE1E);

    MockRewardController controller;
    TestToken loan;
    ZeroDecimalTestToken collateral;

    function setUp() public {
        vm.warp(1_000_000);
        controller = new MockRewardController();
        loan = new TestToken("Loan", "LOAN");
        collateral = new ZeroDecimalTestToken("Collateral", "COLL");
    }

    function test_poolConstructorAcceptsTheHighestAllowedValues() public {
        vm.mockCall(address(loan), abi.encodeWithSignature("decimals()"), abi.encode(uint256(30)));
        vm.mockCall(address(collateral), abi.encodeWithSignature("decimals()"), abi.encode(uint256(30)));
        PoolArgs memory args = _args();
        args.collDecimals = 30;
        args.maxLoanPerColl = 1 << 127;
        args.creatorFee = MAX_CREATOR_FEE;
        args.minLiquidity = type(uint128).max - 1;
        BasePool pool = deployPool(args);

        (, , uint256 maxLoanPerColl, , , , , , ) = pool.getPoolInfo();
        assertEq(maxLoanPerColl, 1 << 127);
        assertEq(pool.collTokenDecimals(), 30);
        assertEq(pool.minLiquidity(), type(uint128).max - 1);
    }

    // A minimum loan of type(uint128).max leaves no room for interest, so the rate check rejects it.
    function test_poolConstructorChecksRatesForTheHighestMinLoan() public {
        PoolArgs memory args = _args();
        args.minLoan = type(uint128).max;
        vm.expectRevert(bytes("Rate parameters too large."));
        deployPool(args);
    }

    // One byte of code passes the code checks. Its STOP returns no data, so the first call to it has no reason.
    function test_poolConstructorCountsOneByteAsCode() public {
        vm.etch(OTHER, hex"00");
        for (uint256 i = 0; i < 3; i++) {
            PoolArgs memory args = _args();
            if (i < 2) args.tokens[i] = IERC20(OTHER);
            else args.controller = IController(OTHER);
            try this.deployExternally(args) {
                fail("The pool must not deploy.");
            } catch (bytes memory reason) {
                assertEq(reason.length, 0);
            }
        }
    }

    function deployExternally(PoolArgs memory args) external {
        deployPool(args);
    }

    // Rates round down, so the amounts are chosen to make any rate or liquidity that is off by 1 show up in the
    // repayment: one where the two rates have an odd sum (hides decreases) and one where it is even (hides increases).
    function test_loanTermsExactInEveryRateRange() public {
        TestToken collateral18 = new TestToken("Collateral 18", "COLL18");
        PoolArgs memory args = defaultPool(loan, collateral18, 18, controller);
        args.maxLoanPerColl = BASE;
        args.bnds = uintPair(2e18, 4e18);
        args.minLoan = BASE;
        args.creatorFee = MAX_CREATOR_FEE;
        args.minLiquidity = BASE;
        BasePool pool = _fund(args, 4.9e18);

        // From 3.9e18 to about 2.4e18, between the bounds.
        _assertTerms(pool, 2.5e18 + 36, 1495256916996047444, 1639230063741036430, 75000000000000001);
        _assertTerms(pool, 2.5e18 + 1366, 1495256916996047934, 1639230063741037002, 75000000000000040);
        // From 3.9e18 to about 1.3e18, below the first bound.
        _assertTerms(pool, 8e18 + 105, 2595540308747855929, 3031124361173417791, 240000000000000003);
        _assertTerms(pool, 8e18 + 30, 2595540308747855921, 3031124361173417782, 240000000000000000);

        // From 9.9e18 to about 8e18, above the second bound.
        _add(pool, LP, 6e18);
        _assertTerms(pool, 2.5e18, 1947870182555780933, 1986827586206896551, 75000000000000000);
    }

    function test_loanTermsAcceptsExactlyTheMinimumLoan() public {
        BasePool pool = _fund(_args(), DEPOSIT);
        _assertTerms(pool, PLEDGE, 200, 425, 0);

        vm.expectRevert(bytes("Loan too small."));
        pool.loanTerms(PLEDGE - 1);
    }

    function test_loanTermsAcceptsTheHighestPledge() public {
        BasePool pool = _fund(_args(), DEPOSIT);
        _assertTerms(pool, type(uint128).max, 999, 500_998, 0);
    }

    function test_loanTermsAcceptsTheHighestRepayment() public {
        BasePool pool = _hugePool(2e16);
        _assertTerms(
            pool,
            163905709879156506701780054669362751729,
            0xfafafafafafafafafafafafafafafafa,
            type(uint128).max,
            0
        );
    }

    function test_loanTermsReportsTheLimitThatIsExceeded() public {
        BasePool pool = _hugePool((uint256(type(uint128).max) - 1) * BASE);

        // The loan still fits.
        vm.expectRevert(bytes("Repayment amount too large."));
        pool.loanTerms(UINT128_LOAN_PLEDGE);

        // A loan of 2**128 + 1 plus its interest is exactly type(uint256).max, so only the loan is too large.
        vm.expectRevert(bytes("Loan amount too large."));
        pool.loanTerms(UINT128_LOAN_PLEDGE + 2);
    }

    function test_loanTermsRejectsPoolWithOnlyItsReserve() public {
        BasePool pool = _fund(_args(), DEPOSIT);
        vm.warp(block.timestamp + 120);
        vm.prank(LP);
        pool.removeLiquidity(LP, 1_200);

        vm.expectRevert(bytes("Insufficient liquidity."));
        pool.loanTerms(PLEDGE);
    }

    function test_borrowAcceptsOneUnitOfCollateral() public {
        PoolArgs memory args = _args();
        args.maxLoanPerColl = 1_000;
        BasePool pool = _fund(args, DEPOSIT);
        _borrow(pool, 1, 0);

        (, uint128 pledged, uint128 loanAmount, , , ) = pool.loanIdxToLoanInfo(1);
        assertEq(pledged, 1);
        assertEq(loanAmount, 500);
    }

    // Reaching this index takes 2**32 - 3 borrows, so it is written to storage.
    function test_borrowUsesTheLastLoanIndex() public {
        BasePool pool = _fund(_args(), DEPOSIT);
        uint256 lastIdx = type(uint32).max - 1;
        vm.store(address(pool), bytes32(LOAN_IDX_SLOT), bytes32(lastIdx));
        _borrow(pool, PLEDGE, 0);

        assertEq(pool.loanIdxToBorrower(lastIdx), BORROWER);
        (, , , , , , , , uint256 loanIdx) = pool.getPoolInfo();
        assertEq(loanIdx, type(uint32).max);
    }

    function test_borrowAndAddLiquidityEmitTheReferralCode() public {
        BasePool pool = _fund(_args(), DEPOSIT);
        vm.expectEmit(true, true, true, true, address(pool));
        emit IBasePool.Borrow(BORROWER, 1, PLEDGE, 200, 425, 1_200, block.timestamp + LOAN_TENOR, 78);
        _borrow(pool, PLEDGE, 78);

        vm.expectEmit(true, true, true, true, address(pool));
        emit IBasePool.AddLiquidity(LP, 5_800, 1_200, 11_600, 2_400, block.timestamp + 120, 2, 77);
        vm.prank(LP);
        pool.addLiquidity(LP, 5_800, block.timestamp, 77);
    }

    function test_repayRejectsLoanIndexZero() public {
        BasePool pool = _fund(_args(), DEPOSIT);
        vm.expectRevert(bytes("Invalid loan index."));
        vm.prank(BORROWER);
        pool.repay(0, BORROWER);
    }

    function test_borrowerCanSendTheCollateralToSomeoneElse() public {
        BasePool pool = _fund(_args(), DEPOSIT);
        _borrow(pool, PLEDGE, 0);
        vm.warp(block.timestamp + 1);
        vm.prank(BORROWER);
        pool.repay(1, OTHER);
        assertEq(collateral.balanceOf(OTHER), PLEDGE);
    }

    function test_setApprovalsEmitsEveryChangeBelowTheLastFlag() public {
        BasePool pool = deployPool(_args());
        vm.expectEmit(true, true, true, true, address(pool));
        emit IBasePool.ApprovalUpdate(LP, OTHER, 0x0f);
        vm.prank(LP);
        pool.setApprovals(OTHER, 0x0f);
    }

    function test_claimAcceptsAFullBatch() public {
        BasePool pool = _fund(_args(), 1_000_000);
        uint256[] memory loanIdxs = new uint256[](50);
        for (uint256 i = 0; i < loanIdxs.length; i++) {
            _borrow(pool, 1_000, 0);
            loanIdxs[i] = i + 1;
        }
        vm.warp(block.timestamp + LOAN_TENOR + 1);

        vm.prank(LP);
        pool.claim(LP, loanIdxs, false, block.timestamp);
        assertEq(collateral.balanceOf(LP), 50_000);
        assertEq(pool.MAX_CLAIM_BATCH(), 50);
    }

    // The first LP's exit and the late deposit raise the value of the small LP's 6 shares above its deposit of 31.
    function test_rewardTrackerStopsAtZeroWhileSharesRemain() public {
        BasePool pool = _fund(_args(), 5_002);
        loan.mintAndApprove(SMALL_LP, 31, address(pool));
        loan.mintAndApprove(LATE_LP, 6_338, address(pool));
        _add(pool, SMALL_LP, 31);
        vm.warp(block.timestamp + 120);
        vm.prank(LP);
        pool.removeLiquidity(LP, 614);
        _add(pool, LATE_LP, 6_338);
        vm.warp(block.timestamp + 120);

        vm.prank(SMALL_LP);
        pool.removeLiquidity(SMALL_LP, 5);
        assertEq(loan.balanceOf(SMALL_LP), 35);
        assertEq(pool.getCurrentLpShares(SMALL_LP), 1);
        assertEq(pool.lastTrackedLiquidity(SMALL_LP), 0);
    }

    function _args() internal view returns (PoolArgs memory) {
        return defaultPool(loan, collateral, 0, controller);
    }

    /// @dev Deploys a pool with one deposit and moves past the block in which nobody may borrow.
    function _fund(PoolArgs memory args, uint128 deposit) internal returns (BasePool pool) {
        pool = deployPool(args);
        loan.mintAndApprove(LP, 1 << 130, address(pool));
        loan.mintAndApprove(BORROWER, 1_000, address(pool));
        collateral.mintAndApprove(BORROWER, 50_000, address(pool));
        _add(pool, LP, deposit);
        vm.warp(block.timestamp + 1);
    }

    /// @dev Holds almost 2**129 of liquidity and charges `rate` for every loan.
    function _hugePool(uint256 rate) internal returns (BasePool pool) {
        PoolArgs memory args = _args();
        args.maxLoanPerColl = 4;
        args.rs = uintPair(rate + 1, rate);
        args.bnds = uintPair(1, 2);
        args.minLoan = 1;
        args.minLiquidity = 1 << 120;
        pool = _fund(args, type(uint128).max);
        _add(pool, LP, type(uint128).max);
    }

    function _add(BasePool pool, address lp, uint128 amount) internal {
        vm.prank(lp);
        pool.addLiquidity(lp, amount, block.timestamp, 0);
    }

    function _borrow(BasePool pool, uint128 amount, uint256 referralCode) internal {
        vm.prank(BORROWER);
        pool.borrow(BORROWER, amount, 0, type(uint128).max, block.timestamp, referralCode);
    }

    function _assertTerms(
        BasePool pool,
        uint128 amount,
        uint256 expectedLoan,
        uint256 expectedRepayment,
        uint256 expectedFee
    ) internal view {
        (uint128 loanAmount, uint128 repayment, uint128 pledge, uint256 fee, ) = pool.loanTerms(amount);
        assertEq(loanAmount, expectedLoan);
        assertEq(repayment, expectedRepayment);
        assertEq(fee, expectedFee);
        assertEq(pledge, amount - expectedFee);
    }
}
