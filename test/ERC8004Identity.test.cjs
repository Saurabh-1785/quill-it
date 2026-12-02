const { expect } = require("chai");
const hre = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");

describe("ERC8004IdentityRegistry & Sentinel Agent Role (Day 13)", function () {
  let identityRegistry;
  let guardianRegistry;
  let account;
  let pendingQueue;
  let mockToken;
  let owner;
  let g1;
  let sentinelOperator;
  let sentinelWallet;
  let rotatedSentinelWallet;
  let unregisteredAgent;
  let recipient;

  const DECIMALS = 18n;
  const ONE_TOKEN = 10n ** DECIMALS;
  const AGENT_URI = "ipfs://bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku/sentinel-v1.json";

  beforeEach(async function () {
    [owner, g1, sentinelOperator, sentinelWallet, rotatedSentinelWallet, unregisteredAgent, recipient] =
      await hre.ethers.getSigners();

    // 1. Deploy ERC-8004 Identity Registry
    const ERC8004IdentityRegistry = await hre.ethers.getContractFactory("ERC8004IdentityRegistry");
    identityRegistry = await ERC8004IdentityRegistry.deploy();
    await identityRegistry.waitForDeployment();

    // 2. Deploy GuardianRegistry & GuardianAccount
    const GuardianRegistry = await hre.ethers.getContractFactory("GuardianRegistry");
    guardianRegistry = await GuardianRegistry.deploy(owner.address, 3 * 24 * 3600);
    await guardianRegistry.waitForDeployment();
    await guardianRegistry.addGuardian(g1.address);

    const GuardianAccount = await hre.ethers.getContractFactory("GuardianAccount");
    account = await GuardianAccount.deploy(owner.address, await guardianRegistry.getAddress());
    await account.waitForDeployment();

    // 3. Deploy PendingQueue & MockTUSD8
    const PendingQueue = await hre.ethers.getContractFactory("PendingQueue");
    pendingQueue = await PendingQueue.deploy(
      owner.address,
      await guardianRegistry.getAddress(),
      3600,
      3 * 24 * 3600
    );
    await pendingQueue.waitForDeployment();
    await account.connect(owner).setPendingQueue(await pendingQueue.getAddress());

    const MockTUSD8 = await hre.ethers.getContractFactory("MockTUSD8");
    mockToken = await MockTUSD8.deploy("Test USD 8", "tUSD8", 18);
    await mockToken.waitForDeployment();
    await mockToken.mint(await account.getAddress(), 1000n * ONE_TOKEN);

    // Link identity registry to GuardianAccount
    await account.connect(owner).setIdentityRegistry(await identityRegistry.getAddress());
  });

  describe("ERC-8004 Agent Registration", function () {
    it("Should register Sentinel agent identity, mint ERC-721 NFT, and emit Registered event", async function () {
      await expect(
        identityRegistry.connect(sentinelOperator).register(AGENT_URI, sentinelWallet.address)
      )
        .to.emit(identityRegistry, "Registered")
        .withArgs(1n, AGENT_URI, sentinelOperator.address, sentinelWallet.address);

      expect(await identityRegistry.ownerOf(1n)).to.equal(sentinelOperator.address);
      expect(await identityRegistry.tokenURI(1n)).to.equal(AGENT_URI);
      expect(await identityRegistry.isRegisteredAgent(sentinelWallet.address)).to.be.true;
      expect(await identityRegistry.getAgentIdByWallet(sentinelWallet.address)).to.equal(1n);

      const identity = await identityRegistry.getAgentIdentity(1n);
      expect(identity.agentWallet).to.equal(sentinelWallet.address);
      expect(identity.active).to.be.true;
    });

    it("Should reject duplicate wallet registration or empty URI", async function () {
      await identityRegistry.connect(sentinelOperator).register(AGENT_URI, sentinelWallet.address);

      await expect(
        identityRegistry.connect(sentinelOperator).register(AGENT_URI, sentinelWallet.address)
      )
        .to.be.revertedWithCustomError(identityRegistry, "WalletAlreadyRegistered")
        .withArgs(sentinelWallet.address);

      await expect(
        identityRegistry.connect(sentinelOperator).register("", rotatedSentinelWallet.address)
      ).to.be.revertedWithCustomError(identityRegistry, "EmptyURI");
    });

    it("Should allow agent owner to rotate agentWallet and deactivate agent", async function () {
      await identityRegistry.connect(sentinelOperator).register(AGENT_URI, sentinelWallet.address);

      await expect(
        identityRegistry.connect(sentinelOperator).setAgentWallet(1n, rotatedSentinelWallet.address)
      )
        .to.emit(identityRegistry, "AgentWalletUpdated")
        .withArgs(1n, sentinelWallet.address, rotatedSentinelWallet.address);

      expect(await identityRegistry.isRegisteredAgent(sentinelWallet.address)).to.be.false;
      expect(await identityRegistry.isRegisteredAgent(rotatedSentinelWallet.address)).to.be.true;

      await expect(identityRegistry.connect(sentinelOperator).deactivateAgent(1n))
        .to.emit(identityRegistry, "AgentDeactivated")
        .withArgs(1n, sentinelOperator.address);

      expect(await identityRegistry.isRegisteredAgent(rotatedSentinelWallet.address)).to.be.false;
    });
  });

  describe("GuardianAccount Sentinel Role Gating (Day 13 Rubric)", function () {
    it("RUBRIC CHECK: Account ACCEPTS Sentinel role for ERC-8004 registered address", async function () {
      await identityRegistry.connect(sentinelOperator).register(AGENT_URI, sentinelWallet.address);

      await expect(account.connect(owner).setSentinelAgent(sentinelWallet.address))
        .to.emit(account, "SentinelAgentUpdated")
        .withArgs(sentinelWallet.address, 1n);

      expect(await account.sentinelAgent()).to.equal(sentinelWallet.address);
      expect(await account.sentinelAgentId()).to.equal(1n);
      expect(await account.isAuthorizedSentinel(sentinelWallet.address)).to.be.true;
    });

    it("RUBRIC CHECK: Account REFUSES Sentinel role for non-registered address with AgentIdentityNotVerified", async function () {
      await expect(account.connect(owner).setSentinelAgent(unregisteredAgent.address))
        .to.be.revertedWithCustomError(account, "AgentIdentityNotVerified")
        .withArgs(unregisteredAgent.address);

      expect(await account.sentinelAgent()).to.equal(hre.ethers.ZeroAddress);
      expect(await account.isAuthorizedSentinel(unregisteredAgent.address)).to.be.false;
    });

    it("Should immediately revoke Sentinel authorization if agent NFT is deactivated in ERC-8004 registry", async function () {
      await identityRegistry.connect(sentinelOperator).register(AGENT_URI, sentinelWallet.address);
      await account.connect(owner).setSentinelAgent(sentinelWallet.address);
      expect(await account.isAuthorizedSentinel(sentinelWallet.address)).to.be.true;

      // Deactivate in ERC-8004 registry
      await identityRegistry.connect(sentinelOperator).deactivateAgent(1n);
      expect(await account.isAuthorizedSentinel(sentinelWallet.address)).to.be.false;
    });

    it("Should allow verified Sentinel to HOLD queued transfer, while refusing unregistered callers and refusing Sentinel approve/spend", async function () {
      await identityRegistry.connect(sentinelOperator).register(AGENT_URI, sentinelWallet.address);
      await account.connect(owner).setSentinelAgent(sentinelWallet.address);

      // Queue a transfer
      const tx = await account
        .connect(owner)
        .proposeTransfer(await mockToken.getAddress(), recipient.address, 200n * ONE_TOKEN, "UnknownPayee");
      const receipt = await tx.wait();
      const event = receipt.logs.find((l) => pendingQueue.interface.parseLog(l)?.name === "TransferQueued");
      const transferId = pendingQueue.interface.parseLog(event).args.id;

      // Unregistered agent CANNOT hold
      await expect(
        pendingQueue.connect(unregisteredAgent).holdBySentinel(transferId, "SpoofHold")
      ).to.be.revertedWithCustomError(pendingQueue, "Unauthorized");

      // Verified Sentinel CAN hold
      await expect(
        pendingQueue.connect(sentinelWallet).holdBySentinel(transferId, "ScamPatternDetected")
      )
        .to.emit(pendingQueue, "TransferHeld")
        .withArgs(transferId, "ScamPatternDetected");

      // Verified Sentinel CANNOT approve in PendingQueue (least privilege!)
      await expect(
        pendingQueue.connect(sentinelWallet).approve(transferId)
      ).to.be.revertedWithCustomError(pendingQueue, "Unauthorized");

      // Verified Sentinel CANNOT spend from GuardianAccount
      await expect(
        account.connect(sentinelWallet).executeTokenTransfer(
          await mockToken.getAddress(),
          sentinelWallet.address,
          10n * ONE_TOKEN
        )
      ).to.be.revertedWithCustomError(account, "Unauthorized");
    });
  });
});
