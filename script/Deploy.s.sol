// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.37;

import {Script} from "forge-std/Script.sol";
import {console2} from "forge-std/console2.sol";
import {Refuje} from "../src/Refuje.sol";
import {RefujeProxy} from "../src/RefujeProxy.sol";

/// Deploys Refuje behind its proxy with an explicit owner.
///
/// The owner must be a public account the deployer trusts to hold the keys — an EOA or,
/// recommended, a multisig such as a Safe proxy address (set OWNER). Deploying a bare
/// `new Refuje()` is deliberately unsupported: an uninitialized instance lets the first
/// random caller claim ownership.
///
/// OWNER — initial owner; empty or unset means the broadcaster.
/// SALT  — optional CREATE2 salt for the proxy (32-byte hex used as-is, otherwise keccak256'd).
contract DeployScript is Script {
    function run() external returns (RefujeProxy proxy) {
        uint256 deployerKey = vm.envUint("PRIVATE_KEY");
        string memory ownerText = vm.envOr("OWNER", string(""));
        address owner = bytes(ownerText).length == 0 ? vm.addr(deployerKey) : vm.parseAddress(ownerText);
        bytes32 salt = _saltFrom(vm.envOr("SALT", string("")));
        return runWith(owner, salt);
    }

    /// Direct entrypoint: same deployment, explicit owner and salt (empty salt = CREATE, not
    /// CREATE2). Used by tests and programmatic callers; keeps env out of the hot path.
    function runWith(address owner, bytes32 salt) public returns (RefujeProxy proxy) {
        vm.startBroadcast();

        Refuje implementation = new Refuje();
        if (salt != bytes32(0)) {
            proxy = new RefujeProxy{salt: salt}(address(implementation), owner);
            console2.log("proxy salt", vm.toString(salt));
        } else {
            proxy = new RefujeProxy(address(implementation), owner);
        }

        vm.stopBroadcast();

        if (owner.code.length != 0) {
            console2.log("owner is a contract (e.g. a Safe); make sure its signers control it");
        }
        console2.log("Refuje implementation", address(implementation));
        console2.log("Refuje proxy", address(proxy));
        console2.log("owner", owner);
    }

    function _saltFrom(string memory text) public pure returns (bytes32) {
        bytes memory b = bytes(text);
        if (b.length == 0) return bytes32(0);
        if (b.length == 66 && b[0] == "0" && b[1] == "x") {
            return vm.parseBytes32(text);
        }
        return keccak256(b);
    }
}
