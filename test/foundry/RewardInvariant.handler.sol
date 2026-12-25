// SPDX-License-Identifier: GPL-3.0
pragma solidity ^0.8.0;

import "forge-std/Test.sol";
import {BasePool} from "../../contracts/BasePool.sol";
import {MockRewardController} from "./mocks/MockRewardController.sol";

/**
 * @title RewardInvariantHandler
 * @notice Stateful fuzz handler for the S1 reward non-underflow invariant
 *         (finding S1 in SECURITY_FINDINGS.md).
 *
 * The handler drives a single live BasePool through randomized sequences of
 * addLiquidity / removeLiquidity / borrow / repay / claim / reinvest / time
 * advancement across a fixed set of LP and borrower actors, with a NON-ZERO
 * reward coefficient so the reward bookkeeping is fully live.
 *
 * The invariant under scrutiny: the two reward decrements
 *   - removeLiquidity: lastTrackedLiquidity[a] - liquidityRemoved
 *   - claim:           lastTrackedLiquidity[a] - claimInfo.loanAmount
 * must never revert, because that would trap the LP's position. Both saturate at 0.
 *
 * Detection:
 *  1. Every removeLiquidity/claim goes through this handler, which records an
 *     arithmetic Panic(0x11).
 *  2. Before removeLiquidity, the handler recomputes the decrement and compares it
 *     with lastTrackedLiquidity[a], so a panic can be attributed to the reward site.
 */
contract RewardInvariantHandler is Test {
    BasePool public pool;

    address[] public lps;
    address[] public borrowers;

    uint256 public constant MIN_LIQUIDITY = 5000;

    // Tracks loan indices that exist (1-based, like the pool).
    uint256 public nextLoanIdxSeen = 1;

    // --- ghost / detection state ---
    // Human-readable context of the most recent S1-relevant event.
    string public rewardUnderflowContext;
    // The arithmetic condition for an underflow was true before removeLiquidity.
    // The saturating subtraction tolerates this, so it must NOT be the basis of a guard.
    bool public removeUnderflowPreconditionSeen;
    // The call really reverted with an arithmetic Panic(0x11) at the reward site.
    // This is what the guards assert against.
    bool public removeActualRevertSeen;
    bool public claimUnderflowSeen;
    uint256 public successfulRemoves;

    // cumulative reward funding for conservation checks
    uint256 public initialRewardSupply;
    // Total loanCcy that has ever ENTERED the pool: LP principal added + loan
    // repayments received. A tracker (lastTrackedLiquidity) can only ever grow
    // from an add (+_sendAmount) or a reinvested repayment (+claimInfo.repayments),
    // both of which are bounded by this total. So no single LP's tracker — and
    // hence no `_liquidity` the pool feeds the controller — may exceed it. This is
    // a SOUND upper bound, used to catch reward over-crediting (non-tautological).
    uint256 public totalLoanCcyInflow;

    constructor(
        BasePool _pool,
        MockRewardController _controller,
        address[] memory _lps,
        address[] memory _borrowers
    ) {
        pool = _pool;
        lps = _lps;
        borrowers = _borrowers;
        initialRewardSupply = _controller.rewardSupply();
    }

    function _lp(uint256 seed) internal view returns (address) {
        return lps[seed % lps.length];
    }

    function _borrower(uint256 seed) internal view returns (address) {
        return borrowers[seed % borrowers.length];
    }

    // Advance time by a bounded amount, keeping block.timestamp within uint32.
    function warp(uint256 secondsToAdvance) external {
        secondsToAdvance = bound(secondsToAdvance, 1, 200000);
        uint256 newTs = block.timestamp + secondsToAdvance;
        // Keep within uint32 to satisfy the pool's uint32(block.timestamp) asserts.
        if (newTs > type(uint32).max - 1) {
            newTs = block.timestamp + 1;
        }
        vm.warp(newTs);
    }

    function addLiquidity(uint256 lpSeed, uint128 amount) external {
        address lp = _lp(lpSeed);
        // Keep the pool above minLiquidity at all times so that the
        // totalLiquidity - minLiquidity subtraction cannot mask the reward path
        // under scrutiny. The first add must exceed minLiquidity (an equal
        // one reverts, which is caught); later adds may be small.
        (, , , , , uint256 totalLiquidity, , , ) = pool.getPoolInfo();
        uint256 lo = totalLiquidity < MIN_LIQUIDITY ? MIN_LIQUIDITY : (MIN_LIQUIDITY / 1000);
        amount = uint128(bound(amount, lo, 1_000_000));
        vm.prank(lp);
        try pool.addLiquidity(lp, amount, block.timestamp, 0) {
            totalLoanCcyInflow += amount;
        } catch {}
    }

    function removeLiquidity(uint256 lpSeed, uint128 numShares) external {
        address lp = _lp(lpSeed);

        // Pre-compute the reward decrement to detect a *reward* underflow
        // independently of the call's own revert reason.
        (, , , uint256[] memory sharesOverTime, ) = pool.getLpInfo(lp);
        if (sharesOverTime.length == 0) {
            return;
        }
        uint256 currShares = sharesOverTime[sharesOverTime.length - 1];
        if (currShares == 0) {
            return;
        }
        numShares = uint128(bound(numShares, 1, currShares));

        bool rewardSiteWouldUnderflow = _checkRemoveDecrement(lp, numShares);

        vm.prank(lp);
        try pool.removeLiquidity(lp, numShares) {
            successfulRemoves++;
        } catch (bytes memory reason) {
            // Record the revert only when it is an arithmetic Panic(0x11) and the
            // precondition pins it to the reward site.
            if (rewardSiteWouldUnderflow && _isArithmeticPanic(reason)) {
                removeActualRevertSeen = true;
                rewardUnderflowContext = "removeLiquidity: reward decrement reverted with Panic(0x11)";
            }
        }
    }

    function borrow(uint256 borrowerSeed, uint128 collAmount) external {
        address b = _borrower(borrowerSeed);
        collAmount = uint128(bound(collAmount, 1, 1_000_000));
        vm.prank(b);
        try pool.borrow(b, collAmount, 0, type(uint128).max, block.timestamp, 0) {
            // a new loan was created
            nextLoanIdxSeen++;
        } catch {}
    }

    function repay(uint256 loanSeed, uint256 borrowerSeed) external {
        address b = _borrower(borrowerSeed);
        uint256 loanIdx = bound(loanSeed, 1, nextLoanIdxSeen);
        // loanIdxToLoanInfo returns (repayment, collateral, loanAmount, totalLpShares, expiry, repaid)
        (uint128 repayment, , , , , ) = pool.loanIdxToLoanInfo(loanIdx);
        vm.prank(b);
        try pool.repay(loanIdx, b) {
            // The repayment (principal + interest) now sits in the pool and can be
            // claimed/reinvested into a tracker, so it counts toward the inflow bound.
            totalLoanCcyInflow += repayment;
        } catch {}
    }

    function claim(uint256 lpSeed, uint256 startLoan, uint256 count, bool reinvest) external {
        address lp = _lp(lpSeed);
        if (nextLoanIdxSeen <= 1) return;
        startLoan = bound(startLoan, 1, nextLoanIdxSeen - 1);
        count = bound(count, 1, 5);

        uint256[] memory idxs = new uint256[](count);
        for (uint256 i = 0; i < count; i++) {
            idxs[i] = startLoan + i;
        }

        vm.prank(lp);
        try pool.claim(lp, idxs, reinvest, block.timestamp) {} catch (bytes memory reason) {
            // The other checked subtractions in claim are guarded (see
            // _cumulativeClaimAmount), so an arithmetic Panic(0x11) here points to
            // the reward decrement.
            if (_isArithmeticPanic(reason)) {
                claimUnderflowSeen = true;
                rewardUnderflowContext = "claim: reward decrement reverted with Panic(0x11)";
            }
        }
    }

    // --- detection helpers ---

    /**
     * @return true iff the reward decrement exceeds the tracker AND
     *         totalLiquidity - minLiquidity is safe, so that a Panic from
     *         removeLiquidity is attributable to the reward decrement.
     */
    function _checkRemoveDecrement(address lp, uint128 numShares) internal returns (bool) {
        // getPoolInfo() returns (loanCcy, collCcy, maxLoanPerColl, minLoan,
        // loanTenor, totalLiquidity, totalLpShares, rewardCoefficient, loanIdx)
        (, , , , , uint256 totalLiquidity, uint256 totalLpShares, , ) = pool.getPoolInfo();
        if (totalLpShares == 0) return false;

        // With totalLiquidity < minLiquidity the call reverts before the reward decrement.
        if (totalLiquidity < MIN_LIQUIDITY) return false;

        // Recompute liquidityRemoved exactly as BasePool.removeLiquidity does.
        uint256 liquidityRemoved = (uint256(numShares) * (totalLiquidity - MIN_LIQUIDITY)) / totalLpShares;
        uint256 tracked = pool.lastTrackedLiquidity(lp);
        if (liquidityRemoved > tracked) {
            removeUnderflowPreconditionSeen = true;
            return true;
        }
        return false;
    }

    function _isArithmeticPanic(bytes memory reason) internal pure returns (bool) {
        // Solidity Panic(uint256) selector is 0x4e487b71; arithmetic code is 0x11.
        if (reason.length != 36) return false;
        bytes4 selector;
        uint256 code;
        assembly {
            selector := mload(add(reason, 0x20))
            code := mload(add(reason, 0x24))
        }
        return selector == 0x4e487b71 && code == 0x11;
    }
}
