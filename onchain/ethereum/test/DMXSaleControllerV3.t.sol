pragma solidity 0.8.38;

import {IERC721Receiver} from "@openzeppelin/contracts/token/ERC721/IERC721Receiver.sol";
import {DMXSaleControllerV2} from "../src/DMXSaleControllerV2.sol";
import {DMXSaleControllerV3} from "../src/DMXSaleControllerV3.sol";
import {TarotCards} from "../src/TarotCards.sol";
import {DMXTestSupport} from "./DMXTestSupport.sol";
import {Vm} from "./TestSupport.sol";

contract DMXTierBuyer is IERC721Receiver {
    bool private reject;
    uint256 public delivered;

    function purchase(DMXSaleControllerV3 sale, bool reject_) external payable {
        reject = reject_;
        sale.buyDiscounted{value: msg.value}(2, 0, sale.pricingRevision(), new bytes32[](0));
    }

    function onERC721Received(address operator, address, uint256, bytes calldata) external returns (bytes4) {
        (bool success, bytes memory reason) = operator.call(abi.encodeCall(DMXSaleControllerV3.buy, (1)));
        require(!success && bytes4(reason) == bytes4(keccak256("ReentrancyGuardReentrantCall()")));
        ++delivered;
        require(!reject || delivered < 2);
        return IERC721Receiver.onERC721Received.selector;
    }
}

abstract contract DMXV3TestSupport is DMXTestSupport {
    uint256 internal constant PRICE = 0.13 ether;
    uint256 internal constant OFFER = 0.065 ether;
    address internal constant ALLOCATOR = address(0xA110CA7E);
    DMXSaleControllerV2 internal old;
    DMXSaleControllerV3 internal sale;
    uint256[] internal ids;

    function setUp() public virtual override {
        super.setUp();
        _deploy(32);
        vm.deal(ALICE, 100 ether);
        vm.deal(BOB, 100 ether);
    }

    function _hash(uint256[] memory values) internal pure returns (bytes32) {
        return keccak256(abi.encode(values));
    }

    function _deploy(uint256 count) internal {
        ids = _range(2, count);
        old = new DMXSaleControllerV2(address(token), address(this), ids, PRICE);
        token.transferOwnership(address(old));
        old.acceptCollectionOwnership();
        old.setAllocationOperator(ALLOCATOR);
        old.setSaleOpen(true);
        sale = new DMXSaleControllerV3(address(old), address(this), _hash(ids), PRICE, ALLOCATOR);
    }

    function _open() internal {
        old.transferCollectionOwnership(address(sale));
        sale.initializeAcceptAndOpen(ids, _hash(ids));
    }

    function _leaf(uint256 tier, address wallet) internal view returns (bytes32) {
        return keccak256(bytes.concat(keccak256(abi.encode(block.chainid, address(sale), tier, wallet))));
    }

    function _buy(uint256 quantity, uint256 tier, uint256 price, address wallet) internal {
        uint256 revision = sale.pricingRevision();
        vm.prank(wallet);
        sale.buyDiscounted{value: quantity * price}(quantity, tier, revision, new bytes32[](0));
    }
}

contract DMXSaleControllerV3MigrationTest is DMXV3TestSupport {
    function testStartsClosedAndCannotAcceptBeforeInitialization() public {
        assertFalse(sale.saleOpen());
        assertEq(sale.remaining(), 0);
        assertEq(sale.initialCount(), 0);
        assertEq(sale.initialPoolHash(), bytes32(0));
        assertEq(sale.originalPoolHash(), _hash(ids));
        assertEq(address(sale.collection()), address(token));
        assertEq(address(sale.predecessor()), address(old));
        assertEq(sale.allocationOperator(), ALLOCATOR);
        assertEq(sale.pricingRevision(), 1);
        assertEq(sale.discountAllowance(), 1);
        assertTrue(sale.discountsPaused());
        vm.expectRevert(DMXSaleControllerV3.InvalidPool.selector);
        sale.setSaleOpen(true);
        vm.expectRevert(DMXSaleControllerV3.CollectionUnavailable.selector);
        sale.initializeFromV2(ids, _hash(ids));
        old.setSaleOpen(false);
        vm.expectRevert(DMXSaleControllerV3.CollectionUnavailable.selector);
        sale.initializeAcceptAndOpen(ids, _hash(ids));
        old.transferCollectionOwnership(address(sale));
        vm.expectRevert(DMXSaleControllerV3.CollectionUnavailable.selector);
        sale.initializeFromV2(ids, _hash(ids));
        vm.expectRevert(DMXSaleControllerV3.InvalidPool.selector);
        sale.acceptCollectionOwnership();
        assertEq(token.owner(), address(old));
    }

    function testAtomicSwitchPreservesPaidClaimsBurnedCardsReceiptsAndProceeds() public {
        old.setRedemptionsPaused(false);
        vm.prank(ALICE);
        old.buy{value: PRICE * 2}(2);
        uint256[] memory nativeIds = old.ownedCards(ALICE, ids);
        _redeem(_one(nativeIds[0]), new uint256[](0), _quote(ALICE, ALICE, 1, 0, 0));
        _absent(nativeIds[0]);
        vm.prank(ALLOCATOR);
        uint256[] memory paid = old.allocatePaidOrder(bytes32(uint256(1)), 2);
        _claim(BOB, paid[0]);
        bytes memory pending = _authorize(BOB, paid[1], block.timestamp + 600);
        uint256[] memory free = new uint256[](28);
        uint256 count;
        for (uint256 i; i < ids.length; ++i) {
            uint256 id = ids[i];
            if (id != nativeIds[0] && id != nativeIds[1] && id != paid[0] && id != paid[1]) free[count++] = id;
        }
        old.transferCollectionOwnership(address(sale));
        assertFalse(old.saleOpen());
        sale.initializeAcceptAndOpen(ids, _hash(free));
        assertTrue(sale.saleOpen());
        assertEq(token.owner(), address(sale));
        assertEq(token.pendingOwner(), address(0));
        assertEq(sale.initialCount(), 28);
        assertEq(sale.initialPoolHash(), _hash(free));
        assertEq(sale.allocatedCount(), 0);
        assertEq(sale.allocationOrderOf(paid[1]), bytes32(0));
        assertEq(sale.allocatedCards(bytes32(uint256(1))).length, 0);
        _sameIds(old.allocatedCards(bytes32(uint256(1))), paid);
        assertEq(token.ownerOf(token.receiptTokenId(nativeIds[0])), address(old));
        assertEq(token.ownerOf(token.receiptTokenId(nativeIds[1])), address(old));
        assertEq(address(old).balance, 2 * PRICE);
        _sameIds(sale.ownedCards(ALICE, ids), _one(nativeIds[1]));
        token.claimTo(BOB, paid[1], block.timestamp + 600, pending);
        assertEq(token.ownerOf(token.receiptTokenId(paid[1])), BOB);
        _claim(BOB, 777);
        _sameIds(sale.ownedCards(BOB, _one(777)), _one(777));
        _redeem(_one(nativeIds[1]), _one(778), _quote(ALICE, ALICE, 2, 0, 0));
        assertEq(token.ownerOf(778), ALICE);
        assertEq(sale.remaining(), 28);
        vm.startPrank(BOB);
        sale.buy{value: 15 * PRICE}(15);
        sale.buy{value: 13 * PRICE}(13);
        vm.stopPrank();
        for (uint256 i; i < free.length; ++i) {
            assertEq(token.ownerOf(free[i]), BOB);
            assertEq(token.ownerOf(token.receiptTokenId(free[i])), address(sale));
        }
        assertEq(sale.remaining(), 0);
        assertEq(token.ownerOf(token.receiptTokenId(paid[0])), BOB);
        old.releaseReceipts(TREASURY1, nativeIds);
        old.withdrawProceeds(payable(TREASURY1));
        assertEq(TREASURY1.balance, 2 * PRICE);
        assertEq(token.ownerOf(token.receiptTokenId(nativeIds[0])), TREASURY1);
        vm.expectRevert(DMXSaleControllerV2.CollectionUnavailable.selector);
        old.setSaleOpen(true);
    }

    function testInterruptedAtomicImportCanRetryWithoutAnyPartialHandoff() public {
        old.transferCollectionOwnership(address(sale));
        vm.prank(BOB);
        vm.expectRevert();
        sale.initializeAcceptAndOpen(ids, _hash(ids));
        vm.expectRevert(DMXSaleControllerV3.InvalidPool.selector);
        sale.initializeAcceptAndOpen(_range(3, 32), _hash(ids));
        vm.expectRevert(DMXSaleControllerV3.InvalidPool.selector);
        sale.initializeAcceptAndOpen(ids, bytes32(uint256(9)));
        old.setMintingPaused(true);
        vm.expectRevert(DMXSaleControllerV3.CollectionUnavailable.selector);
        sale.initializeAcceptAndOpen(ids, _hash(ids));
        assertEq(token.owner(), address(old));
        assertEq(token.pendingOwner(), address(sale));
        assertEq(sale.initialCount(), 0);
        assertEq(sale.remaining(), 0);
        old.setMintingPaused(false);
        sale.initializeAcceptAndOpen(ids, _hash(ids));
        vm.expectRevert(DMXSaleControllerV3.AlreadyInitialized.selector);
        sale.initializeAcceptAndOpen(ids, _hash(ids));
        vm.expectRevert(DMXSaleControllerV3.AlreadyInitialized.selector);
        sale.initializeFromV2(ids, _hash(ids));
    }

    function testStagedSwitchAllowsPaidClaimsBetweenChecks() public {
        vm.prank(ALLOCATOR);
        uint256[] memory paid = old.allocatePaidOrder(bytes32(uint256(2)), 1);
        uint256[] memory free = new uint256[](31);
        uint256 count;
        for (uint256 i; i < ids.length; ++i) if (ids[i] != paid[0]) free[count++] = ids[i];
        old.setSaleOpen(false);
        sale.initializeFromV2(ids, _hash(free));
        assertFalse(sale.saleOpen());
        old.transferCollectionOwnership(address(sale));
        _claim(BOB, paid[0]);
        sale.acceptCollectionOwnership();
        assertFalse(sale.saleOpen());
        sale.setSaleOpen(true);
        assertEq(sale.remaining(), 31);
        assertEq(token.ownerOf(paid[0]), BOB);
    }

    function testStagedSwitchRejectsInterveningV2Allocation() public {
        old.setSaleOpen(false);
        sale.initializeFromV2(ids, _hash(ids));
        old.setSaleOpen(true);
        vm.prank(ALLOCATOR);
        old.allocatePaidOrder(bytes32(uint256(2)), 1);
        old.transferCollectionOwnership(address(sale));
        vm.expectRevert(DMXSaleControllerV3.InvalidPool.selector);
        sale.acceptCollectionOwnership();
        old.transferCollectionOwnership(address(0));
        old.setSaleOpen(true);
        assertEq(old.remaining(), 31);
    }

    function testStagedOpeningRejectsChangedIssuance() public {
        old.setSaleOpen(false);
        sale.initializeFromV2(ids, _hash(ids));
        old.transferCollectionOwnership(address(sale));
        sale.acceptCollectionOwnership();
        _claim(BOB, 3);
        vm.expectRevert(DMXSaleControllerV3.InvalidPool.selector);
        sale.setSaleOpen(true);
    }

    function testOnlyUnusedPoolCanReturnToV2() public {
        _open();
        sale.transferCollectionOwnership(address(old));
        old.acceptCollectionOwnership();
        old.setSaleOpen(true);
        assertFalse(sale.saleOpen());
        old.transferCollectionOwnership(address(sale));
        sale.acceptCollectionOwnership();
        sale.setSaleOpen(true);
        vm.prank(ALLOCATOR);
        sale.allocatePaidOrder(bytes32(uint256(3)), 1);
        vm.expectRevert(DMXSaleControllerV3.InvalidPool.selector);
        sale.transferCollectionOwnership(address(old));
        sale.transferCollectionOwnership(BOB);
        assertFalse(sale.saleOpen());
        vm.prank(BOB);
        token.acceptOwnership();
        assertEq(token.owner(), BOB);
    }

    function testInvalidPoolAndSoldOutPredecessor() public {
        uint256[] memory unsorted = _range(2, 32);
        unsorted[1] = 2;
        DMXSaleControllerV3 invalid =
            new DMXSaleControllerV3(address(old), address(this), _hash(unsorted), PRICE, ALLOCATOR);
        old.setSaleOpen(false);
        vm.expectRevert(DMXSaleControllerV3.InvalidPool.selector);
        invalid.initializeFromV2(unsorted, _hash(unsorted));
        old.setSaleOpen(true);
        vm.startPrank(ALLOCATOR);
        old.allocatePaidOrder(bytes32(uint256(1)), 15);
        old.allocatePaidOrder(bytes32(uint256(2)), 15);
        old.allocatePaidOrder(bytes32(uint256(3)), 2);
        vm.stopPrank();
        old.transferCollectionOwnership(address(sale));
        vm.expectRevert(DMXSaleControllerV3.InvalidPool.selector);
        sale.initializeAcceptAndOpen(ids, _hash(new uint256[](0)));
    }

    function testFuzzPartitionMixedPurchasesAndClaims(uint8 a, uint8 b, uint8 c) public {
        uint256 nativeCount = uint256(a % 15) + 1;
        uint256 paidCount = uint256(b % 15) + 1;
        uint256 claimedCount = uint256(c) % (paidCount + 1);
        vm.prank(ALICE);
        old.buy{value: PRICE * nativeCount}(nativeCount);
        vm.prank(ALLOCATOR);
        uint256[] memory paid = old.allocatePaidOrder(bytes32(uint256(99)), paidCount);
        for (uint256 i; i < claimedCount; ++i) _claim(BOB, paid[i]);
        old.transferCollectionOwnership(address(sale));

        uint256[] memory free = new uint256[](ids.length - nativeCount - paidCount);
        uint256 next;
        for (uint256 i; i < ids.length; ++i) {
            uint256 id = ids[i];
            if (token.issued(id)) continue;
            bool reserved;
            for (uint256 j; j < paid.length; ++j) if (id == paid[j]) reserved = true;
            if (!reserved) free[next++] = id;
        }
        sale.initializeAcceptAndOpen(ids, _hash(free));
        for (uint256 i = claimedCount; i < paid.length; ++i) _claim(BOB, paid[i]);
        assertEq(sale.remaining() + nativeCount + old.allocatedCount(), ids.length);
        assertEq(token.balanceOf(BOB), paidCount * 2);
        assertEq(token.balanceOf(address(old)), nativeCount);
    }

    function testFullPoolAtomicImportFitsGasBudget() public {
        token = new TarotCards(address(this), vm.addr(SIGNER_KEY), address(renderer));
        _deploy(499);
        old.transferCollectionOwnership(address(sale));
        uint256[] memory original = ids;
        bytes32 digest = _hash(original);
        uint256 beforeGas = gasleft();
        sale.initializeAcceptAndOpen(original, digest);
        assertTrue(beforeGas - gasleft() < 16_777_216);
        assertEq(sale.remaining(), 499);
        assertTrue(sale.saleOpen());
    }
}

contract DMXSaleControllerV3DiscountTest is DMXV3TestSupport {
    function setUp() public override {
        super.setUp();
        _open();
        DMXSaleControllerV3.TierEdit[] memory edits = new DMXSaleControllerV3.TierEdit[](2);
        edits[0] = DMXSaleControllerV3.TierEdit(0, _leaf(0, ALICE), OFFER, 5, true);
        edits[1] = DMXSaleControllerV3.TierEdit(7, _leaf(7, ALICE), OFFER + 1, 8, true);
        sale.configure(1, PRICE, 3, 10, false, edits);
    }

    function _expectDiscountError(bytes4 reason, uint256 quantity, uint256 tier, uint256 revision, uint256 payment) private {
        vm.prank(ALICE);
        vm.expectRevert(reason);
        sale.buyDiscounted{value: payment}(quantity, tier, revision, new bytes32[](0));
    }

    function testDiscountReceiptEventAndStateRead() public {
        vm.recordLogs();
        _buy(2, 0, OFFER, ALICE);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        Vm.Log memory purchase = logs[logs.length - 2];
        Vm.Log memory discount = logs[logs.length - 1];
        assertEq(purchase.emitter, address(sale));
        assertEq(purchase.topics[0], keccak256("CardsPurchased(address,uint256[])"));
        assertEq(purchase.topics[1], bytes32(uint256(uint160(ALICE))));
        uint256[] memory bought = abi.decode(purchase.data, (uint256[]));
        assertEq(bought.length, 2);
        for (uint256 i; i < bought.length; ++i) {
            assertEq(token.ownerOf(bought[i]), ALICE);
            assertEq(token.ownerOf(token.receiptTokenId(bought[i])), address(sale));
        }
        assertEq(discount.emitter, address(sale));
        assertEq(discount.topics.length, 2);
        assertEq(discount.topics[0], keccak256("DiscountApplied(address,uint256,uint256,uint256,uint256,bytes32)"));
        assertEq(discount.topics[1], purchase.topics[1]);
        assertEq(keccak256(discount.data), keccak256(abi.encode(0, 2, 2, OFFER, _hash(bought))));
        (uint256 revision, uint256 allowance, uint256 used, uint256 totalCap, uint256 totalUsed,
            bool paused, DMXSaleControllerV3.Tier[8] memory tiers) = sale.discountState(ALICE);
        assertEq(revision, 2);
        assertEq(allowance, 3);
        assertEq(used, 2);
        assertEq(totalCap, 10);
        assertEq(totalUsed, 2);
        assertFalse(paused);
        assertEq(tiers[0].used, 2);
        assertEq(tiers[0].root, _leaf(0, ALICE));
        assertEq(tiers[0].unitPriceWei, OFFER);
        assertEq(tiers[0].cap, 5);
        assertTrue(tiers[0].enabled);
        assertEq(tiers[7].used, 0);
        assertFalse(tiers[1].enabled);
        assertEq(address(sale).balance, OFFER * 2);
    }

    function testAllowanceSharedAcrossTiersAndPreservedAcrossEdits() public {
        _buy(2, 0, OFFER, ALICE);
        _expectDiscountError(DMXSaleControllerV3.DiscountAllowanceExceeded.selector, 2, 7, 2, 2 * (OFFER + 1));
        _buy(1, 7, OFFER + 1, ALICE);
        sale.setDiscountLimits(1, 10);
        _expectDiscountError(DMXSaleControllerV3.DiscountAllowanceExceeded.selector, 1, 0, 3, OFFER);
        sale.setTier(0, bytes32(0), 0, 2, false);
        sale.setTier(0, _leaf(0, BOB), OFFER, 3, true);
        _buy(1, 0, OFFER, BOB);
        sale.setDiscountLimits(4, 10);
        _expectDiscountError(DMXSaleControllerV3.InvalidDiscountProof.selector, 1, 0, 6, OFFER);
        vm.prank(BOB);
        vm.expectRevert(DMXSaleControllerV3.DiscountCapExceeded.selector);
        sale.buyDiscounted{value: OFFER}(1, 0, 6, new bytes32[](0));
        sale.setTier(0, _leaf(0, ALICE), OFFER, 4, true);
        _buy(1, 0, OFFER, ALICE);
        assertEq(sale.discountUsed(ALICE), 4);
        assertEq(sale.discountUsed(BOB), 1);
        assertEq(sale.totalDiscountedMints(), 5);
        _expectDiscountError(DMXSaleControllerV3.DiscountAllowanceExceeded.selector, 1, 7, 7, OFFER + 1);
        vm.expectRevert(DMXSaleControllerV3.InvalidDiscountConfig.selector);
        sale.setDiscountLimits(1, 4);
        vm.expectRevert(DMXSaleControllerV3.InvalidDiscountConfig.selector);
        sale.setTier(0, bytes32(0), 0, 3, false);
    }

    function testTierAndGlobalCapsAreIndependentAndCountCards() public {
        sale.setDiscountLimits(8, 6);
        _buy(5, 0, OFFER, ALICE);
        _expectDiscountError(DMXSaleControllerV3.DiscountCapExceeded.selector, 1, 0, 3, OFFER);
        _expectDiscountError(DMXSaleControllerV3.DiscountCapExceeded.selector, 2, 7, 3, 2 * (OFFER + 1));
        _buy(1, 7, OFFER + 1, ALICE);
        _expectDiscountError(DMXSaleControllerV3.DiscountCapExceeded.selector, 1, 7, 3, OFFER + 1);
        assertEq(sale.discountUsed(ALICE), 6);
        assertEq(sale.remaining(), 26);
    }

    function testExactPaymentQuantityAndStaleQuote() public {
        _expectDiscountError(DMXSaleControllerV3.InvalidQuantity.selector, 0, 0, 2, 0);
        _expectDiscountError(DMXSaleControllerV3.InvalidQuantity.selector, 16, 0, 2, 16 * OFFER);
        _expectDiscountError(DMXSaleControllerV3.DiscountInactive.selector, 1, 8, 2, OFFER);
        _expectDiscountError(DMXSaleControllerV3.DiscountInactive.selector, 1, 1, 2, OFFER);
        _expectDiscountError(DMXSaleControllerV3.WrongPayment.selector, 1, 0, 2, OFFER - 1);
        _expectDiscountError(DMXSaleControllerV3.WrongPayment.selector, 1, 0, 2, OFFER + 1);
        sale.setTier(0, _leaf(0, ALICE), OFFER, 5, false);
        _expectDiscountError(DMXSaleControllerV3.DiscountInactive.selector, 1, 0, 3, OFFER);
        sale.setTier(0, _leaf(0, ALICE), OFFER, 5, true);
        _expectDiscountError(DMXSaleControllerV3.StaleRevision.selector, 1, 0, 2, OFFER);
        assertEq(sale.discountUsed(ALICE), 0);
        assertEq(sale.totalDiscountedMints(), 0);
        assertEq(sale.remaining(), 32);
        assertEq(address(sale).balance, 0);
    }

    function testMerkleProofBindsWalletChainControllerAndTier() public {
        bytes32 first = _leaf(0, ALICE);
        bytes32 second = _leaf(0, BOB);
        bytes32 root = first < second ? keccak256(bytes.concat(first, second)) : keccak256(bytes.concat(second, first));
        sale.setTier(0, root, OFFER, 5, true);
        bytes32[] memory proof = new bytes32[](1);
        proof[0] = second;
        vm.prank(BOB);
        vm.expectRevert(DMXSaleControllerV3.InvalidDiscountProof.selector);
        sale.buyDiscounted{value: OFFER}(1, 0, 3, proof);
        vm.prank(ALICE);
        sale.buyDiscounted{value: OFFER}(1, 0, 3, proof);
        sale.setTier(0, _leaf(7, ALICE), OFFER, 5, true);
        _expectDiscountError(DMXSaleControllerV3.InvalidDiscountProof.selector, 1, 0, 4, OFFER);
        sale.setTier(0, keccak256(bytes.concat(keccak256(abi.encode(block.chainid, address(old), 0, ALICE)))),
            OFFER, 5, true);
        _expectDiscountError(DMXSaleControllerV3.InvalidDiscountProof.selector, 1, 0, 5, OFFER);
        sale.setTier(0, first, OFFER, 5, true);
        vm.chainId(1);
        _expectDiscountError(DMXSaleControllerV3.InvalidDiscountProof.selector, 1, 0, 6, OFFER);
    }

    function testAtomicPriceAndTierEditValidatesFinalStateAndRevision() public {
        vm.expectRevert(DMXSaleControllerV3.InvalidDiscountConfig.selector);
        sale.setPrice(OFFER);
        DMXSaleControllerV3.TierEdit[] memory edits = new DMXSaleControllerV3.TierEdit[](2);
        edits[0] = DMXSaleControllerV3.TierEdit(0, _leaf(0, ALICE), OFFER - 1, 5, true);
        edits[1] = DMXSaleControllerV3.TierEdit(7, bytes32(0), 0, 0, false);
        vm.recordLogs();
        sale.configure(2, OFFER, 3, 10, false, edits);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        assertEq(logs.length, 4);
        assertEq(logs[0].topics[0], keccak256("TierUpdated(uint256,bytes32,uint256,uint256,bool)"));
        assertEq(logs[1].topics[1], bytes32(uint256(7)));
        assertEq(logs[2].topics[0], keccak256("PriceUpdated(uint256,uint256)"));
        assertEq(logs[3].topics[0], keccak256("PricingUpdated(uint256,uint256,uint256,uint256,bool)"));
        assertEq(logs[3].topics[1], bytes32(uint256(3)));
        assertEq(sale.pricingRevision(), 3);
        assertEq(sale.PRICE(), OFFER);
        vm.expectRevert(DMXSaleControllerV3.StaleRevision.selector);
        sale.configure(2, PRICE, 1, 5, false, edits);
        edits[1] = edits[0];
        vm.expectRevert(DMXSaleControllerV3.InvalidDiscountConfig.selector);
        sale.configure(3, PRICE, 1, 5, false, edits);
        assertEq(sale.pricingRevision(), 3);
        _buy(1, 0, OFFER - 1, ALICE);
    }

    function testRejectsInvalidTerms() public {
        bytes32 root = _leaf(1, ALICE);
        vm.expectRevert(DMXSaleControllerV3.InvalidPrice.selector);
        sale.setPrice(0);
        vm.expectRevert(DMXSaleControllerV3.InvalidPrice.selector);
        sale.setPrice(type(uint256).max / 15 + 1);
        vm.expectRevert(DMXSaleControllerV3.InvalidDiscountConfig.selector);
        sale.setTier(8, root, OFFER, 1, true);
        vm.expectRevert(DMXSaleControllerV3.InvalidDiscountConfig.selector);
        sale.setTier(1, bytes32(0), OFFER, 1, true);
        vm.expectRevert(DMXSaleControllerV3.InvalidDiscountConfig.selector);
        sale.setTier(1, root, 0, 1, true);
        vm.expectRevert(DMXSaleControllerV3.InvalidDiscountConfig.selector);
        sale.setTier(1, root, PRICE, 1, true);
        vm.expectRevert(DMXSaleControllerV3.InvalidDiscountConfig.selector);
        sale.setTier(1, root, OFFER, 0, true);
        vm.expectRevert(DMXSaleControllerV3.InvalidDiscountConfig.selector);
        sale.setDiscountLimits(1, 500);
        assertEq(sale.pricingRevision(), 2);
    }

    function testDiscountPauseLeavesRegularSaleAllocationsAndClaimsAvailable() public {
        sale.setDiscountsPaused(true);
        _expectDiscountError(DMXSaleControllerV3.DiscountInactive.selector, 1, 0, 3, OFFER);
        vm.prank(ALICE);
        sale.buy{value: PRICE * 15}(15);
        vm.prank(ALLOCATOR);
        uint256[] memory allocated = sale.allocatePaidOrder(bytes32(uint256(10)), 15);
        assertEq(sale.allocatedCount(), 15);
        assertEq(sale.remaining(), 2);
        sale.setDiscountsPaused(false);
        _expectDiscountError(DMXSaleControllerV3.InsufficientSupply.selector, 3, 0, 4, 3 * OFFER);
        _buy(2, 0, OFFER, ALICE);
        assertEq(sale.remaining(), 0);
        sale.setSaleOpen(false);
        _claim(BOB, allocated[0]);
        vm.prank(ALLOCATOR);
        _sameIds(sale.allocatePaidOrder(bytes32(uint256(10)), 15), allocated);
        vm.prank(ALLOCATOR);
        vm.expectRevert(DMXSaleControllerV3.AllocationQuantityMismatch.selector);
        sale.allocatePaidOrder(bytes32(uint256(10)), 1);
        assertEq(sale.allocatedCount(), 15);
        assertEq(sale.totalDiscountedMints(), 2);
        assertEq(sale.discountUsed(ALICE), 2);
        assertEq(sale.discountUsed(BOB), 0);
        _expectDiscountError(DMXSaleControllerV3.SaleClosed.selector, 1, 0, 4, OFFER);
    }

    function testOnlyOwnerCanEditTiersAndOnlyAllocatorCanReserve() public {
        vm.startPrank(ALLOCATOR);
        vm.expectRevert();
        sale.setTier(0, bytes32(0), 0, 0, false);
        vm.expectRevert();
        sale.setDiscountLimits(10, 20);
        vm.expectRevert();
        sale.setDiscountsPaused(true);
        vm.expectRevert();
        sale.configure(2, PRICE, 1, 5, false, new DMXSaleControllerV3.TierEdit[](0));
        vm.expectRevert();
        sale.setPrice(2);
        vm.expectRevert();
        sale.setSaleOpen(false);
        vm.stopPrank();
        vm.expectRevert(DMXSaleControllerV3.UnauthorizedAllocator.selector);
        sale.allocatePaidOrder(bytes32(uint256(5)), 1);
        assertEq(sale.pricingRevision(), 2);
    }

    function testMaximumDiscountBatchAndPostPurchaseAdministration() public {
        sale.setTier(0, _leaf(0, ALICE), OFFER, 15, true);
        sale.setDiscountLimits(15, 15);
        _buy(15, 0, OFFER, ALICE);
        uint256[] memory bought = sale.ownedCards(ALICE, ids);
        assertEq(bought.length, 15);
        sale.setSaleOpen(false);
        sale.setMintingPaused(true);
        vm.expectRevert(DMXSaleControllerV3.CollectionUnavailable.selector);
        sale.setSaleOpen(true);
        sale.setMintingPaused(false);
        sale.setRedemptionsPaused(false);
        sale.setSaleOpen(true);
        sale.registerRedemptionConfig(TREASURY1, TREASURY2, 5000);
        assertEq(token.redemptionConfigCount(), 1);
        vm.prank(ALICE);
        token.transferFrom(ALICE, BOB, bought[0]);
        _redeem(_one(bought[1]), new uint256[](0), _quote(ALICE, ALICE, 4, 0, 0));
        _absent(bought[1]);
        assertEq(sale.totalDiscountedMints(), 15);
        assertEq(sale.discountUsed(ALICE), 15);
        assertEq(sale.remaining(), 17);
        sale.releaseReceipts(TREASURY1, bought);
        sale.withdrawProceeds(payable(TREASURY2));
        assertEq(TREASURY2.balance, 15 * OFFER);
        assertEq(token.balanceOf(TREASURY1), 15);
        sale.setQuoteSigner(vm.addr(NEXT_SIGNER_KEY));
        assertEq(token.quoteSigner(), vm.addr(NEXT_SIGNER_KEY));
    }

    function testSmartWalletRevertedDeliveryRollsBackCountersPoolAndPayment() public {
        DMXTierBuyer buyer = new DMXTierBuyer();
        sale.setTier(0, _leaf(0, address(buyer)), OFFER, 2, true);
        vm.prank(ALICE);
        vm.expectRevert();
        buyer.purchase{value: 2 * OFFER}(sale, true);
        assertEq(sale.discountUsed(address(buyer)), 0);
        assertEq(sale.totalDiscountedMints(), 0);
        assertEq(sale.remaining(), 32);
        assertEq(address(sale).balance, 0);
        assertEq(token.balanceOf(address(sale)), 0);
        vm.prank(ALICE);
        buyer.purchase{value: 2 * OFFER}(sale, false);
        assertEq(buyer.delivered(), 2);
        assertEq(sale.discountUsed(address(buyer)), 2);
        assertEq(sale.remaining(), 30);
    }
}
