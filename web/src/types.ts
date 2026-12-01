// Shared shapes between the data sources (simulation or live chain) and the UI.
// Amounts are in micro-QOR (integers) so nothing drifts.

export interface Card {
  id: number;
  name: string;
  owner: string;
  agent: string;
  limit: number;
  perTabCap: number;
  expiry: number; // unix seconds
  frozen: boolean;
  spent: number;
  locked: number;
}

export interface Merchant {
  addr: string;
  name: string;
  what: string; // what it sells
  price: number; // per request
}

export interface Tab {
  deposit: number;
  settled: number;
  owed: number; // newest voucher total the merchant holds (off chain)
  epoch: number;
  open: boolean;
}

export type FeedEvent =
  | { kind: "issue"; card: number }
  | { kind: "allow"; card: number; merchant: string }
  | { kind: "open"; card: number; merchant: string; amount: number; tx?: string }
  | { kind: "voucher"; card: number; merchant: string; total: number; delta: number; sig: string; sigBytes: number; ms: number; what: string }
  | { kind: "settle"; card: number; merchant: string; paid: number; total: number; tx?: string }
  | { kind: "refused"; card: number; target: string; reason: string; attack: AttackKind; tx?: string }
  | { kind: "freeze"; card: number }
  | { kind: "unfreeze"; card: number }
  | { kind: "say"; text: string };

export type AttackKind = "injection" | "forged" | "replay" | "overspend" | "stranger";

export interface Source {
  readonly mode: "simulation" | "live";
  cards(): Card[];
  merchants(): Merchant[];
  tab(card: number, merchant: string): Tab | undefined;
  allowed(card: number, merchant: string): boolean;
  funds(): number;
  on(fn: (e: FeedEvent) => void): void;
  issue(input: { name: string; limit: number; perTabCap: number; days: number; merchants: string[] }): Promise<number>;
  freeze(card: number): Promise<void>;
  unfreeze(card: number): Promise<void>;
  runAgent(card: number): Promise<void>;
  attack(card: number, kind: AttackKind): Promise<void>;
}

export const QOR = 1_000_000;
export const fmt = (u: number, dp = 3) =>
  (u / QOR).toLocaleString("en-US", { minimumFractionDigits: dp, maximumFractionDigits: dp });
export const short = (a: string) => (a.length > 12 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a);
