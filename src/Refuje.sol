pragma solidity ^0.8.37;
import {IERC20} from "openzeppelin-contracts/contracts/token/ERC20/IERC20.sol";
import {ERC1967Utils} from "openzeppelin-contracts/contracts/proxy/ERC1967/ERC1967Utils.sol";
import {Initializable} from "openzeppelin-contracts-upgradeable/contracts/proxy/utils/Initializable.sol";
import {OwnableUpgradeable} from "openzeppelin-contracts-upgradeable/contracts/access/OwnableUpgradeable.sol";
contract Refuje is Initializable, OwnableUpgradeable{
    mapping(uint256 => uint256) keyBalances;
    mapping(address => mapping(uint256 => uint256)) keyErc20Balances;
    mapping(uint248 => uint256) nullifiers;
    mapping(uint248 => uint256) pubKeys;
    error NeedBalance(uint256);
    function initialize(address owner) public initializer{
        __Ownable_init(owner);
    }
    function upgrade(address newStoreImplementation, bytes calldata data) external onlyOwner{
        ERC1967Utils.upgradeToAndCall(newStoreImplementation, data);
    }
    function registerPubKey(bytes32 key) external {
        uint256 nullifier = uint256(key);
        pubKeys[uint248(nullifier >> 8)] |= 1 << (nullifier & 255);
    }
    function depositToKey(uint256 key) external payable {
        keyBalances[key] += msg.value;
    }
    function depositErc20(
        IERC20 token,
        uint256 key,
        uint256 value,
        address src
    ) external {
        require(token.transferFrom(src, address(this), value));
        keyErc20Balances[address(token)][key] += value;
    }
    function widthdrawDeriveKey(
        bytes32 hash,
        bytes32 path,
        bytes calldata proof
    ) internal returns (bytes32) {
        bytes memory a = new bytes(32 * 512);
        for (uint256 i = 0; i < 512; i++) {
            bool x = (uint8(hash[(i >> 4) & 31]) >> ((i >> 1) & 7)) & 1 ==
                uint8(i & 1);
            bytes memory data = new bytes(32);
            for (uint256 j = 0; j < 32; j++) data[j] = proof[i * 32 + j];
            if (x) {
                data = abi.encodePacked(keccak256(data));
            }
            for (uint256 j = 0; j < 32; j++) a[i * 32 + j] = data[j];
        }
        bytes memory b = new bytes(32 * 64);
        for (uint256 i = 0; i < 64; i++) {
            bytes memory d = new bytes(32 * 8);
            for (uint256 j = 0; j < 32 * 8; j++) d[j] = a[j + i * 32 * 8];
            bytes32 h = keccak256(d);
            for (uint256 j = 0; j < 32; j++) b[i * 32 + j] = h[j];
        }
        bytes memory c = new bytes(32 * 8);
        for (uint256 i = 0; i < 8; i++) {
            bytes memory d = new bytes(32 * 8);
            for (uint256 j = 0; j < 32 * 8; j++) d[j] = b[j + i * 32 * 8];
            bytes32 h = keccak256(d);
            for (uint256 j = 0; j < 32; j++) c[i * 32 + j] = h[j];
        }

        bytes32 root = keccak256(c);
        uint256 nullifier = uint256(root);
        require(
            nullifiers[uint248(nullifier >> 8)] & (1 << (nullifier & 255)) == 0,
            "nullified"
        );
        require(
            pubKeys[uint248(nullifier >> 8)] & (1 << (nullifier & 255)) != 0,
            "not registered"
        );
        nullifiers[uint248(nullifier >> 8)] |= 1 << (nullifier & 255);
        for (uint256 i = 0; i < 256; i++) {
            bool x = (uint8(path[i >> 3]) >> (i & 7)) & 1 != 0;
            if (x) {
                root = keccak256(
                    abi.encodePacked(bytes32(proof[(i + 512) * 32:]), root)
                );
            } else {
                root = keccak256(
                    abi.encodePacked(root, bytes32(proof[(i + 512) * 32:]))
                );
            }
        }
        return root;
    }
    function widthdrawMeta(
        bytes32 path,
        bytes calldata targets,
        bytes[] calldata blobs,
        bytes calldata proof,
        bytes memory prefix,
        bytes memory meta,
        function(bytes memory, bytes32, uint256, bool) internal balances,
        function(bytes memory, address, uint256, uint8) internal payout
    ) internal {
        bytes32 thash = keccak256(abi.encodePacked(prefix, meta, targets));
        bytes32 tpath = keccak256(abi.encodePacked(prefix, meta, path));
        bytes32 key = widthdrawDeriveKey(thash, tpath, proof);
        widthdrawSettle(key, targets, blobs, meta, balances, payout);
    }
    function widthdrawSettle(
        bytes32 key,
        bytes calldata targets,
        bytes[] calldata blobs,
        bytes memory meta,
        function(bytes memory, bytes32, uint256, bool) internal balances,
        function(bytes memory, address, uint256, uint8) internal payout
    ) internal {
        uint256 j = 0;
        for (uint256 i = 0; i < targets.length; i += 64) {
            uint256 k = uint256(bytes32(targets[i:(i + 32)]));
            uint256 fee = k >> 7;
            balances(meta, key, fee, true);
            payout(meta, msg.sender, fee, 0);
            k -= fee;
            bool targetIsKey = false;
            for (uint256 j2 = i + 52; j2 < i + 63; j2++) {
                if (targets[j2] != 0) {
                    targetIsKey = true;
                }
            }
            if (!targetIsKey) {
                uint8 flags = uint8(targets[i + 63]);
                address target = address(bytes20(targets[(i + 32):(i + 52)]));
                if (flags & 0x40 != 0)
                    require(target == msg.sender, "sender check");
                balances(meta, key, k, true);
                // (bool success, ) = target.call{value: k}("");
                payout(meta, target, k, flags & 0x1);
                if (flags & 0x80 != 0) {
                    i += 32;
                    require(
                        keccak256(blobs[j]) ==
                            bytes32(targets[(i + 32):(i + 64)]),
                        "blob check"
                    );
                    j += 1;
                    (address contract_, bytes1 flags2, bytes memory data) = abi
                        .decode(blobs[j - 1], (address, bytes1, bytes));
                    (bool success, bytes memory result) = contract_.call(data);
                    require(success, "worked");
                }
            } else {
                balances(meta, key, k, true);
                balances(meta, bytes32(targets[(i + 32):(i + 64)]), k, false);
            }
        }
    }
    function ethBalances(
        bytes memory meta,
        bytes32 key,
        uint256 amount,
        bool charge
    ) internal {
        if (charge) {
            uint256 balance = keyBalances[uint256(key)];
            if (balance < amount) revert NeedBalance(amount - balance);
            keyBalances[uint256(key)] = balance - amount;
        } else {
            keyBalances[uint256(key)] += amount;
        }
    }
    function ethPayout(
        bytes memory meta,
        address target,
        uint256 amount,
        uint8 flags
    ) internal {
        (bool success, ) = target.call{value: amount}("");
        require(success, "payout");
    }
    function ercBalances(
        bytes memory meta,
        bytes32 key,
        uint256 amount,
        bool charge
    ) internal {
        IERC20 token = IERC20(address(bytes20(meta)));
        if (charge) {
            uint256 balance = keyErc20Balances[address(token)][uint256(key)];
            if (balance < amount) revert NeedBalance(amount - balance);
            keyErc20Balances[address(token)][uint256(key)] = balance - amount;
        } else {
            keyErc20Balances[address(token)][uint256(key)] += amount;
        }
    }
    function ercPayout(
        bytes memory meta,
        address target,
        uint256 amount,
        uint8 flags
    ) internal {
        IERC20 token = IERC20(address(bytes20(meta)));
        if (flags & 1 == 0) {
            require(token.transfer(target, amount), "payout");
        } else {
            require(token.approve(target, amount), "payout");
        }
    }
    function widthdrawEth(
        bytes32 path,
        bytes calldata targets,
        bytes[] calldata blobs,
        bytes calldata proof
    ) external {
        widthdrawMeta(
            path,
            targets,
            blobs,
            proof,
            "pay",
            "",
            ethBalances,
            ethPayout
        );
    }
    function widthdrawErc20(
        IERC20 token,
        bytes32 path,
        bytes calldata targets,
        bytes[] calldata blobs,
        bytes calldata proof
    ) external {
        widthdrawMeta(
            path,
            targets,
            blobs,
            proof,
            "pay20",
            abi.encodePacked(address(token)),
            ercBalances,
            ercPayout
        );
    }
}
