# Day 9: Pending Queue & Time-Delay (Timelock Pattern)

> **Milestone:** Day 9 (Wed 25 Nov 2026) — Aevum Builder Challenge #1  
> **Topic:** Timelock pattern, state machine, and replay protection.

---

## 1. "Learn First" — Timelock & Replay Security

### Q1: How does a timelock work?
* A **timelock** enforces a mandatory minimum time delay between when a critical transaction is proposed/queued and when it can actually be executed on-chain.
* When queued, the contract assigns `executeAfter = block.timestamp + defaultTimelock` (e.g. 1 hour).
* Any attempt to execute the transaction before `block.timestamp >= executeAfter` strictly reverts with custom error `TimelockNotElapsed(currentTime, executeAfter)`.
* This temporal security window ensures that if an owner key was stolen or a user was tricked, guardians and AI Sentinel have an immutable window to inspect, challenge, cancel, or freeze the wallet before funds can ever leave.

### Q2: How do you stop the same pending transfer being executed twice?
1. **Unique Deterministic ID:** `keccak256(abi.encodePacked(account, nonce, token, recipient, amount, block.timestamp))`.
2. **Explicit State Transitions:** The transfer begins in `PENDING`, transitions to `APPROVED`, and upon execution transitions to `EXECUTED`.
3. **Checks-Effects-Interactions (CEI):**
   * Pre-check: `if (transfer.state == TransferState.EXECUTED) revert AlreadyExecuted();`
   * Immediate state update: `transfer.state = TransferState.EXECUTED;` is committed before calling external transfer methods.
   * Any subsequent call immediately reverts with `AlreadyExecuted()`.

---

## 2. Technical Architecture: `PendingQueue.sol`

### 2.1 State & Transitions
```solidity
enum TransferState { NONE, PENDING, APPROVED, CANCELLED, EXECUTED, EXPIRED }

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
```

---

## 3. Verification & Evidence
* **`GuardianAccount.initiateSpend()`** automatically routes any Unknown payee or limit-exceeding transfer into `PendingQueue` (emitting `TransferRoutedToQueue` and `TransferQueued`), while trusted within-limit transfers execute immediately (`ImmediateTransfer`).
* **Unit tests in `test/PendingQueue.test.cjs` prove:**
  * ✅ Execution before delay reverts with `TimelockNotElapsed`.
  * ✅ Double-execution strictly reverts with `AlreadyExecuted`.
  * ✅ Transfer expiry after expiration window reverts with `TransferExpired`.
  * ✅ Unauthorized stranger calls to `queueTransfer` revert with `Unauthorized`.
  * ✅ `initiateSpend` routes Unknown payees and Over-cap transfers to `PendingQueue` and executes Trusted within-cap transfers immediately.
