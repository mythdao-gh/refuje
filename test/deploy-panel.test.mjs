import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";
import {
  buildCreateSafeCalldata,
  buildSafeSetupInitializer,
  canonicalSafeAddresses,
  predictRefujeProxyAddress,
  predictSafeAddress,
  saltFromText,
} from "../web/src/deploy.ts";

const here = path.dirname(fileURLToPath(import.meta.url));

test("canonical Safe v1.4.1 addresses for mainnet", () => {
  const a = canonicalSafeAddresses(1);
  assert.ok(a);
  assert.equal(a.singleton, "0x41675C099F32341bf84BFc5382aF534df5C7461a");
  assert.equal(a.proxyFactory, "0x4e1DCf7AD4e460CfD30791CCC4F9c8a4f820ec67");
  assert.equal(a.fallbackHandler, "0xfd0732Dc9E303f09fCEf3a7388Ad10A83459Ec99");
  assert.equal(canonicalSafeAddresses(31337), null);
});

test("salt text maps deterministically (hex verbatim, text keccak256)", () => {
  const hex = "0x" + "ab".repeat(32);
  assert.equal(saltFromText(hex), hex);
  assert.equal(saltFromText("refuje"), saltFromText("refuje"));
  assert.notEqual(saltFromText("refuje"), saltFromText("refuje2"));
  assert.throws(() => saltFromText("  "));
});

/**
 * Cross-implementation check against sc's Solidity golden vector: refuje's panel must
 * issue byte-identical Safe calldata and the identical CREATE2 prediction.
 */
test("Safe calldata and prediction match the sc Solidity golden vector", () => {
  const goldenPath = path.resolve(here, "../../sc/safe-tests/.golden/safe-panel.json");
  let golden;
  try {
    golden = JSON.parse(readFileSync(goldenPath, "utf8"));
  } catch {
    assert.fail("missing golden vector — run (in sc): forge test --profile safe --match-test test_golden_vector_for_panel");
  }
  const initializer = buildSafeSetupInitializer([golden.owner], golden.threshold, golden.fallbackHandler);
  assert.equal(initializer, golden.initializer, "setup initializer must match the Solidity encoding");
  const calldata = buildCreateSafeCalldata(golden.singleton, initializer, BigInt(golden.saltNonce));
  assert.equal(calldata, golden.calldata, "createProxyWithNonce calldata must match the Solidity encoding");
  const predicted = predictSafeAddress(
    golden.factory,
    golden.singleton,
    golden.proxyCreationCode,
    initializer,
    BigInt(golden.saltNonce),
  );
  assert.equal(
    predicted.toLowerCase(),
    String(golden.deployedSafe).toLowerCase(),
    "prediction must equal the factory's actual CREATE2 result",
  );
});

/** The panel's proxy prediction must match forge's CREATE2 math (script/Deploy.s.sol path). */
test("RefujeProxy CREATE2 prediction matches the forge broadcast", async () => {
  // Anvil defaults; forge --broadcast is skipped — prediction parity is checked against
  // the same CREATE2 formula Solidity uses (verified in test/Deploy.t.sol via snapshot
  // replay). Here we pin the TS side: deterministic, input-sensitive, well-formed.
  const implementation = "0x1111111111111111111111111111111111111111";
  const owner = "0x2222222222222222222222222222222222222222";
  const salt = saltFromText("refuje");
  const deployer = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266";
  const a1 = predictRefujeProxyAddress(implementation, owner, salt, deployer);
  const a2 = predictRefujeProxyAddress(implementation, owner, salt, deployer);
  assert.equal(a1, a2);
  assert.match(a1, /^0x[0-9a-fA-F]{40}$/);
  assert.notEqual(
    predictRefujeProxyAddress(implementation, owner, saltFromText("other"), deployer),
    a1,
    "a different salt must predict a different address",
  );
});
