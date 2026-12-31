// SPDX-License-Identifier: GPL-3.0

pragma solidity ^0.8.0;

import "@openzeppelin/contracts/token/ERC20/IERC20.sol";

interface IBasePool {
    event NewSubPool(
        IERC20 loanCcyToken,
        IERC20 collCcyToken,
        uint256 loanTenor,
        uint256 maxLoanPerColl,
        uint256 r1,
        uint256 r2,
        uint256 liquidityBnd1,
        uint256 liquidityBnd2,
        uint256 minLoan,
        uint256 creatorFee,
        address poolController,
        uint96 rewardCoefficient
    );

    event AddLiquidity(
        address indexed lp,
        uint256 amount,
        uint256 newLpShares,
        uint256 totalLiquidity,
        uint256 totalLpShares,
        uint256 earliestRemove,
        uint256 indexed loanIdx,
        uint256 indexed referralCode
    );

    event RemoveLiquidity(
        address indexed lp,
        uint256 amount,
        uint256 removedLpShares,
        uint256 totalLiquidity,
        uint256 totalLpShares,
        uint256 indexed loanIdx
    );

    event Borrow(
        address indexed borrower,
        uint256 loanIdx,
        uint256 collateral,
        uint256 loanAmount,
        uint256 repaymentAmount,
        uint256 totalLpShares,
        uint256 indexed expiry,
        uint256 indexed referralCode
    );

    event Claim(
        address indexed lp,
        uint256[] loanIdxs,
        uint256 repayments,
        uint256 collateral
    );

    event Repay(
        address indexed borrower,
        uint256 loanIdx,
        uint256 repaymentAmountAfterFees
    );

    event Reinvest(
        address indexed lp,
        uint256 repayments,
        uint256 newLpShares,
        uint256 earliestRemove,
        uint256 indexed loanIdx
    );

    event RewardDebtUpdated(
        address indexed account,
        uint256 requested,
        uint256 credited,
        uint256 pendingDebt
    );

    event ApprovalUpdate(
        address ownerOrBeneficiary,
        address sender,
        uint256 _packedApprovals
    );

    enum ApprovalTypes {
        REPAY,
        ADD_LIQUIDITY,
        REMOVE_LIQUIDITY,
        CLAIM,
        FORCE_REWARD_UPDATE
    }

    struct LpInfo {
        // First loan index in the remaining claim range.
        uint32 fromLoanIdx;
        // timestamp from which on LP is allowed to remove liquidity
        uint32 earliestRemove;
        // Index into sharesOverTime for fromLoanIdx.
        uint32 currSharePtr;
        // The last entry holds the LP's current shares.
        uint256[] sharesOverTime;
        // Entry i is the exclusive upper loan index for sharesOverTime[i].
        // The current share count has no upper bound in this array.
        uint256[] loanIdxsWhereSharesChanged;
    }

    struct LoanInfo {
        // Exact loan token repayment required to reclaim collateral.
        uint128 repayment;
        // reclaimable collateral amount
        uint128 collateral;
        // original loan amount
        uint128 loanAmount;
        // number of shares for which repayment, respectively collateral, needs to be split
        uint128 totalLpShares;
        // timestamp until repayment is possible and after which borrower forfeits collateral
        uint32 expiry;
        // flag whether loan was repaid or not
        bool repaid;
    }

    struct ClaimInfo {
        // Total repayments of all claimed loans
        uint256 repayments;
        // Total collateral of all claimed loans
        uint256 collateral;
        // Total original loan amount of all claimed loans
        uint256 loanAmount;
    }

    struct RewardRequest {
        // Account that performed the request
        address account;
        // Liquidity at the time of the request
        uint128 liquidity;
        // Time since last reward
        uint32 timeSinceLastReward;
    }

    /**
     * @notice Deposits the caller's loan tokens for an LP.
     * @dev A delegate needs ADD_LIQUIDITY approval.
     * @param _onBehalfOf Recipient of the LP shares
     * @param _sendAmount Amount of the loan token to transfer from the caller
     * @param _deadline Last timestamp at which the deposit is accepted
     * @param _referralCode Code recorded in the AddLiquidity event
     */
    function addLiquidity(
        address _onBehalfOf,
        uint128 _sendAmount,
        uint256 _deadline,
        uint256 _referralCode
    ) payable external;

    /**
     * @notice Burns LP shares and pays the caller a proportion of the liquidity above the reserve.
     * @dev A delegate needs REMOVE_LIQUIDITY approval.
     * @param _onBehalfOf Owner of the LP shares
     * @param numSharesRemove Amount of LP shares to remove
     */
    function removeLiquidity(
        address _onBehalfOf,
        uint128 numSharesRemove
    ) external;

    /**
     * @notice The caller provides collateral, receives the loan and becomes the borrower.
     * @param _onBehalf Must equal the caller and becomes owner of the loan
     * @param _sendAmount Amount of collateral to send
     * @param _minLoan Minimum loan currency amount acceptable to borrower
     * @param _maxRepay Maximum allowable loan currency amount borrower is willing to repay
     * @param _deadline Timestamp after which transaction will be void
     * @param _referralCode Code recorded in the Borrow event
     */
    function borrow(
        address _onBehalf,
        uint128 _sendAmount,
        uint128 _minLoan,
        uint128 _maxRepay,
        uint256 _deadline,
        uint256 _referralCode
    ) payable external;

    /**
     * @notice Repays a loan and releases the collateral.
     * @dev The caller and pool balances must change by the exact repayment amount.
     * A delegate needs REPAY approval and must return the collateral to the borrower.
     * @param _loanIdx Index of the loan to be repaid
     * @param _recipient Address that will receive the collateral transfer
     */
    function repay(
        uint256 _loanIdx,
        address _recipient
    ) payable external;

    /**
     * @notice Claims an LP's share of repayments and collateral for consecutive loans.
     * @dev The caller receives the collateral and any repayments that are not reinvested.
     * A delegate needs CLAIM approval and, for reinvestment, ADD_LIQUIDITY approval.
     * @param _onBehalfOf LP whose position is settled
     * @param _loanIdxs Consecutive loan indices starting at the next claimable index
     * @param _isReinvested Whether to reinvest eligible repayments for the LP
     * @param _deadline Last valid timestamp for a reinvestment request. Ignored otherwise.
     */
    function claim(
        address _onBehalfOf,
        uint256[] calldata _loanIdxs,
        bool _isReinvested,
        uint256 _deadline
    ) external;

    /**
     * @notice Retries a bounded controller deposit for revenue held by the pool.
     */
    function flushPendingRevenue(IERC20 _token, uint256 _maxAmount)
        external
        returns (uint256 flushedAmount);

    /**
     * @notice Retries a bounded controller reward credit for an LP.
     */
    function retryPendingReward(address _account, uint256 _maxAmount)
        external
        returns (uint256 credited);

    /**
     * @notice Replaces the actions an address may perform on the caller's behalf.
     * @param _approvee Address receiving the permissions
     * @param _packedApprovals Bit 0 selects REPAY, bit 1 ADD_LIQUIDITY, bit 2 REMOVE_LIQUIDITY,
     * bit 3 CLAIM and bit 4 FORCE_REWARD_UPDATE. Higher bits are ignored.
     */
    function setApprovals(address _approvee, uint256 _packedApprovals) external;

    /**
     * @notice Returns the LP's claim cursor, withdrawal time and share history.
     * @dev A zero fromLoanIdx means the account has never held shares in this pool.
     * @param _lpAddr Address for which LP info is being retrieved
     * @return fromLoanIdx Lower bound loan idx (incl.) from which LP is entitled to claim
     * @return earliestRemove Earliest timestamp from which LP is allowed to remove liquidity
     * @return currSharePtr Current pointer for the shares over time array
     * @return sharesOverTime Array with elements representing number of LP shares for their past and current positions
     * @return loanIdxsWhereSharesChanged Array with elements representing upper loan idx bounds (excl.), where LP can claim
     */
    function getLpInfo(
        address _lpAddr
    )
        external
        view
        returns (
            uint32 fromLoanIdx,
            uint32 earliestRemove,
            uint32 currSharePtr,
            uint256[] memory sharesOverTime,
            uint256[] memory loanIdxsWhereSharesChanged
        );

    /**
     * @notice Returns the current LP shares without copying share history
     * @param _lpAddr Address for which current shares are retrieved
     * @return currentShares The LP's current share balance
     */
    function getCurrentLpShares(address _lpAddr) external view returns (uint256 currentShares);

    /**
     * @notice Returns the liquidity bounds and rates used to price loans.
     * @return _liquidityBnd1 Amount of liquidity the pool needs to end the reciprocal (hyperbola)
     * range and start "target" range
     * @return _liquidityBnd2 Amount of liquidity the pool needs to end the "target" range and start flat rate
     * @return _r1 Rate that is used at start of target range
     * @return _r2 Minimum rate at end of target range. This is minimum allowable rate
     */
    function getRateParams()
        external
        view
        returns (
            uint256 _liquidityBnd1,
            uint256 _liquidityBnd2,
            uint256 _r1,
            uint256 _r2
        );

    /**
     * @notice Returns the pool parameters and current balances.
     * @return _loanCcyToken Loan currency
     * @return _collCcyToken Collateral currency
     * @return _maxLoanPerColl Maximum loan amount per pledged collateral unit
     * @return _minLoan Minimum loan size
     * @return _loanTenor Loan tenor
     * @return _totalLiquidity Total pool liquidity including the minimum reserve
     * @return _totalLpShares Total LP shares
     * @return _rewardCoefficient Coefficient for LP rewards
     * @return _loanIdx Loan index for the next incoming loan
     */
    function getPoolInfo()
        external
        view
        returns (
            IERC20 _loanCcyToken,
            IERC20 _collCcyToken,
            uint256 _maxLoanPerColl,
            uint256 _minLoan,
            uint256 _loanTenor,
            uint256 _totalLiquidity,
            uint256 _totalLpShares,
            uint96 _rewardCoefficient,
            uint256 _loanIdx
        );

    /**
     * @notice Quotes a loan against the given collateral.
     * @param _inAmountAfterFees Collateral amount before the protocol fee is deducted
     * @return loanAmount Amount of the loan token to transfer to the borrower
     * @return repaymentAmount Amount of loan currency borrower must repay to reclaim collateral
     * @return pledgeAmount Amount of collateral currency borrower retrieves upon repayment
     * @return _creatorFee Amount of collateral currency deposited as protocol revenue
     * @return _totalLiquidity Total pool liquidity before the loan, including the minimum reserve
     */
    function loanTerms(
        uint128 _inAmountAfterFees
    )
        external
        view
        returns (
            uint128 loanAmount,
            uint128 repaymentAmount,
            uint128 pledgeAmount,
            uint256 _creatorFee,
            uint256 _totalLiquidity
        );

    /**
     * @notice Getter which returns the borrower for a given loan idx
     * @param loanIdx The loan idx
     * @return The borrower address
     */
    function loanIdxToBorrower(uint256 loanIdx) external view returns (address);

    /**
     * @notice Checks a delegate's permission for one action.
     * @param _ownerOrBeneficiary Account granting the permission
     * @param _sender Delegate to check
     * @param _approvalType Action to check in ApprovalTypes
     * @return _approved Whether the delegate has this permission
     */
    function isApproved(
        address _ownerOrBeneficiary,
        address _sender,
        ApprovalTypes _approvalType
    ) external view returns (bool _approved);

    function minLiquidity() external view returns (uint256 _minLiquidity);
    function collTokenDecimals() external view returns (uint256 _collTokenDecimals);
}
