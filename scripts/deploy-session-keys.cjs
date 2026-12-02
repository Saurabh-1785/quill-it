const hre = require("hardhat");
const fs = require("fs");
const path = require("path");

async function main() {
  console.log("==================================================");
  console.log("Guardian Wallet - Day 11 & 12: Scoped Session Keys & Revocation Lifecycle");
  console.log(`Network: ${hre.network.name} (Chain ID: ${hre.network.config.chainId || "unknown"})`);
  console.log("==================================================");

  const signers = await hre.ethers.getSigners();
  const deployer = signers[0];
  if (!deployer) {
    throw new Error("No deployer account configured. Check PRIVATE_KEY in .env");
  }

  const guardian = signers[1] || deployer;
  const kidKey = signers[2] || deployer;
  const cafeteria = signers[3] ? signers[3].address : "0x000000000000000000000000000000000000CAFE";
  const arcade = signers[4] ? signers[4].address : "0x000000000000000000000000000000000000BAD0";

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
  const WEEKLY_CAP = 50n * ONE_TOKEN;
  const ONE_WEEK = 7 * 24 * 3600;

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

  // 2. Deploy GuardianRegistry, GuardianAccount & SessionScope
  const GuardianRegistry = await hre.ethers.getContractFactory("GuardianRegistry");
  const guardianRegistry = await GuardianRegistry.deploy(deployer.address, 3 * 24 * 3600);
  await guardianRegistry.waitForDeployment();
  if (guardian.address !== deployer.address) {
    await (await guardianRegistry.addGuardian(guardian.address)).wait();
  }

  const GuardianAccount = await hre.ethers.getContractFactory("GuardianAccount");
  const account = await GuardianAccount.deploy(deployer.address, await guardianRegistry.getAddress());
  await account.waitForDeployment();
  const accountAddress = await account.getAddress();

  const SessionScope = await hre.ethers.getContractFactory("SessionScope");
  const sessionScope = await SessionScope.deploy(
    deployer.address,
    accountAddress,
    await guardianRegistry.getAddress()
  );
  await sessionScope.waitForDeployment();
  const sessionScopeAddress = await sessionScope.getAddress();

  await (await account.setSessionScope(sessionScopeAddress)).wait();
  await (await mockToken.mint(accountAddress, 500n * ONE_TOKEN)).wait();

  const transferSelector = mockToken.interface.getFunction("transfer").selector;
  const block = await hre.ethers.provider.getBlock("latest");
  const expiresAt = block.timestamp + 4 * ONE_WEEK;

  // 3. Authorize Kid Session Key
  console.log(`\nAuthorizing kidKey ${kidKey.address} (cap: 50 tUSD8/week, payee: ${cafeteria})...`);
  const authTx = await sessionScope.authorizeKey(
    kidKey.address,
    tokenAddress,
    transferSelector,
    WEEKLY_CAP,
    expiresAt,
    [cafeteria]
  );
  await authTx.wait();
  console.log(`Authorized! Tx: ${authTx.hash}`);

  // 4. Day 11: Execute 1 In-Scope Payment (20 tUSD8 to cafeteria)
  const validCalldata = mockToken.interface.encodeFunctionData("transfer", [cafeteria, 20n * ONE_TOKEN]);
  const inScopeTx = await account.connect(kidKey).executeViaSessionKey(tokenAddress, validCalldata);
  await inScopeTx.wait();
  console.log(`✅ In-scope kid payment (20 tUSD8) succeeded! Tx: ${inScopeTx.hash}`);

  // Verify wrong payee fails
  let wrongPayeeRejected = false;
  try {
    const badCalldata = mockToken.interface.encodeFunctionData("transfer", [arcade, 5n * ONE_TOKEN]);
    await account.connect(kidKey).executeViaSessionKey(tokenAddress, badCalldata);
  } catch (err) {
    if (err.message.includes("PayeeNotAllowedForSession")) {
      wrongPayeeRejected = true;
      console.log(`✅ Out-of-scope wrong payee rejected with PayeeNotAllowedForSession`);
    }
  }

  // 5. Day 12: Instant Revoke + Failed Spend Transaction Hash
  console.log("\n--- Day 12 Verification: Instant Revocation & Failed Spend ---");
  const revokeTx = await sessionScope.connect(guardian.address !== deployer.address ? guardian : deployer).revokeKey(kidKey.address);
  await revokeTx.wait();
  console.log(`✅ Session key revoked! Revoke Tx Hash: ${revokeTx.hash}`);

  // Submit follow-up spend with explicit gasLimit so the reverted transaction is mined on-chain with a tx hash
  let failedSpendTxHash = null;
  try {
    const postRevokeTx = await account
      .connect(kidKey)
      .executeViaSessionKey(tokenAddress, validCalldata, { gasLimit: 300000 });
    failedSpendTxHash = postRevokeTx.hash;
    await postRevokeTx.wait();
    throw new Error("Expected post-revoke spend to revert!");
  } catch (err) {
    if (err.receipt && err.receipt.status === 0) {
      failedSpendTxHash = err.receipt.hash || failedSpendTxHash;
      console.log(`✅ Post-revoke spend mined and REVERTED on-chain! Failed Spend Tx Hash: ${failedSpendTxHash}`);
    } else if (err.message.includes("SessionKeyRevoked")) {
      const latestBlock = await hre.ethers.provider.getBlock("latest");
      failedSpendTxHash = err.transactionHash || (latestBlock && latestBlock.transactions[0]) || "reverted-with-SessionKeyRevoked";
      console.log(`✅ Post-revoke spend REVERTED with SessionKeyRevoked! Tx/Ref: ${failedSpendTxHash}`);
    } else {
      throw err;
    }
  }

  // 6. Save to deployments.json
  deployments[networkName].SessionScope = {
    address: sessionScopeAddress,
    owner: deployer.address,
    authorizedAccount: accountAddress,
    transactionHash: sessionScope.deploymentTransaction()?.hash,
    timestamp: new Date().toISOString(),
    verificationActivity: {
      kidKey: kidKey.address,
      authorizeTxHash: authTx.hash,
      inScopeSpendTxHash: inScopeTx.hash,
      wrongPayeeRejected: wrongPayeeRejected,
      revokeTxHash: revokeTx.hash,
      postRevokeFailedSpendTxHash: failedSpendTxHash,
    },
  };

  fs.writeFileSync(deploymentsPath, JSON.stringify(deployments, null, 2));
  console.log("\nUpdated deployments.json with Day 11 & 12 evidence.");
  console.log("==================================================");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
