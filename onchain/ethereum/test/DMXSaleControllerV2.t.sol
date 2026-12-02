pragma solidity 0.8.38;

import {DMXSaleController} from "../src/DMXSaleController.sol";
import {DMXSaleControllerV2} from "../src/DMXSaleControllerV2.sol";
import {TarotCards} from "../src/TarotCards.sol";
import {DMXTestSupport} from "./DMXTestSupport.sol";
import {Vm} from "./TestSupport.sol";

contract DMXSaleControllerV2Test is DMXTestSupport {
    uint256 private constant PRICE = 0.002 ether;
    address private constant ALLOCATOR = address(0xA110CA7E);
    DMXSaleControllerV2 private sale;

    function setUp() public override {
        super.setUp();
        sale = new DMXSaleControllerV2(address(token), address(this), _range(2, 32), PRICE);
        token.transferOwnership(address(sale));
        sale.acceptCollectionOwnership();
        sale.setAllocationOperator(ALLOCATOR);
        sale.setSaleOpen(true);
        vm.deal(ALICE, 1 ether);
    }

    function _allocate(uint256 order, uint256 quantity) private returns (uint256[] memory) {
        vm.prank(ALLOCATOR);
        return sale.allocatePaidOrder(bytes32(order), quantity);
    }

    function _buy(uint256 quantity) private returns (uint256[] memory ids) {
        vm.recordLogs();
        vm.prank(ALICE);
        sale.buy{value: PRICE * quantity}(quantity);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        Vm.Log memory purchase = logs[logs.length - 1];
        assertEq(purchase.topics[0], keccak256("CardsPurchased(address,uint256[])"));
        assertEq(purchase.topics[1], bytes32(uint256(uint160(ALICE))));
        ids = abi.decode(purchase.data, (uint256[]));
        for (uint256 i; i < ids.length; ++i) {
            assertEq(token.ownerOf(ids[i]), ALICE);
            assertEq(token.ownerOf(token.receiptTokenId(ids[i])), address(sale));
            assertEq(sale.allocationOrderOf(ids[i]), bytes32(0));
        }
    }

    function testPaidAllocationRemovesSupplyWithoutMintingAndRecordsOrder() public {
        vm.recordLogs();
        uint256[] memory ids = _allocate(1, 15);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        assertEq(logs.length, 1);
        assertEq(logs[0].emitter, address(sale));
        assertEq(logs[0].topics[0], keccak256("PaidOrderAllocated(bytes32,uint256[])"));
        assertEq(logs[0].topics[1], bytes32(uint256(1)));
        assertEq(keccak256(logs[0].data), keccak256(abi.encode(ids)));
        assertEq(keccak256(abi.encode(sale.allocatedCards(bytes32(uint256(1))))), keccak256(abi.encode(ids)));
        assertEq(sale.remaining(), 17);
        assertEq(sale.allocatedCount(), 15);
        assertEq(address(sale).balance, 0);
        assertEq(token.balanceOf(address(sale)), 0);
        for (uint256 i; i < ids.length; ++i) {
            assertFalse(token.issued(ids[i]));
            assertFalse(token.issued(token.receiptTokenId(ids[i])));
            assertEq(sale.allocationOrderOf(ids[i]), bytes32(uint256(1)));
        }
    }

    function testMixedNativePurchasesAndPaidAllocationsConsumeOnePool() public {
        uint256[] memory first = _buy(15);
        uint256[] memory allocated = _allocate(2, 15);
        uint256[] memory last = _buy(2);
        bool[34] memory seen;
        for (uint256 i; i < first.length; ++i) seen[first[i]] = true;
        for (uint256 i; i < allocated.length; ++i) {
            assertFalse(seen[allocated[i]]);
            seen[allocated[i]] = true;
            assertFalse(token.issued(allocated[i]));
        }
        for (uint256 i; i < last.length; ++i) {
            assertFalse(seen[last[i]]);
            seen[last[i]] = true;
        }
        for (uint256 id = 2; id <= 33; ++id) assertTrue(seen[id]);
        assertEq(sale.remaining(), 0);
        assertEq(sale.allocatedCount(), 15);
        assertEq(token.balanceOf(ALICE), 17);
        assertEq(token.balanceOf(address(sale)), 17);
        assertEq(address(sale).balance, PRICE * 17);
    }

    function testOriginalClaimMintsAllocatedCardAndReceiptWithoutTouchingSupply() public {
        uint256[] memory ids = _allocate(3, 2);
        _claim(BOB, ids[0]);
        assertEq(token.ownerOf(ids[0]), BOB);
        assertEq(token.ownerOf(token.receiptTokenId(ids[0])), BOB);
        assertEq(sale.remaining(), 30);
        assertEq(sale.allocationOrderOf(ids[0]), bytes32(uint256(3)));
        _buy(15);
        _buy(15);
        _claim(BOB, ids[1]);
        assertEq(sale.remaining(), 0);
        assertEq(token.balanceOf(BOB), 4);
    }

    function testReplayPreservesOriginalIdsAfterClaimPauseAndSellout() public {
        uint256[] memory ids = _allocate(4, 2);
        _claim(BOB, ids[0]);
        _buy(15);
        _buy(15);
        sale.setSaleOpen(false);
        sale.setMintingPaused(true);
        vm.recordLogs();
        assertEq(keccak256(abi.encode(_allocate(4, 2))), keccak256(abi.encode(ids)));
        assertEq(vm.getRecordedLogs().length, 0);
        assertEq(sale.allocatedCount(), 2);
        vm.prank(ALLOCATOR);
        vm.expectRevert(DMXSaleControllerV2.AllocationQuantityMismatch.selector);
        sale.allocatePaidOrder(bytes32(uint256(4)), 1);
    }

    function testSoldOutAllocationLeavesNoPartialOrder() public {
        _buy(15);
        _buy(15);
        vm.prank(ALLOCATOR);
        vm.expectRevert(DMXSaleControllerV2.InsufficientSupply.selector);
        sale.allocatePaidOrder(bytes32(uint256(5)), 3);
        assertEq(sale.remaining(), 2);
        assertEq(sale.allocatedCount(), 0);
        assertEq(sale.allocatedCards(bytes32(uint256(5))).length, 0);
        _allocate(5, 2);
        assertEq(sale.remaining(), 0);
    }

    function testAllocatorCannotControlSaleMintOrWithdrawAndCanBeRevoked() public {
        vm.startPrank(ALLOCATOR);
        vm.expectRevert();
        sale.setPrice(1);
        vm.expectRevert();
        sale.setSaleOpen(false);
        vm.expectRevert();
        sale.setAllocationOperator(BOB);
        vm.expectRevert();
        sale.withdrawProceeds(payable(ALLOCATOR));
        vm.expectRevert();
        sale.transferCollectionOwnership(ALLOCATOR);
        vm.expectRevert();
        token.mintTo(ALLOCATOR, _one(1));
        vm.stopPrank();
        vm.expectRevert(DMXSaleControllerV2.UnauthorizedAllocator.selector);
        sale.allocatePaidOrder(bytes32(uint256(6)), 1);
        sale.setAllocationOperator(address(0));
        vm.prank(ALLOCATOR);
        vm.expectRevert(DMXSaleControllerV2.UnauthorizedAllocator.selector);
        sale.allocatePaidOrder(bytes32(uint256(6)), 1);
        sale.setAllocationOperator(BOB);
        vm.prank(BOB);
        sale.allocatePaidOrder(bytes32(uint256(6)), 1);
    }

    function testAllocationRejectsInvalidInputsAndUnavailableCollection() public {
        vm.startPrank(ALLOCATOR);
        vm.expectRevert(DMXSaleControllerV2.InvalidOrder.selector);
        sale.allocatePaidOrder(bytes32(0), 1);
        vm.expectRevert(DMXSaleControllerV2.InvalidQuantity.selector);
        sale.allocatePaidOrder(bytes32(uint256(7)), 0);
        vm.expectRevert(DMXSaleControllerV2.InvalidQuantity.selector);
        sale.allocatePaidOrder(bytes32(uint256(7)), 16);
        vm.stopPrank();
        sale.setSaleOpen(false);
        vm.prank(ALLOCATOR);
        vm.expectRevert(DMXSaleControllerV2.SaleClosed.selector);
        sale.allocatePaidOrder(bytes32(uint256(7)), 1);
        sale.setSaleOpen(true);
        sale.setMintingPaused(true);
        vm.prank(ALLOCATOR);
        vm.expectRevert(DMXSaleControllerV2.CollectionUnavailable.selector);
        sale.allocatePaidOrder(bytes32(uint256(7)), 1);
        assertEq(sale.remaining(), 32);
    }

    function testConstructorKeepsExplicitPriceAndStartsClosedWithoutOperator() public {
        DMXSaleControllerV2 next = new DMXSaleControllerV2(address(token), address(this), _one(1), 123);
        assertEq(next.PRICE(), 123);
        assertEq(next.allocationOperator(), address(0));
        assertFalse(next.saleOpen());
        vm.expectRevert(DMXSaleControllerV2.InvalidPrice.selector);
        new DMXSaleControllerV2(address(token), address(this), _one(1), 0);
        vm.expectRevert(DMXSaleControllerV2.InvalidPool.selector);
        new DMXSaleControllerV2(address(token), address(this), _two(1, 1), PRICE);
    }

    function testCollectionHandoffKeepsLegacyReceiptsAndProceeds() public {
        TarotCards original = new TarotCards(address(this), vm.addr(SIGNER_KEY), address(renderer));
        DMXSaleController old = new DMXSaleController(address(original), address(this), _range(1, 4));
        original.transferOwnership(address(old));
        old.acceptCollectionOwnership();
        old.setPrice(PRICE);
        old.setSaleOpen(true);
        vm.prank(ALICE);
        old.buy{value: PRICE}(1);
        old.setSaleOpen(false);
        uint256[] memory remainingIds = new uint256[](3);
        uint256 next;
        uint256 purchased;
        for (uint256 id = 1; id <= 4; ++id) {
            if (original.issued(id)) purchased = id;
            else remainingIds[next++] = id;
        }
        DMXSaleControllerV2 replacement = new DMXSaleControllerV2(address(original), address(this), remainingIds, old.PRICE());
        old.transferCollectionOwnership(address(replacement));
        replacement.acceptCollectionOwnership();
        replacement.setAllocationOperator(ALLOCATOR);
        replacement.setSaleOpen(true);
        assertEq(original.owner(), address(replacement));
        assertEq(original.ownerOf(purchased), ALICE);
        assertEq(original.ownerOf(original.receiptTokenId(purchased)), address(old));
        assertEq(address(old).balance, PRICE);
        vm.expectRevert(DMXSaleController.CollectionUnavailable.selector);
        old.setSaleOpen(true);
        old.releaseReceipts(BOB, _one(purchased));
        old.withdrawProceeds(payable(TREASURY1));
        assertEq(original.ownerOf(original.receiptTokenId(purchased)), BOB);
        assertEq(TREASURY1.balance, PRICE);
    }

    function testFullPoolDeploymentFitsLocalOsakaGasBudget() public {
        uint256[] memory pool = _range(1, 499);
        uint256 startGas = gasleft();
        new DMXSaleControllerV2(address(token), address(this), pool, PRICE);
        assertTrue(startGas - gasleft() < 16_777_216);
    }
}
