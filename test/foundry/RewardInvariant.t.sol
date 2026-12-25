// SPDX-License-Identifier: GPL-3.0
pragma solidity ^0.8.0;

import "forge-std/Test.sol";
import {BasePool} from "../../contracts/BasePool.sol";
import {IController} from "../../contracts/interfaces/IController.sol";
import {MockRewardController} from "./mocks/MockRewardController.sol";
import {RewardInvariantHandler} from "./RewardInvariant.handler.sol";
import {TestToken, ZeroDecimalTestToken} from "./mocks/TestTokens.sol";
import "@openzeppelin/contracts/token/ERC20/IERC20.sol";

/**
 * @title RewardInvariantTest
 * @notice Stateful invariant tests for the BasePool reward bookkeeping (finding S1
 *         in SECURITY_FINDINGS.md).
 *
 * Pool parameters mirror test/pool.spec.ts (the inherited MYSO core suite) so
 * the fuzzed scenarios stay inside the realistic input space the project ships,
 * EXCEPT the reward coefficient, which is set NON-ZERO here (the core suite
 * defaults to 0; see finding T1). REWARD_BASE = 1e18.
 */
contract RewardInvariantTest is Test {
    BasePool pool;
    MockRewardController controller;
    TestToken loanCcy;
    ZeroDecimalTestToken collCcy;
    RewardInvariantHandler handler;

    // Mirror test/pool.spec.ts constants.
    uint256 constant LOAN_TENOR = 86400;
    uint256 constant MAX_LOAN_PER_COLL = 1;
    uint256 constant LIQUIDITY_BND_1 = 5000;
    uint256 constant LIQUIDITY_BND_2 = 10000;
    uint256 constant MIN_LOAN = 200;
    uint256 constant DECIMALS = 0;
    uint256 constant MIN_LIQUIDITY = 5000;
    uint256 constant CREATOR_FEE = 8;
    // Non-zero reward coefficient (BASE = 1e18). 1e15 = 0.001 reward units per
    // (liquidity * second). Chosen to keep amounts meaningful but not exhaust
    // a large supply in a single op.
    uint96 constant REWARD_COEFFICIENT = 1e15;
    // r1 = 0.2 * BASE, r2 = 0.02 * BASE (matches spec R1/R2).
    uint256 constant R1 = 2 * 1e17;
    uint256 constant R2 = 2 * 1e16;

    function setUp() public {
        // Start at a non-trivial, uint32-safe timestamp.
        vm.warp(1_000_000);

        loanCcy = new TestToken("Loan", "LOAN");
        collCcy = new ZeroDecimalTestToken("Collateral", "COLL");
        controller = new MockRewardController();
        // Fund the reward supply generously so distributions are real but the
        // saturating clamp in requestTokenDistribution is rarely hit.
        controller.setRewardSupply(type(uint128).max);

        IERC20[] memory tokens = new IERC20[](2);
        tokens[0] = IERC20(address(loanCcy));
        tokens[1] = IERC20(address(collCcy));
        uint256[] memory rs = new uint256[](2);
        rs[0] = R1;
        rs[1] = R2;
        uint256[] memory bnds = new uint256[](2);
        bnds[0] = LIQUIDITY_BND_1;
        bnds[1] = LIQUIDITY_BND_2;

        pool = new BasePool(
            tokens,
            DECIMALS,
            LOAN_TENOR,
            MAX_LOAN_PER_COLL,
            rs,
            bnds,
            MIN_LOAN,
            CREATOR_FEE,
            MIN_LIQUIDITY,
            IController(address(controller)),
            REWARD_COEFFICIENT
        );

        // Set up actors: 3 LPs and 2 borrowers, all richly funded + approved.
        address[] memory lps = new address[](3);
        address[] memory borrowers = new address[](2);
        for (uint256 i = 0; i < 3; i++) {
            lps[i] = address(uint160(0x1000 + i));
            _fund(lps[i]);
        }
        for (uint256 i = 0; i < 2; i++) {
            borrowers[i] = address(uint160(0x2000 + i));
            _fund(borrowers[i]);
        }

        handler = new RewardInvariantHandler(
            pool, controller, lps, borrowers
        );

        // Target the handler for invariant fuzzing.
        bytes4[] memory selectors = new bytes4[](6);
        selectors[0] = handler.addLiquidity.selector;
        selectors[1] = handler.removeLiquidity.selector;
        selectors[2] = handler.borrow.selector;
        selectors[3] = handler.repay.selector;
        selectors[4] = handler.claim.selector;
        selectors[5] = handler.warp.selector;
        targetSelector(FuzzSelector({addr: address(handler), selectors: selectors}));
        targetContract(address(handler));
    }

    function _fund(address who) internal {
        loanCcy.mintTo(who, type(uint128).max);
        collCcy.mintTo(who, type(uint128).max);
        vm.startPrank(who);
        loanCcy.approve(address(pool), type(uint256).max);
        collCcy.approve(address(pool), type(uint256).max);
        vm.stopPrank();
    }

    /**
     * @notice removeLiquidity must never revert because the reward decrement exceeds
     *         lastTrackedLiquidity: the LP would be locked in (finding S1).
     *
     * This checks the actual revert (removeActualRevertSeen), not the arithmetic
     * precondition, which the saturating subtraction is meant to tolerate.
     */
    function invariant_exitNeverRevertsFromRewardUnderflow() public view {
        assertFalse(
            handler.removeActualRevertSeen(),
            string.concat("S1 reward underflow (actual revert): ", handler.rewardUnderflowContext())
        );
    }

    /**
     * @notice The same guard for claim: its reward decrement must keep saturating.
     */
    function invariant_claimNeverRevertsFromRewardUnderflow() public view {
        assertFalse(
            handler.claimUnderflowSeen(),
            "claim reverted on the reward decrement"
        );
    }

    /**
     * @notice Replays the counterexample the fuzzer found before S1 was fixed: the
     *         decrement still exceeds the tracker, and the remove must succeed.
     */
    function test_S1_fixed_deterministic_replay() public {
        handler.addLiquidity(3534, 2);
        handler.addLiquidity(8345, 31);
        handler.warp(30109035684);
        handler.removeLiquidity(3, 1631640016903207799531283960614);
        handler.addLiquidity(
            101617175471035115835688569010101867805699620471168094044354915832100953916851, 6338
        );
        uint256 removesBefore = handler.successfulRemoves();
        handler.removeLiquidity(2281056921148190965963613, 1455021431308021796148);

        assertTrue(
            handler.removeUnderflowPreconditionSeen(),
            "expected the underflow precondition (liquidityRemoved > tracker) to be reached"
        );
        assertFalse(
            handler.removeActualRevertSeen(),
            "removeLiquidity must NOT revert with Panic(0x11)"
        );
        // The final remove must have actually COMPLETED, not merely avoided the
        // panic: the handler's try/catch swallows every other revert
        // without setting removeActualRevertSeen, so without this assertion the
        // replay could pass vacuously while the LP is still locked.
        assertEq(
            handler.successfulRemoves(),
            removesBefore + 1,
            "final removeLiquidity must complete successfully"
        );
    }

    /**
     * @notice Reward supply conservation (P4): credited + remaining == initial.
     * This guards the MOCK's own bookkeeping (no double-spend / leak in the
     * controller stub). It cannot catch a BasePool over-crediting bug — see the
     * separate non-tautological bound below for that.
     */
    function invariant_rewardSupplyConserved() public view {
        assertEq(
            controller.rewardSupply() + controller.totalDistributed(),
            handler.initialRewardSupply(),
            "reward supply not conserved"
        );
    }

    /**
     * @notice NON-TAUTOLOGICAL over-crediting guard (P4).
     *
     * BasePool feeds `requestTokenDistribution` a `_liquidity` equal to the LP's
     * lastTrackedLiquidity. A correct pool can never pass a liquidity larger than
     * the total loanCcy that has ever ENTERED the pool (LP principal added + loan
     * repayments received) — a tracker only grows from those two sources. If a
     * BasePool accounting bug inflated `_liquidity` beyond this bound, rewards
     * would be over-credited; this invariant catches it. The mock records the
     * largest `_liquidity` it ever received; the handler records the inflow bound.
     */
    function invariant_rewardLiquidityNeverExceedsInflow() public view {
        assertLe(
            controller.maxLiquidityRequested(),
            handler.totalLoanCcyInflow(),
            "reward _liquidity exceeded total loanCcy inflow - possible over-crediting"
        );
    }
}
