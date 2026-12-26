// SPDX-License-Identifier: GPL-3.0
pragma solidity ^0.8.0;

import "forge-std/Test.sol";
import {MultiClaim} from "../../contracts/MultiClaim.sol";
import {IBasePool} from "../../contracts/interfaces/IBasePool.sol";
import {uintPair} from "./mocks/Pairs.sol";
import {PoolInfoStub} from "./mocks/PoolInfoStub.sol";
import {RecipientFeeSafetyToken, TestToken} from "./mocks/TestTokens.sol";
import "@openzeppelin/contracts/token/ERC20/IERC20.sol";

/// @notice Pays a fixed amount of both tokens for every claim call.
contract FixedPayoutPool is PoolInfoStub {
    uint256 private immutable loanPayout;
    uint256 private immutable collPayout;

    constructor(IERC20 loanCcy_, IERC20 collCcy_, uint256 loanPayout_, uint256 collPayout_)
        PoolInfoStub(loanCcy_, collCcy_)
    {
        loanPayout = loanPayout_;
        collPayout = collPayout_;
    }

    function claim(address, uint256[] calldata, bool, uint256) external {
        loanCcy.transfer(msg.sender, loanPayout);
        collCcy.transfer(msg.sender, collPayout);
    }
}

/// @notice Takes a loan token from the claimer instead of paying it.
contract PullingPool is PoolInfoStub {
    constructor(IERC20 loanCcy_, IERC20 collCcy_) PoolInfoStub(loanCcy_, collCcy_) {}

    function claim(address, uint256[] calldata, bool, uint256) external {
        loanCcy.transferFrom(msg.sender, address(this), 1);
    }
}

contract ReentrantPoolStub is PoolInfoStub {
    MultiClaim private immutable multiClaim;

    constructor(IERC20 loanCcy_, IERC20 collCcy_, MultiClaim multiClaim_) PoolInfoStub(loanCcy_, collCcy_) {
        multiClaim = multiClaim_;
    }

    function claim(address, uint256[] calldata, bool, uint256) external {
        uint256[][] memory idxs = new uint256[][](1);
        idxs[0] = new uint256[](1);
        idxs[0][0] = 1;
        multiClaim.claimMultiple(IBasePool(address(this)), idxs, new bool[](1), block.timestamp);
    }
}

contract MultiClaimReentrancyTest is Test {
    MultiClaim multiClaim;
    ReentrantPoolStub stub;
    TestToken loanCcy;
    TestToken collCcy;
    function setUp() public {
        loanCcy = new TestToken("Loan", "LOAN");
        collCcy = new TestToken("Collateral", "COLL");
        multiClaim = new MultiClaim();
        stub = new ReentrantPoolStub(loanCcy, collCcy, multiClaim);
    }
    function test_claimMultiple_blocks_reentrancy() public {
        uint256[][] memory idxs = new uint256[][](1);
        idxs[0] = new uint256[](1);
        idxs[0][0] = 1;
        bool[] memory reinvest = new bool[](1);
        vm.expectRevert(bytes("ReentrancyGuard: reentrant call"));
        multiClaim.claimMultiple(IBasePool(address(stub)), idxs, reinvest, block.timestamp);
    }

    function test_claimMultiple_rejectsCrossGroupGapBeforePoolClaim() public {
        uint256[][] memory idxs = new uint256[][](2);
        idxs[0] = new uint256[](1);
        idxs[0][0] = 1;
        idxs[1] = new uint256[](1);
        idxs[1][0] = 3;
        bool[] memory reinvest = new bool[](2);
        vm.expectRevert(bytes("MultiClaim: Non-consecutive loan indices."));
        multiClaim.claimMultiple(IBasePool(address(stub)), idxs, reinvest, block.timestamp);
    }

    function test_claimMultiple_rejectsInnerGapBeforePoolClaim() public {
        uint256[][] memory idxs = new uint256[][](1);
        idxs[0] = uintPair(1, 3);
        bool[] memory reinvest = new bool[](1);
        vm.expectRevert(bytes("MultiClaim: Non-consecutive loan indices."));
        multiClaim.claimMultiple(IBasePool(address(stub)), idxs, reinvest, block.timestamp);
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
        uint256[][] memory groups = _groups(3, 17);
        vm.expectRevert(bytes("MultiClaim: Claim batch too large."));
        multiClaim.claimMultiple(payoutPool, groups, new bool[](3), block.timestamp);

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
        RecipientFeeSafetyToken feeToken = new RecipientFeeSafetyToken("Recipient fee", "RFEE");
        IBasePool payoutPool = _payoutPool(feeToken, 0, 100);
        feeToken.setFeeEnabled(true);
        uint256[][] memory groups = _groups(1, 1);
        vm.expectRevert(bytes("Unsupported token behavior."));
        multiClaim.claimMultiple(payoutPool, groups, new bool[](1), block.timestamp);
    }
}
