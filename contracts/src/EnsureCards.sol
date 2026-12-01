// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// QoreChain post-quantum precompiles (live on the qorechain-diana testnet).
interface IQorePQC {
    /// ML-DSA-87 (FIPS 204) verification: 2592-byte key, 4627-byte signature.
    function pqcVerify(bytes calldata pubkey, bytes calldata signature, bytes calldata message)
        external
        view
        returns (bool valid);

    /// The ML-DSA-87 key an account registered on chain.
    function pqcKeyStatus(address account)
        external
        view
        returns (bool registered, uint8 algorithmId, bytes memory pubkey, bool possessionProven);
}

/// @title EnsureCards
/// @notice Quantum-safe spending cards for AI agents. One contract, many owners.
///
/// Anyone deposits QOR and issues cards. Each card belongs to one AI agent and
/// carries limits: a total budget, a cap per merchant tab, the merchants it may
/// be used at, and an expiry. The owner can freeze a card at any moment.
///
/// Paying works like a card network, authorise now, settle later:
///  1. The agent opens a *tab* at a merchant, locking part of the card's budget.
///  2. For every request it buys, the agent signs an ML-DSA-87 *voucher* off
///     chain: "card 7, tab with merchant M, I now owe you X in total". Free and
///     instant; the merchant checks it with `voucherValid` (a read-only call).
///  3. Whenever it likes, the merchant settles the newest voucher. The contract
///     verifies it on chain with `pqcVerify` against the agent's key in
///     QoreChain's own registry, and pays the difference.
///
/// Owner actions are authorised in one of two post-quantum ways:
///  - a detached ML-DSA-87 signature over the action (`sig`), checked with
///    `pqcVerify` against the owner's registered key; anyone may relay it; or
///  - the owner sending the call itself with an empty `sig`. QoreChain only
///    executes EVM transactions from a PQ-registered account inside an EVM
///    window opened by a hybrid (secp256k1 + ML-DSA-87) signed transaction, so
///    this path is post-quantum too. It is what the QoreX web app uses.
/// Either way, the owner's account must hold a proven ML-DSA-87 key, so a stolen
/// classical secp256k1 key (the Q-Day threat) cannot loosen any card.
contract EnsureCards {
    IQorePQC internal constant PQC_VERIFY = IQorePQC(0x0000000000000000000000000000000000000a01);
    IQorePQC internal constant PQC_KEYS = IQorePQC(0x0000000000000000000000000000000000000a02);
    uint8 internal constant ML_DSA_87 = 1;
    /// Pass as `cardId` to `setCard` to issue a new card.
    uint256 public constant NEW_CARD = type(uint256).max;

    struct Card {
        address owner; // whose funds the card spends and who sets its rules
        address agent; // who may open tabs and whose ML-DSA key signs vouchers
        uint128 limit; // total the card may ever spend (settled + locked)
        uint128 perTabCap; // most that can sit unsettled at one merchant
        uint64 expiry; // no new tabs or top-ups after this
        uint32 tabTtl; // seconds a merchant has to settle before the agent may reclaim
        bool frozen;
        uint128 spent; // settled to merchants
        uint128 locked; // sitting in open tabs
    }

    struct Tab {
        uint128 deposit; // locked for this merchant
        uint128 settled; // highest voucher total paid so far
        uint64 expiresAt;
        uint32 epoch; // bumps when a tab closes, so old vouchers die with it
        bool open;
    }

    uint256 public cardCount;
    mapping(address => uint256) public funds; // each owner's money not locked in a tab
    mapping(address => uint256) public nonces; // owner-signed actions: each signature works once
    mapping(uint256 => Card) public cards;
    mapping(uint256 => mapping(address => bool)) public merchantAllowed;
    mapping(uint256 => mapping(address => Tab)) public tabs;

    event Deposited(address indexed owner, uint256 amount);
    event Withdrawn(address indexed owner, address to, uint256 amount);
    event CardSet(uint256 indexed cardId, address indexed owner, address indexed agent, uint256 limit, uint256 perTabCap, uint64 expiry, uint32 tabTtl);
    event MerchantSet(uint256 indexed cardId, address indexed merchant, bool allowed);
    event CardFrozen(uint256 indexed cardId, address indexed by);
    event CardUnfrozen(uint256 indexed cardId);
    event TabOpened(uint256 indexed cardId, address indexed merchant, uint256 deposit, uint32 epoch, uint64 expiresAt);
    event TabToppedUp(uint256 indexed cardId, address indexed merchant, uint256 added, uint256 deposit);
    event Settled(uint256 indexed cardId, address indexed merchant, uint256 paid, uint256 total, uint32 epoch);
    event TabClosed(uint256 indexed cardId, address indexed merchant, uint256 refunded, uint32 epoch);

    error OwnerKeyNotProven(address owner);
    error BadOwnerSignature();
    error NoSuchCard(uint256 cardId);
    error NotCardAgent();
    error NotOwnerOrAgent();
    error AgentKeyNotProven();
    error CardIsFrozen();
    error CardExpired();
    error MerchantNotAllowed(address merchant);
    error OverTabCap(uint256 outstanding, uint256 cap);
    error OverCardLimit(uint256 wouldUse, uint256 limit);
    error InsufficientFunds(uint256 needed, uint256 free);
    error TabAlreadyOpen();
    error NoOpenTab();
    error BadVoucherSignature();
    error StaleVoucher(uint256 total, uint256 alreadySettled);
    error VoucherOverDeposit(uint256 total, uint256 deposit);
    error TabNotExpired(uint64 expiresAt);
    error ZeroAgent();
    error TransferFailed();

    // ==================================================================
    // Funding
    // ==================================================================

    function deposit() public payable {
        funds[msg.sender] += msg.value;
        emit Deposited(msg.sender, msg.value);
    }

    receive() external payable {
        deposit();
    }

    // ==================================================================
    // Messages: the exact bytes each party signs with ML-DSA-87
    // ==================================================================

    function cardMessage(
        address owner,
        uint256 cardId,
        address agent,
        uint128 limit,
        uint128 perTabCap,
        uint64 expiry,
        uint32 tabTtl,
        uint256 nonce
    ) public view returns (bytes memory) {
        return abi.encodePacked(
            "EnsureCards:card:v1", block.chainid, address(this), owner, cardId, agent, limit, perTabCap, expiry, tabTtl, nonce
        );
    }

    function merchantMessage(uint256 cardId, address merchant, bool allowed, uint256 nonce)
        public
        view
        returns (bytes memory)
    {
        return abi.encodePacked("EnsureCards:merchant:v1", block.chainid, address(this), cardId, merchant, allowed, nonce);
    }

    function unfreezeMessage(uint256 cardId, uint256 nonce) public view returns (bytes memory) {
        return abi.encodePacked("EnsureCards:unfreeze:v1", block.chainid, address(this), cardId, nonce);
    }

    function withdrawMessage(address owner, address to, uint256 amount, uint256 nonce)
        public
        view
        returns (bytes memory)
    {
        return abi.encodePacked("EnsureCards:withdraw:v1", block.chainid, address(this), owner, to, amount, nonce);
    }

    /// What the agent signs for each purchase: a running total owed on one tab.
    function voucherMessage(uint256 cardId, address merchant, uint32 epoch, uint128 total)
        public
        view
        returns (bytes memory)
    {
        return abi.encodePacked("EnsureCards:voucher:v1", block.chainid, address(this), cardId, merchant, epoch, total);
    }

    // ==================================================================
    // Owner
    // ==================================================================

    /// Issue a card (`cardId == NEW_CARD`) or change one. Returns the card id.
    function setCard(
        address owner,
        uint256 cardId,
        address agent,
        uint128 limit,
        uint128 perTabCap,
        uint64 expiry,
        uint32 tabTtl,
        bytes calldata sig
    ) external returns (uint256 id) {
        if (agent == address(0)) revert ZeroAgent();
        if (cardId != NEW_CARD && _card(cardId).owner != owner) revert BadOwnerSignature();
        _authorise(owner, cardMessage(owner, cardId, agent, limit, perTabCap, expiry, tabTtl, nonces[owner]), sig);
        id = cardId == NEW_CARD ? cardCount++ : cardId;
        Card storage c = cards[id];
        c.owner = owner;
        c.agent = agent;
        c.limit = limit;
        c.perTabCap = perTabCap;
        c.expiry = expiry;
        c.tabTtl = tabTtl;
        emit CardSet(id, owner, agent, limit, perTabCap, expiry, tabTtl);
    }

    function setMerchant(uint256 cardId, address merchant, bool allowed, bytes calldata sig) external {
        address owner = _card(cardId).owner;
        _authorise(owner, merchantMessage(cardId, merchant, allowed, nonces[owner]), sig);
        merchantAllowed[cardId][merchant] = allowed;
        emit MerchantSet(cardId, merchant, allowed);
    }

    function unfreeze(uint256 cardId, bytes calldata sig) external {
        Card storage c = _card(cardId);
        _authorise(c.owner, unfreezeMessage(cardId, nonces[c.owner]), sig);
        c.frozen = false;
        emit CardUnfrozen(cardId);
    }

    /// Owner takes back money not locked in any tab.
    function withdraw(address owner, address payable to, uint256 amount, bytes calldata sig) external {
        _authorise(owner, withdrawMessage(owner, to, amount, nonces[owner]), sig);
        if (amount > funds[owner]) revert InsufficientFunds(amount, funds[owner]);
        funds[owner] -= amount;
        emit Withdrawn(owner, to, amount);
        _send(to, amount);
    }

    /// Freezing only removes power, so the owner's or the card's agent's address is enough.
    function freeze(uint256 cardId) external {
        Card storage c = _card(cardId);
        if (msg.sender != c.owner && msg.sender != c.agent) revert NotOwnerOrAgent();
        c.frozen = true;
        emit CardFrozen(cardId, msg.sender);
    }

    // ==================================================================
    // Agent: open and top up tabs (authorise)
    // ==================================================================

    function openTab(uint256 cardId, address merchant, uint128 amount) external {
        Card storage c = _usableCard(cardId, merchant);
        Tab storage t = tabs[cardId][merchant];
        if (t.open) revert TabAlreadyOpen();
        _lock(c, amount, amount);
        t.deposit = amount;
        t.settled = 0;
        t.expiresAt = uint64(block.timestamp) + c.tabTtl;
        t.open = true;
        emit TabOpened(cardId, merchant, amount, t.epoch, t.expiresAt);
    }

    function topUp(uint256 cardId, address merchant, uint128 extra) external {
        Card storage c = _usableCard(cardId, merchant);
        Tab storage t = tabs[cardId][merchant];
        if (!t.open) revert NoOpenTab();
        _lock(c, extra, uint256(t.deposit) - t.settled + extra);
        t.deposit += extra;
        t.expiresAt = uint64(block.timestamp) + c.tabTtl;
        emit TabToppedUp(cardId, merchant, extra, t.deposit);
    }

    // ==================================================================
    // Merchant: settle signed vouchers (capture)
    // ==================================================================

    /// Read-only check a merchant runs before serving a request.
    function voucherValid(uint256 cardId, address merchant, uint128 total, bytes calldata sig)
        external
        view
        returns (bool, string memory)
    {
        Card storage c = cards[cardId];
        if (c.agent == address(0)) return (false, "no such card");
        Tab storage t = tabs[cardId][merchant];
        if (!t.open) return (false, "no open tab");
        if (c.frozen) return (false, "card frozen");
        if (total <= t.settled) return (false, "stale voucher");
        if (total > t.deposit) return (false, "over tab deposit");
        return _voucherSigStatus(c.agent, voucherMessage(cardId, merchant, t.epoch, total), sig);
    }

    /// Pay the merchant up to `total` (the newest voucher). Anyone may submit it;
    /// the money only ever goes to the merchant the voucher names.
    /// Vouchers the agent already signed are honoured even if the card was frozen
    /// since (like card authorisations), but never beyond the tab's deposit.
    function settle(uint256 cardId, address payable merchant, uint128 total, bytes calldata sig, bool close)
        external
    {
        Card storage c = _card(cardId);
        Tab storage t = tabs[cardId][merchant];
        if (!t.open) revert NoOpenTab();
        if (total <= t.settled) revert StaleVoucher(total, t.settled);
        if (total > t.deposit) revert VoucherOverDeposit(total, t.deposit);
        _requireVoucherSig(c.agent, voucherMessage(cardId, merchant, t.epoch, total), sig);

        uint128 pay = total - t.settled;
        t.settled = total;
        c.spent += pay;
        c.locked -= pay;
        emit Settled(cardId, merchant, pay, total, t.epoch);
        if (close) _close(cardId, merchant, c, t);
        _send(merchant, pay);
    }

    /// The merchant may close its tab at any time; the agent or owner only once
    /// the merchant's settle window has passed. Unsettled money returns to the owner.
    function closeTab(uint256 cardId, address merchant) external {
        Card storage c = _card(cardId);
        Tab storage t = tabs[cardId][merchant];
        if (!t.open) revert NoOpenTab();
        if (msg.sender != merchant) {
            if (msg.sender != c.agent && msg.sender != c.owner) revert NotOwnerOrAgent();
            if (block.timestamp < t.expiresAt) revert TabNotExpired(t.expiresAt);
        }
        _close(cardId, merchant, c, t);
    }

    // ==================================================================
    // Views
    // ==================================================================

    /// How much more this card could lock right now.
    function cardHeadroom(uint256 cardId) external view returns (uint256) {
        Card storage c = cards[cardId];
        if (c.agent == address(0) || c.frozen || block.timestamp >= c.expiry) return 0;
        uint256 used = uint256(c.spent) + c.locked;
        uint256 left = c.limit > used ? c.limit - used : 0;
        uint256 free = funds[c.owner];
        return left < free ? left : free;
    }

    // ==================================================================
    // Internals
    // ==================================================================

    function _card(uint256 cardId) internal view returns (Card storage c) {
        c = cards[cardId];
        if (c.agent == address(0)) revert NoSuchCard(cardId);
    }

    function _usableCard(uint256 cardId, address merchant) internal view returns (Card storage c) {
        c = _card(cardId);
        if (msg.sender != c.agent) revert NotCardAgent();
        if (c.frozen) revert CardIsFrozen();
        if (block.timestamp >= c.expiry) revert CardExpired();
        if (!merchantAllowed[cardId][merchant]) revert MerchantNotAllowed(merchant);
        (bool ok,) = _pqKey(c.agent);
        if (!ok) revert AgentKeyNotProven();
    }

    /// Lock `amount` more on card `c`; `outstanding` is what its tab would then hold unsettled.
    function _lock(Card storage c, uint128 amount, uint256 outstanding) internal {
        if (outstanding > c.perTabCap) revert OverTabCap(outstanding, c.perTabCap);
        uint256 wouldUse = uint256(c.spent) + c.locked + amount;
        if (wouldUse > c.limit) revert OverCardLimit(wouldUse, c.limit);
        uint256 free = funds[c.owner];
        if (amount > free) revert InsufficientFunds(amount, free);
        funds[c.owner] = free - amount;
        c.locked += amount;
    }

    function _close(uint256 cardId, address merchant, Card storage c, Tab storage t) internal {
        uint128 refund = t.deposit - t.settled;
        c.locked -= refund;
        funds[c.owner] += refund;
        emit TabClosed(cardId, merchant, refund, t.epoch);
        t.open = false;
        t.deposit = 0;
        t.settled = 0;
        t.epoch++;
    }

    function _pqKey(address account) internal view returns (bool ok, bytes memory pk) {
        (bool registered, uint8 alg, bytes memory pubkey, bool proven) = PQC_KEYS.pqcKeyStatus(account);
        ok = registered && alg == ML_DSA_87 && proven && pubkey.length > 0;
        pk = pubkey;
    }

    function _voucherSigStatus(address agent, bytes memory message, bytes calldata sig)
        internal
        view
        returns (bool, string memory)
    {
        (bool ok, bytes memory pk) = _pqKey(agent);
        if (!ok) return (false, "agent key not proven");
        if (!PQC_VERIFY.pqcVerify(pk, sig, message)) return (false, "bad signature");
        return (true, "ok");
    }

    function _requireVoucherSig(address agent, bytes memory message, bytes calldata sig) internal view {
        (bool ok, bytes memory pk) = _pqKey(agent);
        if (!ok) revert AgentKeyNotProven();
        if (!PQC_VERIFY.pqcVerify(pk, sig, message)) revert BadVoucherSignature();
    }

    /// Owner authorisation: a detached ML-DSA-87 signature, or the owner's own
    /// PQ-windowed transaction (empty `sig`). Both need a proven ML-DSA-87 key.
    function _authorise(address owner, bytes memory message, bytes calldata sig) internal {
        (bool ok, bytes memory pk) = _pqKey(owner);
        if (!ok) revert OwnerKeyNotProven(owner);
        if (sig.length == 0) {
            if (msg.sender != owner) revert BadOwnerSignature();
        } else if (!PQC_VERIFY.pqcVerify(pk, sig, message)) {
            revert BadOwnerSignature();
        }
        nonces[owner]++;
    }

    function _send(address to, uint256 amount) internal {
        (bool ok,) = payable(to).call{value: amount}("");
        if (!ok) revert TransferFailed();
    }
}
