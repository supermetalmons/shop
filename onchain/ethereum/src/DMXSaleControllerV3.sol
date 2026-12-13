pragma solidity 0.8.38;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {IERC721Receiver} from "@openzeppelin/contracts/token/ERC721/IERC721Receiver.sol";
import {IERC721Errors} from "@openzeppelin/contracts/interfaces/draft-IERC6093.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import {MerkleProof} from "@openzeppelin/contracts/utils/cryptography/MerkleProof.sol";
import {DMXSaleControllerV2} from "./DMXSaleControllerV2.sol";
import {TarotCards} from "./TarotCards.sol";

contract DMXSaleControllerV3 is Ownable2Step, ReentrancyGuardTransient, IERC721Receiver {
    struct Tier {
        bytes32 root;
        uint256 unitPriceWei;
        uint256 cap;
        bool enabled;
        uint256 used;
    }

    struct TierEdit {
        uint256 tierId;
        bytes32 root;
        uint256 unitPriceWei;
        uint256 cap;
        bool enabled;
    }

    uint256 public constant MAX_QUANTITY = 15;
    uint256 public constant TIER_COUNT = 8;
    uint256 private constant MAX_SALE_CARDS = 499;
    DMXSaleControllerV2 public immutable predecessor;
    bytes32 public immutable originalPoolHash;
    bytes32 public initialPoolHash;
    uint256 public initialCount;
    TarotCards public immutable collection;
    bool public saleOpen;
    uint16[] private pool;
    uint256 public PRICE;
    address public allocationOperator;
    uint256 public allocatedCount;
    mapping(bytes32 => uint256[]) private orderAllocations;
    mapping(uint256 => bytes32) public allocationOrderOf;

    uint256 public pricingRevision;
    uint256 public discountAllowance = 1;
    uint256 public maxDiscountedMints;
    uint256 public totalDiscountedMints;
    bool public discountsPaused = true;
    mapping(address => uint256) public discountUsed;
    Tier[TIER_COUNT] private _tiers;

    error AlreadyInitialized();
    error InvalidDiscountConfig();
    error StaleRevision();
    error DiscountInactive();
    error InvalidDiscountProof();
    error DiscountAllowanceExceeded();
    error DiscountCapExceeded();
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

    event InventoryInitialized(bytes32 indexed freeHash, uint256 count);
    event PricingUpdated(
        uint256 indexed revision, uint256 unitPriceWei, uint256 walletAllowance, uint256 totalCap, bool paused
    );
    event TierUpdated(uint256 indexed tierId, bytes32 root, uint256 unitPriceWei, uint256 cap, bool enabled);
    event DiscountApplied(
        address indexed buyer, uint256 tierId, uint256 revision, uint256 quantity, uint256 unitPriceWei, bytes32 cardIdsHash
    );
    event SaleOpenUpdated(bool open);
    event PriceUpdated(uint256 previousPrice, uint256 newPrice);
    event CardsPurchased(address indexed buyer, uint256[] cardIds);
    event ProceedsWithdrawn(address indexed recipient, uint256 amount);
    event AllocationOperatorUpdated(address indexed operator);
    event PaidOrderAllocated(bytes32 indexed orderId, uint256[] cardIds);

    constructor(
        address predecessor_, address admin_, bytes32 originalPoolHash_, uint256 unitPriceWei_, address allocator_
    ) Ownable(admin_) {
        if (block.chainid != 1 && block.chainid != 11155111 && block.chainid != 31337) revert UnsupportedChain();
        if (predecessor_.code.length == 0 || admin_ == predecessor_ || admin_ == address(this)) revert InvalidAddress();
        predecessor = DMXSaleControllerV2(predecessor_);
        collection = predecessor.collection();
        if (address(collection).code.length == 0 || admin_ == address(collection)) revert InvalidAddress();
        if (collection.owner() != predecessor_) revert CollectionUnavailable();
        if (originalPoolHash_ == bytes32(0)) revert InvalidPool();
        originalPoolHash = originalPoolHash_;
        _setAllocationOperator(allocator_);
        _setTerms(unitPriceWei_, discountAllowance, maxDiscountedMints, discountsPaused);
    }

    function initializeAcceptAndOpen(uint256[] calldata originalIds, bytes32 expectedFreeHash) external onlyOwner {
        _initialize(originalIds, expectedFreeHash, address(this));
        collection.acceptOwnership();
        _open();
    }

    function initializeFromV2(uint256[] calldata originalIds, bytes32 expectedFreeHash) external onlyOwner {
        _initialize(originalIds, expectedFreeHash, address(0));
    }

    function _initialize(uint256[] calldata originalIds, bytes32 expectedFreeHash, address expectedPending) private {
        if (initialCount != 0) revert AlreadyInitialized();
        if (predecessor.saleOpen() || collection.owner() != address(predecessor)
            || collection.pendingOwner() != expectedPending) revert CollectionUnavailable();
        uint256 count = predecessor.remaining();
        if (count == 0 || count > originalIds.length || originalIds.length > MAX_SALE_CARDS
            || keccak256(abi.encode(originalIds)) != originalPoolHash) revert InvalidPool();

        uint256[] memory free = new uint256[](count);
        uint256 ceiling = collection.INITIAL_CARDS();
        uint256 previous;
        uint256 allocated;
        uint256 next;
        for (uint256 i; i < originalIds.length; ++i) {
            uint256 id = originalIds[i];
            if (id <= previous || id > ceiling || id > type(uint16).max) revert InvalidPool();
            previous = id;
            if (predecessor.allocationOrderOf(id) != bytes32(0)) {
                ++allocated;
            } else if (!collection.issued(id)) {
                if (next == count) revert InvalidPool();
                free[next++] = id;
            }
        }
        if (next != count || predecessor.allocatedCount() != allocated
            || keccak256(abi.encode(free)) != expectedFreeHash) revert InvalidPool();
        for (uint256 i; i < count; ++i) pool.push(uint16(free[i]));
        initialCount = count;
        initialPoolHash = expectedFreeHash;
        emit InventoryInitialized(expectedFreeHash, count);
    }

    function _validateInventory() private view {
        bool untouched = pool.length == initialCount;
        if (pool.length == 0 || (untouched && (predecessor.saleOpen() || predecessor.remaining() != initialCount))) {
            revert InvalidPool();
        }
        for (uint256 i; i < pool.length; ++i) {
            uint256 id = pool[i];
            if (collection.issued(id) || (untouched && predecessor.allocationOrderOf(id) != bytes32(0))) revert InvalidPool();
        }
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

    function discountState(address wallet) external view returns (
        uint256 revision, uint256 allowance, uint256 used, uint256 totalCap, uint256 totalUsed,
        bool paused, Tier[TIER_COUNT] memory tiers
    ) {
        return (pricingRevision, discountAllowance, discountUsed[wallet], maxDiscountedMints,
            totalDiscountedMints, discountsPaused, _tiers);
    }

    function buy(uint256 quantity) external payable nonReentrant {
        _checkQuantity(quantity);
        _purchase(quantity, PRICE);
    }

    function buyDiscounted(uint256 quantity, uint256 tierId, uint256 expectedRevision, bytes32[] calldata proof)
        external payable nonReentrant
    {
        _checkQuantity(quantity);
        if (pricingRevision != expectedRevision) revert StaleRevision();
        if (discountsPaused || tierId >= TIER_COUNT || !_tiers[tierId].enabled) revert DiscountInactive();
        Tier storage tier = _tiers[tierId];
        bytes32 leaf = keccak256(bytes.concat(keccak256(abi.encode(block.chainid, address(this), tierId, msg.sender))));
        if (!MerkleProof.verifyCalldata(proof, tier.root, leaf)) revert InvalidDiscountProof();

        uint256 used = discountUsed[msg.sender] + quantity;
        if (used > discountAllowance) revert DiscountAllowanceExceeded();
        if (tier.used + quantity > tier.cap || totalDiscountedMints + quantity > maxDiscountedMints) {
            revert DiscountCapExceeded();
        }
        discountUsed[msg.sender] = used;
        tier.used += quantity;
        totalDiscountedMints += quantity;
        uint256 price = tier.unitPriceWei;
        uint256[] memory cardIds = _purchase(quantity, price);
        emit DiscountApplied(msg.sender, tierId, expectedRevision, quantity, price, keccak256(abi.encode(cardIds)));
    }

    function _checkQuantity(uint256 quantity) private view {
        if (!saleOpen) revert SaleClosed();
        if (quantity == 0 || quantity > MAX_QUANTITY) revert InvalidQuantity();
        if (quantity > pool.length) revert InsufficientSupply();
    }

    function _purchase(uint256 quantity, uint256 price) private returns (uint256[] memory cardIds) {
        if (msg.value != price * quantity) revert WrongPayment();
        cardIds = _draw(quantity, bytes32(0));
        collection.mintTo(address(this), cardIds);
        for (uint256 i; i < quantity; ++i) {
            collection.safeTransferFrom(address(this), msg.sender, cardIds[i]);
        }
        emit CardsPurchased(msg.sender, cardIds);
    }

    function setAllocationOperator(address operator) external onlyOwner {
        _setAllocationOperator(operator);
    }

    function _setAllocationOperator(address operator) private {
        if (operator == address(this) || operator == address(collection) || operator == address(predecessor)
            || operator == owner()) revert InvalidAddress();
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
        _checkQuantity(quantity);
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
        if (collection.owner() != address(predecessor) || collection.pendingOwner() != address(this)
            || pool.length != initialCount) revert CollectionUnavailable();
        _validateInventory();
        collection.acceptOwnership();
    }

    function transferCollectionOwnership(address nextOwner) external onlyOwner {
        if (nextOwner == address(this) || nextOwner == address(collection)) revert InvalidAddress();
        if (nextOwner == address(predecessor) && pool.length != initialCount) revert InvalidPool();
        saleOpen = false;
        emit SaleOpenUpdated(false);
        collection.transferOwnership(nextOwner);
    }

    function setSaleOpen(bool open) external onlyOwner {
        if (open) {
            _validateInventory();
            _open();
        } else {
            saleOpen = false;
            emit SaleOpenUpdated(false);
        }
    }

    function _open() private {
        if (collection.owner() != address(this) || collection.pendingOwner() != address(0)
            || collection.mintingPaused()) revert CollectionUnavailable();
        saleOpen = true;
        emit SaleOpenUpdated(true);
    }

    function setPrice(uint256 unitPriceWei) external onlyOwner {
        _setTerms(unitPriceWei, discountAllowance, maxDiscountedMints, discountsPaused);
    }

    function setDiscountLimits(uint256 walletAllowance, uint256 totalCap) external onlyOwner {
        _setTerms(PRICE, walletAllowance, totalCap, discountsPaused);
    }

    function setDiscountsPaused(bool paused) external onlyOwner {
        _setTerms(PRICE, discountAllowance, maxDiscountedMints, paused);
    }

    function setTier(uint256 tierId, bytes32 root, uint256 unitPriceWei, uint256 cap, bool enabled) external onlyOwner {
        _editTier(tierId, root, unitPriceWei, cap, enabled);
        _setTerms(PRICE, discountAllowance, maxDiscountedMints, discountsPaused);
    }

    function configure(
        uint256 expectedRevision, uint256 unitPriceWei, uint256 walletAllowance,
        uint256 totalCap, bool paused, TierEdit[] calldata edits
    ) external onlyOwner {
        if (pricingRevision != expectedRevision) revert StaleRevision();
        if (edits.length > TIER_COUNT) revert InvalidDiscountConfig();
        uint256 seen;
        for (uint256 i; i < edits.length; ++i) {
            TierEdit calldata edit = edits[i];
            uint256 bit = 1 << edit.tierId;
            if (seen & bit != 0) revert InvalidDiscountConfig();
            seen |= bit;
            _editTier(edit.tierId, edit.root, edit.unitPriceWei, edit.cap, edit.enabled);
        }
        _setTerms(unitPriceWei, walletAllowance, totalCap, paused);
    }

    function _editTier(uint256 tierId, bytes32 root, uint256 price, uint256 cap, bool enabled) private {
        if (tierId >= TIER_COUNT || cap > MAX_SALE_CARDS || cap < _tiers[tierId].used
            || (enabled && (root == bytes32(0) || price == 0 || cap == 0))) revert InvalidDiscountConfig();
        Tier storage tier = _tiers[tierId];
        tier.root = root;
        tier.unitPriceWei = price;
        tier.cap = cap;
        tier.enabled = enabled;
        emit TierUpdated(tierId, root, price, cap, enabled);
    }

    function _setTerms(uint256 price, uint256 walletAllowance, uint256 totalCap, bool paused) private {
        if (price == 0 || price > type(uint256).max / MAX_QUANTITY) revert InvalidPrice();
        if (walletAllowance > MAX_SALE_CARDS || totalCap > MAX_SALE_CARDS
            || totalCap < totalDiscountedMints) revert InvalidDiscountConfig();
        for (uint256 i; i < TIER_COUNT; ++i) {
            if (_tiers[i].enabled && _tiers[i].unitPriceWei >= price) revert InvalidDiscountConfig();
        }
        if (price != PRICE) emit PriceUpdated(PRICE, price);
        PRICE = price;
        discountAllowance = walletAllowance;
        maxDiscountedMints = totalCap;
        discountsPaused = paused;
        emit PricingUpdated(++pricingRevision, price, walletAllowance, totalCap, paused);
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
