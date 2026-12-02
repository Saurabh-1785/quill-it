const { expect } = require("chai");
const hre = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");

describe("SessionScope (Day 11 & 12: Scoped Session Keys & Key Lifecycle)", function () {
  let sessionScope;
  let account;
  let guardianRegistry;
  let mockToken;
  let otherToken;
  let owner;
  let guardian;
  let kidKey;
  let rotatedKidKey;
  let cafeteria;
  let bookstore;
  let arcade;
  let stranger;

  const DECIMALS = 18n;
  const ONE_TOKEN = 10n ** DECIMALS;
  const WEEKLY_CAP = 50n * ONE_TOKEN; // 50 tUSD8 / week
  const ONE_WEEK = 7 * 24 * 3600;
  const FOUR_WEEKS = 4 * ONE_WEEK;

  let transferSelector;
  let approveSelector;

  beforeEach(async function () {
    [owner, guardian, kidKey, rotatedKidKey, cafeteria, bookstore, arcade, stranger] =
      await hre.ethers.getSigners();

    // 1. Deploy Mock tUSD8 & an alternate token
    const MockTUSD8 = await hre.ethers.getContractFactory("MockTUSD8");
    mockToken = await MockTUSD8.deploy("Test USD 8", "tUSD8", 18);
    await mockToken.waitForDeployment();

    otherToken = await MockTUSD8.deploy("Other Token", "OTH", 18);
    await otherToken.waitForDeployment();

    transferSelector = mockToken.interface.getFunction("transfer").selector;
    approveSelector = mockToken.interface.getFunction("approve").selector;

    // 2. Deploy GuardianRegistry
    const GuardianRegistry = await hre.ethers.getContractFactory("GuardianRegistry");
    guardianRegistry = await GuardianRegistry.deploy(owner.address, 3 * 24 * 3600);
    await guardianRegistry.waitForDeployment();
    await guardianRegistry.addGuardian(guardian.address);

    // 3. Deploy GuardianAccount
    const GuardianAccount = await hre.ethers.getContractFactory("GuardianAccount");
    account = await GuardianAccount.deploy(owner.address, await guardianRegistry.getAddress());
    await account.waitForDeployment();

    // 4. Deploy SessionScope & link to GuardianAccount
    const SessionScope = await hre.ethers.getContractFactory("SessionScope");
    sessionScope = await SessionScope.deploy(
      owner.address,
      await account.getAddress(),
      await guardianRegistry.getAddress()
    );
    await sessionScope.waitForDeployment();
    await account.connect(owner).setSessionScope(await sessionScope.getAddress());

    // Fund GuardianAccount with tUSD8 and otherToken
    await mockToken.mint(await account.getAddress(), 1000n * ONE_TOKEN);
    await otherToken.mint(await account.getAddress(), 1000n * ONE_TOKEN);

    // Authorize kidKey with 50 tUSD8 weekly cap, 4-week expiry, allowed payees [cafeteria, bookstore]
    const now = await time.latest();
    await sessionScope.connect(owner).authorizeKey(
      kidKey.address,
      await mockToken.getAddress(),
      transferSelector,
      WEEKLY_CAP,
      now + FOUR_WEEKS,
      [cafeteria.address, bookstore.address]
    );
  });

  describe("Day 11: Scoped Session Keys Enforcement", function () {
    it("RUBRIC CHECK: One in-scope payment SUCCEEDS and debits weekly allowance", async function () {
      const amount = 20n * ONE_TOKEN;
      const calldata = mockToken.interface.encodeFunctionData("transfer", [
        cafeteria.address,
        amount,
      ]);

      await expect(
        account.connect(kidKey).executeViaSessionKey(await mockToken.getAddress(), calldata)
      )
        .to.emit(mockToken, "Transfer")
        .withArgs(await account.getAddress(), cafeteria.address, amount)
        .and.to.emit(account, "SessionExecutionSuccess")
        .withArgs(kidKey.address, 0n, await mockToken.getAddress(), cafeteria.address, amount);

      expect(await mockToken.balanceOf(cafeteria.address)).to.equal(amount);
      expect(await sessionScope.remainingAllowance(kidKey.address)).to.equal(WEEKLY_CAP - amount);
    });

    it("RUBRIC CHECK (1/4): Out-of-scope WRONG PAYEE fails with PayeeNotAllowedForSession", async function () {
      const calldata = mockToken.interface.encodeFunctionData("transfer", [
        arcade.address,
        10n * ONE_TOKEN,
      ]);

      await expect(
        account.connect(kidKey).executeViaSessionKey(await mockToken.getAddress(), calldata)
      )
        .to.be.revertedWithCustomError(sessionScope, "PayeeNotAllowedForSession")
        .withArgs(arcade.address);
    });

    it("RUBRIC CHECK (2/4): Out-of-scope OVER CAP fails with ExceedsSessionCap", async function () {
      // Spend 30 tUSD8 first (remaining = 20 tUSD8)
      const firstCalldata = mockToken.interface.encodeFunctionData("transfer", [
        cafeteria.address,
        30n * ONE_TOKEN,
      ]);
      await account.connect(kidKey).executeViaSessionKey(await mockToken.getAddress(), firstCalldata);

      // Attempt 25 tUSD8 -> exceeds remaining 20 tUSD8
      const secondCalldata = mockToken.interface.encodeFunctionData("transfer", [
        bookstore.address,
        25n * ONE_TOKEN,
      ]);

      await expect(
        account.connect(kidKey).executeViaSessionKey(await mockToken.getAddress(), secondCalldata)
      )
        .to.be.revertedWithCustomError(sessionScope, "ExceedsSessionCap")
        .withArgs(25n * ONE_TOKEN, 20n * ONE_TOKEN);
    });

    it("RUBRIC CHECK (3/4): Out-of-scope EXPIRED key fails with SessionKeyExpired", async function () {
      await time.increase(FOUR_WEEKS + 10);

      const calldata = mockToken.interface.encodeFunctionData("transfer", [
        cafeteria.address,
        5n * ONE_TOKEN,
      ]);

      await expect(
        account.connect(kidKey).executeViaSessionKey(await mockToken.getAddress(), calldata)
      ).to.be.revertedWithCustomError(sessionScope, "SessionKeyExpired");
    });

    it("RUBRIC CHECK (4/4): Out-of-scope WRONG FUNCTION fails with FunctionNotAllowedForSession", async function () {
      // Attempt approve() instead of transfer()
      const approveCalldata = mockToken.interface.encodeFunctionData("approve", [
        cafeteria.address,
        10n * ONE_TOKEN,
      ]);

      await expect(
        account.connect(kidKey).executeViaSessionKey(await mockToken.getAddress(), approveCalldata)
      )
        .to.be.revertedWithCustomError(sessionScope, "FunctionNotAllowedForSession")
        .withArgs(approveSelector, transferSelector);

      // Attempt zero-arg or short calldata function like totalSupply()
      const totalSupplyCalldata = mockToken.interface.encodeFunctionData("totalSupply");
      const totalSupplySelector = mockToken.interface.getFunction("totalSupply").selector;
      await expect(
        account.connect(kidKey).executeViaSessionKey(await mockToken.getAddress(), totalSupplyCalldata)
      )
        .to.be.revertedWithCustomError(sessionScope, "FunctionNotAllowedForSession")
        .withArgs(totalSupplySelector, transferSelector);
    });

    it("Should reject wrong target contract with TargetNotAllowedForSession", async function () {
      const calldata = otherToken.interface.encodeFunctionData("transfer", [
        cafeteria.address,
        5n * ONE_TOKEN,
      ]);

      await expect(
        account.connect(kidKey).executeViaSessionKey(await otherToken.getAddress(), calldata)
      )
        .to.be.revertedWithCustomError(sessionScope, "TargetNotAllowedForSession")
        .withArgs(await otherToken.getAddress(), await mockToken.getAddress());
    });

    it("Should reject unauthorized strangers from authorizing session keys", async function () {
      const now = await time.latest();
      await expect(
        sessionScope.connect(stranger).authorizeKey(
          stranger.address,
          await mockToken.getAddress(),
          transferSelector,
          100n * ONE_TOKEN,
          now + ONE_WEEK,
          [stranger.address]
        )
      ).to.be.revertedWithCustomError(sessionScope, "Unauthorized");
    });
  });

  describe("Day 12: Instant Revocation, Key Rotation & Allowance Reset", function () {
    it("RUBRIC CHECK: Instant revoke by owner blocks subsequent spend in same or next block", async function () {
      const calldata = mockToken.interface.encodeFunctionData("transfer", [
        cafeteria.address,
        10n * ONE_TOKEN,
      ]);

      // First spend works
      await account.connect(kidKey).executeViaSessionKey(await mockToken.getAddress(), calldata);

      // Owner revokes immediately
      await expect(sessionScope.connect(owner).revokeKey(kidKey.address))
        .to.emit(sessionScope, "SessionKeyRevokedEvent")
        .withArgs(kidKey.address, owner.address);

      // Subsequent spend fails immediately with SessionKeyRevoked
      await expect(
        account.connect(kidKey).executeViaSessionKey(await mockToken.getAddress(), calldata)
      ).to.be.revertedWithCustomError(sessionScope, "SessionKeyRevoked");

      expect(await sessionScope.remainingAllowance(kidKey.address)).to.equal(0n);
    });

    it("Should allow any registered GUARDIAN to instantly revoke a session key (asymmetric safety)", async function () {
      await expect(sessionScope.connect(guardian).revokeKey(kidKey.address))
        .to.emit(sessionScope, "SessionKeyRevokedEvent")
        .withArgs(kidKey.address, guardian.address);

      const calldata = mockToken.interface.encodeFunctionData("transfer", [
        cafeteria.address,
        5n * ONE_TOKEN,
      ]);
      await expect(
        account.connect(kidKey).executeViaSessionKey(await mockToken.getAddress(), calldata)
      ).to.be.revertedWithCustomError(sessionScope, "SessionKeyRevoked");
    });

    it("Should reject revocation attempts from unauthorized strangers", async function () {
      await expect(
        sessionScope.connect(stranger).revokeKey(kidKey.address)
      ).to.be.revertedWithCustomError(sessionScope, "Unauthorized");
    });

    it("Should rotate session key to a new address, revoking old key and preserving remaining allowance", async function () {
      // Spend 20 tUSD8 with old key -> 30 remaining
      const spend20 = mockToken.interface.encodeFunctionData("transfer", [
        cafeteria.address,
        20n * ONE_TOKEN,
      ]);
      await account.connect(kidKey).executeViaSessionKey(await mockToken.getAddress(), spend20);

      // Rotate kidKey -> rotatedKidKey
      await expect(sessionScope.connect(owner).rotateKey(kidKey.address, rotatedKidKey.address))
        .to.emit(sessionScope, "SessionKeyRotated")
        .withArgs(kidKey.address, rotatedKidKey.address, 30n * ONE_TOKEN);

      // Old key is revoked
      await expect(
        account.connect(kidKey).executeViaSessionKey(await mockToken.getAddress(), spend20)
      ).to.be.revertedWithCustomError(sessionScope, "SessionKeyRevoked");

      // New key can spend remaining 30 tUSD8 (e.g. 25 works, 35 fails)
      const spend25 = mockToken.interface.encodeFunctionData("transfer", [
        bookstore.address,
        25n * ONE_TOKEN,
      ]);
      await expect(
        account.connect(rotatedKidKey).executeViaSessionKey(await mockToken.getAddress(), spend25)
      ).to.emit(mockToken, "Transfer");

      expect(await sessionScope.remainingAllowance(rotatedKidKey.address)).to.equal(5n * ONE_TOKEN);
    });

    it("Should automatically reset weekly allowance after 7 days elapse", async function () {
      // Exhaust full 50 tUSD8 cap in week 1
      const spend50 = mockToken.interface.encodeFunctionData("transfer", [
        cafeteria.address,
        50n * ONE_TOKEN,
      ]);
      await account.connect(kidKey).executeViaSessionKey(await mockToken.getAddress(), spend50);
      expect(await sessionScope.remainingAllowance(kidKey.address)).to.equal(0n);

      // Spending 1 more token in week 1 fails
      const spend1 = mockToken.interface.encodeFunctionData("transfer", [
        cafeteria.address,
        1n * ONE_TOKEN,
      ]);
      await expect(
        account.connect(kidKey).executeViaSessionKey(await mockToken.getAddress(), spend1)
      ).to.be.revertedWithCustomError(sessionScope, "ExceedsSessionCap");

      // Advance 7 days + 1 second
      await time.increase(ONE_WEEK + 1);
      expect(await sessionScope.remainingAllowance(kidKey.address)).to.equal(WEEKLY_CAP);

      // Spend in week 2 succeeds and emits SessionAllowanceReset
      await expect(
        account.connect(kidKey).executeViaSessionKey(await mockToken.getAddress(), spend50)
      )
        .to.emit(sessionScope, "SessionAllowanceReset")
        .and.to.emit(mockToken, "Transfer");
    });

    it("Should block session key spends when GuardianAccount is frozen", async function () {
      await account.connect(guardian).freeze();

      const calldata = mockToken.interface.encodeFunctionData("transfer", [
        cafeteria.address,
        5n * ONE_TOKEN,
      ]);

      await expect(
        account.connect(kidKey).executeViaSessionKey(await mockToken.getAddress(), calldata)
      ).to.be.revertedWithCustomError(account, "AccountIsFrozen");
    });

    it("Should block spend arriving AFTER revokeKey in the EXACT SAME BLOCK", async function () {
      const calldata = mockToken.interface.encodeFunctionData("transfer", [
        cafeteria.address,
        10n * ONE_TOKEN,
      ]);

      // Disable automine to bundle revoke + spend into the same block
      await hre.network.provider.send("evm_setAutomine", [false]);
      try {
        const revokeTx = await sessionScope.connect(owner).revokeKey(kidKey.address);
        // Send spend with manual gasLimit so it enters mempool despite pending revoke
        const spendTx = await account
          .connect(kidKey)
          .executeViaSessionKey(await mockToken.getAddress(), calldata, { gasLimit: 300000 });

        await hre.network.provider.send("evm_mine", []);

        const revokeReceipt = await revokeTx.wait();
        expect(revokeReceipt.status).to.equal(1);

        // Spend tx mined in the exact same block must revert (status === 0)
        let failed = false;
        try {
          await spendTx.wait();
        } catch (err) {
          failed = true;
          expect(err.receipt.blockNumber).to.equal(revokeReceipt.blockNumber);
          expect(err.receipt.status).to.equal(0);
        }
        expect(failed).to.be.true;
      } finally {
        await hre.network.provider.send("evm_setAutomine", [true]);
      }
    });
  });
});
