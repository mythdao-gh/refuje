import {
  BrowserProvider,
  Contract,
  ContractFactory,
  JsonRpcProvider,
  formatEther,
  getAddress,
  isAddress,
  parseEther,
  parseUnits,
  toBeHex,
  type Signer,
} from "ethers";
import { REFUJE_IMPL_BYTECODE } from "./refujeArtifact";
import {
  buildCreateSafeCalldata,
  buildSafeSetupInitializer,
  canonicalSafeAddresses,
  predictRefujeProxyAddress,
  predictSafeAddress,
  refujeProxyFactory,
  safeAddressesFromSearch,
  type SafeAddresses,
} from "./deploy";
import { deployViaRailgun, isPrivacySupported } from "./railgun";
import "./style.css";

const REFUJE_ABI = [
  "function registerPubKey(bytes32 key)",
  "function depositToKey(uint256 key) payable",
  "function depositErc20(address token, uint256 key, uint256 value, address src)",
  "function widthdrawEth(bytes32 path, bytes targets, bytes[] blobs, bytes proof)",
  "function widthdrawErc20(address token, bytes32 path, bytes targets, bytes[] blobs, bytes proof)",
] as const;

const ERC20_ABI = [
  "function approve(address spender, uint256 amount) returns (bool)",
] as const;

const REFUJE_IMPL_ABI = [] as const;
const CREATE_PROXY_ABI = [
  "function createProxyWithNonce(address _singleton, bytes initializer, uint256 saltNonce) returns (address proxy)",
  "function proxyCreationCode() view returns (bytes)",
] as const;

type Eip1193Provider = {
  request(args: { method: string; params?: unknown[] }): Promise<unknown>;
  on?: (event: string, listener: (...args: unknown[]) => void) => void;
};

type WalletDetail = {
  info: {
    uuid: string;
    name: string;
    icon: string;
    rdns: string;
  };
  provider: Eip1193Provider;
};

const $ = <T extends HTMLElement>(id: string): T => {
  const element = document.getElementById(id);
  if (!element) throw new Error(`Missing element #${id}`);
  return element as T;
};

const walletSelect = $<HTMLSelectElement>("wallet-select");
const connectButton = $<HTMLButtonElement>("connect-wallet");
const accountOutput = $<HTMLOutputElement>("account-output");
const instanceAddressInput = $<HTMLInputElement>("instance-address");
const rpcInput = $<HTMLInputElement>("rpc-url");
const instanceStatus = $<HTMLDivElement>("instance-status");
const activityLog = $<HTMLOListElement>("activity-log");
const withdrawAsset = $<HTMLSelectElement>("withdraw-asset");
const withdrawTokenWrap = $<HTMLLabelElement>("withdraw-token-wrap");

const wallets = new Map<string, WalletDetail>();
let selectedWallet: WalletDetail | undefined;
let browserProvider: BrowserProvider | undefined;
let signer: Awaited<ReturnType<BrowserProvider["getSigner"]>> | undefined;
let account: string | undefined;

function setStatus(message: string, kind: "normal" | "success" | "error" | "info" = "normal") {
  instanceStatus.textContent = message;
  instanceStatus.className = `status${kind === "normal" ? "" : ` ${kind}`}`;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

function requireAddress(): string {
  const raw = instanceAddressInput.value.trim();
  if (!isAddress(raw)) throw new Error("Enter a valid Refuje contract address.");
  return getAddress(raw);
}

function requireWallet(): NonNullable<typeof signer> {
  if (!signer || !account) throw new Error("Connect a wallet first.");
  return signer;
}

function readProvider(): BrowserProvider | JsonRpcProvider {
  if (browserProvider) return browserProvider;
  const rpc = rpcInput.value.trim();
  if (!rpc) throw new Error("Connect a wallet or enter a read RPC URL.");
  return new JsonRpcProvider(rpc);
}

let chainIdCache: number | undefined;
let chainIdCachedAt = 0;
async function currentChainId(): Promise<number> {
  if (chainIdCache !== undefined && Date.now() - chainIdCachedAt < 5 * 60_000) return chainIdCache;
  const provider = browserProvider ?? (rpcInput.value.trim() ? new JsonRpcProvider(rpcInput.value.trim()) : undefined);
  if (!provider) throw new Error("Connect a wallet or enter a read RPC URL to resolve the chain.");
  const network = await provider.getNetwork();
  chainIdCache = Number(network.chainId);
  chainIdCachedAt = Date.now();
  return chainIdCache;
}

function contract(withSigner = false): Contract {
  const provider = withSigner ? requireWallet() : readProvider();
  return new Contract(requireAddress(), REFUJE_ABI, provider);
}

function bytes32(value: string): string {
  const raw = value.trim();
  try {
    if (raw.startsWith("0x")) return toBeHex(BigInt(raw), 32);
    if (/^[0-9]+$/.test(raw)) return toBeHex(BigInt(raw), 32);
  } catch {
    // Fall through to the useful validation error below.
  }
  throw new Error("Expected a bytes32 hex value or a uint256 decimal value.");
}

function uint256(value: string): bigint {
  return BigInt(bytes32(value));
}

function bytes(value: string, allowEmpty = false): string {
  const raw = value.trim() || (allowEmpty ? "0x" : "");
  if (!/^0x(?:[0-9a-f]{2})*$/i.test(raw)) {
    throw new Error("Bytes values must be 0x-prefixed hex with an even number of digits.");
  }
  return raw;
}

function blobList(value: string): string[] {
  return value
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => bytes(line));
}

function addLog(message: string, hash?: string) {
  const empty = activityLog.querySelector("li:first-child");
  if (empty?.textContent === "No transactions yet.") empty.remove();
  const item = document.createElement("li");
  item.textContent = message;
  if (hash) {
    item.append(" ");
    const link = document.createElement("a");
    link.href = `https://etherscan.io/tx/${hash}`;
    link.target = "_blank";
    link.rel = "noreferrer";
    link.textContent = hash;
    item.append(link);
  }
  activityLog.prepend(item);
}

async function runTransaction(label: string, action: () => Promise<{ wait(): Promise<unknown>; hash: string }>) {
  try {
    setStatus(`${label}: waiting for wallet…`);
    const tx = await action();
    addLog(`${label} submitted`, tx.hash);
    setStatus(`${label}: waiting for confirmation…`);
    await tx.wait();
    addLog(`${label} confirmed`, tx.hash);
    setStatus(`${label} confirmed.`, "success");
    await refreshInstance();
  } catch (error) {
    const message = errorMessage(error);
    addLog(`${label} failed: ${message}`);
    setStatus(message, "error");
  }
}

function renderWallets() {
  const previous = walletSelect.value;
  walletSelect.replaceChildren();
  if (wallets.size === 0) {
    walletSelect.add(new Option("No EIP-6963 wallets announced", ""));
    connectButton.disabled = true;
    return;
  }
  for (const wallet of wallets.values()) {
    const option = new Option(wallet.info.name, wallet.info.uuid);
    option.dataset.rdns = wallet.info.rdns;
    walletSelect.add(option);
  }
  walletSelect.value = wallets.has(previous) ? previous : wallets.keys().next().value ?? "";
  selectedWallet = wallets.get(walletSelect.value);
  connectButton.disabled = !selectedWallet;
}

async function connectWallet() {
  try {
    selectedWallet = wallets.get(walletSelect.value);
    if (!selectedWallet) throw new Error("Choose a discovered wallet first.");
    await selectedWallet.provider.request({ method: "eth_requestAccounts", params: [] });
    browserProvider = new BrowserProvider(selectedWallet.provider);
    signer = await browserProvider.getSigner();
    account = await signer.getAddress();
    accountOutput.textContent = account;
    $<HTMLInputElement>("erc20-source").value = account;
    connectButton.textContent = "Connected";
    connectButton.disabled = true;
    selectedWallet.provider.on?.("accountsChanged", () => void refreshConnection());
    selectedWallet.provider.on?.("chainChanged", () => void refreshInstance());
    await refreshInstance();
  } catch (error) {
    setStatus(errorMessage(error), "error");
  }
}

async function refreshConnection() {
  if (!selectedWallet) return;
  try {
    browserProvider = new BrowserProvider(selectedWallet.provider);
    signer = await browserProvider.getSigner();
    account = await signer.getAddress();
    accountOutput.textContent = account;
    $<HTMLInputElement>("erc20-source").value = account;
    await refreshInstance();
  } catch (error) {
    signer = undefined;
    account = undefined;
    accountOutput.textContent = "Not connected";
    setStatus(errorMessage(error), "error");
  }
}

async function refreshInstance() {
  try {
    const address = requireAddress();
    const provider = readProvider();
    const [network, code, balance] = await Promise.all([
      provider.getNetwork(),
      provider.getCode(address),
      provider.getBalance(address),
    ]);
    const codeStatus = code === "0x" ? "no contract bytecode" : `${(code.length - 2) / 2} bytes of bytecode`;
    const accountBalance = account ? formatEther(await provider.getBalance(account)) : undefined;
    setStatus(
      `Chain ${network.chainId.toString()} · ${codeStatus} · contract balance ${formatEther(balance)} ETH${
        accountBalance === undefined ? "" : ` · wallet balance ${accountBalance} ETH`
      }`,
      code === "0x" ? "error" : "success",
    );
  } catch (error) {
    setStatus(errorMessage(error), "error");
  }
}

async function deployRefuje() {
  try {
    const owner = $<HTMLInputElement>("deploy-owner").value.trim();
    if (!/^0x[0-9a-fA-F]{40}$/.test(owner)) throw new Error("Enter a valid owner address (wallet or Safe).");
    if (owner.toLowerCase() === "0x" + "0".repeat(40)) throw new Error("The zero address cannot own anything.");
    const railgunMode = $<HTMLSelectElement>("deploy-execution-mode")?.value === "railgun";
    if (!window.confirm(railgunMode
      ? `Deploy RefujeProxy privately (ephemeral deployer) with owner ${owner}?`
      : `Deploy RefujeProxy with owner ${owner}?`)) {
      return;
    }
    if (railgunMode) {
      await deployRefujePrivately(owner);
      return;
    }
    const deployer = requireWallet();
    setStatus("Deploying Refuje: waiting for wallet…");
    await deployRefujeWith(deployer, owner);
    await refreshInstance();
  } catch (error) {
    const message = errorMessage(error);
    addLog(`Refuje deployment failed: ${message}`);
    setStatus(message, "error");
  }
}

/** The two-step deployment (implementation, then RefujeProxy) from any signer.
 *  Plain CREATE for both — EOAs cannot run CREATE2, so salted deploys stay
 *  script-only (the earlier salt override was silently dropped by ethers). */
async function deployRefujeWith(activeSigner: Signer, owner: string) {
  const implFactory = new ContractFactory(REFUJE_IMPL_ABI, REFUJE_IMPL_BYTECODE, activeSigner);
  const deployed = await implFactory.deploy();
  const deployment = deployed.deploymentTransaction();
  if (!deployment) throw new Error("The wallet did not return a deployment transaction.");
  addLog("Refuje implementation submitted", deployment.hash);
  setStatus("Implementation submitted; waiting for confirmation…");
  await deployed.waitForDeployment();
  const implementation = await deployed.getAddress();

  const proxyFactory = refujeProxyFactory(activeSigner);
  const proxy = await proxyFactory.deploy(implementation, owner);
  const proxyTx = proxy.deploymentTransaction();
  if (!proxyTx) throw new Error("The wallet did not return a proxy deployment transaction.");
  addLog("RefujeProxy deployment submitted", proxyTx.hash);
  setStatus("Proxy submitted; waiting for confirmation…");
  await proxy.waitForDeployment();
  const address = await proxy.getAddress();

  instanceAddressInput.value = address;
  localStorage.setItem("refuje.address", address);
  addLog(`RefujeProxy deployed at ${address} (owner ${owner})`, proxyTx.hash);
  setStatus(`Refuje deployed at ${address}, owned by ${owner}.`, "success");
}

/** RAILGUN mode: fund an ephemeral deployer from the shielded balance, deploy from it, sweep. */
async function deployRefujePrivately(owner: string) {
  if (!selectedWallet?.provider || !account) {
    throw new Error("Connect a wallet first — it signs the RAILGUN derivation (one gasless signature).");
  }
  const chainId = await currentChainId();
  const rpcUrl = rpcInput.value.trim();
  if (!rpcUrl) {
    throw new Error("Private deployment needs a read RPC URL — the ephemeral deployer broadcasts through it.");
  }
  await deployViaRailgun({
    chainId,
    rpcUrl,
    provider: selectedWallet.provider,
    account,
    deploy: (ephemeralSigner, deployer) =>
      deployRefujeWith(ephemeralSigner, owner),
    onStatus: (message) => setStatus(`RAILGUN: ${message}`, "info"),
    onStage: (stage, phase) => setStatus(`RAILGUN ${stage}: ${phase}`, "info"),
  });
  await refreshInstance();
  setStatus("Private deployment complete — the deploying wallet never touched the chain.", "success");
}

// ── Owner identity & Safe creation (T-2.3) ──────────────────────────────────────

async function requireSafeAddresses(): Promise<SafeAddresses> {
  const chainId = await currentChainId();
  const resolved = safeAddressesFromSearch(window.location.search, chainId);
  if (!resolved) {
    throw new Error(
      `Chain ${chainId} has no canonical Safe v1.4.1 deployment. Deploy a SafeProxyFactory locally and pass ?safefactory=0x…&safesingleton=0x…&safefallback=0x…`,
    );
  }
  return resolved;
}

function parseSafeOwners(value: string): string[] {
  const parts = value.split(/[\s,]+/).filter(Boolean);
  if (parts.length === 0) throw new Error("Enter at least one Safe owner address.");
  const normalized = parts.map((part) => getAddress(part));
  return [...new Set(normalized.map((a) => a.toLowerCase()))].map((a) => getAddress(a));
}

async function previewSafeAddress(): Promise<string> {
  const addresses = await requireSafeAddresses();
  const signer = requireWallet();
  const owners = parseSafeOwners($<HTMLInputElement>("safe-owners").value);
  const threshold = Number($<HTMLInputElement>("safe-threshold").value);
  if (!Number.isSafeInteger(threshold) || threshold < 1 || threshold > owners.length) {
    throw new Error(`Threshold must be between 1 and the number of owners (${owners.length}).`);
  }
  const saltNonce = BigInt($<HTMLInputElement>("safe-salt-nonce").value || "0");
  const initializer = buildSafeSetupInitializer(owners, threshold, addresses.fallbackHandler);
  const factory = new Contract(addresses.proxyFactory, CREATE_PROXY_ABI, signer);
  const proxyCreationCode: string = await factory.proxyCreationCode();
  return predictSafeAddress(addresses.proxyFactory, addresses.singleton, proxyCreationCode, initializer, saltNonce);
}

async function createSafe(): Promise<void> {
  const addresses = await requireSafeAddresses();
  const signer = requireWallet();
  const owners = parseSafeOwners($<HTMLInputElement>("safe-owners").value);
  const threshold = Number($<HTMLInputElement>("safe-threshold").value);
  if (!Number.isSafeInteger(threshold) || threshold < 1 || threshold > owners.length) {
    throw new Error(`Threshold must be between 1 and the number of owners (${owners.length}).`);
  }
  const saltNonce = BigInt($<HTMLInputElement>("safe-salt-nonce").value || "0");
  const initializer = buildSafeSetupInitializer(owners, threshold, addresses.fallbackHandler);
  const calldata = buildCreateSafeCalldata(addresses.singleton, initializer, saltNonce);
  const factory = new Contract(addresses.proxyFactory, CREATE_PROXY_ABI, signer);
  setStatus("Creating Safe: waiting for wallet…");
  const tx = await factory.createProxyWithNonce(addresses.singleton, initializer, saltNonce);
  addLog("Safe creation submitted", tx.hash);
  setStatus("Safe creation submitted; waiting for confirmation…");
  await tx.wait();
  // ProxyCreation event or CREATE2 math both give the address.
  const predicted = predictSafeAddress(
    addresses.proxyFactory,
    addresses.singleton,
    await new Contract(addresses.proxyFactory, CREATE_PROXY_ABI, signer).proxyCreationCode(),
    initializer,
    saltNonce,
  );
  $<HTMLInputElement>("deploy-owner").value = predicted;
  $("safe-predicted").textContent = `Safe deployed at ${predicted} — set as owner.`;
  setStatus(`Safe created at ${predicted} and set as the deployment owner.`, "success");
}

let ownerClassifyToken = 0;
async function classifyDeployOwner(): Promise<void> {
  const token = ++ownerClassifyToken;
  const output = $("deploy-owner-status");
  const value = $<HTMLInputElement>("deploy-owner").value.trim();
  if (!value) {
    output.textContent = "";
    return;
  }
  if (!/^0x[0-9a-fA-F]{40}$/.test(value)) {
    output.textContent = "Not a valid address.";
    return;
  }
  const provider = readProvider();
  if (!provider) {
    output.textContent = "Connect to a network to verify this owner address.";
    return;
  }
  try {
    const code = await provider.getCode(value);
    if (token !== ownerClassifyToken) return;
    if (code === "0x") {
      output.textContent = "EOA — signs with a private key.";
      return;
    }
    const probe = new Contract(value, ["function getOwners() view returns (address[])", "function getThreshold() view returns (uint256)"], provider);
    const owners: string[] = await probe.getOwners();
    const threshold: bigint = await probe.getThreshold();
    if (token !== ownerClassifyToken) return;
    output.textContent = `Safe — ${owners.length} owner${owners.length === 1 ? "" : "s"}, threshold ${threshold}. Ownership actions run through its signers.`;
  } catch {
    if (token !== ownerClassifyToken) return;
    output.textContent = "Contract — not a Safe; make sure it can act as an owner.";
  }
}

function wireDeployPanel(): void {
  $("deploy-owner").addEventListener("input", () => void classifyDeployOwner());
  const previewOutput = $("safe-predicted");
  let previewToken = 0;
  const preview = async () => {
    const token = ++previewToken;
    const owners = $<HTMLInputElement>("safe-owners").value.trim();
    if (!owners) {
      previewOutput.textContent = "";
      return;
    }
    try {
      const predicted = await previewSafeAddress();
      if (token === previewToken) previewOutput.textContent = `Predicted Safe address: ${predicted}`;
    } catch (error) {
      if (token === previewToken) previewOutput.textContent = errorMessage(error);
    }
  };
  for (const id of ["safe-owners", "safe-threshold", "safe-salt-nonce"]) {
    $(id).addEventListener("input", () => void preview());
  }
  $("create-safe").addEventListener("click", () => {
    void createSafe().catch((error) => {
      const message = errorMessage(error);
      previewOutput.textContent = message;
      setStatus(message, "error");
    });
  });
  const ownerInput = $<HTMLInputElement>("deploy-owner");
  if (!ownerInput.value) {
    const connected = [...wallets.values()][0]?.provider;
    if (connected) void connected.request({ method: "eth_accounts" }).then((value: unknown) => {
      const accounts = value as string[];
      if (accounts[0] && !ownerInput.value) ownerInput.value = accounts[0];
    }).catch(() => undefined);
  }
}

async function depositEth(event: SubmitEvent) {
  event.preventDefault();
  const amount = parseEther($<HTMLInputElement>("eth-amount").value.trim());
  const key = uint256($<HTMLInputElement>("eth-key").value);
  await runTransaction("Deposit ETH", () => contract(true).depositToKey(key, { value: amount }));
}

function tokenAddress(): string {
  const raw = $<HTMLInputElement>("token-address").value.trim();
  if (!isAddress(raw)) throw new Error("Enter a valid ERC-20 token address.");
  return getAddress(raw);
}

function tokenAmount(): bigint {
  const decimals = Number($<HTMLInputElement>("token-decimals").value);
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 255) throw new Error("Token decimals must be 0–255.");
  return parseUnits($<HTMLInputElement>("erc20-amount").value.trim(), decimals);
}

async function approveToken() {
  const token = tokenAddress();
  const amount = tokenAmount();
  await runTransaction("Approve ERC-20", () => new Contract(token, ERC20_ABI, requireWallet()).approve(requireAddress(), amount));
}

async function depositErc20(event: SubmitEvent) {
  event.preventDefault();
  const token = tokenAddress();
  const key = uint256($<HTMLInputElement>("erc20-key").value);
  const amount = tokenAmount();
  const sourceInput = $<HTMLInputElement>("erc20-source");
  const source = sourceInput.value.trim() || account;
  if (!source || !isAddress(source)) throw new Error("Enter a valid ERC-20 source address.");
  await runTransaction("Deposit ERC-20", () => contract(true).depositErc20(token, key, amount, getAddress(source)));
}

async function withdraw(event: SubmitEvent) {
  event.preventDefault();
  const path = bytes32($<HTMLInputElement>("withdraw-path").value);
  const targets = bytes($<HTMLTextAreaElement>("withdraw-targets").value);
  const blobs = blobList($<HTMLTextAreaElement>("withdraw-blobs").value);
  const proof = bytes($<HTMLTextAreaElement>("withdraw-proof").value);
  if (withdrawAsset.value === "erc20") {
    const rawToken = $<HTMLInputElement>("withdraw-token").value.trim();
    if (!isAddress(rawToken)) throw new Error("Enter a valid withdrawal token address.");
    const token = getAddress(rawToken);
    await runTransaction("Withdraw ERC-20", () => contract(true).widthdrawErc20(token, path, targets, blobs, proof));
  } else {
    await runTransaction("Withdraw ETH", () => contract(true).widthdrawEth(path, targets, blobs, proof));
  }
}

window.addEventListener("eip6963:announceProvider", (event) => {
  const detail = (event as CustomEvent<WalletDetail>).detail;
  if (!detail?.info?.uuid || !detail.provider) return;
  wallets.set(detail.info.uuid, detail);
  renderWallets();
});

walletSelect.addEventListener("change", () => {
  selectedWallet = wallets.get(walletSelect.value);
  connectButton.disabled = !selectedWallet;
});
connectButton.addEventListener("click", () => void connectWallet());
$("deploy-refuje").addEventListener("click", () => void deployRefuje());
wireDeployPanel();
$("refresh-instance").addEventListener("click", () => void refreshInstance());
$("register-key").addEventListener("click", () => void runTransaction("Register public key", () => {
  const key = bytes32($<HTMLInputElement>("eth-key").value);
  return contract(true).registerPubKey(key);
}));
$("eth-deposit-form").addEventListener("submit", (event) => void depositEth(event as SubmitEvent));
$("approve-token").addEventListener("click", () => void approveToken());
$("erc20-deposit-form").addEventListener("submit", (event) => void depositErc20(event as SubmitEvent));
$("withdraw-form").addEventListener("submit", (event) => void withdraw(event as SubmitEvent));
$("clear-log").addEventListener("click", () => {
  activityLog.replaceChildren(Object.assign(document.createElement("li"), { className: "muted", textContent: "No transactions yet." }));
});
withdrawAsset.addEventListener("change", () => withdrawTokenWrap.classList.toggle("hidden", withdrawAsset.value !== "erc20"));

const params = new URLSearchParams(window.location.search);
instanceAddressInput.value = params.get("address") ?? localStorage.getItem("refuje.address") ?? "";
rpcInput.value = params.get("rpc") ?? localStorage.getItem("refuje.rpc") ?? "";
instanceAddressInput.addEventListener("change", () => localStorage.setItem("refuje.address", instanceAddressInput.value.trim()));
rpcInput.addEventListener("change", () => localStorage.setItem("refuje.rpc", rpcInput.value.trim()));

window.dispatchEvent(new Event("eip6963:requestProvider"));
setTimeout(() => {
  renderWallets();
  if (instanceAddressInput.value) void refreshInstance();
}, 250);
