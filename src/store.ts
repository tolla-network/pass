// Local state in ~/.tolla (or $TOLLA_HOME):
//   pass.json     the agent key, encrypted with scrypt + AES-256-GCM under your passphrase
//   caps.json     spend caps and the merchant allow-list (changed only by the CLI)
//   ledger.jsonl  one line per signed payment and one per outcome
import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Hex } from "viem";
import { NETWORK, parseUsdg } from "./chain.js";

export const home = () => process.env.TOLLA_HOME || join(homedir(), ".tolla");
const passFile = () => join(home(), "pass.json");
const capsFile = () => join(home(), "caps.json");
const ledgerFile = () => join(home(), "ledger.jsonl");

const SCRYPT = { N: 1 << 17, r: 8, p: 1, maxmem: 256 * 1024 * 1024 };

function ensureHome() {
  if (!existsSync(home())) mkdirSync(home(), { recursive: true, mode: 0o700 });
}

function secureWrite(path: string, data: string) {
  ensureHome();
  writeFileSync(path, data, { mode: 0o600 });
  try {
    chmodSync(path, 0o600);
  } catch {
    /* Windows: the user profile's ACLs apply instead */
  }
}

// ---- key ----

export const hasPass = () => existsSync(passFile());

export function savePass(privateKey: Hex, address: string, passphrase: string) {
  if (passphrase.length < 8) throw new Error("Use a passphrase of at least 8 characters.");
  const salt = randomBytes(32);
  const iv = randomBytes(12);
  const key = scryptSync(passphrase, salt, 32, SCRYPT);
  const c = createCipheriv("aes-256-gcm", key, iv);
  const ct = Buffer.concat([c.update(privateKey.slice(2), "hex"), c.final()]);
  const doc = {
    version: 1,
    address,
    kdf: "scrypt",
    kdfparams: { n: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p, salt: salt.toString("hex") },
    cipher: "aes-256-gcm",
    iv: iv.toString("hex"),
    tag: c.getAuthTag().toString("hex"),
    ciphertext: ct.toString("hex"),
  };
  secureWrite(passFile(), JSON.stringify(doc, null, 2));
}

export function passAddress(): string | null {
  if (!hasPass()) return null;
  return JSON.parse(readFileSync(passFile(), "utf8")).address ?? null;
}

export function unlockPass(passphrase: string): Hex {
  if (!hasPass()) throw new Error("No pass yet. Run `tolla-pass init`.");
  const k = JSON.parse(readFileSync(passFile(), "utf8"));
  const key = scryptSync(passphrase, Buffer.from(k.kdfparams.salt, "hex"), 32, { N: k.kdfparams.n, r: k.kdfparams.r, p: k.kdfparams.p, maxmem: SCRYPT.maxmem });
  const d = createDecipheriv("aes-256-gcm", key, Buffer.from(k.iv, "hex"));
  d.setAuthTag(Buffer.from(k.tag, "hex"));
  try {
    return `0x${Buffer.concat([d.update(Buffer.from(k.ciphertext, "hex")), d.final()]).toString("hex")}` as Hex;
  } catch {
    throw new Error("Wrong passphrase.");
  }
}

// ---- caps ----

export type Caps = { perCall: string; perDay: string; perMerchant: string; allow: string[]; network: string };
export const DEFAULT_CAPS: Caps = { perCall: "0.05", perDay: "5.00", perMerchant: "1.00", allow: ["*"], network: NETWORK };
export const CAP_KEYS = ["perCall", "perDay", "perMerchant"] as const;
export type CapKey = (typeof CAP_KEYS)[number];

/** Reads caps.json fresh every time, so a change made with the CLI applies to a running MCP server at once.
 *  A broken file fails closed (an error, never the defaults). */
export function loadCaps(): Caps {
  if (!existsSync(capsFile())) return { ...DEFAULT_CAPS, allow: [...DEFAULT_CAPS.allow] };
  let c: any;
  try {
    c = JSON.parse(readFileSync(capsFile(), "utf8"));
  } catch {
    throw new Error(`${capsFile()} is not valid JSON. Fix it or run \`tolla-pass caps set\` to rewrite it.`);
  }
  const caps: Caps = {
    perCall: String(c.perCall ?? DEFAULT_CAPS.perCall),
    perDay: String(c.perDay ?? DEFAULT_CAPS.perDay),
    perMerchant: String(c.perMerchant ?? DEFAULT_CAPS.perMerchant),
    allow: Array.isArray(c.allow) ? c.allow.map((h: unknown) => String(h).toLowerCase()) : [...DEFAULT_CAPS.allow],
    network: String(c.network ?? NETWORK),
  };
  for (const k of CAP_KEYS) parseUsdg(caps[k]); // throws on a bad value
  return caps;
}

export function saveCaps(c: Caps) {
  for (const k of CAP_KEYS) parseUsdg(c[k]);
  secureWrite(capsFile(), JSON.stringify(c, null, 2) + "\n");
}

export const capsPath = capsFile;
export const capsExist = () => existsSync(capsFile());

// ---- ledger ----

export type LedgerLine = {
  id: string; // the authorization nonce
  time: string;
  host: string;
  url: string;
  amount: string; // USDG, decimal
  payTo: string;
  // "released": the authorization expired and the chain says it was never used, so it can never move funds.
  // "settled": the chain says it was used. Both are written by reconcile() and are final.
  status: "signed" | "paid" | "unconfirmed" | "rejected" | "error" | "released" | "settled";
  validBefore?: string; // unix seconds; after this the signature can no longer be settled
  httpStatus?: number;
  tx?: string | null;
  receipt?: string | null;
};

export function readLedger(): LedgerLine[] {
  if (!existsSync(ledgerFile())) return [];
  const out: LedgerLine[] = [];
  for (const l of readFileSync(ledgerFile(), "utf8").split("\n")) {
    if (!l.trim()) continue;
    try {
      out.push(JSON.parse(l));
    } catch {
      /* skip a torn line */
    }
  }
  return out;
}

export function appendLedger(e: LedgerLine) {
  ensureHome();
  appendFileSync(ledgerFile(), JSON.stringify(e) + "\n", { mode: 0o600 });
}

/** One entry per payment (latest status wins). A signed payment counts toward the caps until reconcile() proves on-chain that it expired unused. */
export function payments(lines = readLedger()): LedgerLine[] {
  const byId = new Map<string, LedgerLine>();
  for (const l of lines) {
    const prev = byId.get(l.id);
    byId.set(l.id, prev ? { ...prev, ...l, time: prev.time } : l);
  }
  return [...byId.values()];
}
