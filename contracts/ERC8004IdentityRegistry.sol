// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "@openzeppelin/contracts/token/ERC721/IERC721.sol";
import "@openzeppelin/contracts/token/ERC721/extensions/IERC721Metadata.sol";
import "@openzeppelin/contracts/token/ERC721/IERC721Receiver.sol";
import "@openzeppelin/contracts/utils/introspection/ERC165.sol";
import "./interfaces/IERC8004IdentityRegistry.sol";

/**
 * @title ERC8004IdentityRegistry
 * @notice ERC-8004 Trustless Agents Identity Registry implemented on top of ERC-721 (Paris-EVM compatible).
 *         Built for Day 13 of the Guardian Wallet 25-Day Build Plan (Aevum Builder Challenge #1).
 *
 * Security & Identity Model:
 * - Each registered AI Sentinel agent receives a unique ERC-721 NFT identity (`agentId`).
 * - Links a verifiable metadata URI (`agentURI`, e.g. IPFS/HTTPS agent card JSON) to an operational `agentWallet`.
 * - Accounts query `isRegisteredAgent(wallet)` before accepting an address into the Sentinel role.
 * - Agent owners can rotate `agentWallet`, update `agentURI`, or deactivate a compromised agent ID.
 */
contract ERC8004IdentityRegistry is ERC165, IERC721, IERC721Metadata, IERC8004IdentityRegistry {
    // --- Custom Errors ---
    error Unauthorized();
    error ZeroAddress();
    error EmptyURI();
    error WalletAlreadyRegistered(address wallet);
    error AgentNotFound(uint256 agentId);
    error AgentNotActive(uint256 agentId);
    error InvalidReceiver(address receiver);

    // --- ERC-721 State ---
    string private constant _NAME = "ERC-8004 Agent Identity";
    string private constant _SYMBOL = "AGENT8004";

    mapping(uint256 => address) private _owners;
    mapping(address => uint256) private _balances;
    mapping(uint256 => address) private _tokenApprovals;
    mapping(address => mapping(address => bool)) private _operatorApprovals;

    // --- ERC-8004 State ---
    uint256 private _nextAgentId = 1;
    mapping(uint256 => AgentIdentity) private _identities;
    mapping(address => uint256) private _walletToAgentId;
    mapping(uint256 => mapping(string => bytes)) private _metadata;

    event MetadataSet(uint256 indexed agentId, string indexed indexedKey, string metadataKey, bytes metadataValue);

    function supportsInterface(bytes4 interfaceId) public view override(ERC165, IERC165) returns (bool) {
        return
            interfaceId == type(IERC721).interfaceId ||
            interfaceId == type(IERC721Metadata).interfaceId ||
            super.supportsInterface(interfaceId);
    }

    function name() external pure override returns (string memory) {
        return _NAME;
    }

    function symbol() external pure override returns (string memory) {
        return _SYMBOL;
    }

    function balanceOf(address owner) external view override returns (uint256) {
        if (owner == address(0)) revert ZeroAddress();
        return _balances[owner];
    }

    function ownerOf(uint256 tokenId) public view override returns (address) {
        address owner = _owners[tokenId];
        if (owner == address(0)) revert AgentNotFound(tokenId);
        return owner;
    }

    /**
     * @notice Register a new autonomous agent identity and mint its ERC-8004 NFT.
     * @param agentURI URI pointing to the agent's ERC-8004 registration metadata JSON.
     * @param agentWallet Operational EOA/contract address used by the agent to sign/send txs.
     * @return agentId Newly minted agent identity ID.
     */
    function register(
        string calldata agentURI,
        address agentWallet
    ) external override returns (uint256 agentId) {
        if (bytes(agentURI).length == 0) {
            revert EmptyURI();
        }
        if (agentWallet == address(0)) {
            revert ZeroAddress();
        }
        if (_walletToAgentId[agentWallet] != 0) {
            revert WalletAlreadyRegistered(agentWallet);
        }

        agentId = _nextAgentId++;
        _owners[agentId] = msg.sender;
        _balances[msg.sender] += 1;
        emit Transfer(address(0), msg.sender, agentId);

        _identities[agentId] = AgentIdentity({
            agentId: agentId,
            owner: msg.sender,
            agentWallet: agentWallet,
            agentURI: agentURI,
            registeredAt: block.timestamp,
            active: true
        });
        _walletToAgentId[agentWallet] = agentId;

        emit Registered(agentId, agentURI, msg.sender, agentWallet);
    }

    /**
     * @notice Update the metadata URI for an agent identity. Only NFT owner may call.
     */
    function setAgentURI(uint256 agentId, string calldata newURI) external override {
        if (_owners[agentId] != msg.sender) {
            revert Unauthorized();
        }
        if (bytes(newURI).length == 0) {
            revert EmptyURI();
        }
        _identities[agentId].agentURI = newURI;
        emit URIUpdated(agentId, newURI, msg.sender);
    }

    /**
     * @notice Rotate the operational wallet bound to an agent ID. Only NFT owner may call.
     */
    function setAgentWallet(uint256 agentId, address newWallet) external override {
        if (_owners[agentId] != msg.sender) {
            revert Unauthorized();
        }
        if (newWallet == address(0)) {
            revert ZeroAddress();
        }
        AgentIdentity storage identity = _identities[agentId];
        if (!identity.active) {
            revert AgentNotActive(agentId);
        }
        if (_walletToAgentId[newWallet] != 0) {
            revert WalletAlreadyRegistered(newWallet);
        }

        address oldWallet = identity.agentWallet;
        delete _walletToAgentId[oldWallet];
        identity.agentWallet = newWallet;
        _walletToAgentId[newWallet] = agentId;

        emit AgentWalletUpdated(agentId, oldWallet, newWallet);
    }

    /**
     * @notice Deactivate an agent identity immediately revoking its verified status.
     */
    function deactivateAgent(uint256 agentId) external override {
        if (_owners[agentId] != msg.sender) {
            revert Unauthorized();
        }
        AgentIdentity storage identity = _identities[agentId];
        if (!identity.active) {
            revert AgentNotActive(agentId);
        }

        identity.active = false;
        delete _walletToAgentId[identity.agentWallet];
        emit AgentDeactivated(agentId, msg.sender);
    }

    /**
     * @notice Store arbitrary key-value metadata for an agent ID.
     */
    function setMetadata(uint256 agentId, string calldata key, bytes calldata value) external {
        if (_owners[agentId] != msg.sender) {
            revert Unauthorized();
        }
        _metadata[agentId][key] = value;
        emit MetadataSet(agentId, key, key, value);
    }

    function getMetadata(uint256 agentId, string calldata key) external view returns (bytes memory) {
        return _metadata[agentId][key];
    }

    /**
     * @notice Returns true if `agentWallet` is bound to an active ERC-8004 agent identity.
     */
    function isRegisteredAgent(address agentWallet) external view override returns (bool) {
        uint256 agentId = _walletToAgentId[agentWallet];
        if (agentId == 0) {
            return false;
        }
        return _identities[agentId].active;
    }

    function getAgentIdByWallet(address agentWallet) external view override returns (uint256) {
        return _walletToAgentId[agentWallet];
    }

    function getAgentIdentity(uint256 agentId) external view override returns (AgentIdentity memory) {
        if (_identities[agentId].agentId == 0) {
            revert AgentNotFound(agentId);
        }
        return _identities[agentId];
    }

    function tokenURI(uint256 agentId) public view override returns (string memory) {
        if (_identities[agentId].agentId == 0) {
            revert AgentNotFound(agentId);
        }
        return _identities[agentId].agentURI;
    }

    // --- Minimal ERC-721 Transfer & Approval Support ---
    function approve(address to, uint256 tokenId) external override {
        address owner = ownerOf(tokenId);
        if (msg.sender != owner && !_operatorApprovals[owner][msg.sender]) revert Unauthorized();
        _tokenApprovals[tokenId] = to;
        emit Approval(owner, to, tokenId);
    }

    function getApproved(uint256 tokenId) public view override returns (address) {
        if (_owners[tokenId] == address(0)) revert AgentNotFound(tokenId);
        return _tokenApprovals[tokenId];
    }

    function setApprovalForAll(address operator, bool approved) external override {
        if (operator == address(0)) revert ZeroAddress();
        _operatorApprovals[msg.sender][operator] = approved;
        emit ApprovalForAll(msg.sender, operator, approved);
    }

    function isApprovedForAll(address owner, address operator) public view override returns (bool) {
        return _operatorApprovals[owner][operator];
    }

    function transferFrom(address from, address to, uint256 tokenId) public override {
        address owner = ownerOf(tokenId);
        if (from != owner) revert Unauthorized();
        if (to == address(0)) revert ZeroAddress();
        if (
            msg.sender != owner &&
            msg.sender != getApproved(tokenId) &&
            !isApprovedForAll(owner, msg.sender)
        ) {
            revert Unauthorized();
        }
        delete _tokenApprovals[tokenId];
        _balances[from] -= 1;
        _balances[to] += 1;
        _owners[tokenId] = to;
        _identities[tokenId].owner = to;
        emit Transfer(from, to, tokenId);
    }

    function safeTransferFrom(address from, address to, uint256 tokenId) external override {
        safeTransferFrom(from, to, tokenId, "");
    }

    function safeTransferFrom(address from, address to, uint256 tokenId, bytes memory data) public override {
        transferFrom(from, to, tokenId);
        if (to.code.length > 0) {
            try IERC721Receiver(to).onERC721Received(msg.sender, from, tokenId, data) returns (bytes4 retval) {
                if (retval != IERC721Receiver.onERC721Received.selector) revert InvalidReceiver(to);
            } catch {
                revert InvalidReceiver(to);
            }
        }
    }
}
