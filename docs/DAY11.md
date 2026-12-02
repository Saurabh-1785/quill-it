# Day 11: Scoped Session Keys for a Kid's Allowance

> **Milestone:** Day 11 (Fri 27 Nov 2026) — Aevum Builder Challenge #1  
> **Topic:** On-chain scoped session keys, least-privilege capabilities, and bounded blast radius.

---

## 1. "Learn First" — Scoping & Blast Radius

### Q1: What does "scope" mean?
A session key's scope is the exact set of boundaries enforced on-chain before a call is permitted:
1. **Target (`allowedTarget`):** Which contract address the key may call (e.g., strictly the `tUSD8` token contract).
2. **Function (`allowedSelector`):** Which 4-byte function signature is permitted (e.g., strictly `IERC20.transfer(address,uint256)` — blocking `approve`, `transferFrom`, or administrative methods).
3. **Amount (`weeklyAllowance`):** Maximum cumulative tokens spendable per 7-day period.
4. **Payees (`allowedPayees`):** Explicit allowlist of destination addresses (e.g., school cafeteria, bookstore).
5. **Expiry (`expiresAt`):** Hard timestamp after which the key becomes permanently invalid.

### Q2: Why can a leaked key do only limited damage?
* Even if a child's device is lost or compromised, the attacker cannot:
  * Drain the account's full balance (bounded by `weeklyAllowance`).
  * Send tokens to their own wallet (blocked by `allowedPayees`).
  * Grant unlimited ERC-20 `approve()` allowances (blocked by `allowedSelector`).
  * Call other DeFi contracts or account admin functions (blocked by `allowedTarget` and `onlyOwner`).
  * Use the key indefinitely (blocked by `expiresAt` and instant revocation).

---

## 2. Verification & Evidence
* Implemented [`SessionScope.sol`](file:///home/Saurabh/quill-it/contracts/SessionScope.sol) and wired `GuardianAccount.executeViaSessionKey()`.
* Verified in [`test/SessionScope.test.cjs`](file:///home/Saurabh/quill-it/test/SessionScope.test.cjs):
  * ✅ 1 in-scope payment succeeds and emits `SessionExecutionSuccess`.
  * ✅ 4 out-of-scope attempts fail:
    1. Wrong payee -> `PayeeNotAllowedForSession`
    2. Over cap -> `ExceedsSessionCap`
    3. Expired -> `SessionKeyExpired`
    4. Wrong function (`approve` / `totalSupply`) -> `FunctionNotAllowedForSession`
  * ✅ Wrong target -> `TargetNotAllowedForSession`
