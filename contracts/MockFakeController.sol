// SPDX-License-Identifier: GPL-3.0

pragma solidity ^0.8.0;

import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "./interfaces/IController.sol";

// Accept pool setup and whitelist checks, then reject revenue deposits and rewards.
contract MockFakeController is IController {
    function supportsInterface(bytes4 interfaceId) override external view returns (bool) {
        return
            interfaceId == type(IERC165).interfaceId ||
            interfaceId == type(IController).interfaceId;
    }

    function poolWhitelisted(address) external pure returns (bool) {
        return true;
    }

    function depositRevenue(IERC20, uint256) override external payable {
        revert();
    }

    function requestTokenDistribution(address, uint128, uint32, uint96) override external returns (uint256) {
        revert();
    }

    function requestTokenDistributionExact(address, uint256) override external returns (uint256) {
        revert();
    }
}
