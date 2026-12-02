const hre = require("hardhat");
const fs = require("fs");
const path = require("path");

async function main() {
  console.log("==================================================");
  console.log("Guardian Wallet - Day 13: ERC-8004 Identity for Sentinel Agent");
  console.log(`Network: ${hre.network.name} (Chain ID: ${hre.network.config.chainId || "unknown"})`);
  console.log("==================================================");

  const signers = await hre.ethers.getSigners();
  const deployer = signers[0];
  if (!deployer) {
    throw new Error("No deployer account configured. Check PRIVATE_KEY in .env");
  }

  const sentinelWallet = signers[1] ? signers[1].address : "0x1111111111111111111111111111111111111111";
  const unregisteredWallet = signers[2] ? signers[2].address : "0x9999999999999999999999999999999999999999";
  const agentURI = "ipfs://bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku/guardian-sentinel-v1.json";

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

  // 1. Use official ERC-8004 registry if provided via env, otherwise deploy our ERC-8004 registry
  let registryAddress = process.env.ERC8004_REGISTRY_ADDRESS;
  let identityRegistry;
  let registryDeployTx = null;

  if (
    registryAddress &&
    hre.ethers.isAddress(registryAddress) &&
    (await hre.ethers.provider.getCode(registryAddress)) !== "0x"
  ) {
    console.log(`Using external ERC-8004 registry at: ${registryAddress}`);
    identityRegistry = await hre.ethers.getContractAt("ERC8004IdentityRegistry", registryAddress, deployer);
  } else {
    console.log("Deploying ERC8004IdentityRegistry...");
    const ERC8004IdentityRegistry = await hre.ethers.getContractFactory("ERC8004IdentityRegistry");
    identityRegistry = await ERC8004IdentityRegistry.deploy();
    await identityRegistry.waitForDeployment();
    registryAddress = await identityRegistry.getAddress();
    registryDeployTx = identityRegistry.deploymentTransaction()?.hash;
    console.log(`ERC8004IdentityRegistry deployed at: ${registryAddress}`);
  }

  // 2. Deploy GuardianRegistry & GuardianAccount
  const GuardianRegistry = await hre.ethers.getContractFactory("GuardianRegistry");
  const guardianRegistry = await GuardianRegistry.deploy(deployer.address, 3 * 24 * 3600);
  await guardianRegistry.waitForDeployment();

  const GuardianAccount = await hre.ethers.getContractFactory("GuardianAccount");
  const account = await GuardianAccount.deploy(deployer.address, await guardianRegistry.getAddress());
  await account.waitForDeployment();
  const accountAddress = await account.getAddress();

  await (await account.setIdentityRegistry(registryAddress)).wait();

  // 3. Verify non-registered address is REFUSED the Sentinel role
  let unregisteredRefused = false;
  try {
    await account.setSentinelAgent(unregisteredWallet);
  } catch (err) {
    if (err.message.includes("AgentIdentityNotVerified")) {
      unregisteredRefused = true;
      console.log(`✅ Verified: Unregistered address ${unregisteredWallet} REFUSED with AgentIdentityNotVerified`);
    }
  }

  // 4. Register Sentinel Agent identity in ERC-8004 Registry
  console.log(`\nRegistering Sentinel agent wallet ${sentinelWallet}...`);
  const registerTx = await identityRegistry.register(agentURI, sentinelWallet);
  const registerReceipt = await registerTx.wait();
  const agentId = await identityRegistry.getAgentIdByWallet(sentinelWallet);
  console.log(`✅ Registered Agent ID #${agentId}! Registration Tx Hash: ${registerTx.hash} (Gas: ${registerReceipt.gasUsed})`);

  // 5. Assign verified Sentinel Agent to GuardianAccount
  const assignTx = await account.setSentinelAgent(sentinelWallet);
  await assignTx.wait();
  const isAuthorized = await account.isAuthorizedSentinel(sentinelWallet);
  console.log(`✅ GuardianAccount accepted verified Sentinel! Assign Tx Hash: ${assignTx.hash}`);
  console.log(`isAuthorizedSentinel(${sentinelWallet}): ${isAuthorized}`);

  // 6. Save to deployments.json
  deployments[networkName].ERC8004IdentityRegistry = {
    address: registryAddress,
    transactionHash: registryDeployTx,
    chainId: hre.network.config.chainId || 44005,
    timestamp: new Date().toISOString(),
    verificationActivity: {
      sentinelWallet: sentinelWallet,
      agentId: agentId.toString(),
      agentURI: agentURI,
      registrationTxHash: registerTx.hash,
      assignSentinelTxHash: assignTx.hash,
      unregisteredAddressRefused: unregisteredRefused,
      isAuthorizedSentinel: isAuthorized,
    },
  };

  fs.writeFileSync(deploymentsPath, JSON.stringify(deployments, null, 2));
  console.log("\nUpdated deployments.json with Day 13 ERC-8004 evidence.");
  console.log("==================================================");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
