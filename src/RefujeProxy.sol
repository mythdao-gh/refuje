import {ERC1967Proxy} from "openzeppelin-contracts/contracts/proxy/ERC1967/ERC1967Proxy.sol";
contract RefujeProxy is ERC1967Proxy{
    constructor(address implementation, address owner) ERC1967Proxy(implementation, abi.encodeWithSignature("initialize(address)",owner)){

    }
}