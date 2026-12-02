pragma solidity 0.8.38;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {IERC721Receiver} from "@openzeppelin/contracts/token/ERC721/IERC721Receiver.sol";
import {IERC721Errors} from "@openzeppelin/contracts/interfaces/draft-IERC6093.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import {TarotCards} from "./TarotCards.sol";

contract DMXSaleControllerV2 is Ownable2Step, ReentrancyGuardTransient, IERC721Receiver {
    uint256 public constant MAX_QUANTITY = 15;
    TarotCards public immutable collection;
    bool public saleOpen;
    uint16[] private pool;
    uint256 public PRICE;
    address public allocationOperator;
    uint256 public allocatedCount;
    mapping(bytes32 => uint256[]) private orderAllocations;
    mapping(uint256 => bytes32) public allocationOrderOf;

    error UnsupportedChain();
    error InvalidAddress();
    error InvalidPool();
    error CollectionUnavailable();
    error SaleClosed();
    error InvalidQuantity();
    error InsufficientSupply();
    error WrongPayment();
    error InvalidPrice();
    error UnexpectedToken();
    error WithdrawalFailed();
    error OwnershipRenunciationDisabled();
    error UnauthorizedAllocator();
    error InvalidOrder();
    error AllocationQuantityMismatch();

    event SaleOpenUpdated(bool open);
    event PriceUpdated(uint256 previousPrice, uint256 newPrice);
    event CardsPurchased(address indexed buyer, uint256[] cardIds);
    event ProceedsWithdrawn(address indexed recipient, uint256 amount);
    event AllocationOperatorUpdated(address indexed operator);
    event PaidOrderAllocated(bytes32 indexed orderId, uint256[] cardIds);

    constructor(address collection_, address admin_, uint256[] memory cardIds, uint256 unitPriceWei) Ownable(admin_) {
        if (block.chainid != 1 && block.chainid != 11155111 && block.chainid != 31337) revert UnsupportedChain();
        if (collection_.code.length == 0 || admin_ == collection_ || admin_ == address(this)) revert InvalidAddress();
        collection = TarotCards(collection_);
        uint256 ceiling = collection.INITIAL_CARDS();
        if (ceiling > type(uint16).max || cardIds.length == 0 || cardIds.length > ceiling) revert InvalidPool();
        uint256 previous;
        for (uint256 i; i < cardIds.length; ++i) {
            uint256 id = cardIds[i];
            if (id <= previous || id > ceiling || collection.issued(id)) revert InvalidPool();
            pool.push(uint16(id));
            previous = id;
        }
        _setPrice(unitPriceWei);
    }

    function remaining() external view returns (uint256) {
        return pool.length;
    }

    function ownedCards(address wallet, uint256[] calldata cardIds) external view returns (uint256[] memory owned) {
        if (cardIds.length > 45) revert InvalidQuantity();
        owned = new uint256[](cardIds.length);
        uint256 count;
        uint256 ceiling = collection.INITIAL_CARDS();
        for (uint256 i; i < cardIds.length; ++i) {
            uint256 id = cardIds[i];
            if (id == 0 || id > ceiling) continue;
            try collection.ownerOf(id) returns (address holder) {
                if (holder == wallet) owned[count++] = id;
            } catch (bytes memory reason) {
                if (bytes4(reason) != IERC721Errors.ERC721NonexistentToken.selector) revert CollectionUnavailable();
            }
        }
        assembly ("memory-safe") { mstore(owned, count) }
    }

    function buy(uint256 quantity) external payable nonReentrant {
        if (!saleOpen) revert SaleClosed();
        if (quantity == 0 || quantity > MAX_QUANTITY) revert InvalidQuantity();
        if (quantity > pool.length) revert InsufficientSupply();
        if (msg.value != PRICE * quantity) revert WrongPayment();

        uint256[] memory cardIds = _draw(quantity, bytes32(0));
        collection.mintTo(address(this), cardIds);
        for (uint256 i; i < quantity; ++i) {
            collection.safeTransferFrom(address(this), msg.sender, cardIds[i]);
        }
        emit CardsPurchased(msg.sender, cardIds);
    }

    function setAllocationOperator(address operator) external onlyOwner {
        if (operator == address(this) || operator == address(collection)) revert InvalidAddress();
        allocationOperator = operator;
        emit AllocationOperatorUpdated(operator);
    }

    function allocatedCards(bytes32 orderId) external view returns (uint256[] memory) {
        return orderAllocations[orderId];
    }

    function allocatePaidOrder(bytes32 orderId, uint256 quantity) external nonReentrant returns (uint256[] memory cardIds) {
        if (msg.sender != allocationOperator) revert UnauthorizedAllocator();
        if (orderId == bytes32(0)) revert InvalidOrder();
        cardIds = orderAllocations[orderId];
        if (cardIds.length != 0) {
            if (cardIds.length != quantity) revert AllocationQuantityMismatch();
            return cardIds;
        }
        if (!saleOpen) revert SaleClosed();
        if (quantity == 0 || quantity > MAX_QUANTITY) revert InvalidQuantity();
        if (quantity > pool.length) revert InsufficientSupply();
        if (collection.owner() != address(this) || collection.pendingOwner() != address(0)
            || collection.mintingPaused()) revert CollectionUnavailable();
        cardIds = _draw(quantity, orderId);
        orderAllocations[orderId] = cardIds;
        allocatedCount += quantity;
        for (uint256 i; i < quantity; ++i) allocationOrderOf[cardIds[i]] = orderId;
        emit PaidOrderAllocated(orderId, cardIds);
    }

    function _draw(uint256 quantity, bytes32 orderId) private returns (uint256[] memory cardIds) {
        cardIds = new uint256[](quantity);
        bytes32 seed = orderId == bytes32(0)
            ? keccak256(abi.encode(block.prevrandao, block.number, msg.sender, pool.length))
            : keccak256(abi.encode(block.prevrandao, block.number, msg.sender, pool.length, orderId));
        for (uint256 i; i < quantity; ++i) {
            uint256 length = pool.length;
            uint256 index = uint256(keccak256(abi.encode(seed, i))) % length;
            uint256 cardId = pool[index];
            if (collection.issued(cardId)) revert InvalidPool();
            cardIds[i] = cardId;
            pool[index] = pool[length - 1];
            pool.pop();
        }
    }

    function onERC721Received(address operator, address from, uint256, bytes calldata) external view returns (bytes4) {
        if (msg.sender != address(collection) || operator != address(this) || from != address(0)) revert UnexpectedToken();
        return IERC721Receiver.onERC721Received.selector;
    }

    function releaseReceipts(address recipient, uint256[] calldata cardIds) external onlyOwner nonReentrant {
        if (recipient == address(0) || recipient == address(this) || recipient == address(collection)) revert InvalidAddress();
        if (cardIds.length == 0 || cardIds.length > collection.MAX_BATCH_SIZE()) revert InvalidQuantity();
        for (uint256 i; i < cardIds.length; ++i) {
            collection.safeTransferFrom(address(this), recipient, collection.receiptTokenId(cardIds[i]));
        }
    }

    function withdrawProceeds(address payable recipient) external onlyOwner nonReentrant {
        if (recipient == address(0) || recipient == address(this) || recipient == address(collection)) revert InvalidAddress();
        uint256 amount = address(this).balance;
        if (amount == 0) return;
        (bool success,) = recipient.call{value: amount}("");
        if (!success) revert WithdrawalFailed();
        emit ProceedsWithdrawn(recipient, amount);
    }

    function acceptCollectionOwnership() external onlyOwner {
        collection.acceptOwnership();
    }

    function transferCollectionOwnership(address nextOwner) external onlyOwner {
        if (nextOwner == address(this) || nextOwner == address(collection)) revert InvalidAddress();
        saleOpen = false;
        emit SaleOpenUpdated(false);
        collection.transferOwnership(nextOwner);
    }

    function setPrice(uint256 unitPriceWei) external onlyOwner {
        _setPrice(unitPriceWei);
    }

    function _setPrice(uint256 unitPriceWei) private {
        if (unitPriceWei == 0 || unitPriceWei > type(uint256).max / MAX_QUANTITY) revert InvalidPrice();
        uint256 previousPrice = PRICE;
        PRICE = unitPriceWei;
        emit PriceUpdated(previousPrice, unitPriceWei);
    }

    function setSaleOpen(bool open) external onlyOwner {
        if (open) {
            if (PRICE == 0) revert InvalidPrice();
            if (collection.owner() != address(this) || collection.pendingOwner() != address(0)
                || collection.mintingPaused() || pool.length == 0) revert CollectionUnavailable();
            for (uint256 i; i < pool.length; ++i) {
                if (collection.issued(pool[i])) revert InvalidPool();
            }
        }
        saleOpen = open;
        emit SaleOpenUpdated(open);
    }

    function setRenderer(address renderer) external onlyOwner {
        collection.setRenderer(renderer);
    }

    function refreshMetadata(uint256 firstId, uint256 lastId) external onlyOwner {
        collection.refreshMetadata(firstId, lastId);
    }

    function refreshContractMetadata() external onlyOwner {
        collection.refreshContractMetadata();
    }

    function setQuoteSigner(address signer) external onlyOwner {
        collection.setQuoteSigner(signer);
    }

    function setMintingPaused(bool paused) external onlyOwner {
        collection.setMintingPaused(paused);
    }

    function setRedemptionsPaused(bool paused) external onlyOwner {
        collection.setRedemptionsPaused(paused);
    }

    function registerRedemptionConfig(address primary, address secondary, uint16 secondaryBps)
        external onlyOwner returns (uint256)
    {
        return collection.registerRedemptionConfig(primary, secondary, secondaryBps);
    }

    function renounceOwnership() public view override onlyOwner {
        revert OwnershipRenunciationDisabled();
    }
}
