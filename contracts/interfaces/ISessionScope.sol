// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

interface ISessionScope {
    struct SessionView {
        address keyAddress;
        address allowedTarget;
        bytes4 allowedSelector;
        uint256 weeklyAllowance;
        uint256 spentThisPeriod;
        uint256 periodStartTimestamp;
        uint256 expiresAt;
        bool isActive;
        bool isRevoked;
    }

    function authorizeKey(
        address keyAddress,
        address allowedTarget,
        bytes4 allowedSelector,
        uint256 weeklyAllowance,
        uint256 expiresAt,
        address[] calldata allowedPayees
    ) external;

    function revokeKey(address keyAddress) external;

    function rotateKey(address oldKey, address newKey) external;

    function validateAndDebit(
        address keyAddress,
        address target,
        bytes4 selector,
        address payee,
        uint256 amount
    ) external returns (bool);

    function getSession(address keyAddress) external view returns (SessionView memory);
    function isAllowedPayee(address keyAddress, address payee) external view returns (bool);
    function remainingAllowance(address keyAddress) external view returns (uint256);
}
