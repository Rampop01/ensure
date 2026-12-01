// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {EnsureCards} from "../src/EnsureCards.sol";
import {MockPQC} from "./MockPQC.sol";

contract EnsureCardsTest is Test {
    address constant VERIFY = 0x0000000000000000000000000000000000000a01;
    address constant KEYS = 0x0000000000000000000000000000000000000a02;

    EnsureCards cards;
    address owner = makeAddr("owner");
    address agent = makeAddr("agent");
    address data = makeAddr("dataco"); // allowed merchant
    address search = makeAddr("searchco"); // allowed merchant
    address attacker = makeAddr("attacker");
    bytes ownerPk = hex"0a0b0c";
    bytes agentPk = hex"a9e470";
    uint256 card; // the card under test

    function setUp() public {
        MockPQC impl = new MockPQC();
        vm.etch(VERIFY, address(impl).code);
        vm.etch(KEYS, address(impl).code);
        MockPQC(KEYS).setKey(owner, true, ownerPk, true);
        MockPQC(KEYS).setKey(agent, true, agentPk, true);

        vm.warp(1_800_000_000);
        cards = new EnsureCards();
        vm.deal(owner, 10 ether);
        vm.prank(owner);
        cards.deposit{value: 10 ether}();

        card = _issue(agent, 5 ether, 1 ether, uint64(block.timestamp + 7 days), 1 days);
        _setMerchant(card, data, true);
        _setMerchant(card, search, true);
    }

    // ------------------------------------------------------------ helpers

    function _sig(bytes memory pk, bytes memory message) internal pure returns (bytes memory) {
        return abi.encodePacked(keccak256(abi.encodePacked(pk, message)));
    }

    function _setCard(uint256 id, address a, uint128 limit, uint128 perTab, uint64 exp, uint32 ttl)
        internal
        returns (uint256)
    {
        bytes memory m = cards.cardMessage(owner, id, a, limit, perTab, exp, ttl, cards.nonces(owner));
        return cards.setCard(owner, id, a, limit, perTab, exp, ttl, _sig(ownerPk, m));
    }

    function _issue(address a, uint128 limit, uint128 perTab, uint64 exp, uint32 ttl) internal returns (uint256) {
        return _setCard(cards.NEW_CARD(), a, limit, perTab, exp, ttl);
    }

    function _setMerchant(uint256 id, address m, bool ok) internal {
        cards.setMerchant(id, m, ok, _sig(ownerPk, cards.merchantMessage(id, m, ok, cards.nonces(owner))));
    }

    function _voucher(uint256 id, address m, uint128 total) internal view returns (bytes memory) {
        (,,, uint32 epoch,) = cards.tabs(id, m);
        return _sig(agentPk, cards.voucherMessage(id, m, epoch, total));
    }

    function _open(address m, uint128 amount) internal {
        vm.prank(agent);
        cards.openTab(card, m, amount);
    }

    function _spentLocked(uint256 id) internal view returns (uint128 spent, uint128 locked, bool frozen) {
        (,,,,,, frozen, spent, locked) = cards.cards(id);
    }

    // ------------------------------------------------------------ happy path

    function test_payPerRequestFlow() public {
        _open(data, 1 ether);
        assertEq(cards.funds(owner), 9 ether);

        // 40 requests at 0.01 each: vouchers are signed off chain; only the newest is settled.
        bytes memory v = _voucher(card, data, 0.4 ether);
        (bool ok, string memory reason) = cards.voucherValid(card, data, 0.4 ether, v);
        assertTrue(ok, reason);
        vm.prank(data);
        cards.settle(card, payable(data), 0.4 ether, v, false);
        assertEq(data.balance, 0.4 ether);

        // More later on the same tab, then close: the rest returns to the owner's funds.
        cards.settle(card, payable(data), 0.55 ether, _voucher(card, data, 0.55 ether), true);
        assertEq(data.balance, 0.55 ether);
        (uint128 spent, uint128 locked,) = _spentLocked(card);
        assertEq(spent, 0.55 ether);
        assertEq(locked, 0);
        assertEq(cards.funds(owner), 9.45 ether);
    }

    // ------------------------------------------------------------ agent limits

    function test_onlyAgentOpensTabs() public {
        vm.prank(attacker);
        vm.expectRevert(EnsureCards.NotCardAgent.selector);
        cards.openTab(card, data, 0.1 ether);
    }

    function test_promptInjectedPaymentToAttackerRefused() public {
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(EnsureCards.MerchantNotAllowed.selector, attacker));
        cards.openTab(card, attacker, 0.5 ether);
    }

    function test_tabCap() public {
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(EnsureCards.OverTabCap.selector, 2 ether, 1 ether));
        cards.openTab(card, data, 2 ether);
    }

    function test_topUpRespectsTabCapOnUnsettled() public {
        _open(data, 0.8 ether);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(EnsureCards.OverTabCap.selector, 1.1 ether, 1 ether));
        cards.topUp(card, data, 0.3 ether);
        cards.settle(card, payable(data), 0.5 ether, _voucher(card, data, 0.5 ether), false);
        vm.prank(agent);
        cards.topUp(card, data, 0.3 ether); // 0.3 unsettled + 0.3 = 0.6, fine
    }

    function test_cardLimitAcrossTabs() public {
        _setCard(card, agent, 1.5 ether, 1 ether, uint64(block.timestamp + 7 days), 1 days);
        _open(data, 1 ether);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(EnsureCards.OverCardLimit.selector, 2 ether, 1.5 ether));
        cards.openTab(card, search, 1 ether);
    }

    function test_cardSpendsOnlyItsOwnersFunds() public {
        address rich = makeAddr("rich");
        vm.deal(rich, 100 ether);
        vm.prank(rich);
        cards.deposit{value: 100 ether}();
        bytes memory s = _sig(ownerPk, cards.withdrawMessage(owner, owner, 9.8 ether, cards.nonces(owner)));
        cards.withdraw(owner, payable(owner), 9.8 ether, s);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(EnsureCards.InsufficientFunds.selector, 0.5 ether, 0.2 ether));
        cards.openTab(card, data, 0.5 ether);
    }

    function test_expiredCard() public {
        vm.warp(block.timestamp + 8 days);
        vm.prank(agent);
        vm.expectRevert(EnsureCards.CardExpired.selector);
        cards.openTab(card, data, 0.1 ether);
    }

    function test_agentKeyMustBeProven() public {
        MockPQC(KEYS).setKey(agent, true, agentPk, false);
        vm.prank(agent);
        vm.expectRevert(EnsureCards.AgentKeyNotProven.selector);
        cards.openTab(card, data, 0.1 ether);
    }

    // ------------------------------------------------------------ merchant attacks

    function test_forgedVoucherRefused() public {
        _open(data, 1 ether);
        bytes memory forged = _sig(hex"bad0", cards.voucherMessage(card, data, 0, 0.9 ether));
        (bool ok, string memory reason) = cards.voucherValid(card, data, 0.9 ether, forged);
        assertFalse(ok);
        assertEq(reason, "bad signature");
        vm.expectRevert(EnsureCards.BadVoucherSignature.selector);
        cards.settle(card, payable(data), 0.9 ether, forged, false);
    }

    function test_voucherForOneMerchantCannotPayAnother() public {
        _open(data, 1 ether);
        _open(search, 1 ether);
        bytes memory v = _voucher(card, data, 0.5 ether);
        vm.expectRevert(EnsureCards.BadVoucherSignature.selector);
        cards.settle(card, payable(search), 0.5 ether, v, false);
    }

    function test_replayRefused() public {
        _open(data, 1 ether);
        bytes memory v = _voucher(card, data, 0.3 ether);
        cards.settle(card, payable(data), 0.3 ether, v, false);
        vm.expectRevert(abi.encodeWithSelector(EnsureCards.StaleVoucher.selector, 0.3 ether, 0.3 ether));
        cards.settle(card, payable(data), 0.3 ether, v, false);
    }

    function test_oldEpochVoucherDiesWithTab() public {
        _open(data, 1 ether);
        bytes memory oldV = _voucher(card, data, 0.6 ether);
        cards.settle(card, payable(data), 0.2 ether, _voucher(card, data, 0.2 ether), true);
        _open(data, 1 ether); // new tab, epoch 1
        vm.expectRevert(EnsureCards.BadVoucherSignature.selector);
        cards.settle(card, payable(data), 0.6 ether, oldV, false);
    }

    function test_voucherOverDeposit() public {
        _open(data, 0.5 ether);
        bytes memory v = _voucher(card, data, 0.7 ether);
        vm.expectRevert(abi.encodeWithSelector(EnsureCards.VoucherOverDeposit.selector, 0.7 ether, 0.5 ether));
        cards.settle(card, payable(data), 0.7 ether, v, false);
    }

    // ------------------------------------------------------------ owner controls

    function test_freezeStopsNewSpendingButHonoursSignedVouchers() public {
        _open(data, 1 ether);
        bytes memory v = _voucher(card, data, 0.25 ether);
        vm.prank(owner);
        cards.freeze(card);

        (bool ok, string memory reason) = cards.voucherValid(card, data, 0.25 ether, v);
        assertFalse(ok);
        assertEq(reason, "card frozen"); // merchants stop serving new requests

        vm.prank(agent);
        vm.expectRevert(EnsureCards.CardIsFrozen.selector);
        cards.topUp(card, data, 0.1 ether);

        cards.settle(card, payable(data), 0.25 ether, v, false); // already-authorised work still gets paid
        assertEq(data.balance, 0.25 ether);
    }

    function test_strangerCannotFreeze() public {
        vm.prank(attacker);
        vm.expectRevert(EnsureCards.NotOwnerOrAgent.selector);
        cards.freeze(card);
    }

    function test_forgedOwnerSignatureCannotRaiseLimits() public {
        bytes memory forged = _sig(
            hex"beef",
            cards.cardMessage(owner, card, agent, 100 ether, 100 ether, type(uint64).max, 1 days, cards.nonces(owner))
        );
        vm.expectRevert(EnsureCards.BadOwnerSignature.selector);
        cards.setCard(owner, card, agent, 100 ether, 100 ether, type(uint64).max, 1 days, forged);
    }

    function test_strangerCannotUseEmptySignaturePath() public {
        vm.prank(attacker);
        vm.expectRevert(EnsureCards.BadOwnerSignature.selector);
        cards.setMerchant(card, attacker, true, "");
    }

    function test_ownerDirectCallViaPqWindow() public {
        vm.prank(owner);
        cards.setMerchant(card, makeAddr("newshop"), true, "");
        assertTrue(cards.merchantAllowed(card, makeAddr("newshop")));
    }

    function test_ownerWithoutPqKeyCannotActAtAll() public {
        address classical = makeAddr("classical");
        uint256 newCard = cards.NEW_CARD();
        vm.prank(classical);
        vm.expectRevert(abi.encodeWithSelector(EnsureCards.OwnerKeyNotProven.selector, classical));
        cards.setCard(classical, newCard, agent, 1 ether, 1 ether, type(uint64).max, 1 days, "");
    }

    function test_cannotHijackAnotherOwnersCard() public {
        address eve = makeAddr("eve");
        MockPQC(KEYS).setKey(eve, true, hex"e0e0", true);
        vm.prank(eve);
        vm.expectRevert(EnsureCards.BadOwnerSignature.selector);
        cards.setCard(eve, card, eve, 100 ether, 100 ether, type(uint64).max, 1 days, "");
    }

    function test_ownerSignatureWorksOnce() public {
        bytes memory s = _sig(ownerPk, cards.merchantMessage(card, attacker, true, cards.nonces(owner)));
        cards.setMerchant(card, attacker, true, s);
        _setMerchant(card, attacker, false);
        vm.expectRevert(EnsureCards.BadOwnerSignature.selector);
        cards.setMerchant(card, attacker, true, s);
    }

    function test_unfreezeNeedsOwner() public {
        vm.prank(agent);
        cards.freeze(card);
        vm.prank(agent);
        vm.expectRevert(EnsureCards.BadOwnerSignature.selector);
        cards.unfreeze(card, "");
        cards.unfreeze(card, _sig(ownerPk, cards.unfreezeMessage(card, cards.nonces(owner))));
        _open(data, 0.1 ether);
    }

    function test_reclaimOnlyAfterSettleWindow() public {
        _open(data, 1 ether);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(EnsureCards.TabNotExpired.selector, uint64(block.timestamp + 1 days)));
        cards.closeTab(card, data);
        vm.warp(block.timestamp + 1 days);
        vm.prank(agent);
        cards.closeTab(card, data);
        assertEq(cards.funds(owner), 10 ether);
    }

    function test_withdrawOnlyFreeMoney() public {
        _open(data, 1 ether);
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(EnsureCards.InsufficientFunds.selector, 9.5 ether, 9 ether));
        cards.withdraw(owner, payable(owner), 9.5 ether, "");
        vm.prank(owner);
        cards.withdraw(owner, payable(owner), 9 ether, "");
        assertEq(owner.balance, 9 ether);
    }

    function test_secondCardIsIndependent() public {
        address agent2 = makeAddr("agent2");
        MockPQC(KEYS).setKey(agent2, true, hex"02", true);
        uint256 card2 = _issue(agent2, 1 ether, 0.5 ether, uint64(block.timestamp + 1 days), 1 hours);
        assertEq(card2, 1);
        vm.prank(agent2);
        vm.expectRevert(abi.encodeWithSelector(EnsureCards.MerchantNotAllowed.selector, data));
        cards.openTab(card2, data, 0.1 ether);
        vm.prank(agent2);
        vm.expectRevert(EnsureCards.NotCardAgent.selector);
        cards.openTab(card, data, 0.1 ether);
    }

    /// Whatever the agent and merchants do, a card never pays out more than its
    /// limit and no money is created or lost.
    function testFuzz_cardNeverExceedsLimit(uint128 a, uint128 b, uint128 s1, uint128 s2, bool c1) public {
        a = uint128(bound(a, 1, 1 ether));
        b = uint128(bound(b, 1, 1 ether));
        _setCard(card, agent, 1.2 ether, 1 ether, uint64(block.timestamp + 1 days), 1 hours);
        vm.startPrank(agent);
        try cards.openTab(card, data, a) {} catch {}
        try cards.openTab(card, search, b) {} catch {}
        vm.stopPrank();
        s1 = uint128(bound(s1, 1, 1 ether));
        s2 = uint128(bound(s2, 1, 1 ether));
        try cards.settle(card, payable(data), s1, _voucher(card, data, s1), c1) {} catch {}
        try cards.settle(card, payable(search), s2, _voucher(card, search, s2), true) {} catch {}
        (uint128 spent, uint128 locked,) = _spentLocked(card);
        assertLe(data.balance + search.balance, 1.2 ether);
        assertEq(spent, data.balance + search.balance);
        assertEq(address(cards).balance, cards.funds(owner) + locked);
        assertEq(address(cards).balance + data.balance + search.balance, 10 ether);
    }
}
