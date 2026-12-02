// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "./interfaces/ISessionScope.sol";
import "./interfaces/IGuardianRegistry.sol";

/**
 * @title SessionScope
 * @notice On-chain scoped session keys for kid allowances and limited-privilege keys.
 *         Built for Days 11 & 12 of the Guardian Wallet 25-Day Build Plan (Aevum Builder Challenge #1).
 *
 * Security Model:
 * - Target & Function scoping: Key can only invoke one specific contract (tUSD8) and selector (transfer).
 * - Payee whitelist: Key can only send funds to explicitly approved payees.
 * - Weekly allowance cap: Enforces maximum tUSD8 per 7-day period with automatic period reset.
 * - Hard expiry: Key stops working immediately after expiresAt.
 * - Instant revocation & rotation (Day 12): Owner OR any guardian can instantly revoke; owner can rotate keys.
 */
contract SessionScope is ISessionScope {
    struct SessionData {
        address keyAddress;
        address allowedTarget;
        bytes4 allowedSelector;
        uint256 weeklyAllowance;
        uint256 spentThisPeriod;
        uint256 periodStartTimestamp;
        uint256 expiresAt;
        bool isActive;
        bool isRevoked;
        address[] payeesList;
        mapping(address => bool) allowedPayees;
    }

    // --- Custom Errors ---
    error Unauthorized();
    error ZeroAddress();
    error ZeroAmount();
    error InvalidExpiry();
    error SessionKeyNotActive();
    error SessionKeyRevoked();
    error SessionKeyExpired(uint256 currentTime, uint256 expiresAt);
    error TargetNotAllowedForSession(address target, address allowedTarget);
    error FunctionNotAllowedForSession(bytes4 selector, bytes4 allowedSelector);
    error PayeeNotAllowedForSession(address payee);
    error ExceedsSessionCap(uint256 requested, uint256 remaining);
    error KeyAlreadyExists();

    // --- Constants & State ---
    uint256 public constant PERIOD_DURATION = 7 days; // 604,800 seconds

    address public owner;
    address public authorizedAccount; // GuardianAccount allowed to call validateAndDebit
    IGuardianRegistry public guardianRegistry;

    mapping(address => SessionData) private _sessions;

    // --- Events ---
    event SessionKeyAuthorized(
        address indexed keyAddress,
        address indexed allowedTarget,
        bytes4 allowedSelector,
        uint256 weeklyAllowance,
        uint256 expiresAt
    );
    event SessionKeyRevokedEvent(address indexed keyAddress, address indexed revoker);
    event SessionKeyRotated(address indexed oldKey, address indexed newKey, uint256 remainingAllowance);
    event SessionAllowanceReset(address indexed keyAddress, uint256 newPeriodStart);
    event SessionSpendRecorded(address indexed keyAddress, address indexed payee, uint256 amount, uint256 spentThisPeriod);

    modifier onlyOwner() {
        if (msg.sender != owner) {
            revert Unauthorized();
        }
        _;
    }

    modifier onlyAccountOrOwner() {
        if (msg.sender != owner && msg.sender != authorizedAccount) {
            revert Unauthorized();
        }
        _;
    }

    constructor(address _owner, address _authorizedAccount, address _guardianRegistry) {
        if (_owner == address(0)) {
            revert ZeroAddress();
        }
        owner = _owner;
        authorizedAccount = _authorizedAccount;
        if (_guardianRegistry != address(0)) {
            guardianRegistry = IGuardianRegistry(_guardianRegistry);
        }
    }

    /**
     * @notice Authorize a new scoped session key for a kid's allowance.
     */
    function authorizeKey(
        address keyAddress,
        address allowedTarget,
        bytes4 allowedSelector,
        uint256 weeklyAllowance,
        uint256 expiresAt,
        address[] calldata allowedPayees
    ) external override onlyOwner {
        if (keyAddress == address(0) || allowedTarget == address(0)) {
            revert ZeroAddress();
        }
        if (weeklyAllowance == 0) {
            revert ZeroAmount();
        }
        if (expiresAt <= block.timestamp) {
            revert InvalidExpiry();
        }

        SessionData storage s = _sessions[keyAddress];
        // Clear any old payees if re-authorizing a key address
        for (uint256 i = 0; i < s.payeesList.length; i++) {
            delete s.allowedPayees[s.payeesList[i]];
        }
        delete s.payeesList;

        s.keyAddress = keyAddress;
        s.allowedTarget = allowedTarget;
        s.allowedSelector = allowedSelector;
        s.weeklyAllowance = weeklyAllowance;
        s.spentThisPeriod = 0;
        s.periodStartTimestamp = block.timestamp;
        s.expiresAt = expiresAt;
        s.isActive = true;
        s.isRevoked = false;

        for (uint256 i = 0; i < allowedPayees.length; i++) {
            address payee = allowedPayees[i];
            if (payee == address(0)) {
                revert ZeroAddress();
            }
            if (!s.allowedPayees[payee]) {
                s.allowedPayees[payee] = true;
                s.payeesList.push(payee);
            }
        }

        emit SessionKeyAuthorized(keyAddress, allowedTarget, allowedSelector, weeklyAllowance, expiresAt);
    }

    /**
     * @notice Instantly revoke a session key (Day 12).
     *         Callable by the owner OR any active guardian.
     */
    function revokeKey(address keyAddress) external override {
        bool isAuthorized = (msg.sender == owner || msg.sender == authorizedAccount);
        if (!isAuthorized && address(guardianRegistry) != address(0)) {
            isAuthorized = guardianRegistry.isGuardian(msg.sender);
        }
        if (!isAuthorized) {
            revert Unauthorized();
        }

        SessionData storage s = _sessions[keyAddress];
        if (!s.isActive && !s.isRevoked) {
            revert SessionKeyNotActive();
        }

        s.isActive = false;
        s.isRevoked = true;

        emit SessionKeyRevokedEvent(keyAddress, msg.sender);
    }

    /**
     * @notice Rotate an active session key to a new key address, preserving its remaining period allowance and payees.
     */
    function rotateKey(address oldKey, address newKey) external override onlyOwner {
        if (newKey == address(0)) {
            revert ZeroAddress();
        }
        SessionData storage oldS = _sessions[oldKey];
        if (oldS.isRevoked) {
            revert SessionKeyRevoked();
        }
        if (!oldS.isActive) {
            revert SessionKeyNotActive();
        }
        if (block.timestamp > oldS.expiresAt) {
            revert SessionKeyExpired(block.timestamp, oldS.expiresAt);
        }

        SessionData storage newS = _sessions[newKey];
        if (newS.isActive) {
            revert KeyAlreadyExists();
        }

        // Advance period if needed before migrating allowance
        uint256 currentSpent = oldS.spentThisPeriod;
        uint256 currentPeriodStart = oldS.periodStartTimestamp;
        if (block.timestamp >= currentPeriodStart + PERIOD_DURATION) {
            uint256 periodsElapsed = (block.timestamp - currentPeriodStart) / PERIOD_DURATION;
            currentPeriodStart += periodsElapsed * PERIOD_DURATION;
            currentSpent = 0;
        }

        // Clear any stale payees on newKey slot
        for (uint256 i = 0; i < newS.payeesList.length; i++) {
            delete newS.allowedPayees[newS.payeesList[i]];
        }
        delete newS.payeesList;

        newS.keyAddress = newKey;
        newS.allowedTarget = oldS.allowedTarget;
        newS.allowedSelector = oldS.allowedSelector;
        newS.weeklyAllowance = oldS.weeklyAllowance;
        newS.spentThisPeriod = currentSpent;
        newS.periodStartTimestamp = currentPeriodStart;
        newS.expiresAt = oldS.expiresAt;
        newS.isActive = true;
        newS.isRevoked = false;

        for (uint256 i = 0; i < oldS.payeesList.length; i++) {
            address p = oldS.payeesList[i];
            newS.allowedPayees[p] = true;
            newS.payeesList.push(p);
        }

        // Revoke old key immediately
        oldS.isActive = false;
        oldS.isRevoked = true;

        uint256 rem = (newS.weeklyAllowance > currentSpent) ? (newS.weeklyAllowance - currentSpent) : 0;
        emit SessionKeyRevokedEvent(oldKey, msg.sender);
        emit SessionKeyAuthorized(newKey, newS.allowedTarget, newS.allowedSelector, newS.weeklyAllowance, newS.expiresAt);
        emit SessionKeyRotated(oldKey, newKey, rem);
    }

    /**
     * @notice Validates a session key call against target, function selector, payee whitelist,
     *         expiry, revocation, and weekly allowance, then debits spentThisPeriod.
     */
    function validateAndDebit(
        address keyAddress,
        address target,
        bytes4 selector,
        address payee,
        uint256 amount
    ) external override onlyAccountOrOwner returns (bool) {
        SessionData storage s = _sessions[keyAddress];

        // 1. Revocation & Active Checks
        if (s.isRevoked) {
            revert SessionKeyRevoked();
        }
        if (!s.isActive) {
            revert SessionKeyNotActive();
        }

        // 2. Expiry Check
        if (block.timestamp > s.expiresAt) {
            revert SessionKeyExpired(block.timestamp, s.expiresAt);
        }

        // 3. Target Contract Check
        if (target != s.allowedTarget) {
            revert TargetNotAllowedForSession(target, s.allowedTarget);
        }

        // 4. Function Selector Check
        if (selector != s.allowedSelector) {
            revert FunctionNotAllowedForSession(selector, s.allowedSelector);
        }

        // 5. Payee Whitelist Check
        if (!s.allowedPayees[payee]) {
            revert PayeeNotAllowedForSession(payee);
        }

        // 6. Zero Amount Check
        if (amount == 0) {
            revert ZeroAmount();
        }

        // 7. Weekly Allowance Period Reset Check (Day 12)
        if (block.timestamp >= s.periodStartTimestamp + PERIOD_DURATION) {
            uint256 periodsElapsed = (block.timestamp - s.periodStartTimestamp) / PERIOD_DURATION;
            s.periodStartTimestamp += periodsElapsed * PERIOD_DURATION;
            s.spentThisPeriod = 0;
            emit SessionAllowanceReset(keyAddress, s.periodStartTimestamp);
        }

        // 8. Cap Enforcement
        if (s.spentThisPeriod + amount > s.weeklyAllowance) {
            uint256 rem = (s.weeklyAllowance > s.spentThisPeriod)
                ? (s.weeklyAllowance - s.spentThisPeriod)
                : 0;
            revert ExceedsSessionCap(amount, rem);
        }

        s.spentThisPeriod += amount;
        emit SessionSpendRecorded(keyAddress, payee, amount, s.spentThisPeriod);
        return true;
    }

    /**
     * @notice View helper returning session details.
     */
    function getSession(address keyAddress) external view override returns (SessionView memory) {
        SessionData storage s = _sessions[keyAddress];
        return SessionView({
            keyAddress: s.keyAddress,
            allowedTarget: s.allowedTarget,
            allowedSelector: s.allowedSelector,
            weeklyAllowance: s.weeklyAllowance,
            spentThisPeriod: s.spentThisPeriod,
            periodStartTimestamp: s.periodStartTimestamp,
            expiresAt: s.expiresAt,
            isActive: s.isActive,
            isRevoked: s.isRevoked
        });
    }

    /**
     * @notice Check whether a payee is allowed for a given session key.
     */
    function isAllowedPayee(address keyAddress, address payee) external view override returns (bool) {
        return _sessions[keyAddress].allowedPayees[payee];
    }

    /**
     * @notice View remaining allowance for the current 7-day period (accounting for period resets).
     */
    function remainingAllowance(address keyAddress) external view override returns (uint256) {
        SessionData storage s = _sessions[keyAddress];
        if (!s.isActive || s.isRevoked || block.timestamp > s.expiresAt) {
            return 0;
        }
        if (block.timestamp >= s.periodStartTimestamp + PERIOD_DURATION) {
            return s.weeklyAllowance;
        }
        return (s.weeklyAllowance > s.spentThisPeriod) ? (s.weeklyAllowance - s.spentThisPeriod) : 0;
    }

    /**
     * @notice Update authorized account contract.
     */
    function setAuthorizedAccount(address newAccount) external onlyOwner {
        authorizedAccount = newAccount;
    }

    /**
     * @notice Update guardian registry link.
     */
    function setGuardianRegistry(address newRegistry) external onlyOwner {
        guardianRegistry = IGuardianRegistry(newRegistry);
    }
}
