const { expect } = require("chai");
const hre = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");

describe("PendingQueue (Day 9 & 10: Timelock, Approvals & Emergency Controls)", function () {
  let queue;
  let account;
  let guardianRegistry;
  let mockToken;
  let owner;
  let g1;
  let g2;
  let recipient;
  let stranger;

  const ONE_HOUR = 3600; // 1 hour timelock
  const THREE_DAYS = 3 * 24 * 3600; // 3 days expiration window
  const DECIMALS = 18n;
  const ONE_TOKEN = 10n ** DECIMALS;

  beforeEach(async function () {
    [owner, g1, g2, recipient, stranger] = await hre.ethers.getSigners();

    // 1. Deploy GuardianRegistry with threshold = 2
    const GuardianRegistry = await hre.ethers.getContractFactory("GuardianRegistry");
    guardianRegistry = await GuardianRegistry.deploy(owner.address, THREE_DAYS);
    await guardianRegistry.waitForDeployment();
    await guardianRegistry.addGuardian(g1.address);
    await guardianRegistry.addGuardian(g2.address);
    await guardianRegistry.setThreshold(2n);

    // 2. Deploy GuardianAccount
    const GuardianAccount = await hre.ethers.getContractFactory("GuardianAccount");
    account = await GuardianAccount.deploy(owner.address, await guardianRegistry.getAddress());
    await account.waitForDeployment();

    // 3. Deploy PendingQueue
    const PendingQueue = await hre.ethers.getContractFactory("PendingQueue");
    queue = await PendingQueue.deploy(
      owner.address,
      await guardianRegistry.getAddress(),
      ONE_HOUR,
      THREE_DAYS
    );
    await queue.waitForDeployment();

    // Link queue to account
    await account.connect(owner).setPendingQueue(await queue.getAddress());

    // 4. Deploy Mock tUSD8 and fund account with 10,000 tUSD8
    const MockTUSD8 = await hre.ethers.getContractFactory("MockTUSD8");
    mockToken = await MockTUSD8.deploy("Test USD 8", "tUSD8", 18);
    await mockToken.waitForDeployment();
    await mockToken.mint(await account.getAddress(), 10000n * ONE_TOKEN);
  });

  describe("Day 9: Queue Creation & Timelock Enforcement", function () {
    it("Should queue a transfer, return unique ID, set executeAfter, and emit TransferQueued", async function () {
      const amount = 500n * ONE_TOKEN;
      const tx = await queue.queueTransfer(
        await account.getAddress(),
        await mockToken.getAddress(),
        recipient.address,
        amount,
        "UnknownPayee"
      );

      const receipt = await tx.wait();
      const block = await hre.ethers.provider.getBlock(receipt.blockNumber);
      const expectedExecuteAfter = block.timestamp + ONE_HOUR;
      const expectedExpiresAt = expectedExecuteAfter + THREE_DAYS;

      // Check event
      await expect(tx)
        .to.emit(queue, "TransferQueued")
        .withArgs(
          hre.ethers.isHexString,
          await account.getAddress(),
          recipient.address,
          await mockToken.getAddress(),
          amount,
          expectedExecuteAfter,
          expectedExpiresAt,
          "UnknownPayee"
        );
    });

    it("RUBRIC CHECK: Execution before timelock delay strictly REVERTS with TimelockNotElapsed", async function () {
      const amount = 500n * ONE_TOKEN;
      const tx = await account.connect(owner).proposeTransfer(
        await mockToken.getAddress(),
        recipient.address,
        amount,
        "LargePayment"
      );
      const receipt = await tx.wait();
      const event = receipt.logs.find((l) => queue.interface.parseLog(l)?.name === "TransferQueued");
      const transferId = queue.interface.parseLog(event).args.id;

      // Guardians approve
      await queue.connect(g1).approve(transferId);
      await queue.connect(g2).approve(transferId);

      // Advance time by 30 minutes (less than 1 hour timelock)
      await time.increase(1800);

      // Attempt execution prematurely -> must revert with TimelockNotElapsed!
      await expect(
        queue.execute(transferId)
      ).to.be.revertedWithCustomError(queue, "TimelockNotElapsed");

      // Balance remains in smart account
      expect(await mockToken.balanceOf(await account.getAddress())).to.equal(10000n * ONE_TOKEN);
    });

    it("RUBRIC CHECK: Calling execute a second time strictly REVERTS with AlreadyExecuted (Replay Protection)", async function () {
      const amount = 500n * ONE_TOKEN;
      const tx = await account.connect(owner).proposeTransfer(
        await mockToken.getAddress(),
        recipient.address,
        amount,
        "LargePayment"
      );
      const receipt = await tx.wait();
      const event = receipt.logs.find((l) => queue.interface.parseLog(l)?.name === "TransferQueued");
      const transferId = queue.interface.parseLog(event).args.id;

      // Guardians approve
      await queue.connect(g1).approve(transferId);
      await queue.connect(g2).approve(transferId);

      // Advance time past timelock (1 hour + 1 second)
      await time.increase(ONE_HOUR + 1);

      // First execution: SUCCEEDS
      await expect(queue.execute(transferId))
        .to.emit(queue, "TransferExecuted")
        .withArgs(transferId, recipient.address, amount);

      expect(await mockToken.balanceOf(recipient.address)).to.equal(amount);

      // Second execution: strictly REVERTS with AlreadyExecuted
      await expect(
        queue.execute(transferId)
      ).to.be.revertedWithCustomError(queue, "AlreadyExecuted");

      // Recipient did not receive double funds
      expect(await mockToken.balanceOf(recipient.address)).to.equal(amount);
    });

    it("Should revert if transfer has expired after expiration window", async function () {
      const amount = 500n * ONE_TOKEN;
      const tx = await account.connect(owner).proposeTransfer(
        await mockToken.getAddress(),
        recipient.address,
        amount,
        "UnknownPayee"
      );
      const receipt = await tx.wait();
      const event = receipt.logs.find((l) => queue.interface.parseLog(l)?.name === "TransferQueued");
      const transferId = queue.interface.parseLog(event).args.id;

      await queue.connect(g1).approve(transferId);
      await queue.connect(g2).approve(transferId);

      // Fast-forward time past expirationWindow (1h + 3 days + 10s)
      await time.increase(ONE_HOUR + THREE_DAYS + 10);

      await expect(
        queue.execute(transferId)
      ).to.be.revertedWithCustomError(queue, "TransferExpired");
    });

    it("Should reject direct queueTransfer calls from unauthorized strangers", async function () {
      await expect(
        queue.connect(stranger).queueTransfer(
          await account.getAddress(),
          await mockToken.getAddress(),
          stranger.address,
          100n * ONE_TOKEN,
          "FakeQueue"
        )
      ).to.be.revertedWithCustomError(queue, "Unauthorized");
    });

    it("Should auto-route Unknown payee and Over-cap transfers via initiateSpend into PendingQueue", async function () {
      const PayeeRegistry = await hre.ethers.getContractFactory("PayeeRegistry");
      const payeeRegistry = await PayeeRegistry.deploy(
        owner.address,
        await guardianRegistry.getAddress(),
        86400
      );
      await payeeRegistry.waitForDeployment();

      const SpendingLimits = await hre.ethers.getContractFactory("SpendingLimits");
      const spendingLimits = await SpendingLimits.deploy(
        owner.address,
        await account.getAddress(),
        100n * ONE_TOKEN,
        250n * ONE_TOKEN
      );
      await spendingLimits.waitForDeployment();

      await account.connect(owner).setPayeeRegistry(await payeeRegistry.getAddress());
      await account.connect(owner).setSpendingLimits(await spendingLimits.getAddress());

      // 1. Unknown payee -> routed to PendingQueue with TransferRoutedToQueue & TransferQueued
      const txUnknown = await account.connect(owner).initiateSpend(
        await mockToken.getAddress(),
        recipient.address,
        50n * ONE_TOKEN
      );
      await expect(txUnknown).to.emit(account, "TransferRoutedToQueue");
      await expect(txUnknown).to.emit(queue, "TransferQueued");

      // 2. Trusted payee (after cooldown) + within cap -> ImmediateTransfer
      await payeeRegistry.connect(owner).setPayee(recipient.address, 1n);
      await time.increase(86401);
      const txFast = await account.connect(owner).initiateSpend(
        await mockToken.getAddress(),
        recipient.address,
        50n * ONE_TOKEN
      );
      await expect(txFast).to.emit(account, "ImmediateTransfer");

      // 3. Trusted payee + over perTx cap -> routed to PendingQueue with ExceedsLimit
      const txOver = await account.connect(owner).initiateSpend(
        await mockToken.getAddress(),
        recipient.address,
        150n * ONE_TOKEN
      );
      const overReceipt = await txOver.wait();
      const routedLog = overReceipt.logs.find(
        (l) => account.interface.parseLog(l)?.name === "TransferRoutedToQueue"
      );
      const parsedRouted = account.interface.parseLog(routedLog);
      expect(parsedRouted.args.reason).to.equal("ExceedsLimit");
    });
  });

  describe("Day 10: Guardian Approvals, Asymmetric Cancellation & Panic Freeze", function () {
    let transferId;
    const amount = 1000n * ONE_TOKEN;

    beforeEach(async function () {
      const tx = await account.connect(owner).proposeTransfer(
        await mockToken.getAddress(),
        recipient.address,
        amount,
        "ScamSuspect"
      );
      const receipt = await tx.wait();
      const event = receipt.logs.find((l) => queue.interface.parseLog(l)?.name === "TransferQueued");
      transferId = queue.interface.parseLog(event).args.id;
    });

    it("Should require m-of-n guardian approvals before executing", async function () {
      await time.increase(ONE_HOUR + 1);

      // Attempt to execute with 0 approvals -> reverts with InsufficientApprovals
      await expect(
        queue.execute(transferId)
      ).to.be.revertedWithCustomError(queue, "InsufficientApprovals")
        .withArgs(0n, 2n);

      // Guardian 1 approves -> status is still PENDING (needs 2)
      await expect(queue.connect(g1).approve(transferId))
        .to.emit(queue, "TransferApproved")
        .withArgs(transferId, g1.address, 1n);

      await expect(
        queue.execute(transferId)
      ).to.be.revertedWithCustomError(queue, "InsufficientApprovals")
        .withArgs(1n, 2n);

      // Guardian 2 approves -> threshold reached! Status becomes APPROVED
      await expect(queue.connect(g2).approve(transferId))
        .to.emit(queue, "TransferApproved")
        .withArgs(transferId, g2.address, 2n);

      const record = await queue.getTransfer(transferId);
      expect(record.state).to.equal(2n); // APPROVED

      // Now execution succeeds
      await expect(queue.execute(transferId)).to.emit(queue, "TransferExecuted");
    });

    it("Should reject double-voting by the same guardian", async function () {
      await queue.connect(g1).approve(transferId);

      await expect(
        queue.connect(g1).approve(transferId)
      ).to.be.revertedWithCustomError(queue, "AlreadyApprovedByGuardian");
    });

    it("SCENARIO 1: Scam attempt held in queue and CANCELLED by any single guardian", async function () {
      // Guardian detects scam and cancels immediately
      await expect(queue.connect(g1).cancel(transferId))
        .to.emit(queue, "TransferCancelled")
        .withArgs(transferId, g1.address);

      const record = await queue.getTransfer(transferId);
      expect(record.state).to.equal(3n); // CANCELLED

      // Attempt to execute even after timelock elapses reverts with TransferCancelled
      await time.increase(ONE_HOUR + 1);
      await expect(
        queue.execute(transferId)
      ).to.be.revertedWithCustomError(queue, "TransferIsCancelled");

      expect(await mockToken.balanceOf(recipient.address)).to.equal(0n);
    });

    it("SCENARIO 2: Legitimate large payment approved by threshold guardians and executed after timelock", async function () {
      // Both guardians approve
      await queue.connect(g1).approve(transferId);
      await queue.connect(g2).approve(transferId);

      // Timelock elapses
      await time.increase(ONE_HOUR + 1);

      // Payout succeeds
      await expect(queue.execute(transferId))
        .to.emit(queue, "TransferExecuted")
        .withArgs(transferId, recipient.address, amount);

      expect(await mockToken.balanceOf(recipient.address)).to.equal(amount);
    });

    it("SCENARIO 3: Account FROZEN halts all queued executions immediately", async function () {
      await queue.connect(g1).approve(transferId);
      await queue.connect(g2).approve(transferId);
      await time.increase(ONE_HOUR + 1);

      // Guardian triggers emergency panic freeze
      await account.connect(g1).freeze();
      expect(await account.isFrozen()).to.be.true;

      // Execution attempt reverts with AccountIsFrozen
      await expect(
        queue.execute(transferId)
      ).to.be.revertedWithCustomError(queue, "AccountIsFrozen");

      // Unfreeze allows execution
      await account.connect(owner).unfreeze();
      await expect(queue.execute(transferId)).to.emit(queue, "TransferExecuted");
    });

    it("Should allow owner to cancel a queued transfer and reject stranger approve/cancel", async function () {
      await expect(
        queue.connect(stranger).approve(transferId)
      ).to.be.revertedWithCustomError(queue, "Unauthorized");

      await expect(
        queue.connect(stranger).cancel(transferId)
      ).to.be.revertedWithCustomError(queue, "Unauthorized");

      await expect(queue.connect(owner).cancel(transferId))
        .to.emit(queue, "TransferCancelled")
        .withArgs(transferId, owner.address);
    });

    it("Should block initiateSpend while account is frozen", async function () {
      await account.connect(g1).freeze();
      await expect(
        account.connect(owner).initiateSpend(
          await mockToken.getAddress(),
          recipient.address,
          10n * ONE_TOKEN
        )
      ).to.be.revertedWithCustomError(account, "AccountIsFrozen");
    });
  });
});
