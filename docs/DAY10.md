# Day 10: Guardian Approve, Cancel & Panic Freeze

> **Milestone:** Day 10 (Thu 26 Nov 2026) — Aevum Builder Challenge #1  
> **Topic:** Threshold approval, asymmetric emergency controls, and panic freeze.

---

## 1. "Learn First" — Asymmetric Security Design

### Q: Why should stopping a transfer be easier than allowing one?
* **Asymmetry is the core security primitive of Guardian Wallet:**
  * **Allowing** a high-risk or unknown-payee transfer requires **consensus + time** ($m$-of-$n$ guardian approvals *and* waiting for the `executeAfter` timelock to elapse).
  * **Stopping** a transfer requires **only 1 actor with zero delay**: either the owner OR any single guardian can immediately cancel a queued transfer (`cancel(transferId)`) or panic-freeze the entire smart account (`freeze()`).
* This guarantees that in an emergency (stolen owner key, active social-engineering scam, or anomalous Sentinel alert), a single alert family member can halt asset flight instantly, whereas an attacker who compromises a single key cannot push funds through.

---

## 2. Scripted Verification Scenarios (`scripts/deploy-queue-scenarios.cjs`)

1. **Scenario 1 — Scam Attempt Blocked:**
   * Owner attempts to send 400 tUSD8 to an unknown/scam address.
   * `GuardianAccount.initiateSpend()` automatically routes the transfer into `PendingQueue` (`TransferQueued`).
   * A single guardian invokes `PendingQueue.cancel(transferId)` immediately marking it `CANCELLED`.
   * Any subsequent execution attempt strictly reverts with `TransferIsCancelled()`.

2. **Scenario 2 — Legitimate Large Payment Approved:**
   * Owner sends 200 tUSD8 (exceeding the 100 tUSD8 per-tx cap) to a trusted payee.
   * `initiateSpend()` routes it to `PendingQueue` with reason `"ExceedsLimit"`.
   * Threshold guardians (2-of-2) approve via `PendingQueue.approve(transferId)`.
   * Once `defaultTimelock` elapses, `PendingQueue.execute(transferId)` releases the funds via `GuardianAccount.executeFromQueue()`.

3. **Scenario 3 — Account Panic Freeze:**
   * A guardian calls `GuardianAccount.freeze()`.
   * `status` flips to `FROZEN`.
   * All outgoing transfers (`execute`, `executeTokenTransfer`, `executeGuardedTransfer`, `initiateSpend`, and `PendingQueue.execute`) revert immediately with `AccountIsFrozen()`.
