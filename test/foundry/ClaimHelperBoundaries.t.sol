// SPDX-License-Identifier: GPL-3.0
pragma solidity ^0.8.0;

import "forge-std/Test.sol";
import {EmergencyWithdrawal} from "../../contracts/EmergencyWithdrawal.sol";
import {MultiClaim} from "../../contracts/MultiClaim.sol";
import {IBasePool} from "../../contracts/interfaces/IBasePool.sol";
import {ExitPoolStub} from "./EmergencyWithdrawalGuards.t.sol";
import {FixedPayoutPool} from "./MultiClaimReentrancy.t.sol";
import {oneUint, uintPair} from "./mocks/Pairs.sol";
import {PoolInfoStub} from "./mocks/PoolInfoStub.sol";
import {TestToken} from "./mocks/TestTokens.sol";
import "@openzeppelin/contracts/token/ERC20/IERC20.sol";

/// @notice Mints to or burns from one chosen account whenever a chosen sender makes a transfer.
contract SenderSkewedToken is TestToken {
    address private skewedSender;
    address private skewedAccount;
    int256 private skewedBy;

    constructor(string memory name_, string memory symbol_) TestToken(name_, symbol_) {}

    function skew(address sender, address account, int256 change) external {
        skewedSender = sender;
        skewedAccount = account;
        skewedBy = change;
    }

    function _transfer(address from, address to, uint256 amount) internal override {
        super._transfer(from, to, amount);
        if (from != skewedSender) return;
        if (skewedBy > 0) _mint(skewedAccount, uint256(skewedBy));
        if (skewedBy < 0) _burn(skewedAccount, uint256(-skewedBy));
    }
}

/// @notice Accepts the removal of its only share without paying anything.
contract EmptyExitPoolStub is PoolInfoStub {
    constructor(IERC20 token) PoolInfoStub(token, token) {}

    function getCurrentLpShares(address) external pure returns (uint256) {
        return 1;
    }

    function removeLiquidity(address, uint128) external pure {}
}

/// @dev This contract is the escrow of EmergencyWithdrawal and the claimer of MultiClaim.
contract ClaimHelperBoundariesTest is Test {
    uint256 constant LAST_IDX = type(uint256).max;
    address constant USER = address(0xA11CE);

    EmergencyWithdrawal emergency;
    MultiClaim multiClaim;
    TestToken loan;
    SenderSkewedToken token;

    function setUp() public {
        emergency = new EmergencyWithdrawal();
        multiClaim = new MultiClaim();
        loan = new TestToken("Loan", "LOAN");
        token = new SenderSkewedToken("Skewed", "SKEW");
    }

    function _approveExit(IBasePool pool) internal {
        vm.prank(USER);
        emergency.approve(address(pool), address(this));
    }

    function _exitPool(uint256 shares) internal returns (IBasePool pool) {
        pool = IBasePool(address(new ExitPoolStub(token, shares, false)));
        token.mintTo(address(pool), shares);
        _approveExit(pool);
    }

    /// @dev Uses the skewed token as collateral.
    function _payoutPool(uint256 loanPayout, uint256 collPayout) internal returns (IBasePool pool) {
        pool = IBasePool(address(new FixedPayoutPool(loan, token, loanPayout, collPayout)));
        loan.mintTo(address(pool), 1_000);
        token.mintTo(address(pool), 1_000);
    }

    function _oneGroup(uint256[] memory group) internal pure returns (uint256[][] memory groups) {
        groups = new uint256[][](1);
        groups[0] = group;
    }

    function _twoGroups(uint256[] memory first, uint256[] memory second)
        internal
        pure
        returns (uint256[][] memory groups)
    {
        groups = new uint256[][](2);
        groups[0] = first;
        groups[1] = second;
    }

    function _claim(IBasePool pool, uint256[][] memory groups) internal {
        multiClaim.claimMultiple(pool, groups, new bool[](groups.length), block.timestamp);
    }

    function _expectUnsupportedToken(address sender, address account, int256 change) internal {
        token.skew(sender, account, change);
        vm.expectRevert(bytes("Unsupported token behavior."));
    }

    function test_collectEmergencyPaysTheSmallestAndLargestExit() public {
        emergency.collectEmergency(_exitPool(1), USER);
        assertEq(token.balanceOf(USER), 1);

        emergency.collectEmergency(_exitPool(type(uint128).max), USER);
        assertEq(token.balanceOf(USER), 1 << 128);
    }

    function test_collectEmergencySkipsTheTransferOfAnEmptyExit() public {
        IBasePool pool = IBasePool(address(new EmptyExitPoolStub(token)));
        _approveExit(pool);
        vm.expectCall(address(token), abi.encodeCall(IERC20.transfer, (USER, 0)), 0);
        vm.expectEmit(address(emergency));
        emit EmergencyWithdrawal.Withdrawal(USER, address(pool), address(this), token, 0);
        emergency.collectEmergency(pool, USER);
    }

    function test_collectEmergencyLeavesTokensHeldBefore() public {
        IBasePool pool = _exitPool(100);
        token.mintTo(address(emergency), 5);
        token.mintTo(USER, 7);
        emergency.collectEmergency(pool, USER);
        assertEq(token.balanceOf(USER), 107);
        assertEq(token.balanceOf(address(emergency)), 5);
    }

    function test_collectEmergencyMustMoveExactlyTheAmount() public {
        IBasePool pool = _exitPool(100);
        token.mintTo(USER, 1);

        // The helper keeps its balance although the user is paid.
        _expectUnsupportedToken(address(emergency), address(emergency), 100);
        emergency.collectEmergency(pool, USER);

        // The helper ends up with one unit more than before.
        _expectUnsupportedToken(address(emergency), address(emergency), 101);
        emergency.collectEmergency(pool, USER);

        // The user ends up with one unit less than before.
        _expectUnsupportedToken(address(emergency), USER, -101);
        emergency.collectEmergency(pool, USER);

        token.skew(address(emergency), USER, 0);
        emergency.collectEmergency(pool, USER);
        assertEq(token.balanceOf(USER), 101);
    }

    function test_claimMultiple_acceptsTheLargestLoanIndex() public {
        IBasePool pool = _payoutPool(30, 70);
        _claim(pool, _oneGroup(uintPair(LAST_IDX - 1, LAST_IDX)));
        assertEq(loan.balanceOf(address(this)), 30);

        _claim(pool, _twoGroups(oneUint(LAST_IDX - 1), oneUint(LAST_IDX)));
        assertEq(loan.balanceOf(address(this)), 90);
    }

    function test_claimMultiple_rejectsIndicesThatWrapAround() public {
        IBasePool pool = _payoutPool(30, 70);
        uint256[][] memory groups = _oneGroup(uintPair(LAST_IDX, 0));
        vm.expectRevert(bytes("MultiClaim: Non-consecutive loan indices."));
        _claim(pool, groups);

        groups = _twoGroups(oneUint(LAST_IDX), oneUint(0));
        vm.expectRevert(bytes("MultiClaim: Non-consecutive loan indices."));
        _claim(pool, groups);
    }

    function test_claimMultiple_forwardsGroupsOfDifferentSizesUnchanged() public {
        IBasePool pool = _payoutPool(30, 70);
        uint256[][] memory groups = _twoGroups(uintPair(1, 2), oneUint(3));
        bool[] memory reinvested = new bool[](2);
        reinvested[1] = true;
        uint256 deadline = block.timestamp + 60;
        vm.expectCall(address(pool), abi.encodeCall(IBasePool.claim, (address(this), groups[0], false, deadline)));
        vm.expectCall(address(pool), abi.encodeCall(IBasePool.claim, (address(this), groups[1], true, deadline)));
        multiClaim.claimMultiple(pool, groups, reinvested, deadline);
    }

    function test_claimMultiple_forwardsOneUnitAndSkipsEmptyTransfers() public {
        IBasePool collPool = _payoutPool(0, 1);
        IBasePool loanPool = _payoutPool(1, 0);
        bytes memory emptyTransfer = abi.encodeCall(IERC20.transfer, (address(this), 0));
        vm.expectCall(address(loan), emptyTransfer, 0);
        vm.expectCall(address(token), emptyTransfer, 0);

        _claim(collPool, _oneGroup(oneUint(1)));
        assertEq(loan.balanceOf(address(this)), 0);
        assertEq(token.balanceOf(address(this)), 1);

        _claim(loanPool, _oneGroup(oneUint(1)));
        assertEq(loan.balanceOf(address(this)), 1);
        assertEq(token.balanceOf(address(this)), 1);
    }

    function test_claimMultiple_leavesTokensHeldBefore() public {
        IBasePool pool = _payoutPool(30, 70);
        loan.mintTo(address(multiClaim), 3);
        token.mintTo(address(multiClaim), 5);
        loan.mintTo(address(this), 4);
        token.mintTo(address(this), 7);

        _claim(pool, _oneGroup(oneUint(1)));
        assertEq(loan.balanceOf(address(this)), 34);
        assertEq(token.balanceOf(address(this)), 77);
        assertEq(loan.balanceOf(address(multiClaim)), 3);
        assertEq(token.balanceOf(address(multiClaim)), 5);
    }

    function test_claimMultiple_mustMoveExactlyTheAmount() public {
        IBasePool pool = _payoutPool(30, 70);
        uint256[][] memory groups = _oneGroup(oneUint(1));
        token.mintTo(address(this), 1);

        // The helper keeps its balance although the claimer is paid.
        _expectUnsupportedToken(address(multiClaim), address(multiClaim), 70);
        _claim(pool, groups);

        // The helper ends up with one unit more than before.
        _expectUnsupportedToken(address(multiClaim), address(multiClaim), 71);
        _claim(pool, groups);

        // The claimer ends up with one unit less than before.
        _expectUnsupportedToken(address(multiClaim), address(this), -71);
        _claim(pool, groups);

        token.skew(address(multiClaim), address(this), 0);
        _claim(pool, groups);
        assertEq(token.balanceOf(address(this)), 71);
    }
}
