// ensure - quantum-safe spending cards for AI agents on QoreChain (diana testnet).
//
// Setup
//   init                          create the owner, agent and merchant-gateway accounts (keys stay in ~/.config/ensure)
//   whoami                        addresses (no secrets)
//   balance                       balances, plus the owner's funds inside EnsureCards
//   send agent|gateway|<qor1> <QOR>   owner sends QOR (gas money)
//   register owner|agent|gateway  register the account's ML-DSA-87 key (once)
//   window owner|agent|gateway [blocks] [txs] [maxQOR]
//                                 open a scoped EVM window (agent and gateway: EnsureCards only)
//   link <perTx> <daily> [hours]  link the agent's ed25519 key to the owner account with native spending rules
//   refuel <QOR>                  the agent tops up its own gas from the owner's account, inside those rules
//   deploy                        deploy EnsureCards (owner)
//   deposit <QOR>                 owner deposits QOR into EnsureCards
//   issue "<name>" <limit> <perMerchant> <days>   owner issues a card to the agent (ML-DSA-87 signed, agent relays)
//   allow <card> <merchant|all> [off]             owner allows merchants on a card (ML-DSA-87 signed)
//   instruct "<task>" [hours]     owner signs the agent's task with QoreSign (secp256k1 + ML-DSA-87)
//
// Running
//   serve                         the Ensure node: three paid APIs, the agent, and a live event stream for the web app
//   status                        what the chain enforces right now
//   freeze <card> / unfreeze <card>   freezing needs the owner or agent; unfreezing needs the owner's ML-DSA-87 signature
//   check                         dry-run the live precompiles: a genuine owner signature passes, a forged one fails
//   verify-report [file]          check a run report's hybrid signature against the agent's on-chain key
//   revoke                        owner revokes the agent's linked key
import { readFileSync, readdirSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import {
  generateMnemonic, fetchPqcStatus, buildRegisterPqcKeyMsg, signProofOfPossession,
  signAuthenticatorLinkEd25519, linkAuthenticatorMsgs, revokeAuthenticatorMsg, buildPhantomExecuteCosmos,
  fetchAuthNonce, fetchSpendingRules, fetchAuthenticators, decodeAuthenticatorExecutions,
  openEvmWindowMsg, fetchEvmWindow, pqcSign, type UnifiedAccount,
} from "@qorechain/sdk";
import { signMessage, fromHex } from "@qorechain/qoresign";
import { verifyMessageWithChain } from "@qorechain/qoresign/network";
import { toHex, parseEther, maxUint256, type Hex } from "viem";
import {
  CHAIN_ID, REST, EXPLORER, ROOT, OWNER_ENV, AGENT_ENV, GATEWAY_ENV, MERCHANTS,
  loadState, saveState, writeSecret, owner, agent, gateway, agentKey,
  toUqor, fmt, fmtWei, hex, sleep, balance, broadcast, onChain,
  pub, walletFor, EVM_FEES, why, cardsAbi, cardsBytecode, cardsTx, readCards,
} from "./lib.js";

const INBOX = join(ROOT, "inbox");
const REPORTS = join(ROOT, "reports");
const ok = (s: string) => console.log(`  \x1b[32m✔\x1b[0m ${s}`);
const no = (s: string) => console.log(`  \x1b[31m✘\x1b[0m ${s}`);
const info = (s: string) => console.log(`    ${s}`);

// ---------------------------------------------------------------- shared with the node

export function classicalKey(acc: UnifiedAccount) {
  return { type: "eth_secp256k1" as const, privateKey: fromHex(acc.privateKey.slice(2)), publicKey: fromHex(acc.publicKey.slice(2)) };
}

/** QoreSign hybrid message signature: ADR-36 (secp256k1) + ML-DSA-87 over the same data. */
export function signHybridMessage(acc: UnifiedAccount, data: string) {
  return signMessage({ chainId: CHAIN_ID, signer: acc.cosmos, data, classicalKey: classicalKey(acc), pqKey: { secretKey: acc.pqc.secretKey } });
}

/** An owner action: the owner signs the contract's message with ML-DSA-87; the agent relays it (anyone may). */
export async function ownerSigned(fn: string, msgFn: string, msgArgs: unknown[], callArgs: unknown[], gas = 1_200_000n) {
  const o = await owner(), a = await agent();
  const n = await readCards<bigint>("nonces", [o.evm]);
  const msg = await readCards<Hex>(msgFn, [...msgArgs, n]);
  const sig = pqcSign(o.pqc.secretKey, Buffer.from(msg.slice(2), "hex"));
  return cardsTx(a, fn, [...callArgs, toHex(sig)], gas);
}

export async function issueCard(name: string, limitQor: string, perTabQor: string, days: string) {
  const o = await owner(), a = await agent();
  const id = await readCards<bigint>("cardCount");
  const expiry = BigInt(Math.floor(Date.now() / 1000) + Number(days) * 86400);
  const args = [o.evm, maxUint256, a.evm, parseEther(limitQor), parseEther(perTabQor), expiry, 6 * 3600];
  const r = await ownerSigned("setCard", "cardMessage", args, args);
  if (r.ok) {
    const s = loadState();
    s.cardNames = { ...(s.cardNames ?? {}), [Number(id)]: name };
    saveState(s);
  }
  return { ...r, id: Number(id) };
}

export async function allowMerchant(card: number, merchant: Hex, allowed = true) {
  const args = [BigInt(card), merchant, allowed];
  return ownerSigned("setMerchant", "merchantMessage", args, args);
}

export async function payNative(to: string, qor: string, memo: string): Promise<{ ok: boolean; tx?: string; why?: string }> {
  // Only the owner's address is needed: the agent's linked ed25519 key signs, inside the owner's rules.
  const o = { cosmos: loadState().owner?.cosmos ?? (await owner()).cosmos }, a = await agent(), k = agentKey();
  const { nonce } = await fetchAuthNonce({ rest: REST, address: o.cosmos, pubkey: k.pk });
  const msg = await buildPhantomExecuteCosmos({ wallet: k.wallet, relayer: a.cosmos, chainId: CHAIN_ID, account: o.cosmos, to, amount: `${toUqor(qor)}uqor`, nonce });
  let res: any;
  try {
    res = await broadcast(a, [msg], memo.slice(0, 120));
  } catch (e: any) {
    const m = String(e?.message ?? e);
    return { ok: false, why: m.match(/: ([^:()]*(revoked|expired|not permitted|limit)[^()]*)\)/)?.[1] ?? m.slice(0, 200) };
  }
  if (res.code) return { ok: false, tx: res.transactionHash, why: `code ${res.code}: ${res.rawLog}` };
  const c = await onChain(res.transactionHash);
  const [x] = decodeAuthenticatorExecutions({ msgResponses: res.msgResponses ?? [], events: c?.events ?? res.events ?? [] }, [msg]);
  if (x && !x.success) return { ok: false, tx: res.transactionHash, why: x.reason || x.vmError || "execution failed" };
  return { ok: true, tx: res.transactionHash };
}

const accountFor = (who: string) => (who === "agent" ? agent() : who === "gateway" ? gateway() : owner());
const done = (r: { ok: boolean; hash?: string; why?: string }, what: string) =>
  (r.ok ? ok : no)(`${what}: ${r.ok ? "done" : `REFUSED ${r.why}`}${r.hash ? `  ${EXPLORER}${r.hash}` : ""}`);

// ---------------------------------------------------------------- commands

const cmds: Record<string, (...a: string[]) => Promise<void>> = {
  async init() {
    if (!existsSync(OWNER_ENV)) writeSecret(OWNER_ENV, ["# Ensure owner account. QoreChain diana TESTNET only.", `OWNER_MNEMONIC="${generateMnemonic(256)}"`]);
    if (!existsSync(AGENT_ENV))
      writeSecret(AGENT_ENV, ["# Ensure agent keys. QoreChain diana TESTNET only.", `AGENT_MNEMONIC="${generateMnemonic(256)}"`, `AGENT_ED25519_KEY=${randomBytes(32).toString("hex")}`]);
    if (!existsSync(GATEWAY_ENV)) writeSecret(GATEWAY_ENV, ["# Ensure merchant gateway. QoreChain diana TESTNET only.", `GATEWAY_MNEMONIC="${generateMnemonic(256)}"`]);
    const s = loadState();
    const o = await owner();
    s.owner = { cosmos: o.cosmos, evm: o.evm as Hex };
    s.merchants = await Promise.all(MERCHANTS.map(async (m, i) => ({ ...m, addr: (await gateway(i + 1)).evm as Hex })));
    saveState(s);
    await cmds.whoami();
  },

  async whoami() {
    const o = await owner(), a = await agent(), g = await gateway(), s = loadState();
    console.log(`owner    ${o.cosmos}  ${o.evm}`);
    console.log(`agent    ${a.cosmos}  ${a.evm}   (card holder, relays owner signatures)`);
    console.log(`gateway  ${g.cosmos}  ${g.evm}   (settles merchants' tabs)`);
    console.log(`agent key  ed25519 ${hex(agentKey().pk).slice(0, 16)}…  (linked signer on the owner's account)`);
    for (const m of s.merchants ?? []) console.log(`merchant ${m.name.padEnd(10)} ${m.addr}  ${m.what}, ${m.price / 1e6} QOR per request`);
    if (s.cards) console.log(`EnsureCards ${s.cards}`);
  },

  async balance() {
    const o = await owner(), a = await agent(), g = await gateway(), s = loadState();
    console.log(`owner    ${fmt(await balance(o.cosmos))}`);
    console.log(`agent    ${fmt(await balance(a.cosmos))}`);
    console.log(`gateway  ${fmt(await balance(g.cosmos))}`);
    if (s.cards) console.log(`owner funds in EnsureCards  ${fmtWei(await readCards<bigint>("funds", [o.evm]))}`);
    for (const m of s.merchants ?? []) console.log(`merchant ${m.name.padEnd(10)} ${fmtWei(await pub.getBalance({ address: m.addr }))}`);
  },

  async register(who = "owner") {
    const acc = await accountFor(who);
    const st = await fetchPqcStatus({ rest: REST, address: acc.cosmos });
    if (st.registered) return ok(`${who} ${acc.cosmos}: ML-DSA-87 key already registered`);
    const pop = signProofOfPossession({ chainId: CHAIN_ID, account: acc.cosmos, keypair: acc.pqc });
    const msg = buildRegisterPqcKeyMsg(acc.cosmos, { pqcKeypair: acc.pqc, proofOfPossession: pop });
    const res: any = await broadcast(acc, [msg], "ensure: register ML-DSA-87 key", "classical");
    if (res.code) { no(`REFUSED code ${res.code}: ${res.rawLog}`); process.exitCode = 1; return; }
    ok(`${who} ML-DSA-87 key registered with proof of possession: ${EXPLORER}${res.transactionHash}`);
  },

  async send(to: string, qor: string) {
    const o = await owner();
    const dest = to === "agent" || to === "gateway" ? (await accountFor(to)).cosmos : to;
    const st = await fetchPqcStatus({ rest: REST, address: o.cosmos });
    const res: any = await broadcast(o, [{ typeUrl: "/cosmos.bank.v1beta1.MsgSend", value: { fromAddress: o.cosmos, toAddress: dest, amount: [{ denom: "uqor", amount: toUqor(qor) }] } }], "ensure: transfer", st.registered ? "hybrid" : "classical");
    (res.code ? no : ok)(res.code ? `REFUSED code ${res.code}: ${res.rawLog}` : `${qor} QOR → ${dest}: ${EXPLORER}${res.transactionHash}`);
  },

  async window(who = "agent", blocks = "17280", txs = "300", maxQor = "8") {
    const acc = await accountFor(who);
    const s = loadState();
    const allowedTargets = who === "owner" ? undefined : s.cards ? [s.cards] : (() => { throw new Error("deploy EnsureCards first: this window is narrowed to it"); })();
    const msg = openEvmWindowMsg({ sender: acc.cosmos, blocks: BigInt(blocks), maxTxs: BigInt(txs), maxValue: BigInt(toUqor(maxQor)), ...(allowedTargets ? { allowedTargets } : {}) } as any);
    const res: any = await broadcast(acc, [msg], `ensure: scoped EVM window (${who})`);
    if (res.code) { no(`REFUSED code ${res.code}: ${res.rawLog}`); process.exitCode = 1; return; }
    ok(`${who} EVM window opened (hybrid-signed MsgOpenEVMWindow): ${blocks} blocks, ${txs} txs, ${maxQor} QOR incl. fees${allowedTargets ? `, targets: ${allowedTargets.join(", ")} only` : ""}`);
    info(`${EXPLORER}${res.transactionHash}`);
    info("waiting 10 s: opening the window advanced the account's nonce");
    await sleep(10000);
  },

  async link(perTx = "1", daily = "3", hours = "72") {
    const o = await owner(), k = agentKey();
    const proof = signAuthenticatorLinkEd25519({ chainId: CHAIN_ID, account: o.cosmos, privateKey: k.sk });
    const msgs = linkAuthenticatorMsgs({
      owner: o.cosmos, chainId: CHAIN_ID, ...(proof as any),
      permissions: ["send"],
      expiryUnix: Math.floor(Date.now() / 1000) + Number(hours) * 3600,
      label: "ensure agent (gas refuel)",
      spendingRule: { id: "ensure", enabled: true, perTxLimit: toUqor(perTx), dailyLimit: toUqor(daily), allowedDenoms: ["uqor"] },
    } as any);
    const res: any = await broadcast(o, msgs, "ensure: link agent with spending rules");
    if (res.code) { no(`REFUSED code ${res.code}: ${res.rawLog}`); process.exitCode = 1; return; }
    ok(`agent key linked to ${o.cosmos}: send QOR only, ≤ ${perTx} QOR per payment, ≤ ${daily} QOR per day, expires in ${hours} h`);
    info(`${EXPLORER}${res.transactionHash}`);
  },

  async refuel(qor = "1") {
    const a = await agent();
    const r = await payNative(a.cosmos, qor, "ensure: agent gas refuel");
    (r.ok ? ok : no)(r.ok ? `agent refuelled ${qor} QOR from the owner's account via its linked key` : `chain refused: ${r.why}`);
    if (r.tx) info(`${EXPLORER}${r.tx}`);
  },

  async deploy() {
    const o = await owner();
    const hash = await walletFor(o).deployContract({ abi: cardsAbi, bytecode: cardsBytecode(), gas: 3_500_000n, ...EVM_FEES } as any);
    const r = await pub.waitForTransactionReceipt({ hash });
    if (r.status !== "success" || !r.contractAddress) { no(`deploy ${r.status}: ${EXPLORER}${hash}`); process.exitCode = 1; return; }
    saveState({ ...loadState(), cards: r.contractAddress });
    ok(`EnsureCards deployed at ${r.contractAddress} (gas ${r.gasUsed})`);
    info(`${EXPLORER}${hash}`);
  },

  async deposit(qor = "10") {
    const o = await owner();
    done(await cardsTx(o, "deposit", [], 120_000n, parseEther(qor)), `owner deposits ${qor} QOR into EnsureCards`);
  },

  async issue(name = "Research agent", limit = "3", perTab = "0.6", days = "7") {
    console.log(`owner issues "${name}": limit ${limit} QOR, ≤ ${perTab} QOR per merchant, ${days} days (ML-DSA-87 signed, agent relays)`);
    const r = await issueCard(name, limit, perTab, days);
    done(r, `card ${r.id}`);
  },

  async allow(card: string, which = "all", onOff = "on") {
    const s = loadState();
    const list = which === "all" ? s.merchants ?? [] : (s.merchants ?? []).filter((m) => m.name.toLowerCase() === which.toLowerCase() || m.addr.toLowerCase() === which.toLowerCase());
    if (!list.length) throw new Error(`no merchant "${which}"`);
    for (const m of list) done(await allowMerchant(Number(card), m.addr, onOff !== "off"), `card ${card}: ${onOff === "off" ? "remove" : "allow"} ${m.name}`);
  },

  async instruct(task: string, hours = "48") {
    if (!task) throw new Error('usage: instruct "<task>" [hours]');
    const o = await owner();
    const body = { v: 1, kind: "ensure-task", owner: o.cosmos, cards: loadState().cards, issuedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + Number(hours) * 3600e3).toISOString(), task };
    const data = JSON.stringify(body);
    mkdirSync(INBOX, { recursive: true });
    writeFileSync(join(INBOX, "task.json"), JSON.stringify({ data, signature: signHybridMessage(o, data) }, null, 2) + "\n");
    ok(`task signed by ${o.cosmos} (secp256k1 ADR-36 + ML-DSA-87): inbox/task.json`);
  },

  /** A public demo card owned by the gateway account, so the hosted node never needs the main owner's key. */
  async demo(deposit = "3", limit = "2", perTab = "0.4", days = "21") {
    const g = await gateway(), a = await agent(), s = loadState();
    done(await cardsTx(g, "deposit", [], 120_000n, parseEther(deposit)), `gateway deposits ${deposit} QOR for the demo card`);
    const id = Number(await readCards<bigint>("cardCount"));
    const expiry = BigInt(Math.floor(Date.now() / 1000) + Number(days) * 86400);
    // The owner's own call, inside its post-quantum EVM window: empty signature path.
    const r = await cardsTx(g, "setCard", [g.evm, maxUint256, a.evm, parseEther(limit), parseEther(perTab), expiry, 6 * 3600, "0x"], 1_200_000n);
    done(r, `demo card ${id} (owner: gateway, agent: ${a.evm})`);
    if (!r.ok) return;
    for (const m of s.merchants ?? []) done(await cardsTx(g, "setMerchant", [BigInt(id), m.addr, true, "0x"], 1_200_000n), `card ${id}: allow ${m.name}`);
    const st = loadState();
    st.cardNames = { ...(st.cardNames ?? {}), [id]: "Demo agent" };
    st.demoCard = id;
    saveState(st);
  },

  async serve() {
    await import("./node.js");
  },

  async status() {
    const s = loadState(), o = await owner(), a = await agent(), g = await gateway(), k = agentKey();
    console.log("\x1b[1mWhat QoreChain enforces for Ensure right now\x1b[0m\n");
    for (const [n, acc] of [["owner", o], ["agent", a], ["gateway", g]] as const) {
      const st = await fetchPqcStatus({ rest: REST, address: acc.cosmos });
      const w = await fetchEvmWindow({ rest: REST, address: acc.cosmos });
      console.log(`${n.padEnd(8)} ${acc.evm}  ${fmt(await balance(acc.cosmos)).padEnd(12)} ML-DSA-87 ${st.registered ? "registered" : "-"}  window ${!w.found ? "none" : `${w.live ? "live" : "closed"} (${w.remainingTxs} txs, ${fmt(w.remainingValue)}${w.allowedTargets.length ? ", EnsureCards only" : ""})`}`);
    }
    const [rules, auths] = await Promise.all([
      fetchSpendingRules({ rest: REST, address: o.cosmos }).catch(() => ({ rules: [] as any[] })),
      fetchAuthenticators({ rest: REST, address: o.cosmos }).catch(() => [] as any[]),
    ]);
    if (!rules.rules.length) info("native rules: none yet (run `link`)");
    const me = auths.find((x: any) => x.pubkeyHex.toLowerCase() === hex(k.pk));
    for (const x of rules.rules) info(`native rule "${x.id}": ≤ ${fmt(x.perTxLimit)} per payment, ≤ ${fmt(x.dailyLimit)} per day; agent key ${me ? (me.revoked ? "REVOKED" : "linked") : "not linked"}`);
    if (!s.cards) return;
    console.log(`\nEnsureCards ${s.cards}   owner funds ${fmtWei(await readCards<bigint>("funds", [o.evm]))}`);
    const count = Number(await readCards<bigint>("cardCount"));
    for (let id = 0; id < count; id++) {
      const c = await readCards<any[]>("cards", [BigInt(id)]);
      console.log(`card ${id} "${s.cardNames?.[id] ?? "?"}"  ${c[6] ? "FROZEN" : "active"}  limit ${fmtWei(c[2])}, ≤ ${fmtWei(c[3])} per merchant, spent ${fmtWei(c[7])}, in tabs ${fmtWei(c[8])}, until ${new Date(Number(c[4]) * 1000).toISOString().slice(0, 16)}Z`);
      for (const m of s.merchants ?? []) {
        const [allowed, t] = await Promise.all([readCards<boolean>("merchantAllowed", [BigInt(id), m.addr]), readCards<any[]>("tabs", [BigInt(id), m.addr])]);
        info(`${m.name.padEnd(10)} ${allowed ? "allowed" : "-      "}  ${t[4] ? `tab open: ${fmtWei(t[0])} locked, ${fmtWei(t[1])} settled` : "no tab"} (epoch ${t[3]})`);
      }
    }
  },

  async freeze(card = "0") {
    done(await cardsTx(await agent(), "freeze", [BigInt(card)], 150_000n), `card ${card} frozen by the agent`);
  },

  async unfreeze(card = "0") {
    done(await ownerSigned("unfreeze", "unfreezeMessage", [BigInt(card)], [BigInt(card)]), `card ${card} unfrozen with the owner's ML-DSA-87 signature`);
  },

  async check() {
    await import("./check.js");
  },

  async "verify-report"(file?: string) {
    const f = file ?? join(REPORTS, readdirSync(REPORTS).filter((x) => x.endsWith(".json")).sort().pop()!);
    const { data, signature } = JSON.parse(readFileSync(f, "utf8"));
    const r = JSON.parse(data);
    const a = await agent();
    if (r.agent !== a.cosmos) { no(`report claims agent ${r.agent}, expected ${a.cosmos}`); process.exitCode = 1; return; }
    try {
      await verifyMessageWithChain({ rest: REST, chainId: CHAIN_ID, signer: r.agent, data, signature, requirePq: true });
      ok(`report ${f.split("/").pop()} is authentic: hybrid signature by ${r.agent} (ML-DSA-87 key on chain)`);
      info(`${r.vouchers} vouchers, ${r.settled.length} settlements, planner ${r.planner}`);
    } catch (e: any) { no(`report signature rejected: ${e?.code ?? e?.message ?? e}`); process.exitCode = 1; }
  },

  async revoke() {
    const o = await owner(), k = agentKey();
    const res: any = await broadcast(o, [revokeAuthenticatorMsg({ owner: o.cosmos, scheme: "ed25519", pubkey: k.pk } as any)], "ensure: revoke agent");
    (res.code ? no : ok)(res.code ? `REFUSED code ${res.code}: ${res.rawLog}` : `agent key revoked: ${EXPLORER}${res.transactionHash}`);
  },
};

const isMain = process.argv[1]?.endsWith("cli.ts") || process.argv[1]?.endsWith("cli.js");
if (isMain) {
  const [cmd, ...args] = process.argv.slice(2);
  if (!cmd || !cmds[cmd]) {
    console.log(readFileSync(new URL(import.meta.url), "utf8").split("\n").filter((l) => l.startsWith("//")).map((l) => l.slice(3)).join("\n"));
    process.exit(cmd ? 1 : 0);
  }
  cmds[cmd](...args).catch((e) => { console.error(`error: ${why(e)}`); process.exitCode = 1; });
}
