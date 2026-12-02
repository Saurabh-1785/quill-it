// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

interface IERC8004IdentityRegistry {
    struct AgentIdentity {
        uint256 agentId;
        address owner;
        address agentWallet;
        string agentURI;
        uint256 registeredAt;
        bool active;
    }

    event Registered(uint256 indexed agentId, string agentURI, address indexed owner, address indexed agentWallet);
    event URIUpdated(uint256 indexed agentId, string newURI, address indexed updatedBy);
    event AgentWalletUpdated(uint256 indexed agentId, address indexed oldWallet, address indexed newWallet);
    event AgentDeactivated(uint256 indexed agentId, address indexed caller);

    function register(string calldata agentURI, address agentWallet) external returns (uint256 agentId);
    function setAgentURI(uint256 agentId, string calldata newURI) external;
    function setAgentWallet(uint256 agentId, address newWallet) external;
    function deactivateAgent(uint256 agentId) external;
    function isRegisteredAgent(address agentWallet) external view returns (bool);
    function getAgentIdByWallet(address agentWallet) external view returns (uint256);
    function getAgentIdentity(uint256 agentId) external view returns (AgentIdentity memory);
}
