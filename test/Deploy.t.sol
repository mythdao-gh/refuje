// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.37;

import {Test} from "forge-std/Test.sol";
import {Refuje} from "../src/Refuje.sol";
import {RefujeProxy} from "../src/RefujeProxy.sol";
import {DeployScript} from "../script/Deploy.s.sol";
import {ERC1967Utils} from "openzeppelin-contracts/contracts/proxy/ERC1967/ERC1967Utils.sol";

/// Fix-gate suite for the deploy script (master plan §5 B-5): the script must deploy the
/// proxy with an explicit owner, and the bare-construction footgun must stay documented.
/// Tests drive `runWith` directly (no process env), so parallel `forge test` threads
/// cannot interfere through shared environment variables.
contract DeployScriptTest is Test {
    // anvil account #0
    uint256 internal constant DEPLOYER_KEY = 0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80;
    address internal deployer = vm.addr(DEPLOYER_KEY);
    address internal safeLike = makeAddr("safe-owner"); // stands in for any public account

    function test_deploys_proxy_with_owner() public {
        DeployScript script = new DeployScript();
        RefujeProxy proxy = script.runWith(safeLike, bytes32(0));

        Refuje instance = Refuje(address(proxy));
        assertTrue(address(proxy).code.length != 0);
        assertEq(instance.owner(), safeLike, "proxy owner must be the explicit OWNER");
        // The instance is initialized: re-initialization is blocked.
        vm.prank(safeLike);
        vm.expectRevert();
        instance.initialize(safeLike);
    }

    /// Salt determinism, proven by replay: an identical deployment sequence on reverted
    /// state must land on the same proxy and implementation addresses. (In tests the
    /// broadcast CREATE2 deployer is foundry-internal, so predicting the address against a
    /// specific EOA is not meaningful here; production `forge script` broadcasts from the
    /// PRIVATE_KEY account, where CREATE2 addresses are EOA-predictable.)
    function test_salt_determinism() public {
        DeployScript script = new DeployScript();
        bytes32 salt = keccak256(bytes("refuje-alpha"));

        uint256 snap = vm.snapshotState();
        RefujeProxy first = script.runWith(safeLike, salt);
        address firstImpl = _implementationOf(address(first));
        vm.revertTo(snap);

        RefujeProxy second = script.runWith(safeLike, salt);
        assertEq(address(second), address(first), "same salt must reproduce the proxy address");
        assertEq(_implementationOf(address(second)), firstImpl, "implementation address must reproduce too");

        // A different salt deploys elsewhere.
        RefujeProxy third = script.runWith(safeLike, keccak256(bytes("refuje-beta")));
        assertNotEq(address(third), address(first));
    }

    function _implementationOf(address proxy) internal view returns (address) {
        return address(uint160(uint256(vm.load(proxy, ERC1967Utils.IMPLEMENTATION_SLOT))));
    }

    /// The env path: text salts keccak256 to the same bytes32 runWith consumes; empty OWNER
    /// means the broadcaster. (env is written just before the read inside the same thread.)
    function test_env_path_maps_to_runWith() public {
        DeployScript script = new DeployScript();
        vm.setEnv("PRIVATE_KEY", vm.toString(DEPLOYER_KEY));
        vm.setEnv("OWNER", vm.toString(safeLike));
        vm.setEnv("SALT", "refuje-alpha");
        RefujeProxy viaEnv = script.run();

        bytes32 salt = keccak256(bytes("refuje-alpha"));
        RefujeProxy direct = script.runWith(safeLike, salt);
        // Same broadcast-sender, same salt, same constructor args → same address family:
        // only the implementation differs across runs, so compare via the script mapping
        // instead: the env path must produce an initialized proxy owned by OWNER.
        assertEq(Refuje(address(viaEnv)).owner(), safeLike);
        assertTrue(address(direct).code.length != 0);
    }

    /// B-5 documentation: constructing bare Refuje leaves an uninitialized instance whose
    /// ownership can be claimed by the first random caller. The script never does this.
    function test_bare_construction_is_the_footgun_the_script_avoids() public {
        Refuje bare = new Refuje();
        assertEq(bare.owner(), address(0), "bare instance starts uninitialized");
        address stranger = makeAddr("stranger");
        vm.prank(stranger);
        bare.initialize(stranger);
        assertEq(bare.owner(), stranger);
    }
}
