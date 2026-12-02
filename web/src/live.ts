// Live source: reads EnsureCards on the QoreChain diana testnet, lets anyone with
// QoreX own cards (every EVM call runs inside their post-quantum EVM window), and
// streams the agent's off-chain vouchers from the Ensure node, which also serves this app.
import {
  createPublicClient, createWalletClient, custom, defineChain, getAddress, http, maxUint256, parseAbi,
  type Address, type Hex,
} from "viem";
import abi from "./abi.json";
import type { AttackKind, Card, FeedEvent, Merchant, Source, Tab } from "./types";

const WEI_PER_U = 10n ** 12n;
const toU = (wei: bigint) => Number(wei / WEI_PER_U);
const toWei = (u: number) => BigInt(Math.round(u)) * WEI_PER_U;
const same = (a?: string, b?: string) => !!a && !!b && a.toLowerCase() === b.toLowerCase();
const PQC_KEYS = "0x0000000000000000000000000000000000000a02" as const;
const pqcAbi = parseAbi(["function pqcKeyStatus(address) view returns (bool registered, uint8 algorithmId, bytes pubkey, bool possessionProven)"]);

export const diana = defineChain({
  id: 9800,
  name: "QoreChain Testnet (diana)",
  nativeCurrency: { name: "QOR", symbol: "QOR", decimals: 18 },
  rpcUrls: { default: { http: ["https://evm-testnet.qore.host"] } },
  blockExplorers: { default: { name: "QoreChain Explorer", url: "https://explore.qore.network" } },
});

export interface NodeInfo {
  cards: Address;
  agent: Address;
  gateway: Address;
  owner?: Address;
  demoCard: number | null;
  merchants: Merchant[];
  cardNames: Record<number, string>;
}

/** Find the Ensure node: the configured URL, or the server this page came from. */
export async function findNode(url: string): Promise<NodeInfo | null> {
  try {
    const r = await fetch(`${url}/info`, { headers: { accept: "application/json" } });
    if (!r.ok || !r.headers.get("content-type")?.includes("json")) return null;
    return await r.json();
  } catch {
    return null;
  }
}

export class Live implements Source {
  readonly mode = "live" as const;
  private pub = createPublicClient({ chain: diana, transport: http() });
  account?: Address;
  private list: Card[] = [];
  private names: Record<number, string>;
  private tabs = new Map<string, Tab>();
  private allow = new Map<string, boolean>();
  private ownerFunds = 0;
  private listeners: ((e: FeedEvent) => void)[] = [];
  private refreshing = false;

  constructor(private node: string, readonly info: NodeInfo) {
    this.names = { ...info.cardNames };
  }

  get demoCard() { return this.info.demoCard; }

  async start() {
    const es = new EventSource(`${this.node}/events`);
    es.onmessage = (m) => {
      const e = JSON.parse(m.data) as FeedEvent;
      if (e.kind === "voucher") {
        const t = this.tabs.get(`${e.card}:${e.merchant}`);
        if (t) t.owed = Math.max(t.owed, e.total);
      }
      this.emit(e);
      if (e.kind !== "voucher" && e.kind !== "say") void this.refresh();
    };
    await this.refresh();
    setInterval(() => void this.refresh(), 5000);
  }

  // ------------------------------------------------------------ reads
  cards() { return this.list; }
  merchants() { return this.info.merchants; }
  funds() { return this.ownerFunds; }
  tab(card: number, m: string) { return this.tabs.get(`${card}:${m}`); }
  allowed(card: number, m: string) { return this.allow.get(`${card}:${m}`) ?? false; }
  on(fn: (e: FeedEvent) => void) { this.listeners.push(fn); }
  private emit(e: FeedEvent) { for (const l of this.listeners) l(e); }

  private read<T>(functionName: string, args: unknown[] = []) {
    return this.pub.readContract({ address: this.info.cards, abi, functionName, args }) as Promise<T>;
  }

  /** Visitors see the showcase cards; a connected owner sees their own. */
  private shown(owner: Address) {
    if (this.account) return same(owner, this.account);
    return same(owner, this.info.gateway) || same(owner, this.info.owner);
  }

  async refresh() {
    if (this.refreshing) return;
    this.refreshing = true;
    try {
      const count = Number(await this.read<bigint>("cardCount"));
      const all = await Promise.all(
        Array.from({ length: count }, (_, id) =>
          this.read<[Address, Address, bigint, bigint, bigint, number, boolean, bigint, bigint]>("cards", [BigInt(id)]).then((c) => [id, c] as const)),
      );
      const cards: Card[] = [];
      for (const [id, [owner, agent, limit, perTabCap, expiry, , frozen, spent, locked]] of all) {
        if (!this.shown(owner)) continue;
        cards.push({
          id, owner, agent, frozen,
          name: this.names[id] ?? (id === this.info.demoCard ? "Demo agent" : `Agent card ${id}`),
          limit: toU(limit), perTabCap: toU(perTabCap), expiry: Number(expiry), spent: toU(spent), locked: toU(locked),
        });
      }
      await Promise.all(cards.flatMap((c) => this.info.merchants.map(async (s) => {
        const [[deposit, settled, , epoch, open], allowed] = await Promise.all([
          this.read<[bigint, bigint, bigint, number, boolean]>("tabs", [BigInt(c.id), s.addr]),
          this.read<boolean>("merchantAllowed", [BigInt(c.id), s.addr]),
        ]);
        const key = `${c.id}:${s.addr}`;
        const prev = this.tabs.get(key);
        const sameTab = prev && prev.epoch === epoch && prev.open === open;
        this.tabs.set(key, { deposit: toU(deposit), settled: toU(settled), epoch, open, owed: sameTab ? Math.max(prev.owed, toU(settled)) : toU(settled) });
        this.allow.set(key, allowed);
      })));
      // the demo card first, then by id
      cards.sort((a, b) => (a.id === this.info.demoCard ? -1 : b.id === this.info.demoCard ? 1 : a.id - b.id));
      this.list = cards;
      const owner = this.account ?? this.info.gateway;
      this.ownerFunds = toU(await this.read<bigint>("funds", [owner]));
      this.emit({ kind: "say", text: "" });
    } finally {
      this.refreshing = false;
    }
  }

  // ------------------------------------------------------------ the Ensure node
  private async post(path: string, body?: unknown) {
    const r = await fetch(`${this.node}${path}`, { method: "POST", body: body ? JSON.stringify(body) : undefined });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error ?? j.why ?? `The Ensure node said ${r.status}`);
    return j;
  }

  async runAgent(card: number) { await this.post(`/run?card=${card}`); }
  async attack(card: number, kind: AttackKind) { await this.post(`/attack?card=${card}&kind=${kind}`); }

  // ------------------------------------------------------------ QoreX
  async connect(): Promise<Address> {
    const eth = (window as any).ethereum;
    if (!eth) throw new Error("QoreX not found. Install the QoreX extension and switch it to Testnet.");
    const [a] = await eth.request({ method: "eth_requestAccounts" });
    try {
      await eth.request({ method: "wallet_switchEthereumChain", params: [{ chainId: "0x2648" }] });
    } catch { /* QoreX may already be on the testnet */ }
    this.account = getAddress(a);
    this.list = [];
    await this.refresh();
    return this.account;
  }

  /** Every owner action needs a registered, proven ML-DSA-87 key: QoreX registers it on the account's first native send. */
  async pqReady(addr: Address) {
    const [registered, , , proven] = await this.pub.readContract({ address: PQC_KEYS, abi: pqcAbi, functionName: "pqcKeyStatus", args: [addr] });
    return registered && proven;
  }

  private async write(functionName: string, args: unknown[], value?: bigint): Promise<Hex> {
    if (!this.account) await this.connect();
    const wallet = createWalletClient({ account: this.account!, chain: diana, transport: custom((window as any).ethereum) });
    const hash = await wallet.writeContract({ address: this.info.cards, abi, functionName, args, value, chain: diana, account: this.account!, gas: 1_200_000n });
    const r = await this.pub.waitForTransactionReceipt({ hash });
    if (r.status !== "success") throw new Error(`${functionName} reverted on chain (${hash.slice(0, 10)}…)`);
    return hash;
  }

  /** Issue a card held by Ensure's agent, owned by the connected QoreX account. */
  async issue(i: { name: string; limit: number; perTabCap: number; days: number; merchants: string[]; deposit?: number }, progress?: (s: string) => void) {
    if (!this.account) await this.connect();
    const me = this.account!;
    if (!(await this.pqReady(me)))
      throw new Error("Your QoreX account has no post-quantum key on chain yet. Send any amount of QOR once from QoreX (for example to yourself): QoreX registers the key on the first send.");
    const free = toU(await this.read<bigint>("funds", [me]));
    const need = Math.max(0, (i.deposit ?? i.limit) - free);
    if (need > 0) {
      progress?.(`Approve in QoreX: deposit ${need / 1e6} QOR into EnsureCards.`);
      await this.write("deposit", [], toWei(need));
    }
    const id = Number(await this.read<bigint>("cardCount"));
    progress?.("Approve in QoreX: issue the card. Your own call, inside your post-quantum EVM window.");
    const expiry = BigInt(Math.floor(Date.now() / 1000) + i.days * 86400);
    await this.write("setCard", [me, maxUint256, this.info.agent, toWei(i.limit), toWei(i.perTabCap), expiry, 6 * 3600, "0x"]);
    let card = id;
    // If someone issued a card at the same moment, find ours.
    const c = await this.read<[Address]>("cards", [BigInt(id)]);
    if (!same(c[0], me)) {
      const n = Number(await this.read<bigint>("cardCount"));
      for (let k = n - 1; k >= id; k--) if (same((await this.read<[Address]>("cards", [BigInt(k)]))[0], me)) { card = k; break; }
    }
    for (const [k, m] of i.merchants.entries()) {
      progress?.(`Approve in QoreX: allow merchant ${k + 1} of ${i.merchants.length}.`);
      await this.write("setMerchant", [BigInt(card), m, true, "0x"]);
    }
    this.names[card] = i.name;
    await this.post("/name", { card, name: i.name }).catch(() => {});
    await this.refresh();
    this.emit({ kind: "issue", card });
    return card;
  }

  private card(id: number) { return this.list.find((c) => c.id === id); }

  async freeze(id: number) {
    const c = this.card(id);
    if (this.account && same(c?.owner, this.account)) { await this.write("freeze", [BigInt(id)]); this.emit({ kind: "freeze", card: id }); }
    else if (id === this.info.demoCard) await this.post(`/freeze?card=${id}`);
    else throw new Error("Only this card's owner can freeze it. Connect their QoreX wallet.");
    await this.refresh();
  }

  /** Take money back: from the connected owner's funds in EnsureCards to their wallet (not what is locked in open tabs). */
  async withdraw(amount: number): Promise<Hex> {
    if (!this.account) await this.connect();
    const me = this.account!;
    const hash = await this.write("withdraw", [me, me, toWei(amount), "0x"]);
    await this.refresh();
    return hash;
  }

  async unfreeze(id: number) {
    const c = this.card(id);
    if (this.account && same(c?.owner, this.account)) { await this.write("unfreeze", [BigInt(id), "0x"]); this.emit({ kind: "unfreeze", card: id }); }
    else if (id === this.info.demoCard) await this.post(`/unfreeze?card=${id}`);
    else throw new Error("Unfreezing needs the card owner's post-quantum authorisation. Connect their QoreX wallet.");
    await this.refresh();
  }
}
