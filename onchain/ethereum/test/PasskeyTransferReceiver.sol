pragma solidity 0.8.38;

import {IERC721Receiver} from "@openzeppelin/contracts/token/ERC721/IERC721Receiver.sol";

contract PasskeyTransferReceiver is IERC721Receiver {
    address private immutable sponsor;
    address private immutable wallet;
    address private immutable collection;

    constructor(address sponsor_, address wallet_, address collection_) {
        sponsor = sponsor_;
        wallet = wallet_;
        collection = collection_;
    }

    function onERC721Received(address operator, address from, uint256, bytes calldata) external view returns (bytes4) {
        require(tx.origin == sponsor && msg.sender == collection && operator == wallet && from == wallet);
        return IERC721Receiver.onERC721Received.selector;
    }
}
