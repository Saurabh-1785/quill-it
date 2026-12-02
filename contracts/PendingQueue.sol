// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import "./interfaces/IPendingQueue.sol";
import "./interfaces/IGuardianRegistry.sol";

interface IGuardianAccountCallback {
    function owner() external view returns (address);
    function isFrozen() external view returns (bool);
    function isAuthorizedSentinel(address caller) external view returns (bool);
    function executeFromQueue(address token, address recipient, uint256 amount) external returns (bool);
}

/**
 * @title PendingQueue
 * @notice Timelocked queue for transfers requiring guardian oversight or timelock delays.
 *         Built for Days 9 & 10 of the Guardian Wallet 25-Day Build Plan (Aevum Builder Challenge #1).
 *
 * Security Architecture:
 * - Timelock enforcement: Any transfer to an Unknown payee or over spending caps is held until executeAfter.
 * - Replay protection: Explicit state machine (PENDING -> APPROVED -> EXECUTED); reverts with AlreadyExecuted on repeats.
 * - Threshold voting: Guardians cast votes toward m-of-n threshold; double-voting is rejected.
 * - Asymmetric emergency control: Owner or any single guardian can cancel; account freeze blocks execution.
 * - Sentinel hold: Sentinel can place temporary holds; prevents execution until cleared or overridden.
 */
contract PendingQueue is IPendingQueue, ReentrancyGuard {
    // --- Custom Errors ---
    error Unauthorized();
    error TransferNotFound();
    error InvalidTransferState(TransferState current);
    error TimelockNotElapsed(uint256 currentTime, uint256 executeAfter);
    error AlreadyExecuted();
    error TransferExpired();
    error TransferIsCancelled();
    error HeldBySentinel(string reason);
    error AlreadyApprovedByGuardian();
    error ZeroAddress();
    error ZeroAmount();
    error InsufficientApprovals(uint256 currentApprovals, uint256 requiredThreshold);
    error AccountIsFrozen();
    error QueueExecutionFailed();

    // --- State Variables ---
    address public owner;
    IGuardianRegistry public guardianRegistry;
    uint256 public defaultTimelock;   // e.g. 1 hour (3600 seconds)
    uint256 public expirationWindow;  // e.g. 3 days (259,200 seconds)
    uint256 public queueNonce;

    mapping(bytes32 => QueuedTransfer) public transfers;
    mapping(bytes32 => mapping(address => bool)) public override hasApproved;

    // --- Events ---
    event TransferQueued(
        bytes32 indexed id,
        address indexed account,
        address indexed recipient,
        address token,
        uint256 amount,
        uint256 executeAfter,
        uint256 expiresAt,
        string reason
    );
    event TransferApproved(bytes32 indexed id, address indexed guardian, uint256 approvalCount);
    event TransferCancelled(bytes32 indexed id, address indexed caller);
    event TransferExecuted(bytes32 indexed id, address indexed recipient, uint256 amount);
    event TransferHeld(bytes32 indexed id, string reason);
    event TransferHoldReleased(bytes32 indexed id, address indexed caller);
    event TransferExpiredEvent(bytes32 indexed id);

    modifier onlyOwner() {
        if (msg.sender != owner) {
            revert Unauthorized();
        }
        _;
    }

    constructor(
        address _owner,
        address _guardianRegistry,
        uint256 _defaultTimelock,
        uint256 _expirationWindow
    ) {
        if (_owner == address(0)) {
            revert ZeroAddress();
        }
        owner = _owner;
        if (_guardianRegistry != address(0)) {
            guardianRegistry = IGuardianRegistry(_guardianRegistry);
        }
        defaultTimelock = _defaultTimelock;
        expirationWindow = _expirationWindow;
    }

    /**
     * @notice Enqueues a high-risk or novel transfer into the timelocked pending queue.
     * @param account Smart account from which funds will be transferred.
     * @param token ERC-20 token address.
     * @param recipient Recipient address.
     * @param amount Transfer amount.
     * @param reason Description of why transfer was queued.
     * @return transferId Unique bytes32 identifier.
     */
    function queueTransfer(
        address account,
        address token,
        address recipient,
        uint256 amount,
        string calldata reason
    ) external override nonReentrant returns (bytes32 transferId) {
        if (account == address(0) || recipient == address(0) || token == address(0)) {
            revert ZeroAddress();
        }
        if (amount == 0) {
            revert ZeroAmount();
        }
        if (
            msg.sender != account &&
            msg.sender != owner &&
            (account.code.length == 0 || msg.sender != IGuardianAccountCallback(account).owner())
        ) {
            revert Unauthorized();
        }

        uint256 currentNonce = queueNonce++;
        transferId = keccak256(
            abi.encodePacked(account, currentNonce, token, recipient, amount, block.timestamp)
        );

        uint256 executeAfter = block.timestamp + defaultTimelock;
        uint256 expiresAt = executeAfter + expirationWindow;

        transfers[transferId] = QueuedTransfer({
            id: transferId,
            account: account,
            token: token,
            recipient: recipient,
            amount: amount,
            createdAt: block.timestamp,
            executeAfter: executeAfter,
            expiresAt: expiresAt,
            state: TransferState.PENDING,
            approvalCount: 0,
            sentinelHold: false,
            reason: reason
        });

        emit TransferQueued(
            transferId,
            account,
            recipient,
            token,
            amount,
            executeAfter,
            expiresAt,
            reason
        );
    }

    /**
     * @notice Approves a pending transfer toward guardian threshold (Day 10).
     * @param transferId ID of the queued transfer.
     */
    function approve(bytes32 transferId) external override nonReentrant returns (TransferState) {
        QueuedTransfer storage t = transfers[transferId];
        if (t.state == TransferState.NONE) {
            revert TransferNotFound();
        }
        if (t.state != TransferState.PENDING) {
            revert InvalidTransferState(t.state);
        }

        // Verify caller is an active guardian
        if (address(guardianRegistry) == address(0) || !guardianRegistry.isGuardian(msg.sender)) {
            revert Unauthorized();
        }

        // Prevent double-voting
        if (hasApproved[transferId][msg.sender]) {
            revert AlreadyApprovedByGuardian();
        }

        hasApproved[transferId][msg.sender] = true;
        t.approvalCount++;

        emit TransferApproved(transferId, msg.sender, t.approvalCount);

        // Transition to APPROVED if threshold is met
        uint256 threshold = guardianRegistry.threshold();
        if (threshold == 0) threshold = 1;
        if (t.approvalCount >= threshold) {
            t.state = TransferState.APPROVED;
        }

        return t.state;
    }

    /**
     * @notice Cancels a queued transfer (Day 10).
     *         Callable by the smart account owner OR any active guardian.
     * @param transferId ID of the transfer.
     */
    function cancel(bytes32 transferId) external override nonReentrant returns (bool) {
        QueuedTransfer storage t = transfers[transferId];
        if (t.state == TransferState.NONE) {
            revert TransferNotFound();
        }
        if (t.state == TransferState.EXECUTED) {
            revert AlreadyExecuted();
        }
        if (t.state == TransferState.CANCELLED) {
            revert TransferIsCancelled();
        }

        // Authorization: Account owner or active guardian
        bool isAccountOwner = (msg.sender == IGuardianAccountCallback(t.account).owner());
        bool isGuardian = (address(guardianRegistry) != address(0) && guardianRegistry.isGuardian(msg.sender));
        if (!isAccountOwner && !isGuardian && msg.sender != owner) {
            revert Unauthorized();
        }

        t.state = TransferState.CANCELLED;
        emit TransferCancelled(transferId, msg.sender);
        return true;
    }

    /**
     * @notice Places a Sentinel hold on a pending transfer.
     *         Only callable by an active ERC-8004 verified Sentinel agent assigned to the account.
     * @param transferId ID of transfer.
     * @param reason Scam pattern or anomaly description.
     */
    function holdBySentinel(bytes32 transferId, string calldata reason) external override {
        QueuedTransfer storage t = transfers[transferId];
        if (t.state != TransferState.PENDING && t.state != TransferState.APPROVED) {
            revert InvalidTransferState(t.state);
        }

        if (t.account.code.length == 0 || !IGuardianAccountCallback(t.account).isAuthorizedSentinel(msg.sender)) {
            revert Unauthorized();
        }

        t.sentinelHold = true;
        t.reason = reason;
        emit TransferHeld(transferId, reason);
    }

    /**
     * @notice Releases a Sentinel hold. Callable by owner or guardians.
     */
    function releaseSentinelHold(bytes32 transferId) external override {
        QueuedTransfer storage t = transfers[transferId];
        if (t.state == TransferState.NONE) {
            revert TransferNotFound();
        }

        bool isGuardian = (address(guardianRegistry) != address(0) && guardianRegistry.isGuardian(msg.sender));
        bool isAccountOwner = (msg.sender == IGuardianAccountCallback(t.account).owner());
        if (!isGuardian && !isAccountOwner && msg.sender != owner) {
            revert Unauthorized();
        }

        t.sentinelHold = false;
        emit TransferHoldReleased(transferId, msg.sender);
    }

    /**
     * @notice Executes an approved transfer after the timelock has elapsed.
     *         Public entrypoint (relayer, keeper, owner, or recipient).
     * @param transferId ID of the transfer to execute.
     */
    function execute(bytes32 transferId) external override nonReentrant returns (bool) {
        QueuedTransfer storage t = transfers[transferId];

        // 1. Replay & Existence Checks
        if (t.state == TransferState.NONE) {
            revert TransferNotFound();
        }
        if (t.state == TransferState.EXECUTED) {
            revert AlreadyExecuted();
        }
        if (t.state == TransferState.CANCELLED) {
            revert TransferIsCancelled();
        }

        // 2. Expiration Check
        if (block.timestamp > t.expiresAt) {
            t.state = TransferState.EXPIRED;
            emit TransferExpiredEvent(transferId);
            revert TransferExpired();
        }

        // 3. Timelock Check (Day 9 core requirement)
        if (block.timestamp < t.executeAfter) {
            revert TimelockNotElapsed(block.timestamp, t.executeAfter);
        }

        // 4. Sentinel Hold Check
        if (t.sentinelHold) {
            revert HeldBySentinel(t.reason);
        }

        // 5. Account Freeze Check
        if (IGuardianAccountCallback(t.account).isFrozen()) {
            revert AccountIsFrozen();
        }

        // 6. Approval Threshold Check (if guardians configured)
        if (address(guardianRegistry) != address(0) && guardianRegistry.guardianCount() > 0) {
            uint256 threshold = guardianRegistry.threshold();
            if (t.approvalCount < threshold && t.state != TransferState.APPROVED) {
                revert InsufficientApprovals(t.approvalCount, threshold);
            }
        }

        // 7. State Update (Checks-Effects-Interactions: state lock before call)
        t.state = TransferState.EXECUTED;

        // 8. Execute payout via callback from smart account
        bool success = IGuardianAccountCallback(t.account).executeFromQueue(
            t.token,
            t.recipient,
            t.amount
        );
        if (!success) {
            revert QueueExecutionFailed();
        }

        emit TransferExecuted(transferId, t.recipient, t.amount);
        return success;
    }

    /**
     * @notice Returns transfer record details.
     */
    function getTransfer(bytes32 transferId) external view override returns (QueuedTransfer memory) {
        return transfers[transferId];
    }

    /**
     * @notice Update default timelock delay.
     */
    function setDefaultTimelock(uint256 newTimelock) external onlyOwner {
        defaultTimelock = newTimelock;
    }
}
