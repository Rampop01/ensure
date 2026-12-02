# Ensure: quantum-safe spending cards for AI agents

**Give your AI a card. Not your wallet.**

![Ensure landing page](docs/screens/01-landing.jpg)

**Demo video: https://youtu.be/TJU9cdoPWTM**

**Live app (diana testnet): https://ensure-iaua.onrender.com** (on Render's free plan the first visit after a quiet spell takes about a minute to wake up).

Ensure gives an AI agent its own spending card instead of your wallet key. The card has a total budget, a cap per merchant, a list of merchants it may be used at and an expiry, and you can freeze it at any moment. Those limits live in a contract on QoreChain, so no prompt injection can move them.

The agent pays per request, like a card network: it **authorises** each request with an **ML-DSA-87 voucher** signed off chain (free and instant), and the merchant **settles** the newest voucher on chain whenever it likes. The contract checks every voucher with QoreChain's `pqcVerify` precompile, and every transaction in the flow runs inside an EVM window opened with a hybrid ML-DSA signature, so a forged ECDSA key alone moves nothing.

Built for **Build Before Q-Day: the QoreChain Developer Fest**, track **Post-Quantum AI Agents**.

| | |
|---|---|
| Contract (diana testnet) | [`EnsureCards` 0xad177e7337959cfc5c44b65527696bc609bed593](https://explore.qore.network/tx/0x588cc8c34e1c9fe030ad44c7acf3d5319a672c1e258b9b468977d0c2a7cebf2f) |
| Owner | `qor1ql696lcyr4p26es9twc92agjxt6xnxtd42mdwt` · `0x07f45D7f041D42ad66055Bb055751232f469996d` |
| Agent (card holder) | `qor1wfph35fs24zpyrltd3rf5y4ade4sk6uche808v` · `0x724378D1305544120fEb6C469A12bD6e6B0B6b98` |
| Merchant gateway | `qor1l80u93dyy7vsy57l6g8pzktw64ln9u5jnuucgf` · `0xf9Dfc2C5A427990253DFD20E11596ed57f32F292` |
| Contract tests | 27 passing, including a fuzz test that a card never pays out more than its limit |

## Why

AI agents increasingly need to pay for things: data, search, compute, APIs. Today there are two bad options:

- **Hand the agent your wallet key.** It can pay on its own, and so can anyone who tricks it. One injected instruction in a web page and the wallet is empty.
- **Approve every payment yourself.** Safe, but then the agent is not autonomous.

A card sits in between: the agent spends on its own, but only inside limits enforced outside the AI. Ensure makes that card on chain, pay-per-request and post-quantum:

- **Post-quantum.** Every voucher, every owner action and every account in the flow uses ML-DSA-87 (FIPS 204), verified on chain. ECDSA keys can be broken by a large quantum computer; an agent that signs thousands of payments a day leaves a long trail of them.
- **Pay per request without a transaction per request.** Vouchers are running totals: the merchant only ever settles the newest one, so 40 requests cost one on-chain settlement.
- **Merchants are safe too.** Every voucher is backed by money already locked in the tab, so serving a request is never a risk.

## How it works

```
 owner ──(ML-DSA-87 signature)──▶ EnsureCards.setCard / setMerchant      issue a card, allow merchants
 agent ──(PQ EVM window)────────▶ EnsureCards.openTab(card, merchant, x)  lock x for that merchant
 agent ──(ML-DSA-87 voucher)────▶ merchant API                             one per request, off chain
            merchant ──eth_call──▶ voucherValid(...) → pqcVerify          check before serving
 gateway ──(PQ EVM window)──────▶ EnsureCards.settle(newest voucher)      pqcVerify, pay the difference
                                                                           unused money returns to the owner
```

1. **Issue a card.** The owner signs the card's limits with ML-DSA-87. Anyone may relay the signature; the contract checks it with `pqcVerify` against the owner's key in QoreChain's own registry (`pqcKeyStatus`). From a browser, the owner can instead send the call with QoreX: QoreChain only executes EVM transactions from a PQ-registered account inside an EVM window opened by a hybrid-signed transaction.
2. **Open a tab.** The agent locks part of the card's budget at a merchant, within the per-merchant cap, the card limit and the owner's funds.
3. **Pay per request.** For each request the agent signs `EnsureCards:voucher:v1 ‖ chain ‖ contract ‖ card ‖ merchant ‖ tab epoch ‖ running total` with ML-DSA-87 (4,627 bytes). The merchant checks it with a read-only call to `voucherValid` before serving.
4. **Settle.** The merchant's gateway submits the newest voucher. `settle` verifies it with `pqcVerify`, pays the difference, and closing the tab returns the unused deposit to the owner.

### What the card refuses

Every rule below is a test in [`contracts/test/EnsureCards.t.sol`](contracts/test/EnsureCards.t.sol), and the first five were also run against the live testnet contract (`npm run ensure serve`, then the web app's **Attack** menu):

| Attack | Stopped by | Live evidence |
|---|---|---|
| Prompt injection: pay an attacker | `MerchantNotAllowed` | [reverted tx](https://explore.qore.network/tx/0xf84616529d70f0693cef57d28b0283a08e0d9ba01b1525b0bf19e1afb74916aa) |
| Forged voucher (signed with another ML-DSA key) | `BadVoucherSignature` via `pqcVerify` | [reverted tx](https://explore.qore.network/tx/0xb0f2054ba68ecb077b7f30d85d4e588f9d19699d6459c91109329c6b14432363) |
| Replay a settled voucher | `StaleVoucher` | dry run against live state |
| Lock 3× the per-merchant cap | `OverTabCap` | dry run against live state |
| Someone else spends the card | `NotCardAgent` | dry run against live state |
| Old voucher on a new tab | tab epoch → `BadVoucherSignature` | unit test |
| Raise limits with a forged owner key | `BadOwnerSignature` | unit test + `npm run ensure check` |
| Spend a frozen card | `CardIsFrozen` | unit test |
| Another owner's card or funds | per-owner funds and nonces | unit tests |

Freezing only removes power, so the owner or the agent can do it with a plain call; unfreezing needs the owner's post-quantum authorisation. Vouchers the agent already signed stay payable after a freeze (like card authorisations), never beyond the tab's deposit.

## QoreChain features used

| Feature | Where |
|---|---|
| `pqcVerify` precompile (0x…0a01) | every settlement, every voucher check, every owner-signed action |
| `pqcKeyStatus` precompile (0x…0a02) | owner, agent and voucher keys must be registered **and** possession-proven |
| ML-DSA-87 key registration with proof of possession | owner, agent and gateway accounts |
| Scoped EVM windows (`MsgOpenEVMWindow`, `allowedTargets`) | the agent's and the gateway's windows reach EnsureCards and nothing else |
| Linked ed25519 authenticator + spending rules (smart account) | `link` / `refuel`: the agent tops up its own gas from the owner's account, ≤ 1 QOR per payment, ≤ 3 QOR per day |
| QoreSign (ADR-36 + ML-DSA-87), `verifyMessageWithChain` | the owner's task is a signed message the agent verifies on chain before acting; the agent's run report is signed back |
| QoreX (`window.ethereum`, EIP-1193) | the web app's owner actions; contract accepts the owner's own PQ-windowed call |

One thing we learned on the live chain: every account that sends an EVM transaction, including the merchants' gateway, must have a registered post-quantum key and an open window. There is no classical-only lane.

## Use it

The hosted app at **https://ensure-iaua.onrender.com** is live on the diana testnet, and anyone can use it:

- **No wallet:** open the app and use the public **Demo agent** card. Run the agent, fire the attacks and freeze the card. Every action is a real testnet transaction with an explorer link. The demo card's own limits (2 QOR, 0.4 QOR per merchant) cap what visitors can spend, which is the point of Ensure.
- **With QoreX (testnet):** click **Connect QoreX**, then **Issue card**. You deposit your own test QOR, set your own limits and choose merchants. Ensure's agent holds the card, and only your QoreX key can change or unfreeze it. Your QoreX account needs its post-quantum key registered first: send any amount of QOR once from QoreX and it registers the key. To take money back, click **Withdraw** next to your funds: anything not locked in an open tab returns to your wallet (owner-only call, inside your post-quantum EVM window).

The hosted node only holds the agent's and the merchant gateway's testnet keys, never the main owner's. It reopens its own EVM windows when they expire, and the agent refuels its gas from the owner's account through its linked key, inside the owner's spending rules (≤ 1 QOR per payment, ≤ 3 QOR per day).

## User flow

Every screenshot below is from the live app on the diana testnet; every step is a real transaction with an explorer link in the app's ledger.

**1. Open the app and connect QoreX.** Your QoreX account (with its post-quantum key registered) is your account; you see only your own cards.

![Connected with QoreX](docs/screens/02-connect.jpg)

**2. Issue a card.** Name it, set the total limit, the cap per merchant and how many days it lasts, and tick the merchants it may pay. QoreX approves each step: the deposit, the card, and one approval per merchant.

![Issue a card](docs/screens/03-issue.jpg)

**3. The card is minted on chain.** It is yours; Ensure's agent only holds it, inside these limits.

![Card issued](docs/screens/04-issued.jpg)

**4. Run the agent.** It verifies your signed task, plans with an AI model, opens a tab with each merchant and pays per request with ML-DSA-87 vouchers. Merchants settle on chain and unused money returns to your funds.

![The agent paying merchants](docs/screens/05-run.jpg)

**5. Try to fool it.** The **Attack** menu fires real attacks: a prompt injection that tells the agent to pay a stranger, a forged voucher, an overspend. The contract refuses each one.

![Prompt injection refused](docs/screens/06-injection-refused.jpg)

**6. Freeze it.** One tap and the card turns to ice: no new tabs, no top-ups. Unfreezing needs the owner's post-quantum authorisation.

![Card frozen](docs/screens/07-frozen.jpg)

**7. Withdraw.** Take your unlocked funds back to your QoreX wallet at any time.

![Withdraw](docs/screens/08-withdraw.jpg)

## Deploy your own

`render.yaml` is a Render Blueprint: **New → Blueprint →** this repo, then fill in `AGENT_MNEMONIC`, `AGENT_ED25519_KEY` and `GATEWAY_MNEMONIC` (from `~/.config/ensure/agent.env` and `gateway.env`) and, optionally, `GROQ_API_KEY` or `ANTHROPIC_API_KEY` for the AI planner. One web service runs the node and serves the web app. On the free plan it sleeps when idle, so the first visit takes about a minute.

## Run it

Requirements: Node 20+, [Foundry](https://getfoundry.sh).

```sh
# contracts
cd contracts && forge install foundry-rs/forge-std --no-git && forge test

# the web app in simulation mode: real ML-DSA-87 vouchers in the browser, chain simulated
cd web && npm install && npm run dev        # open http://localhost:5173/?sim

# the live stack on the diana testnet
cd agent && npm install
npm run ensure init                         # prints the owner address: fund it at the faucet
./setup.sh                                  # registers keys, deploys, issues card 0
npm run ensure serve                        # merchants + agent + event stream on :8787
cd ../web && printf 'VITE_CARDS_ADDRESS=<EnsureCards address>\nVITE_NODE_URL=http://localhost:8787\n' > .env.local && npm run dev
```

The agent plans with an LLM: **Groq** (open models such as `openai/gpt-oss-120b`; free tier) when `GROQ_API_KEY` is set, or **Claude** (`claude-opus-5-5`) when `ANTHROPIC_API_KEY` is set, and a simple rule-based planner otherwise. The screen and the agent's signed run report say which planner ran. Whichever it is, it is not trusted: the contract enforces the card.

Useful commands: `npm run ensure status` (what the chain enforces right now), `npm run ensure check` (genuine vs forged owner signature against the live precompile), `npm run ensure verify-report` (the agent's signed run report).

## Repository

```
contracts/   EnsureCards.sol + 27 Foundry tests (MockPQC stands in for the precompiles locally)
agent/       CLI, the Ensure node (merchant APIs, agent, SSE), AI planner (Groq or Claude)
web/         landing page + 3D app (three.js); simulation and live modes
docs/        screenshots of the user flow
```

## Limits

- Testnet only; test QOR has no value. The Ensure node holds testnet keys in `~/.config/ensure`.
- Ensure cards are not bank cards: they work where merchants accept QOR vouchers. A card-issuer partner could bridge them to Visa/Mastercard later.

## Credits

Built with the QoreChain developer kits from [Build Before Q-Day](https://build.qorechain.io): `@qorechain/sdk`, `@qorechain/evm`, `@qorechain/qoresign`, and the workshop material in `build-before-qday` (PQ registration, EVM windows, authenticators, QoreX). 3D with three.js; ML-DSA-87 in the browser with `@noble/post-quantum`.

MIT licensed. See [LICENSE](LICENSE).
