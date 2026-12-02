# Day 12: Session Key Revocation & Key Lifecycle

> **Milestone:** Day 12 (Sat 28 Nov 2026) — Aevum Builder Challenge #1  
> **Topic:** Instant revocation, same-block ordering, key rotation, and weekly allowance reset.

---

## 1. "Learn First" — Lifecycle Mechanics

### Q1: What happens if a revoke and a spend arrive in the same block?
* Inside an EVM block, transactions execute **sequentially** in transaction index order (`txIndex = 0, 1, 2, ...`).
* Because `SessionScope.revokeKey()` mutates storage synchronously (`s.isActive = false; s.isRevoked = true;`):
  * If `revokeKey` is ordered **before** `executeViaSessionKey` in the same block (e.g. parent/guardian submits higher priority gas fee), `validateAndDebit` immediately reads `s.isRevoked == true` and **reverts the spend in the exact same block**.
  * If the spend arrived earlier in the block (`txIndex` lower), it can only spend at most the remaining `weeklyAllowance`, and `revokeKey` immediately terminates all future spends.

### Q2: How does the weekly allowance reset?
* Each session tracks `periodStartTimestamp` and `PERIOD_DURATION = 7 days` (`604,800` seconds).
* On every `validateAndDebit` call (and view call `remainingAllowance`), the contract checks:
  ```solidity
  if (block.timestamp >= s.periodStartTimestamp + PERIOD_DURATION) {
      uint256 periodsElapsed = (block.timestamp - s.periodStartTimestamp) / PERIOD_DURATION;
      s.periodStartTimestamp += periodsElapsed * PERIOD_DURATION;
      s.spentThisPeriod = 0;
  }
  ```
* This preserves consistent 7-day cadence without drift and handles multi-week idle gaps cleanly without requiring external keeper transactions.

---

## 2. Key Lifecycle Features
1. **Instant Revocation:** Callable by `owner` OR any active `guardian` (`revokeKey`), immediately halting the key.
2. **Key Rotation:** `rotateKey(oldKey, newKey)` atomically revokes `oldKey` and transfers `weeklyAllowance`, `spentThisPeriod`, `allowedPayees`, and `expiresAt` to `newKey`.
3. **Verification:** [`scripts/deploy-session-keys.cjs`](file:///home/Saurabh/quill-it/scripts/deploy-session-keys.cjs) executes an on-chain revoke followed by a mined failed spend transaction, storing both hashes in `deployments.json` and `EVIDENCE.md`.
