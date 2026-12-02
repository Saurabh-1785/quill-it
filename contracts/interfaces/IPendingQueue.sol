// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

interface IPendingQueue {
    enum TransferState {
        NONE,
        PENDING,
        APPROVED,
        CANCELLED,
        EXECUTED,
        EXPIRED
    }

    struct QueuedTransfer {
        bytes32 id;
        address account;
        address token;
        address recipient;
        uint256 amount;
        uint256 createdAt;
        uint256 executeAfter;
        uint256 expiresAt;
        TransferState state;
        uint256 approvalCount;
        bool sentinelHold;
        string reason;
    }

    function queueTransfer(
        address account,
        address token,
        address recipient,
        uint256 amount,
        string calldata reason
    ) external returns (bytes32 transferId);

    function execute(bytes32 transferId) external returns (bool);
    function approve(bytes32 transferId) external returns (TransferState);
    function cancel(bytes32 transferId) external returns (bool);
    function holdBySentinel(bytes32 transferId, string calldata reason) external;
    function releaseSentinelHold(bytes32 transferId) external;
    function getTransfer(bytes32 transferId) external view returns (QueuedTransfer memory);
    function hasApproved(bytes32 transferId, address guardian) external view returns (bool);
}
