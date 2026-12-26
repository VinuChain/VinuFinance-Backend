// SPDX-License-Identifier: GPL-3.0
pragma solidity ^0.8.0;

import "forge-std/Test.sol";
import {BasePool} from "../../contracts/BasePool.sol";
import {Controller} from "../../contracts/Controller.sol";
import {IBasePool} from "../../contracts/interfaces/IBasePool.sol";
import {IController} from "../../contracts/interfaces/IController.sol";
import {tokenPair, uintPair} from "./mocks/Pairs.sol";
import {TestToken} from "./mocks/TestTokens.sol";
import "@openzeppelin/contracts/token/ERC20/IERC20.sol";

contract ConstructorGuardsTest is Test {
    uint256 constant LOAN_TENOR = 86_400;
    uint256 constant MAX_LOAN_PER_COLL = 1;
    uint256 constant R1 = 2e17;
    uint256 constant R2 = 2e16;
    uint256 constant BND1 = 5_000;
    uint256 constant BND2 = 10_000;
    uint256 constant MIN_LOAN = 200;
    uint256 constant CREATOR_FEE = 8;
    uint96 constant REWARD_COEFFICIENT = 1e15;

    struct PoolArgs {
        IERC20[] tokens;
        uint256 collDecimals;
        uint256 tenor;
        uint256 maxLoanPerColl;
        uint256[] rs;
        uint256[] bnds;
        uint256 minLoan;
        uint256 creatorFee;
        uint256 minLiquidity;
        IController controller;
        uint96 rewardCoefficient;
    }

    struct ControllerArgs {
        // pause, unpause, whitelist, dewhitelist
        uint256[4] thresholds;
        uint256 snapshotEvery;
        uint256 lockPeriod;
    }

    TestToken loan;
    TestToken collateral;
    TestToken vote;
    Controller controller;

    function setUp() public {
        vm.warp(1_000_000);
        loan = new TestToken("Loan", "LOAN");
        collateral = new TestToken("Collateral", "COLL");
        vote = new TestToken("Vote", "VOTE");
        controller = _newController(_controllerArgs());
    }

    function _poolArgs() internal view returns (PoolArgs memory args) {
        args.tokens = tokenPair(loan, collateral);
        args.collDecimals = 18;
        args.tenor = LOAN_TENOR;
        args.maxLoanPerColl = MAX_LOAN_PER_COLL;
        args.rs = uintPair(R1, R2);
        args.bnds = uintPair(BND1, BND2);
        args.minLoan = MIN_LOAN;
        args.creatorFee = CREATOR_FEE;
        args.minLiquidity = 5_000;
        args.controller = controller;
        args.rewardCoefficient = REWARD_COEFFICIENT;
    }

    function _newPool(PoolArgs memory args) internal {
        new BasePool(
            args.tokens,
            args.collDecimals,
            args.tenor,
            args.maxLoanPerColl,
            args.rs,
            args.bnds,
            args.minLoan,
            args.creatorFee,
            args.minLiquidity,
            args.controller,
            args.rewardCoefficient
        );
    }

    function _expectPoolRevert(PoolArgs memory args, string memory reason) internal {
        vm.expectRevert(bytes(reason));
        _newPool(args);
    }

    function _controllerArgs() internal pure returns (ControllerArgs memory args) {
        for (uint256 i = 0; i < 4; i++) {
            args.thresholds[i] = 5000;
        }
        args.snapshotEvery = 100;
    }

    function _newController(ControllerArgs memory args) internal returns (Controller) {
        return new Controller(
            vote,
            args.thresholds[0],
            args.thresholds[1],
            args.thresholds[2],
            args.thresholds[3],
            args.snapshotEvery,
            args.lockPeriod,
            address(this)
        );
    }

    function _expectControllerRevert(ControllerArgs memory args, string memory reason) internal {
        vm.expectRevert(bytes(reason));
        _newController(args);
    }

    function test_poolConstructorRejectsWrongArrayLengths() public {
        PoolArgs memory args = _poolArgs();
        args.tokens = new IERC20[](3);
        args.tokens[0] = loan;
        args.tokens[1] = collateral;
        _expectPoolRevert(args, "Tokens length must be 2.");

        args = _poolArgs();
        args.rs = new uint256[](3);
        args.rs[0] = R1;
        args.rs[1] = R2;
        _expectPoolRevert(args, "Rs length must be 2.");

        args = _poolArgs();
        args.bnds = new uint256[](3);
        args.bnds[0] = BND1;
        args.bnds[1] = BND2;
        _expectPoolRevert(args, "Liquidity bounds length must be 2.");
    }

    function test_poolConstructorRejectsBadTokensAndZeroController() public {
        PoolArgs memory args = _poolArgs();
        args.tokens = tokenPair(loan, loan);
        _expectPoolRevert(args, "Loan and collateral must not be the same.");

        args = _poolArgs();
        args.tokens[1] = IERC20(address(0xBEEF));
        _expectPoolRevert(args, "Collateral token must be a contract.");

        args = _poolArgs();
        args.controller = IController(address(0));
        _expectPoolRevert(args, "Invalid Controller.");

        args = _poolArgs();
        vm.mockCall(address(loan), abi.encodeWithSignature("decimals()"), abi.encode(uint256(31)));
        _expectPoolRevert(args, "Invalid loan decimals.");
    }

    function test_poolConstructorRejectsOutOfRangeNumbers() public {
        PoolArgs memory args = _poolArgs();
        args.tenor = LOAN_TENOR - 1;
        _expectPoolRevert(args, "Loan tenor must be at least MIN_TENOR.");

        args = _poolArgs();
        args.maxLoanPerColl = 0;
        _expectPoolRevert(args, "Max loan must not be 0.");

        args = _poolArgs();
        args.maxLoanPerColl = type(uint256).max / (2 * uint256(type(uint128).max)) + 1;
        _expectPoolRevert(args, "Max loan ratio too large.");

        args = _poolArgs();
        args.minLiquidity = 999;
        _expectPoolRevert(args, "Min liquidity must be at least 1000.");

        args = _poolArgs();
        args.minLiquidity = type(uint128).max;
        _expectPoolRevert(args, "Min liquidity too large.");

        args = _poolArgs();
        args.creatorFee = 3e16 + 1;
        _expectPoolRevert(args, "Creator fee too high.");
    }

    function test_poolConstructorEmitsNewSubPool() public {
        PoolArgs memory args = _poolArgs();
        vm.expectEmit();
        emit IBasePool.NewSubPool(
            loan,
            collateral,
            LOAN_TENOR,
            MAX_LOAN_PER_COLL,
            R1,
            R2,
            BND1,
            BND2,
            MIN_LOAN,
            CREATOR_FEE,
            address(controller),
            REWARD_COEFFICIENT
        );
        _newPool(args);
    }

    function test_controllerConstructorRejectsThresholdsOutsideRange() public {
        string[4] memory names =
            ["_pauseThreshold", "_unpauseThreshold", "_whitelistThreshold", "_dewhitelistThreshold"];
        for (uint256 i = 0; i < names.length; i++) {
            string memory reason = string.concat(names[i], " must be in (0, THRESHOLD_BASE].");
            ControllerArgs memory args = _controllerArgs();
            args.thresholds[i] = 0;
            _expectControllerRevert(args, reason);
            args.thresholds[i] = 10_001;
            _expectControllerRevert(args, reason);
        }
    }

    function test_controllerConstructorRejectsBadPeriods() public {
        uint256 tooLong = type(uint256).max - type(uint32).max + 1;

        ControllerArgs memory args = _controllerArgs();
        args.snapshotEvery = 0;
        _expectControllerRevert(args, "_snapshotEvery must be greater than 0.");
        args.snapshotEvery = tooLong;
        _expectControllerRevert(args, "Snapshot period too large.");

        args = _controllerArgs();
        args.lockPeriod = tooLong;
        _expectControllerRevert(args, "Lock period too large.");
    }

    function test_vetoEpochStartsAtOne() public {
        assertEq(controller.vetoEpoch(), 1);
        controller.transferVetoPower(address(0xB0B), false);
        assertEq(controller.vetoEpoch(), 2);
    }
}
