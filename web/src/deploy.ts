import { Contract, ContractFactory, Interface, ZeroAddress, concat, keccak256, toBeHex, zeroPadValue } from "ethers";
import {
  getCompatibilityFallbackHandlerDeployment,
  getProxyFactoryDeployment,
  getSafeSingletonDeployment,
} from "@safe-global/safe-deployments";
import { REFUJE_IMPL_BYTECODE, REFUJE_PROXY_CREATION_CODE } from "./refujeArtifact.ts";

/**
 * Deployment support for the Refuje console (master plan §6.2 T-2.3): RefujeProxy
 * (implementation + owner) through the connected wallet, with Safe-as-owner support
 * mirroring sc's src/safe-owner.ts (ethers port of the same CREATE2 math).
 */

export const DEFAULT_SALT = "refuje";

const SAFE_SETUP_ABI = [
  "function setup(address[] _owners, uint256 _threshold, address to, bytes data, address fallbackHandler, address paymentToken, uint256 payment, address paymentReceiver)",
];
const CREATE_PROXY_ABI = [
  "function createProxyWithNonce(address _singleton, bytes initializer, uint256 saltNonce) returns (address proxy)",
  "function proxyCreationCode() view returns (bytes)",
];

export type SafeAddresses = { singleton: string; proxyFactory: string; fallbackHandler: string };

/** Canonical Safe v1.4.1 addresses for a chain, or null when it has none. */
export function canonicalSafeAddresses(chainId: number): SafeAddresses | null {
  const common = { version: "1.4.1", deploymentType: "canonical" as const, network: String(chainId) };
  const singleton = getSafeSingletonDeployment(common);
  const proxyFactory = getProxyFactoryDeployment(common);
  const fallbackHandler = getCompatibilityFallbackHandlerDeployment(common);
  if (!singleton?.defaultAddress || !proxyFactory?.defaultAddress || !fallbackHandler?.defaultAddress) return null;
  return {
    singleton: singleton.defaultAddress,
    proxyFactory: proxyFactory.defaultAddress,
    fallbackHandler: fallbackHandler.defaultAddress,
  };
}

/** URL overrides (?safefactory=0x…&safesingleton=0x…&safefallback=0x…) win over canonical. */
export function safeAddressesFromSearch(search: string, chainId: number): SafeAddresses | null {
  const params = new URLSearchParams(search);
  const pick = (key: string, canonical: string | undefined): string | undefined => {
    const value = params.get(key)?.trim();
    return value && /^0x[0-9a-fA-F]{40}$/.test(value) ? value : canonical;
  };
  const canonical = canonicalSafeAddresses(chainId);
  const singleton = pick("safesingleton", canonical?.singleton);
  const proxyFactory = pick("safefactory", canonical?.proxyFactory);
  const fallbackHandler = pick("safefallback", canonical?.fallbackHandler);
  if (!singleton || !proxyFactory || !fallbackHandler) return null;
  return { singleton, proxyFactory, fallbackHandler };
}

export function buildSafeSetupInitializer(owners: string[], threshold: number, fallbackHandler: string): string {
  const iface = new Interface(SAFE_SETUP_ABI);
  return iface.encodeFunctionData("setup", [
    owners,
    threshold,
    ZeroAddress,
    "0x",
    fallbackHandler,
    ZeroAddress,
    0,
    ZeroAddress,
  ]);
}

export function buildCreateSafeCalldata(singleton: string, initializer: string, saltNonce: bigint): string {
  const iface = new Interface(CREATE_PROXY_ABI);
  return iface.encodeFunctionData("createProxyWithNonce", [singleton, initializer, saltNonce]);
}

/** CREATE2 address for a SafeProxy; matches SafeProxyFactory 1.4.1 exactly:
 *  salt = keccak256(abi.encodePacked(keccak256(initializer), saltNonce));
 *  initCode = proxyCreationCode() ++ uint256(uint160(singleton)). */
export function predictSafeAddress(
  factory: string,
  singleton: string,
  proxyCreationCode: string,
  initializer: string,
  saltNonce: bigint,
): string {
  const salt = keccak256(concat([keccak256(initializer), zeroPadValue(toBeHex(saltNonce), 32)]));
  const initCode = concat([proxyCreationCode, zeroPadValue(singleton, 32)]);
  const digest = keccak256(concat(["0xff", factory, salt, keccak256(initCode)]));
  return "0x" + digest.slice(-40);
}

/** Parses the panel's salt text: 32-byte hex verbatim, otherwise keccak256 of the text. */
export function saltFromText(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) throw new Error("Salt must not be empty.");
  if (/^0x[0-9a-fA-F]{64}$/.test(trimmed)) return trimmed.toLowerCase();
  return keccak256(new TextEncoder().encode(trimmed));
}

const REFUJE_PROXY_DEPLOY_ABI = ["constructor(address implementation, address owner)"];

/** CREATE2 address of a salted RefujeProxy deployed BY A FACTORY CONTRACT (the
 *  script path — EOAs cannot execute CREATE2, so the panel's plain-CREATE
 *  deployment cannot land here). */
export function predictRefujeProxyAddress(implementation: string, owner: string, salt: string, factory: string): string {
  const iface = new Interface(REFUJE_PROXY_DEPLOY_ABI);
  const initCode = REFUJE_PROXY_CREATION_CODE + iface.encodeDeploy([implementation, owner]).slice(2);
  const digest = keccak256(concat(["0xff", factory, salt, keccak256(initCode)]));
  return "0x" + digest.slice(-40);
}

/** ContractFactory for the real ERC1967Proxy creation code —
 *  RefujeProxy(implementation, owner), plain CREATE from the connected signer.
 *  (The earlier version deployed the implementation bytecode with a phantom
 *  constructor ABI — an unclaimed Refuje, the B-5 footgun.) */
export function refujeProxyFactory(signerOrProvider: unknown): ContractFactory {
  const iface = new Interface(REFUJE_PROXY_DEPLOY_ABI);
  return new ContractFactory(iface, REFUJE_PROXY_CREATION_CODE, signerOrProvider as never);
}

/** The Refuje instance behind the proxy. */
export function refujeAt(address: string, signerOrProvider: unknown): Contract {
  return new Contract(
    address,
    [
      "function owner() view returns (address)",
      "function initialize(address owner)",
      "function registerPubKey(bytes32 key)",
      "function depositToKey(uint256 key) payable",
    ],
    signerOrProvider as never,
  );
}
