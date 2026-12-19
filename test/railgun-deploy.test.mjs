import test from "node:test";
import assert from "node:assert/strict";

/**
 * deployPrivately composition tests (T-2.4): the shared fund → deploy → sweep
 * choreography in @mythdao/contract-api/dist/host-railgun.js, driven by a fake funding
 * source and a recording ephemeral deployer. The RAILGUN engine itself is
 * exercised by contract-api's own unit tests and (later) the harness e2e.
 */
const { deployPrivately } = await import("@mythdao/contract-api/host-railgun");

/** A FundingSource stand-in that records its calls. */
function fakeFunding(opts = {}) {
  const calls = { funded: [], shields: [] };
  return {
    calls,
    async *fund(to, amount) {
      calls.funded.push({ to, amount });
      yield { phase: "prepared" };
      yield { phase: "submitted", txHash: "0xfundtx" };
      return { phase: "confirmed", txHash: "0xfundtx" };
    },
    async buildNativeShield(amount, from) {
      calls.shields.push({ amount, from });
      return { to: "0x000000000000000000000000000000000000dEaD", data: "0xshield", value: amount };
    },
  };
}

function fakeEphemeral() {
  const sent = [];
  return {
    sent,
    address: "0xephemeral0000000000000000000000000000000",
    async sendTransaction(tx) {
      sent.push(tx);
      return "0xsweeptx";
    },
  };
}

function fakePublicClient(balance) {
  return {
    getBalance: async () => balance,
  };
}

const FUND = 10_000_000_000_000_000n; // 0.01 native
const RESERVE = 1_000_000_000_000_000n; // 0.001 native sweep reserve

test("deployPrivately: fund events stream, deploy runs from the ephemeral address, sweep shields the dust", async () => {
  const funding = fakeFunding();
  const ephemeral = fakeEphemeral();
  const stages = [];
  const deployed = [];

  await deployPrivately(
    { funding, publicClient: fakePublicClient(3_000_000_000_000_000n) },
    {
      fundAmount: FUND,
      ephemeral,
      deploy: async (deployer) => {
        deployed.push(deployer);
        stages.push(["deploy", "ran"]);
      },
    },
    (stage, phase) => stages.push([stage, phase]),
  );

  assert.deepEqual(funding.calls.funded, [{ to: ephemeral.address, amount: FUND }]);
  assert.deepEqual(deployed, [ephemeral.address]);
  // sweep: balance 0.003 - reserve 0.001 = 0.002 shielded back via the ephemeral wallet
  assert.deepEqual(funding.calls.shields, [{ amount: 2_000_000_000_000_000n, from: ephemeral.address }]);
  assert.equal(ephemeral.sent.length, 1);
  assert.equal(ephemeral.sent[0].to, "0x000000000000000000000000000000000000dEaD");
  assert.equal(ephemeral.sent[0].value, 2_000_000_000_000_000n);
  const sweep = stages.filter(([s]) => s === "sweep");
  assert.deepEqual(sweep, [["sweep", "confirmed"]]);
});

test("deployPrivately: balance at or below the reserve skips the sweep", async () => {
  const funding = fakeFunding();
  const ephemeral = fakeEphemeral();
  const stages = [];

  await deployPrivately(
    { funding, publicClient: fakePublicClient(RESERVE) },
    { fundAmount: FUND, ephemeral, deploy: async () => undefined },
    (stage, phase) => stages.push([stage, phase]),
  );

  assert.deepEqual(funding.calls.shields, []);
  assert.deepEqual(stages.filter(([s]) => s === "sweep"), []);
});

test("deployPrivately: a failed deploy still sweeps (finally), a failed fund throws without deploying", async () => {
  const ephemeral = fakeEphemeral();

  // deploy throws → sweep still runs (dust returned), error propagates
  const fundingA = fakeFunding();
  await assert.rejects(
    deployPrivately(
      { funding: fundingA, publicClient: fakePublicClient(5_000_000_000_000_000n) },
      {
        fundAmount: FUND,
        ephemeral,
        deploy: async () => {
          throw new Error("deploy boom");
        },
      },
    ),
    /deploy boom/,
  );
  assert.equal(fundingA.calls.shields.length, 1, "sweep still shields the dust after a failed deploy");

  // fund reports failure → error propagates, deploy never runs
  const fundingB = {
    calls: { funded: [], shields: [] },
    // eslint-disable-next-line require-yield
    async *fund() {
      yield { phase: "prepared" };
      throw Object.assign(new Error("fund boom"), { phase: "failed" });
    },
    async buildNativeShield() {
      throw new Error("unreachable");
    },
  };
  let deployedRan = false;
  await assert.rejects(
    deployPrivately(
      { funding: fundingB, publicClient: fakePublicClient(0n) },
      { fundAmount: FUND, ephemeral, deploy: async () => { deployedRan = true; } },
    ),
    /fund boom/,
  );
  assert.equal(deployedRan, false, "deploy must not run when funding fails");
});
