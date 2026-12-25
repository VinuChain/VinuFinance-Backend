// SPDX-License-Identifier: GPL-3.0
pragma solidity ^0.8.0;

import "forge-std/Test.sol";
import {MultiClaim} from "../../contracts/MultiClaim.sol";
import {IBasePool} from "../../contracts/interfaces/IBasePool.sol";
import {TestToken} from "./mocks/TestTokens.sol";
import "@openzeppelin/contracts/token/ERC20/IERC20.sol";

contract ReentrantPoolStub {
    IERC20 public loanCcy;
    IERC20 public collCcy;
    MultiClaim public multiClaim;
    uint256 public claimCalls;
    constructor(IERC20 _loanCcy, IERC20 _collCcy) { loanCcy = _loanCcy; collCcy = _collCcy; }
    function setMultiClaim(MultiClaim _mc) external { multiClaim = _mc; }
    function getPoolInfo()
        external view
        returns (IERC20, IERC20, uint256, uint256, uint256, uint256, uint256, uint96, uint256)
    { return (loanCcy, collCcy, 0, 0, 0, 0, 0, 0, 0); }
    function claim(address, uint256[] calldata, bool, uint256) external {
        claimCalls++;
        uint256[][] memory idxs = new uint256[][](1);
        idxs[0] = new uint256[](1);
        idxs[0][0] = 1;
        bool[] memory reinvest = new bool[](1);
        multiClaim.claimMultiple(IBasePool(address(this)), idxs, reinvest, block.timestamp);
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
        stub = new ReentrantPoolStub(IERC20(address(loanCcy)), IERC20(address(collCcy)));
        stub.setMultiClaim(multiClaim);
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
        assertEq(stub.claimCalls(), 0, "gap must be rejected before any pool claim");
    }

    function test_claimMultiple_rejectsInnerGapBeforePoolClaim() public {
        uint256[][] memory idxs = new uint256[][](1);
        idxs[0] = new uint256[](2);
        idxs[0][0] = 1;
        idxs[0][1] = 3;
        bool[] memory reinvest = new bool[](1);
        vm.expectRevert(bytes("MultiClaim: Non-consecutive loan indices."));
        multiClaim.claimMultiple(IBasePool(address(stub)), idxs, reinvest, block.timestamp);
        assertEq(stub.claimCalls(), 0, "inner gap must be rejected before any pool claim");
    }
}
