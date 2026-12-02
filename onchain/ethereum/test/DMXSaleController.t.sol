pragma solidity 0.8.38;

import {IERC721Receiver} from "@openzeppelin/contracts/token/ERC721/IERC721Receiver.sol";
import {DMXSaleController} from "../src/DMXSaleController.sol";
import {TarotCards} from "../src/TarotCards.sol";
import {DMXTestSupport, DMXFixtureRenderer} from "./DMXTestSupport.sol";
import {Vm} from "./TestSupport.sol";

contract DMXSaleBuyer is IERC721Receiver {
    DMXSaleController private immutable sale;
    TarotCards private immutable token;
    bool private reject;
    uint256 public delivered;

    constructor(DMXSaleController sale_, TarotCards token_) {
        sale = sale_;
        token = token_;
    }

    function purchase(uint256 quantity, bool reject_) external payable {
        reject = reject_;
        sale.buy{value: msg.value}(quantity);
    }

    function onERC721Received(address, address, uint256 id, bytes calldata) external returns (bytes4) {
        require(msg.sender == address(token) && id > 0 && id <= 777);
        require(token.ownerOf(token.receiptTokenId(id)) == address(sale));
        (bool success, bytes memory reason) = address(sale).call(abi.encodeCall(sale.buy, (1)));
        require(!success && bytes4(reason) == bytes4(keccak256("ReentrancyGuardReentrantCall()")));
        ++delivered;
        require(!reject || delivered < 2);
        return IERC721Receiver.onERC721Received.selector;
    }
}

contract DMXSaleControllerTest is DMXTestSupport {
    uint256 private constant PRICE = 0.001 ether;
    DMXSaleController private sale;

    function setUp() public override {
        super.setUp();
        sale = new DMXSaleController(address(token), address(this), _range(2, 32));
        token.transferOwnership(address(sale));
        sale.acceptCollectionOwnership();
        sale.setSaleOpen(true);
        vm.deal(ALICE, 1 ether);
        vm.deal(BOB, 1 ether);
    }

    function _buy(address buyer, uint256 quantity) private returns (uint256[] memory ids) {
        uint256 payment = sale.PRICE() * quantity;
        vm.recordLogs();
        vm.prank(buyer);
        sale.buy{value: payment}(quantity);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        Vm.Log memory purchase = logs[logs.length - 1];
        assertEq(purchase.emitter, address(sale));
        assertEq(purchase.topics[0], keccak256("CardsPurchased(address,uint256[])"));
        assertEq(purchase.topics[1], bytes32(uint256(uint160(buyer))));
        ids = abi.decode(purchase.data, (uint256[]));
        assertEq(ids.length, quantity);
        for (uint256 i; i < ids.length; ++i) {
            assertEq(token.ownerOf(ids[i]), buyer);
            assertEq(token.ownerOf(token.receiptTokenId(ids[i])), address(sale));
        }
    }

    function testBatchMintsOnlyCardsToBuyerAndCustodiesReceipts() public {
        assertEq(address(sale.collection()), address(token));
        assertEq(sale.owner(), address(this));
        assertEq(sale.PRICE(), PRICE);
        assertEq(sale.MAX_QUANTITY(), 15);
        uint256[] memory ids = _buy(ALICE, 15);
        for (uint256 i; i < ids.length; ++i) assertTrue(ids[i] >= 2 && ids[i] <= 33);
        assertEq(token.balanceOf(ALICE), 15);
        assertEq(token.balanceOf(address(sale)), 15);
        assertEq(sale.remaining(), 17);
        assertEq(address(sale).balance, 15 * PRICE);
    }

    function testLastUnitsAreExactFillAndRemainAvailableAfterOversubscribedOrder() public {
        uint256[] memory first = _buy(ALICE, 15);
        uint256[] memory second = _buy(BOB, 15);
        vm.prank(ALICE);
        vm.expectRevert(DMXSaleController.InsufficientSupply.selector);
        sale.buy{value: 3 * PRICE}(3);
        assertEq(sale.remaining(), 2);
        assertEq(address(sale).balance, 30 * PRICE);
        uint256[] memory last = _buy(ALICE, 2);
        uint256[][] memory batches = new uint256[][](3);
        batches[0] = first;
        batches[1] = second;
        batches[2] = last;
        bool[34] memory seen;
        for (uint256 i; i < batches.length; ++i) {
            for (uint256 j; j < batches[i].length; ++j) {
                uint256 id = batches[i][j];
                assertTrue(id >= 2 && id <= 33 && !seen[id]);
                seen[id] = true;
            }
        }
        assertEq(sale.remaining(), 0);
        vm.prank(BOB);
        vm.expectRevert(DMXSaleController.InsufficientSupply.selector);
        sale.buy{value: PRICE}(1);
    }

    function testQuantityPriceAndIndependentSalePause() public {
        vm.startPrank(ALICE);
        vm.expectRevert(DMXSaleController.InvalidQuantity.selector);
        sale.buy(0);
        vm.expectRevert(DMXSaleController.InvalidQuantity.selector);
        sale.buy{value: PRICE * 16}(16);
        vm.expectRevert(DMXSaleController.WrongPayment.selector);
        sale.buy{value: PRICE - 1}(1);
        vm.expectRevert(DMXSaleController.WrongPayment.selector);
        sale.buy{value: PRICE + 1}(1);
        vm.stopPrank();
        sale.setSaleOpen(false);
        vm.prank(ALICE);
        vm.expectRevert(DMXSaleController.SaleClosed.selector);
        sale.buy{value: PRICE}(1);
        _claim(BOB, 1);
        assertEq(token.ownerOf(1), BOB);
        assertEq(token.ownerOf(token.receiptTokenId(1)), BOB);
        sale.setSaleOpen(true);
        _buy(ALICE, 1);
        _claim(BOB, 777);
        assertEq(token.ownerOf(token.receiptTokenId(777)), BOB);
    }

    function testRejectingBuyerRollsBackPoolMintReceiptsAndPayment() public {
        DMXSaleBuyer buyer = new DMXSaleBuyer(sale, token);
        vm.prank(ALICE);
        vm.expectRevert();
        buyer.purchase{value: PRICE * 3}(3, true);
        assertEq(buyer.delivered(), 0);
        assertEq(address(sale).balance, 0);
        assertEq(sale.remaining(), 32);
        assertEq(token.balanceOf(address(sale)), 0);
        vm.prank(ALICE);
        buyer.purchase{value: PRICE * 3}(3, false);
        assertEq(buyer.delivered(), 3);
        assertEq(token.balanceOf(address(buyer)), 3);
        assertEq(token.balanceOf(address(sale)), 3);
    }

    function testReceiptReleaseProceedsAndHandoffRemainAvailableAfterSale() public {
        uint256[] memory ids = _buy(ALICE, 3);
        sale.transferCollectionOwnership(BOB);
        assertFalse(sale.saleOpen());
        vm.expectRevert(DMXSaleController.CollectionUnavailable.selector);
        sale.setSaleOpen(true);
        vm.prank(BOB);
        token.acceptOwnership();
        assertEq(token.owner(), BOB);
        vm.prank(ALICE);
        vm.expectRevert();
        sale.releaseReceipts(ALICE, ids);
        vm.prank(ALICE);
        vm.expectRevert();
        sale.withdrawProceeds(payable(ALICE));
        sale.releaseReceipts(TREASURY1, ids);
        sale.withdrawProceeds(payable(TREASURY2));
        assertEq(TREASURY2.balance, 3 * PRICE);
        assertEq(address(sale).balance, 0);
        for (uint256 i; i < ids.length; ++i) {
            assertEq(token.ownerOf(ids[i]), ALICE);
            assertEq(token.ownerOf(token.receiptTokenId(ids[i])), TREASURY1);
        }
        vm.expectRevert();
        sale.releaseReceipts(BOB, ids);
    }

    function testReceiverRejectsUnrelatedTokensAndExternallyDirectedMints() public {
        vm.expectRevert(DMXSaleController.UnexpectedToken.selector);
        sale.onERC721Received(address(sale), address(0), 2, "");
        _claim(BOB, 1);
        vm.prank(BOB);
        vm.expectRevert(DMXSaleController.UnexpectedToken.selector);
        token.safeTransferFrom(BOB, address(sale), 1);
        uint256[] memory ids = _one(90);
        TarotCards.MintQuote memory quote = _mintQuote(address(sale), 1);
        bytes memory signature = _mintSignature(ids, quote);
        vm.expectRevert(DMXSaleController.UnexpectedToken.selector);
        token.mintToAuthorized(ids, quote, signature);
        assertFalse(token.issued(90));
    }

    function testConstructorAndOpeningRejectInvalidOrStaleInventory() public {
        vm.expectRevert(DMXSaleController.InvalidPool.selector);
        new DMXSaleController(address(token), BOB, new uint256[](0));
        vm.expectRevert(DMXSaleController.InvalidPool.selector);
        new DMXSaleController(address(token), BOB, _one(0));
        vm.expectRevert(DMXSaleController.InvalidPool.selector);
        new DMXSaleController(address(token), BOB, _two(2, 2));
        vm.expectRevert(DMXSaleController.InvalidPool.selector);
        new DMXSaleController(address(token), BOB, _two(9, 8));
        vm.expectRevert(DMXSaleController.InvalidPool.selector);
        new DMXSaleController(address(token), BOB, _one(778));
        sale.setSaleOpen(false);
        _claim(BOB, 8);
        vm.expectRevert(DMXSaleController.InvalidPool.selector);
        new DMXSaleController(address(token), BOB, _one(8));
        vm.expectRevert(DMXSaleController.InvalidPool.selector);
        sale.setSaleOpen(true);
        vm.chainId(8453);
        vm.expectRevert(DMXSaleController.UnsupportedChain.selector);
        new DMXSaleController(address(token), BOB, _one(2));
    }

    function testMainnetRequiresOwnerPricingBeforeOpeningAndKeepsClaimReceiptsSeparate() public {
        vm.chainId(1);
        token = new TarotCards(address(this), vm.addr(SIGNER_KEY), address(new DMXFixtureRenderer()));
        sale = new DMXSaleController(address(token), address(this), _range(2, 16));
        token.transferOwnership(address(sale));
        sale.acceptCollectionOwnership();
        assertFalse(sale.saleOpen());
        assertEq(sale.PRICE(), 0);
        vm.expectRevert(DMXSaleController.InvalidPrice.selector);
        sale.setSaleOpen(true);
        vm.prank(ALICE);
        vm.expectRevert(DMXSaleController.SaleClosed.selector);
        sale.buy(1);
        vm.prank(ALICE);
        vm.expectRevert();
        sale.setPrice(1);
        assertEq(sale.PRICE(), 0);
        _claim(BOB, 1);
        assertEq(token.ownerOf(1), BOB);
        assertEq(token.ownerOf(token.receiptTokenId(1)), BOB);

        vm.recordLogs();
        sale.setPrice(0.002 ether);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        assertEq(logs.length, 1);
        assertEq(logs[0].emitter, address(sale));
        assertEq(logs[0].topics[0], keccak256("PriceUpdated(uint256,uint256)"));
        (uint256 previous, uint256 current) = abi.decode(logs[0].data, (uint256, uint256));
        assertEq(previous, 0);
        assertEq(current, 0.002 ether);
        assertFalse(sale.saleOpen());
        sale.setSaleOpen(true);
        _buy(ALICE, 15);
        assertEq(address(sale).balance, 0.03 ether);
        assertEq(token.balanceOf(ALICE), 15);
        assertEq(token.balanceOf(address(sale)), 15);
    }

    function testRepricingAnOpenSaleRejectsStalePaymentsInBothDirections() public {
        sale.setPrice(PRICE * 2);
        vm.prank(ALICE);
        vm.expectRevert(DMXSaleController.WrongPayment.selector);
        sale.buy{value: PRICE * 2}(2);
        assertEq(sale.remaining(), 32);
        assertEq(address(sale).balance, 0);
        _buy(ALICE, 2);

        vm.recordLogs();
        sale.setPrice(PRICE);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        (uint256 previous, uint256 current) = abi.decode(logs[0].data, (uint256, uint256));
        assertEq(previous, PRICE * 2);
        assertEq(current, PRICE);
        vm.prank(BOB);
        vm.expectRevert(DMXSaleController.WrongPayment.selector);
        sale.buy{value: PRICE * 4}(2);
        assertEq(sale.remaining(), 30);
        assertEq(address(sale).balance, PRICE * 4);
        _buy(BOB, 2);
        assertEq(address(sale).balance, PRICE * 6);
    }

    function testPriceMustSupportEveryBatchAndLocalDeploymentKeepsSepoliaDefault() public {
        uint256 largest = type(uint256).max / sale.MAX_QUANTITY();
        vm.expectRevert(DMXSaleController.InvalidPrice.selector);
        sale.setPrice(0);
        vm.expectRevert(DMXSaleController.InvalidPrice.selector);
        sale.setPrice(largest + 1);
        assertEq(sale.PRICE(), PRICE);
        sale.setPrice(largest);
        assertEq(sale.PRICE(), largest);

        vm.chainId(31337);
        DMXSaleController localSale = new DMXSaleController(address(token), address(this), _one(100));
        assertEq(localSale.PRICE(), PRICE);
        assertFalse(localSale.saleOpen());
    }

    function testCollectionAdministrationStaysWithControllerOwner() public {
        vm.startPrank(ALICE);
        vm.expectRevert();
        sale.transferCollectionOwnership(ALICE);
        vm.expectRevert();
        sale.setSaleOpen(false);
        vm.expectRevert();
        sale.setMintingPaused(true);
        vm.expectRevert();
        sale.setQuoteSigner(ALICE);
        vm.stopPrank();
        vm.expectRevert(DMXSaleController.OwnershipRenunciationDisabled.selector);
        sale.renounceOwnership();
        sale.setRenderer(address(new DMXFixtureRenderer()));
        sale.refreshMetadata(1, 777);
        sale.refreshContractMetadata();
        sale.setQuoteSigner(vm.addr(NEXT_SIGNER_KEY));
        assertEq(token.quoteSigner(), vm.addr(NEXT_SIGNER_KEY));
        sale.setRedemptionsPaused(false);
        assertFalse(token.redemptionsPaused());
        assertEq(sale.registerRedemptionConfig(TREASURY1, address(0), 0), 1);
        sale.setMintingPaused(true);
        vm.prank(ALICE);
        vm.expectRevert(TarotCards.MintingPaused.selector);
        sale.buy{value: PRICE}(1);
        assertEq(sale.remaining(), 32);
        sale.transferCollectionOwnership(BOB);
        sale.transferCollectionOwnership(address(0));
        sale.setMintingPaused(false);
        sale.setSaleOpen(true);
    }

    function testOwnedCardsFiltersReceiptsOtherWalletsBurnsAndUnissuedCards() public {
        uint256[] memory ids = _buy(ALICE, 3);
        vm.prank(ALICE);
        token.transferFrom(ALICE, BOB, ids[1]);
        sale.setRedemptionsPaused(false);
        uint256 config = sale.registerRedemptionConfig(TREASURY1, address(0), 0);
        _redeem(_one(ids[2]), new uint256[](0), _quote(ALICE, ALICE, 1, 0, config));
        uint256[] memory candidates = _range(55, 45);
        candidates[0] = token.receiptTokenId(ids[0]);
        candidates[1] = ids[1];
        candidates[2] = ids[0];
        candidates[3] = ids[2];
        candidates[4] = 0;
        _sameIds(sale.ownedCards(ALICE, candidates), _one(ids[0]));
        _sameIds(sale.ownedCards(BOB, candidates), _one(ids[1]));
        assertEq(sale.ownedCards(address(0), candidates).length, 0);
        vm.expectRevert(DMXSaleController.InvalidQuantity.selector);
        sale.ownedCards(ALICE, new uint256[](46));
    }

    function testFullPoolConstructorOpenAndMaximumBatchCostFitTransactionGasLimit() public {
        uint256[] memory ids = _range(1, 499);
        uint256 before = gasleft();
        DMXSaleController full = new DMXSaleController(address(token), address(this), ids);
        assertTrue(before - gasleft() < 10_000_000);
        sale.transferCollectionOwnership(address(full));
        full.acceptCollectionOwnership();
        before = gasleft();
        full.setSaleOpen(true);
        assertTrue(before - gasleft() < 3_000_000);
        vm.prank(ALICE);
        before = gasleft();
        full.buy{value: 15 * PRICE}(15);
        assertTrue(before - gasleft() < 3_000_000);
        assertEq(full.remaining(), 484);
    }

    function testAll499ReservedCardsSellOnceAcrossMixedOrdersInOneBlock() public {
        uint256[] memory ids = _range(1, 499);
        for (uint256 i; i < ids.length; ++i) ids[i] += i / 2;
        DMXSaleController full = new DMXSaleController(address(token), address(this), ids);
        sale.transferCollectionOwnership(address(full));
        full.acceptCollectionOwnership();
        full.setSaleOpen(true);
        sale = full;
        uint256 sold;
        uint256 orders;
        while (sold < ids.length) {
            uint256 quantity = 1 + orders % 15;
            if (quantity > ids.length - sold) quantity = ids.length - sold;
            address buyer = address(uint160(0xC000 + orders));
            vm.deal(buyer, quantity * PRICE);
            _buy(buyer, quantity);
            assertEq(token.balanceOf(buyer), quantity);
            sold += quantity;
            ++orders;
        }
        assertEq(sale.remaining(), 0);
        assertEq(address(sale).balance, 499 * PRICE);
        assertEq(token.balanceOf(address(sale)), 499);
        for (uint256 i; i < ids.length; ++i) {
            assertTrue(token.issued(ids[i]));
            assertEq(token.ownerOf(token.receiptTokenId(ids[i])), address(sale));
        }
        _claim(BOB, 777);
        assertEq(token.ownerOf(token.receiptTokenId(777)), BOB);
    }
}
