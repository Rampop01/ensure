// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// Stand-in for QoreChain's precompiles in local tests. A "signature" is valid
/// when it equals keccak256(keccak256(pubkey, message)): the contract logic, not
/// ML-DSA itself, is what these tests check. Real ML-DSA-87 runs on testnet.
contract MockPQC {
    struct Key {
        bool registered;
        uint8 alg;
        bytes pubkey;
        bool proven;
    }

    mapping(address => Key) internal keys;

    function setKey(address a, bool registered, bytes memory pubkey, bool proven) external {
        keys[a] = Key(registered, 1, pubkey, proven);
    }

    function pqcVerify(bytes calldata pubkey, bytes calldata signature, bytes calldata message)
        external
        pure
        returns (bool)
    {
        return keccak256(signature) == keccak256(abi.encodePacked(keccak256(abi.encodePacked(pubkey, message))));
    }

    function pqcKeyStatus(address a) external view returns (bool, uint8, bytes memory, bool) {
        Key memory k = keys[a];
        return (k.registered, k.alg, k.pubkey, k.proven);
    }
}
