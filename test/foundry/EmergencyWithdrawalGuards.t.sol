// SPDX-License-Identifier: GPL-3.0
pragma solidity ^0.8.0;

import "forge-std/Test.sol";
import {EmergencyWithdrawal} from "../../contracts/EmergencyWithdrawal.sol";
import {IBasePool} from "../../contracts/interfaces/IBasePool.sol";
import {PoolInfoStub} from "./mocks/PoolInfoStub.sol";
import {RecipientFeeSafetyToken} from "./mocks/TestTokens.sol";
import "@openzeppelin/contracts/token/ERC20/IERC20.sol";

/// @notice Pays out one unit per share without the transfer checks of a real pool.
contract ExitPoolStub is PoolInfoStub {
    uint256 private immutable lpShares;
    bool private immutable pullsInstead;

    constructor(IERC20 token, uint256 lpShares_, bool pullsInstead_) PoolInfoStub(token, token) {
        lpShares = lpShares_;
        pullsInstead = pullsInstead_;
    }

    function getCurrentLpShares(address) external view returns (uint256) {
        return lpShares;
    }

    function removeLiquidity(address, uint128 shares) external {
        if (pullsInstead) loanCcy.transferFrom(msg.sender, address(this), shares);
        else loanCcy.transfer(msg.sender, shares);
    }
}

/// @dev This contract is the escrow.
contract EmergencyWithdrawalGuardsTest is Test {
    address constant USER = address(0xA11CE);

    EmergencyWithdrawal emergency;
    RecipientFeeSafetyToken token;

    function setUp() public {
        emergency = new EmergencyWithdrawal();
        token = new RecipientFeeSafetyToken("Recipient fee", "RFEE");
    }

    function _approvedPool(uint256 shares, bool pullsInstead) internal returns (IBasePool pool) {
        pool = IBasePool(address(new ExitPoolStub(token, shares, pullsInstead)));
        token.mintTo(address(pool), 100);
        vm.prank(USER);
        emergency.approve(address(pool), address(this));
    }

    function test_approvalChangesAreLogged() public {
        address pool = address(0xBEEF);
        vm.startPrank(USER);
        vm.expectEmit(address(emergency));
        emit EmergencyWithdrawal.Approved(USER, pool, address(this));
        emergency.approve(pool, address(this));

        vm.expectEmit(address(emergency));
        emit EmergencyWithdrawal.Unapproved(USER, pool, address(this));
        emergency.unapprove(pool, address(this));
    }

    function test_collectEmergencyUsesUpTheApprovalAndLogsBoth() public {
        IBasePool pool = _approvedPool(100, false);
        vm.expectEmit(address(emergency));
        emit EmergencyWithdrawal.Unapproved(USER, address(pool), address(this));
        vm.expectEmit(address(emergency));
        emit EmergencyWithdrawal.Withdrawal(USER, address(pool), address(this), token, 100);
        emergency.collectEmergency(pool, USER);
        assertEq(token.balanceOf(USER), 100);

        vm.expectRevert(bytes("Not approved"));
        emergency.collectEmergency(pool, USER);
    }

    function test_collectEmergencyRejectsSharesAboveUint128() public {
        IBasePool pool = _approvedPool(1 << 128, false);
        vm.expectRevert(bytes("Shares too large"));
        emergency.collectEmergency(pool, USER);
    }

    function test_collectEmergencyRejectsBalanceDropDuringRemoval() public {
        IBasePool pool = _approvedPool(1, true);
        token.mintAndApprove(address(emergency), 1, address(pool));
        vm.expectRevert(bytes("Unsupported token behavior."));
        emergency.collectEmergency(pool, USER);
    }

    function test_collectEmergencyRejectsShortDeliveryToUser() public {
        IBasePool pool = _approvedPool(100, false);
        token.setFeeEnabled(true);
        vm.expectRevert(bytes("Unsupported token behavior."));
        emergency.collectEmergency(pool, USER);
    }
}
