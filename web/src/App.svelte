<script lang="ts">
  /**
   * Refuje console (master plan §6.6 T-7.3): the m3-svelte port of the vanilla
   * dashboard. All element ids from the vanilla page are preserved so the
   * Playwright probes keep driving the same surface. Business logic lives in
   * ./deploy.ts (Safe-owner port) and ./railgun.ts (private deployment glue).
   */
  import { onMount } from "svelte";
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
  import { Button, Card } from "m3-svelte";
  import { REFUJE_IMPL_BYTECODE } from "./refujeArtifact.ts";
  import {
    buildCreateSafeCalldata,
    buildSafeSetupInitializer,
    predictSafeAddress,
    refujeProxyFactory,
    safeAddressesFromSearch,
    type SafeAddresses,
  } from "./deploy.ts";
  import { deployViaRailgun, isPrivacySupported } from "./railgun.ts";
  import "./style.css";
  import "m3-svelte-styles";
  import "m3-svelte-recommended-styles";

  const REFUJE_ABI = [
    "function registerPubKey(bytes32 key)",
    "function depositToKey(uint256 key) payable",
    "function depositErc20(address token, uint256 key, uint256 value, address src)",
    "function widthdrawEth(bytes32 path, bytes targets, bytes[] blobs, bytes proof)",
    "function widthdrawErc20(address token, bytes32 path, bytes targets, bytes[] blobs, bytes proof)",
  ] as const;

  const ERC20_ABI = ["function approve(address spender, uint256 amount) returns (bool)"] as const;

  const REFUJE_IMPL_ABI = [] as const;

  const REFUJE_PROXY_DEPLOY_ABI = ["constructor(address implementation, address owner)"];

  interface Eip1193Provider {
    request(args: { method: string; params?: unknown[] }): Promise<unknown>;
    on?: (event: string, listener: (...args: unknown[]) => void) => void;
    removeListener?: (event: string, listener: (...args: unknown[]) => void) => void;
  }

  interface WalletDetail {
    info: { uuid: string; name: string; icon?: string; rdns: string };
    provider: Eip1193Provider;
  }

  // ── state ────────────────────────────────────────────────────────────────────
  let wallets = $state<WalletDetail[]>([]);
  let selectedWallet = $state<WalletDetail | null>(null);
  let browserProvider = $state<BrowserProvider | null>(null);
  let signer = $state<Signer | null>(null);
  let account = $state<string | undefined>(undefined);

  let instanceAddress = $state(localStorage.getItem("refuje.address") ?? "");
  let rpcUrl = $state("");
  let status = $state("Enter an address, then refresh.");
  let statusTone = $state<"normal" | "success" | "error" | "info">("normal");
  let activity = $state<Array<{ message: string; hash?: string }>>([]);

  let owner = $state("");
  let ownerStatus = $state("");
  let executionMode = $state<"wallet" | "railgun">("wallet");

  let safeOwners = $state("");
  let safeThreshold = $state(1);
  let safeSaltNonce = $state(0);
  let safePredicted = $state("");

  let ethKey = $state("");
  let ethAmount = $state("");

  let tokenAddressInput = $state("");
  let tokenDecimals = $state(18);
  let erc20Key = $state("");
  let erc20Amount = $state("");
  let erc20Source = $state("");

  let withdrawAsset = $state<"eth" | "erc20">("eth");
  let withdrawToken = $state("");
  let withdrawPath = $state("");
  let withdrawTargets = $state("");
  let withdrawBlobs = $state("");
  let withdrawProof = $state("");

  let chainIdCache = $state<number | undefined>(undefined);
  let chainIdCachedAt = 0;
  let ownerClassifyToken = 0;
  let safePreviewToken = 0;

  const walletOptions = $derived(wallets);
  const connected = $derived(account !== undefined && browserProvider !== null);

  // ── helpers (ported verbatim from the vanilla console) ──────────────────────
  function setStatus(message: string, tone: "normal" | "success" | "error" | "info" = "normal"): void {
    status = message;
    statusTone = tone;
  }

  function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }

  function addLog(message: string, hash?: string): void {
    activity = [{ message, hash }, ...activity];
  }

  function requireAddress(): string {
    const raw = instanceAddress.trim();
    if (!isAddress(raw)) throw new Error("Enter a valid Refuje contract address.");
    return getAddress(raw);
  }

  function requireWallet(): Signer {
    if (!signer || !account) throw new Error("Connect a wallet first.");
    return signer;
  }

  function readProvider(): BrowserProvider | JsonRpcProvider {
    if (browserProvider) return browserProvider;
    const rpc = rpcUrl.trim();
    if (!rpc) throw new Error("Connect a wallet or enter a read RPC URL.");
    return new JsonRpcProvider(rpc);
  }

  async function currentChainId(): Promise<number> {
    if (chainIdCache !== undefined && Date.now() - chainIdCachedAt < 5 * 60_000) return chainIdCache;
    const provider = browserProvider ?? (rpcUrl.trim() ? new JsonRpcProvider(rpcUrl.trim()) : undefined);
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

  interface TransactionLike {
    wait(): Promise<unknown>;
    hash: string;
  }

  async function runTransaction(label: string, action: () => Promise<TransactionLike> | TransactionLike): Promise<void> {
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

  // ── wallet connection (EIP-6963) ─────────────────────────────────────────────
  onMount(() => {
    const listener = (event: Event): void => {
      const detail = (event as CustomEvent<WalletDetail>).detail;
      if (detail?.info && detail?.provider) {
        wallets = [...wallets.filter((w) => w.info.uuid !== detail.info.uuid), detail];
      }
    };
    window.addEventListener("eip6963:announceProvider", listener);
    window.dispatchEvent(new Event("eip6963:requestProvider"));
    const stored = localStorage.getItem("refuje.address");
    if (stored) void refreshInstance();
    return () => window.removeEventListener("eip6963:announceProvider", listener);
  });

  function chooseWallet(event: Event): void {
    const uuid = (event.currentTarget as HTMLSelectElement).value;
    selectedWallet = wallets.find((w) => w.info.uuid === uuid) ?? null;
  }

  async function connectWallet(): Promise<void> {
    try {
      const chosen = selectedWallet ?? wallets[0];
      if (!chosen) throw new Error("Choose a discovered wallet first.");
      selectedWallet = chosen;
      await chosen.provider.request({ method: "eth_requestAccounts", params: [] });
      browserProvider = new BrowserProvider(chosen.provider as never);
      signer = await browserProvider.getSigner();
      account = await signer.getAddress();
      erc20Source = account;
      chainIdCache = Number((await browserProvider.getNetwork()).chainId);
      chainIdCachedAt = Date.now();
      setStatus(`Connected ${chosen.info.name}.`, "info");
      await refreshInstance();
      if (!owner) prefillOwnerFromWallet();
    } catch (error) {
      setStatus(errorMessage(error), "error");
    }
  }

  function prefillOwnerFromWallet(): void {
    const connectedProvider = wallets[0]?.provider;
    if (!connectedProvider) return;
    void connectedProvider
      .request({ method: "eth_accounts" })
      .then((value: unknown) => {
        const accounts = value as string[];
        if (accounts[0] && !owner) owner = accounts[0];
      })
      .catch(() => undefined);
  }

  async function refreshInstance(): Promise<void> {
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

  // ── deployment (wallet + RAILGUN modes) ─────────────────────────────────────
  async function deployRefuje(): Promise<void> {
    try {
      if (!/^0x[0-9a-fA-F]{40}$/.test(owner.trim())) throw new Error("Enter a valid owner address (wallet or Safe).");
      if (owner.toLowerCase() === "0x" + "0".repeat(40)) throw new Error("The zero address cannot own anything.");
      const railgunMode = executionMode === "railgun";
      if (!window.confirm(railgunMode
        ? `Deploy RefujeProxy privately (ephemeral deployer) with owner ${owner}?`
        : `Deploy RefujeProxy with owner ${owner}?`)) {
        return;
      }
      if (railgunMode) {
        await deployRefujePrivately();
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
  async function deployRefujeWith(activeSigner: Signer, ownerAddress: string): Promise<void> {
    const implFactory = new ContractFactory(REFUJE_IMPL_ABI, REFUJE_IMPL_BYTECODE, activeSigner);
    const deployed = await implFactory.deploy();
    const deployment = deployed.deploymentTransaction();
    if (!deployment) throw new Error("The wallet did not return a deployment transaction.");
    addLog("Refuje implementation submitted", deployment.hash);
    setStatus("Implementation submitted; waiting for confirmation…");
    await deployed.waitForDeployment();
    const implementation = await deployed.getAddress();

    const proxyFactory = refujeProxyFactory(activeSigner);
    const proxy = await proxyFactory.deploy(implementation, ownerAddress);
    const proxyTx = proxy.deploymentTransaction();
    if (!proxyTx) throw new Error("The wallet did not return a proxy deployment transaction.");
    addLog("RefujeProxy deployment submitted", proxyTx.hash);
    setStatus("Proxy submitted; waiting for confirmation…");
    await proxy.waitForDeployment();
    const address = await proxy.getAddress();

    instanceAddress = address;
    localStorage.setItem("refuje.address", address);
    addLog(`RefujeProxy deployed at ${address} (owner ${ownerAddress})`, proxyTx.hash);
    setStatus(`Refuje deployed at ${address}, owned by ${ownerAddress}.`, "success");
  }

  /** RAILGUN mode: fund an ephemeral deployer from the shielded balance, deploy from it, sweep. */
  async function deployRefujePrivately(): Promise<void> {
    if (!selectedWallet?.provider || !account) {
      throw new Error("Connect a wallet first — it signs the RAILGUN derivation (one gasless signature).");
    }
    const chainId = await currentChainId();
    const rpc = rpcUrl.trim();
    if (!rpc) {
      throw new Error("Private deployment needs a read RPC URL — the ephemeral deployer broadcasts through it.");
    }
    await deployViaRailgun({
      chainId,
      rpcUrl: rpc,
      provider: selectedWallet.provider,
      account,
      deploy: (ephemeralSigner) => deployRefujeWith(ephemeralSigner, owner),
      onStatus: (message) => setStatus(`RAILGUN: ${message}`, "info"),
      onStage: (stage, phase) => setStatus(`RAILGUN ${stage}: ${phase}`, "info"),
    });
    await refreshInstance();
    setStatus("Private deployment complete — the deploying wallet never touched the chain.", "success");
  }

  // ── Safe creation & owner classification (T-2.3) ─────────────────────────────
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

  async function readProxyCreationCode(addresses: SafeAddresses): Promise<string> {
    const factory = new Contract(
      addresses.proxyFactory,
      ["function proxyCreationCode() view returns (bytes)"],
      readProvider(),
    );
    return (await factory.proxyCreationCode()) as string;
  }

  async function previewSafeAddress(): Promise<string> {
    const addresses = await requireSafeAddresses();
    requireWallet();
    const owners = parseSafeOwners(safeOwners);
    const threshold = Number(safeThreshold);
    if (!Number.isSafeInteger(threshold) || threshold < 1 || threshold > owners.length) {
      throw new Error(`Threshold must be between 1 and the number of owners (${owners.length}).`);
    }
    const saltNonce = BigInt(safeSaltNonce || "0");
    const initializer = buildSafeSetupInitializer(owners, threshold, addresses.fallbackHandler);
    return predictSafeAddress(
      addresses.proxyFactory,
      addresses.singleton,
      await readProxyCreationCode(addresses),
      initializer,
      saltNonce,
    );
  }

  async function createSafe(): Promise<void> {
    try {
      const addresses = await requireSafeAddresses();
      const wallet = requireWallet() as never;
      const owners = parseSafeOwners(safeOwners);
      const threshold = Number(safeThreshold);
      if (!Number.isSafeInteger(threshold) || threshold < 1 || threshold > owners.length) {
        throw new Error(`Threshold must be between 1 and the number of owners (${owners.length}).`);
      }
      const saltNonce = BigInt(safeSaltNonce || "0");
      const initializer = buildSafeSetupInitializer(owners, threshold, addresses.fallbackHandler);
      const calldata = buildCreateSafeCalldata(addresses.singleton, initializer, saltNonce);
      setStatus("Creating Safe: waiting for wallet…");
      const factory = new Contract(addresses.proxyFactory, [
        "function createProxyWithNonce(address _singleton, bytes initializer, uint256 saltNonce) returns (address proxy)",
      ], wallet);
      const tx = await factory.createProxyWithNonce(addresses.singleton, initializer, saltNonce);
      addLog("Safe creation submitted", tx.hash);
      const receipt = (await tx.wait()) as { status: number };
      void receipt;
      const predicted = predictSafeAddress(
        addresses.proxyFactory,
        addresses.singleton,
        await readProxyCreationCode(addresses),
        initializer,
        saltNonce,
      );
      owner = predicted;
      safePredicted = `Safe deployed at ${predicted} — set as owner.`;
      setStatus(`Safe created at ${predicted} and set as the deployment owner.`, "success");
    } catch (error) {
      const message = errorMessage(error);
      safePredicted = message;
      setStatus(message, "error");
    }
  }

  async function onSafeFieldInput(): Promise<void> {
    const token = ++safePreviewToken;
    if (!safeOwners.trim()) {
      safePredicted = "";
      return;
    }
    try {
      const predicted = await previewSafeAddress();
      if (token === safePreviewToken) safePredicted = `Predicted Safe address: ${predicted}`;
    } catch (error) {
      if (token === safePreviewToken) safePredicted = errorMessage(error);
    }
  }

  async function onOwnerInput(): Promise<void> {
    const token = ++ownerClassifyToken;
    const value = owner.trim();
    if (!value) {
      ownerStatus = "";
      return;
    }
    if (!/^0x[0-9a-fA-F]{40}$/.test(value)) {
      ownerStatus = "Not a valid address.";
      return;
    }
    try {
      const provider = readProvider();
      const code = await provider.getCode(value);
      if (token !== ownerClassifyToken) return;
      if (code === "0x") {
        ownerStatus = "EOA — signs with a private key.";
        return;
      }
      const probe = new Contract(
        value,
        ["function getOwners() view returns (address[])", "function getThreshold() view returns (uint256)"],
        provider,
      );
      const owners: string[] = await probe.getOwners();
      const threshold: bigint = await probe.getThreshold();
      if (token !== ownerClassifyToken) return;
      ownerStatus = `Safe — ${owners.length} owner${owners.length === 1 ? "" : "s"}, threshold ${threshold}. Ownership actions run through its signers.`;
    } catch {
      if (token !== ownerClassifyToken) return;
      ownerStatus = "Contract — not a Safe; make sure it can act as an owner.";
    }
  }

  // ── deposits & withdrawal ────────────────────────────────────────────────────
  async function registerKey(): Promise<void> {
    const key = bytes32(ethKey);
    await runTransaction("Register public key", () => contract(true).registerPubKey(key));
  }

  async function depositEth(): Promise<void> {
    const amount = parseEther(ethAmount.trim());
    const key = uint256(ethKey);
    await runTransaction("Deposit ETH", () => contract(true).depositToKey(key, { value: amount }));
  }

  function tokenAddress(): string {
    const raw = tokenAddressInput.trim();
    if (!isAddress(raw)) throw new Error("Enter a valid ERC-20 token address.");
    return getAddress(raw);
  }

  function tokenAmount(): bigint {
    const decimals = Number(tokenDecimals);
    if (!Number.isInteger(decimals) || decimals < 0 || decimals > 255) throw new Error("Token decimals must be 0–255.");
    return parseUnits(erc20Amount.trim(), decimals);
  }

  async function approveToken(): Promise<void> {
    const token = tokenAddress();
    const amount = tokenAmount();
    await runTransaction("Approve ERC-20", () => new Contract(token, ERC20_ABI, requireWallet()).approve(requireAddress(), amount));
  }

  async function depositErc20(): Promise<void> {
    const token = tokenAddress();
    const key = uint256(erc20Key);
    const amount = tokenAmount();
    const source = erc20Source.trim() || account;
    if (!source || !isAddress(source)) throw new Error("Enter a valid ERC-20 source address.");
    await runTransaction("Deposit ERC-20", () => contract(true).depositErc20(token, key, amount, getAddress(source)));
  }

  async function withdraw(): Promise<void> {
    const path = bytes32(withdrawPath);
    const targets = bytes(withdrawTargets);
    const blobs = blobList(withdrawBlobs);
    const proof = bytes(withdrawProof);
    if (withdrawAsset === "erc20") {
      if (!isAddress(withdrawToken.trim())) throw new Error("Enter a valid withdrawal token address.");
      const token = getAddress(withdrawToken.trim());
      await runTransaction("Withdraw ERC-20", () => contract(true).widthdrawErc20(token, path, targets, blobs, proof));
    } else {
      await runTransaction("Withdraw ETH", () => contract(true).widthdrawEth(path, targets, blobs, proof));
    }
  }

  function onEthDepositSubmit(event: SubmitEvent): void {
    event.preventDefault();
    void depositEth().catch((error) => setStatus(errorMessage(error), "error"));
  }

  function onErc20Submit(event: SubmitEvent): void {
    event.preventDefault();
    void depositErc20().catch((error) => setStatus(errorMessage(error), "error"));
  }

  function onWithdrawSubmit(event: SubmitEvent): void {
    event.preventDefault();
    void withdraw().catch((error) => setStatus(errorMessage(error), "error"));
  }
</script>

<main class="container">
  <header class="hero">
    <p class="eyebrow">REFUJE</p>
    <h1>Payment contract console</h1>
    <p class="muted">Connect a wallet, point at any Refuje deployment, and inspect or submit transactions.</p>
    <div class="wallet-row">
      <select id="wallet-select" aria-label="Wallet" onchange={chooseWallet}>
        {#if walletOptions.length === 0}
          <option value="">Discovering wallets…</option>
        {:else}
          {#each walletOptions as w (w.info.uuid)}
            <option value={w.info.uuid}>{w.info.name}</option>
          {/each}
        {/if}
      </select>
      <Button id="connect-wallet" variant="filled" disabled={walletOptions.length === 0} onclick={() => void connectWallet()}>
        Connect
      </Button>
      <output id="account-output" class="muted">{account ?? "Not connected"}</output>
    </div>
  </header>

  <Card variant="filled" class="card">
    <h2>Choose a deployment</h2>
    <div class="grid two">
      <label>
        Instance address
        <input id="instance-address" type="text" spellcheck="false" placeholder="0x…" bind:value={instanceAddress} />
      </label>
      <label>
        Read RPC URL <span class="muted">(optional when connected)</span>
        <input id="rpc-url" type="url" spellcheck="false" placeholder="https://…" bind:value={rpcUrl} />
      </label>
    </div>
    <Button variant="tonal" id="refresh-instance" onclick={() => void refreshInstance()}>Refresh</Button>
    <div id="instance-status" class="status" class:success={statusTone === "success"} class:error={statusTone === "error"} role="status">{status}</div>
  </Card>

  <Card variant="filled" class="card">
    <p class="eyebrow">DEPLOY</p>
    <h2>Deploy a new Refuje instance</h2>
    <p class="muted">Deploys Refuje behind a proxy with an explicit owner. The owner can be your wallet or a Safe — ownership should outlive the deploy key. The new proxy address becomes the active instance.</p>
    <label for="deploy-owner">Owner</label>
    <input id="deploy-owner" type="text" spellcheck="false" placeholder="0x…" bind:value={owner} oninput={() => void onOwnerInput()} />
    <div id="deploy-owner-status" class="status" role="status">{ownerStatus}</div>
    <details id="create-safe-box">
      <summary>Or create a new Safe to own this deployment</summary>
      <label for="safe-owners">Safe owners (comma-separated addresses)</label>
      <input id="safe-owners" type="text" spellcheck="false" placeholder="0x…, 0x…" bind:value={safeOwners} oninput={() => void onSafeFieldInput()} />
      <label for="safe-threshold">Threshold</label>
      <input id="safe-threshold" type="number" min="1" step="1" bind:value={safeThreshold} oninput={() => void onSafeFieldInput()} />
      <label for="safe-salt-nonce">Salt nonce</label>
      <input id="safe-salt-nonce" type="number" min="0" step="1" bind:value={safeSaltNonce} oninput={() => void onSafeFieldInput()} />
      <div id="safe-predicted" class="status" role="status">{safePredicted}</div>
      <Button variant="tonal" onclick={() => void createSafe()}>Create Safe</Button>
      <p class="muted">Deploys a Safe (v1.4.1 canonical singletons) through SafeProxyFactory and sets it as the owner. Private chains and Anvil need a locally-deployed factory via ?safefactory=0x…&safesingleton=0x…&safefallback=0x…</p>
    </details>
    <label for="deploy-execution-mode">Execution mode</label>
    <select id="deploy-execution-mode" bind:value={executionMode}>
      <option value="wallet">Wallet broadcast (visible)</option>
      <option value="railgun" disabled={!isPrivacySupported(chainIdCache)}>
        RAILGUN private {isPrivacySupported(chainIdCache) ? "(ephemeral deployer)" : "(unsupported on this chain)"}
      </option>
    </select>
    <p id="deploy-privacy-help" class="muted">Private mode funds a throwaway deployer from the shielded balance — the deploying wallet never appears on-chain. One signature derives the RAILGUN credentials; the broadcaster fee is paid in the chain's wrapped base token.</p>
    <p class="muted">Deterministic (salted / CREATE2) proxy deploys are script-only — browsers cannot execute CREATE2 without a factory contract.</p>
    <Button id="deploy-refuje" variant="filled" onclick={() => void deployRefuje()}>Deploy Refuje instance</Button>
  </Card>

  <section class="grid two panels">
    <Card variant="filled" class="card">
      <p class="eyebrow">ETH</p>
      <h2>Register and fund a key</h2>
      <p class="muted">The key is the 32-byte balance key used by the deployment.</p>
      <form id="eth-deposit-form" onsubmit={onEthDepositSubmit}>
        <label>
          Key (bytes32 or uint256)
          <input id="eth-key" required type="text" spellcheck="false" placeholder="0x…" bind:value={ethKey} />
        </label>
        <label>
          Amount (ETH)
          <input id="eth-amount" required type="text" inputmode="decimal" placeholder="0.01" bind:value={ethAmount} />
        </label>
        <div class="actions">
          <Button variant="tonal" type="button" onclick={() => void registerKey().catch((error) => setStatus(errorMessage(error), "error"))}>
            Register public key
          </Button>
          <Button variant="filled" type="submit">Deposit ETH</Button>
        </div>
      </form>
    </Card>

    <Card variant="filled" class="card">
      <p class="eyebrow">ERC-20</p>
      <h2>Approve and fund a key</h2>
      <p class="muted">Enter token decimals explicitly; this works with any ERC-20 instance.</p>
      <form id="erc20-deposit-form" onsubmit={onErc20Submit}>
        <div class="grid two compact">
          <label>
            Token address
            <input id="token-address" required type="text" spellcheck="false" placeholder="0x…" bind:value={tokenAddressInput} />
          </label>
          <label>
            Decimals
            <input id="token-decimals" required type="number" min="0" max="255" bind:value={tokenDecimals} />
          </label>
        </div>
        <label>
          Key (bytes32 or uint256)
          <input id="erc20-key" required type="text" spellcheck="false" placeholder="0x…" bind:value={erc20Key} />
        </label>
        <div class="grid two compact">
          <label>
            Amount (tokens)
            <input id="erc20-amount" required type="text" inputmode="decimal" placeholder="1.0" bind:value={erc20Amount} />
          </label>
          <label>
            Source address
            <input id="erc20-source" required type="text" spellcheck="false" placeholder="Connected account" bind:value={erc20Source} />
          </label>
        </div>
        <div class="actions">
          <Button variant="tonal" type="button" onclick={() => void approveToken().catch((error) => setStatus(errorMessage(error), "error"))}>
            Approve contract
          </Button>
          <Button variant="filled" type="submit">Deposit ERC-20</Button>
        </div>
      </form>
    </Card>
  </section>

  <Card variant="filled" class="card">
    <p class="eyebrow">WITHDRAW</p>
    <h2>Submit a pre-built withdrawal</h2>
    <p class="muted">Proofs are generated by the Refuje client/library. This UI never asks for a private key; paste the finalized calldata pieces below.</p>
    <form id="withdraw-form" onsubmit={onWithdrawSubmit}>
      <div class="grid two compact">
        <label>
          Asset
          <select id="withdraw-asset" bind:value={withdrawAsset}>
            <option value="eth">ETH</option>
            <option value="erc20">ERC-20</option>
          </select>
        </label>
        <label id="withdraw-token-wrap" class:hidden={withdrawAsset !== "erc20"}>
          Token address
          <input id="withdraw-token" type="text" spellcheck="false" placeholder="0x…" bind:value={withdrawToken} />
        </label>
      </div>
      <label>
        Path (bytes32)
        <input id="withdraw-path" required type="text" spellcheck="false" placeholder="0x…" bind:value={withdrawPath} />
      </label>
      <label>
        Targets (bytes)
        <textarea id="withdraw-targets" required spellcheck="false" rows="2" placeholder="0x…" bind:value={withdrawTargets}></textarea>
      </label>
      <label>
        Blobs (one 0x… bytes value per line; blank means [])
        <textarea id="withdraw-blobs" spellcheck="false" rows="3" placeholder="0x…" bind:value={withdrawBlobs}></textarea>
      </label>
      <label>
        Proof (bytes)
        <textarea id="withdraw-proof" required spellcheck="false" rows="4" placeholder="0x…" bind:value={withdrawProof}></textarea>
      </label>
      <Button variant="filled" type="submit">Submit withdrawal</Button>
    </form>
  </Card>

  <Card variant="filled" class="card log-card">
    <p class="eyebrow">ACTIVITY</p>
    <h2>Transaction log</h2>
    <Button variant="tonal" onclick={() => (activity = [])}>Clear</Button>
    <ol id="activity-log" class="activity-log">
      {#if activity.length === 0}
        <li class="muted">No transactions yet.</li>
      {:else}
        {#each activity as entry (entry.message + String(entry.hash))}
          <li>
            {entry.message}
            {#if entry.hash}
              <a href={`https://etherscan.io/tx/${entry.hash}`} target="_blank" rel="noreferrer">{entry.hash}</a>
            {/if}
          </li>
        {/each}
      {/if}
    </ol>
  </Card>
</main>

<footer>
  <span>Refuje console</span>
  <a href="https://eips.ethereum.org/EIPS/eip-6963" target="_blank" rel="noreferrer">EIP-6963 wallet discovery</a>
</footer>
