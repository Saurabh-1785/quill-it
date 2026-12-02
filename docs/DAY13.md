# Day 13: ERC-8004 Identity for the Sentinel Agent

> **Milestone:** Day 13 (Sun 29 Nov 2026) — Aevum Builder Challenge #1  
> **Topic:** Verifiable autonomous agent identity (ERC-8004), on-chain authorization gating, and least privilege.

---

## 1. "Learn First" — Verifiable Agent Identity

### Q: What problem does verifiable agent identity solve?
* In traditional systems, an off-chain monitoring bot or AI agent is simply an anonymous EOA (`address`) with no cryptographic provenance, metadata, or revocable identity record.
* **ERC-8004 (Trustless Agents)** solves this by giving each autonomous agent a verifiable on-chain **NFT identity (`agentId`)** linking:
  1. An owner/operator address (`ownerOf(agentId)`).
  2. A canonical metadata URI (`agentURI`) describing its capabilities, model/rule-engine version, and attestation endpoints.
  3. An operational `agentWallet` bound to that identity.
* By verifying `identityRegistry.isRegisteredAgent(agent)` inside `GuardianAccount.setSentinelAgent()` and `GuardianAccount.isAuthorizedSentinel()`:
  * Unregistered or spoofed addresses are **rejected on-chain** with `AgentIdentityNotVerified(agent)`.
  * If an agent key is compromised, the operator deactivates its ERC-8004 NFT (`deactivateAgent(agentId)`), **instantly revoking** its Sentinel authority across all linked accounts.

### Known Constraints (Per Day 1 Inventory & Build Plan Rule)
* Per `INVENTORY.md`, no canonical pre-deployed ERC-8004 registry address was published in the local workspace/starter config for Aevum Testnet (`Unknown / Community Standard`).
* Therefore, we implemented a clean ERC-721-compliant [`ERC8004IdentityRegistry.sol`](file:///home/Saurabh/quill-it/contracts/ERC8004IdentityRegistry.sol) implementing [`IERC8004IdentityRegistry.sol`](file:///home/Saurabh/quill-it/contracts/interfaces/IERC8004IdentityRegistry.sol), while allowing `ERC8004_REGISTRY_ADDRESS` in `.env` to point to an official testnet deployment if published.

---

## 2. Verification & Evidence
* Tested in [`test/ERC8004Identity.test.cjs`](file:///home/Saurabh/quill-it/test/ERC8004Identity.test.cjs):
  * ✅ Sentinel agent registers on-chain and receives ERC-8004 NFT ID #1 (`Registered` event).
  * ✅ `GuardianAccount.setSentinelAgent()` accepts the registered Sentinel wallet.
  * ✅ `GuardianAccount.setSentinelAgent()` refuses an unregistered address with `AgentIdentityNotVerified`.
  * ✅ Deactivating the ERC-8004 identity immediately revokes `isAuthorizedSentinel()`.
  * ✅ Verified Sentinel can place holds (`PendingQueue.holdBySentinel`) but CANNOT approve (`Unauthorized`) or spend (`Unauthorized`).
