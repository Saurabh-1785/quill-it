const hre = require("hardhat");
const fs = require("fs");
const path = require("path");

async function main() {
  console.log("==================================================");
  console.log("Guardian Wallet - Day 10: Guardian Approve, Cancel, Panic Freeze Scenarios");
  console.log(`Network: ${hre.network.name} (Chain ID: ${hre.network.config.chainId || "unknown"})`);
  console.log("==================================================");

  const signers = await hre.ethers.getSigners();
  const deployer = signers[0];
  if (!deployer) {
    throw new Error("No deployer account configured. Check PRIVATE_KEY in .env");
  }

  // On local hardhat we have multiple signers; on testnet we can derive/fund or use env keys
  const g1 = signers[1] || deployer;
  const g2 = signers[2] || deployer;
  const scammer = signers[3] ? signers[3].address : "0x000000000000000000000000000000000000bEEF";
  const trustedVendor = signers[4] ? signers[4].address : "0x000000000000000000000000000000000000cAFE";

  const deploymentsPath = path.join(__dirname, "..", "deployments.json");
  let deployments = {};
  if (fs.existsSync(deploymentsPath)) {
    try {
      deployments = JSON.parse(fs.readFileSync(deploymentsPath, "utf8"));
    } catch (e) {
      deployments = {};
    }
  }
  const networkName = hre.network.name;
  if (!deployments[networkName]) deployments[networkName] = {};

  const DECIMALS = 18n;
  const ONE_TOKEN = 10n ** DECIMALS;
  const TIMELOCK = networkName === "hardhat" ? 3600 : 10; // 1h on hardhat (fast-forwarded), 10s on live testnet
  const EXPIRY = 3 * 24 * 3600;

  // 1. Deploy MockTUSD8 (or reuse on live testnet)
  let tokenAddress = process.env.TUSD8_ADDRESS;
  let mockToken;
  if (tokenAddress && hre.ethers.isAddress(tokenAddress) && (await hre.ethers.provider.getCode(tokenAddress)) !== "0x") {
    mockToken = await hre.ethers.getContractAt("MockTUSD8", tokenAddress, deployer);
  } else {
    const MockTUSD8 = await hre.ethers.getContractFactory("MockTUSD8");
    mockToken = await MockTUSD8.deploy("Test USD 8", "tUSD8", 18);
    await mockToken.waitForDeployment();
    tokenAddress = await mockToken.getAddress();
  }

  // 2. Deploy GuardianRegistry & register 2 guardians with threshold = 2
  const GuardianRegistry = await hre.ethers.getContractFactory("GuardianRegistry");
  const guardianRegistry = await GuardianRegistry.deploy(deployer.address, 3 * 24 * 3600);
  await guardianRegistry.waitForDeployment();
  const registryAddress = await guardianRegistry.getAddress();

  if (g1.address !== deployer.address) {
    await (await guardianRegistry.addGuardian(g1.address)).wait();
  }
  if (g2.address !== deployer.address && g2.address !== g1.address) {
    await (await guardianRegistry.addGuardian(g2.address)).wait();
    await (await guardianRegistry.setThreshold(2n)).wait();
  }

  // 3. Deploy PayeeRegistry, SpendingLimits, PendingQueue, GuardianAccount
  const PayeeRegistry = await hre.ethers.getContractFactory("PayeeRegistry");
  const payeeRegistry = await PayeeRegistry.deploy(deployer.address, registryAddress, 86400);
  await payeeRegistry.waitForDeployment();

  const GuardianAccount = await hre.ethers.getContractFactory("GuardianAccount");
  const account = await GuardianAccount.deploy(deployer.address, registryAddress);
  await account.waitForDeployment();
  const accountAddress = await account.getAddress();

  const SpendingLimits = await hre.ethers.getContractFactory("SpendingLimits");
  const spendingLimits = await SpendingLimits.deploy(
    deployer.address,
    accountAddress,
    100n * ONE_TOKEN,
    250n * ONE_TOKEN
  );
  await spendingLimits.waitForDeployment();

  const PendingQueue = await hre.ethers.getContractFactory("PendingQueue");
  const pendingQueue = await PendingQueue.deploy(deployer.address, registryAddress, TIMELOCK, EXPIRY);
  await pendingQueue.waitForDeployment();
  const queueAddress = await pendingQueue.getAddress();

  await (await account.setPayeeRegistry(await payeeRegistry.getAddress())).wait();
  await (await account.setSpendingLimits(await spendingLimits.getAddress())).wait();
  await (await account.setPendingQueue(queueAddress)).wait();

  // Fund GuardianAccount with 1,000 tUSD8
  await (await mockToken.mint(accountAddress, 1000n * ONE_TOKEN)).wait();

  // Make trustedVendor trusted (elapsing cooldown on hardhat)
  await (await payeeRegistry.setPayee(trustedVendor, 1n)).wait();
  if (networkName === "hardhat") {
    const { time } = require("@nomicfoundation/hardhat-network-helpers");
    await time.increase(86401);
  }

  // =========================================================================
  // SCENARIO 1: Scam Attempt Blocked (Unknown Payee -> Queue -> Cancel)
  // =========================================================================
  console.log("\n--- Scenario 1: Scam Attempt Blocked ---");
  const scamAmount = 400n * ONE_TOKEN;
  const scamQueueTx = await account.initiateSpend(tokenAddress, scammer, scamAmount);
  const scamQueueReceipt = await scamQueueTx.wait();
  const scamLog = scamQueueReceipt.logs.find(
    (l) => pendingQueue.interface.parseLog(l)?.name === "TransferQueued"
  );
  const scamTransferId = pendingQueue.interface.parseLog(scamLog).args.id;
  console.log(`Scam transfer queued! ID: ${scamTransferId} | Tx: ${scamQueueTx.hash}`);

  const scamCancelTx = await pendingQueue.connect(g1).cancel(scamTransferId);
  await scamCancelTx.wait();
  console.log(`✅ Scam transfer cancelled by Guardian 1! Tx: ${scamCancelTx.hash}`);

  // =========================================================================
  // SCENARIO 2: Legitimate Large Payment Approved (Over Cap -> Approve -> Execute)
  // =========================================================================
  console.log("\n--- Scenario 2: Legitimate Large Payment Approved ---");
  const largeAmount = 200n * ONE_TOKEN; // > 100 tUSD8 perTxLimit
  const largeQueueTx = await account.initiateSpend(tokenAddress, trustedVendor, largeAmount);
  const largeQueueReceipt = await largeQueueTx.wait();
  const largeLog = largeQueueReceipt.logs.find(
    (l) => pendingQueue.interface.parseLog(l)?.name === "TransferQueued"
  );
  const largeTransferId = pendingQueue.interface.parseLog(largeLog).args.id;
  console.log(`Large payment queued! ID: ${largeTransferId} | Tx: ${largeQueueTx.hash}`);

  const approve1Tx = await pendingQueue.connect(g1).approve(largeTransferId);
  await approve1Tx.wait();
  const approve2Tx = await pendingQueue.connect(g2).approve(largeTransferId);
  await approve2Tx.wait();
  console.log(`Guardians approved threshold (2/2)! Approve1: ${approve1Tx.hash} | Approve2: ${approve2Tx.hash}`);

  if (networkName === "hardhat") {
    const { time } = require("@nomicfoundation/hardhat-network-helpers");
    await time.increase(TIMELOCK + 1);
  }
  const executeTx = await pendingQueue.execute(largeTransferId);
  await executeTx.wait();
  console.log(`✅ Large payment executed after timelock! Tx: ${executeTx.hash}`);

  // =========================================================================
  // SCENARIO 3: Account Frozen (Panic Freeze Blocks All Outgoing Transfers)
  // =========================================================================
  console.log("\n--- Scenario 3: Account Panic Freeze ---");
  const freezeTx = await account.connect(g1).freeze();
  await freezeTx.wait();
  console.log(`✅ Account frozen by Guardian 1! Tx: ${freezeTx.hash}`);

  let blockedWhileFrozen = false;
  try {
    await account.initiateSpend(tokenAddress, trustedVendor, 10n * ONE_TOKEN);
  } catch (err) {
    if (err.message.includes("AccountIsFrozen")) {
      blockedWhileFrozen = true;
      console.log(`✅ Verified: Outgoing transfer blocked with AccountIsFrozen`);
    }
  }

  // Save to deployments.json
  deployments[networkName].PendingQueue = {
    address: queueAddress,
    owner: deployer.address,
    guardianRegistry: registryAddress,
    defaultTimelock: TIMELOCK,
    expirationWindow: EXPIRY,
    transactionHash: pendingQueue.deploymentTransaction()?.hash,
    timestamp: new Date().toISOString(),
  };

  deployments[networkName].Day10Scenarios = {
    scamAttemptBlocked: {
      transferId: scamTransferId,
      queueTxHash: scamQueueTx.hash,
      cancelTxHash: scamCancelTx.hash,
    },
    legitimateLargePaymentApproved: {
      transferId: largeTransferId,
      queueTxHash: largeQueueTx.hash,
      approveTxHashes: [approve1Tx.hash, approve2Tx.hash],
      executeTxHash: executeTx.hash,
    },
    accountFrozen: {
      freezeTxHash: freezeTx.hash,
      blockedWhileFrozen: blockedWhileFrozen,
    },
  };

  fs.writeFileSync(deploymentsPath, JSON.stringify(deployments, null, 2));
  console.log("\nUpdated deployments.json with Day 10 scenario hashes.");
  console.log("==================================================");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
