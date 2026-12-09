// The wallet: balance, the x402 v2 payment flow (with the cap check before signing) and spend summaries.
import { createPublicClient, erc20Abi, http, isAddress, type Hex } from "viem";
import { privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { CHAIN_ID, formatUsdg, parseUsdg, LANES_API, NETWORK, robinhood, rpcUrl, USDG, USDG_DOMAIN } from "./chain.js";
import { checkCaps, DAY_MS, PassError, totals24h } from "./caps.js";
import { appendLedger, loadCaps, passAddress, payments, unlockPass, type LedgerLine } from "./store.js";

const MAX_VALIDITY_SECONDS = 300;
export const BODY_LIMIT = 20_000;

const TYPES = {
  TransferWithAuthorization: [
    { name: "from", type: "address" },
    { name: "to", type: "address" },
    { name: "value", type: "uint256" },
    { name: "validAfter", type: "uint256" },
    { name: "validBefore", type: "uint256" },
    { name: "nonce", type: "bytes32" },
  ],
} as const;

const b64encode = (s: string) => Buffer.from(s, "utf8").toString("base64");
const b64decode = (s: string) => Buffer.from(s, "base64").toString("utf8");

// Serialize cap check + sign + ledger write, so two parallel calls cannot both pass the same remaining budget.
let queue: Promise<unknown> = Promise.resolve();
function locked<T>(fn: () => Promise<T>): Promise<T> {
  const run = queue.then(fn, fn);
  queue = run.catch(() => undefined);
  return run;
}

export function balanceOf(address: string): Promise<bigint> {
  const client = createPublicClient({ chain: robinhood, transport: http(rpcUrl(), { timeout: 20_000 }) });
  return client.readContract({ address: USDG, abi: erc20Abi, functionName: "balanceOf", args: [address as Hex] });
}

/** Only https, except plain http to this machine (local testing). */
export function checkUrl(raw: string): URL {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new PassError("bad_url", `Not a URL: ${raw}`);
  }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
  if (u.protocol !== "https:" && !(u.protocol === "http:" && local)) throw new PassError("bad_url", "Only https:// URLs can be called (http:// only for localhost).");
  return u;
}

type Requirement = { scheme: string; network: string; amount: string; asset: string; payTo: string; maxTimeoutSeconds?: number; extra?: any; [k: string]: unknown };

const MAX_HEADER_BYTES = 16_384;
const MAX_ACCEPTS = 32;
const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

/** Decodes a base64 JSON object, or returns null. Rejects anything that is not strict base64 or not an object. */
function decodeJsonHeader(h: string): Record<string, unknown> | null {
  const t = h.trim();
  if (!t || t.length > MAX_HEADER_BYTES || !/^[A-Za-z0-9+/_-]+={0,2}$/.test(t)) return null;
  try {
    const v = JSON.parse(b64decode(t));
    return v && typeof v === "object" && !Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}

/**
 * Reads the 402: PAYMENT-REQUIRED header first, then the JSON body. A malformed header is not trusted:
 * Pass falls back to the body, and refuses (signing nothing) when neither holds a valid x402 v2 offer.
 */
async function readPaymentRequired(res: Response): Promise<{ resource: any; accepts: Requirement[] }> {
  const h = res.headers.get("payment-required");
  let body: any = h ? decodeJsonHeader(h) : null;
  const headerBad = h !== null && !body;
  if (!body) {
    const j = await res.json().catch(() => null);
    body = j && typeof j === "object" && !Array.isArray(j) ? j : null;
  }
  const nothing = "Nothing was signed.";
  if (!body || !Array.isArray(body.accepts)) {
    throw new PassError("not_x402", headerBad ? `The service sent a malformed PAYMENT-REQUIRED header and no usable x402 body. ${nothing}` : `The service answered 402 without x402 payment details. ${nothing}`);
  }
  if (body.x402Version !== undefined && body.x402Version !== 2) {
    throw new PassError("unsupported_payment", `The service speaks x402 version ${String(body.x402Version).slice(0, 20)}. Pass pays x402 version 2 only. ${nothing}`);
  }
  if (body.accepts.length === 0 || body.accepts.length > MAX_ACCEPTS) {
    throw new PassError("not_x402", `The service offered ${body.accepts.length} payment options (Pass reads 1 to ${MAX_ACCEPTS}). ${nothing}`);
  }
  const accepts = body.accepts.filter((a: unknown) => a && typeof a === "object" && !Array.isArray(a)) as Requirement[];
  const resource = body.resource && typeof body.resource === "object" && !Array.isArray(body.resource) ? body.resource : null;
  return { resource, accepts };
}

function payable(r: Requirement): boolean {
  return (
    r?.scheme === "exact" &&
    String(r.network).toLowerCase() === NETWORK &&
    String(r.asset ?? "").toLowerCase() === USDG.toLowerCase() &&
    /^\d{1,30}$/.test(String(r.amount)) &&
    BigInt(String(r.amount)) > 0n &&
    isAddress(String(r.payTo)) &&
    String(r.payTo).toLowerCase() !== ZERO_ADDRESS
  );
}

const randomNonce = (): Hex => ("0x" + Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("hex")) as Hex;

export type CallInput = { url: string; method?: string; body?: string; json?: unknown; headers?: Record<string, string>; maxPrice?: string };
export type CallResult = {
  status: number;
  contentType: string | null;
  body: string;
  truncated: boolean;
  /** The payment Pass signed for this call. `outcome` says whether it moved: "rejected" and "not_charged" mean nothing settled. */
  paid: null | { outcome: "paid" | "unconfirmed" | "rejected" | "not_charged"; amount: string; asset: "USDG"; network: string; payTo: string; payer: string; settlement: any; receipt: string | null; tx: string | null };
};

async function readBody(res: Response): Promise<{ body: string; truncated: boolean; contentType: string | null }> {
  const contentType = res.headers.get("content-type");
  const buf = Buffer.from(await res.arrayBuffer());
  if (contentType && !/json|text|xml|javascript|csv|yaml|html/i.test(contentType)) return { body: `[binary ${contentType}, ${buf.length} bytes]`, truncated: false, contentType };
  const s = buf.toString("utf8");
  return s.length > BODY_LIMIT ? { body: s.slice(0, BODY_LIMIT), truncated: true, contentType } : { body: s, truncated: false, contentType };
}

export class Pass {
  readonly account: PrivateKeyAccount;
  private constructor(account: PrivateKeyAccount) {
    this.account = account;
  }
  static open(passphrase: string): Pass {
    return new Pass(privateKeyToAccount(unlockPass(passphrase)));
  }
  get address() {
    return this.account.address;
  }

  async balance(): Promise<string> {
    return formatUsdg(await balanceOf(this.address));
  }

  async call(input: CallInput): Promise<CallResult> {
    const u = checkUrl(input.url);
    // Give back cap room for expired payments the chain says never moved. Best effort: on an RPC error they keep counting.
    await reconcile(this.address).catch(() => undefined);
    const caps = loadCaps();
    // Refuse a host that is off the allow-list (or a malformed maxPrice) before sending anything.
    checkCaps(caps, u.host.toLowerCase(), 0n, input.maxPrice);

    const method = (input.method ?? (input.body !== undefined || input.json !== undefined ? "POST" : "GET")).toUpperCase();
    const headers = new Headers();
    for (const [k, v] of Object.entries(input.headers ?? {})) {
      if (/^(payment-signature|x-payment)$/i.test(k)) continue;
      headers.set(k, String(v));
    }
    let body: string | undefined = input.body;
    if (input.json !== undefined) {
      body = JSON.stringify(input.json);
      if (!headers.has("content-type")) headers.set("content-type", "application/json");
    }
    const init: RequestInit = { method, headers, body: method === "GET" || method === "HEAD" ? undefined : body, redirect: "manual", signal: AbortSignal.timeout(60_000) };

    const first = await fetch(u, init);
    if (first.status !== 402) return { status: first.status, ...(await readBody(first)), paid: null };

    const pr = await readPaymentRequired(first);
    const options = pr.accepts.filter(payable);
    if (!options.length) {
      const offered = [...new Set(pr.accepts.map((a) => `${a?.scheme ?? "?"} on ${a?.network ?? "?"} (${a?.asset ?? "?"})`))].join(", ");
      throw new PassError("unsupported_payment", `This service asks for ${offered || "nothing Pass understands"}. Pass pays only the exact scheme in USDG on Robinhood Chain (${NETWORK}) in this release. Nothing was signed.`);
    }
    const req = options.reduce((a, b) => (BigInt(b.amount) < BigInt(a.amount) ? b : a));
    const price = BigInt(req.amount);
    const host = u.host.toLowerCase();
    const resource = pr.resource ?? { url: u.toString() };

    const signed = await locked(async () => {
      checkCaps(loadCaps(), host, price, input.maxPrice);
      const now = Math.floor(Date.now() / 1000);
      const validAfter = BigInt(now - 60);
      const validBefore = BigInt(now + Math.max(1, Math.min(Number(req.maxTimeoutSeconds) || 60, MAX_VALIDITY_SECONDS)));
      const nonce = randomNonce();
      const to = req.payTo as Hex;
      const signature = await this.account.signTypedData({
        domain: USDG_DOMAIN,
        types: TYPES,
        primaryType: "TransferWithAuthorization",
        message: { from: this.address, to, value: price, validAfter, validBefore, nonce },
      });
      const authorization = { from: this.address, to, value: price.toString(), validAfter: validAfter.toString(), validBefore: validBefore.toString(), nonce };
      // Counted from here on: whoever holds this signature can settle it until validBefore.
      appendLedger({ id: nonce, time: new Date().toISOString(), host, url: u.toString(), amount: formatUsdg(price), payTo: to, status: "signed", validBefore: validBefore.toString() });
      return { nonce, header: b64encode(JSON.stringify({ x402Version: 2, accepted: req, resource, payload: { signature, authorization } })) };
    });

    const paidHeaders = new Headers(headers);
    paidHeaders.set("PAYMENT-SIGNATURE", signed.header);
    let res: Response;
    try {
      res = await fetch(u, { ...init, headers: paidHeaders, signal: AbortSignal.timeout(120_000) });
    } catch (e: any) {
      appendLedger({ id: signed.nonce, time: new Date().toISOString(), host, url: u.toString(), amount: formatUsdg(price), payTo: req.payTo, status: "error" });
      throw new PassError("request_failed", `The paid request failed (${e?.message ?? e}). The signed payment (${formatUsdg(price)} USDG) still counts toward your caps until it expires and Pass sees on-chain that it was never settled.`);
    }
    let settlement: any = null;
    const ph = res.headers.get("payment-response");
    if (ph) {
      try {
        settlement = JSON.parse(b64decode(ph));
      } catch {
        settlement = { raw: ph };
      }
    }
    const receipt = res.headers.get("tolla-receipt");
    const tx = typeof settlement?.transaction === "string" ? settlement.transaction : null;
    const status: LedgerLine["status"] = res.status === 402 ? "rejected" : res.ok && (settlement?.success !== false) ? (tx || receipt ? "paid" : "unconfirmed") : "unconfirmed";
    appendLedger({ id: signed.nonce, time: new Date().toISOString(), host, url: u.toString(), amount: formatUsdg(price), payTo: req.payTo, status, httpStatus: res.status, tx, receipt });
    return {
      status: res.status,
      ...(await readBody(res)),
      // A TOLLA Booth says "TOLLA-CHARGED: 0" when the API failed and nothing settled (pay on success).
      paid: { outcome: status !== "rejected" && res.headers.get("tolla-charged") === "0" ? "not_charged" : status, amount: formatUsdg(price), asset: "USDG", network: NETWORK, payTo: req.payTo, payer: this.address, settlement, receipt, tx },
    };
  }
}

const AUTHORIZATION_STATE_ABI = [
  { type: "function", name: "authorizationState", stateMutability: "view", inputs: [{ name: "authorizer", type: "address" }, { name: "nonce", type: "bytes32" }], outputs: [{ type: "bool" }] },
] as const;
// Wait this long past validBefore before asking, so a settlement sent at the last second has landed.
const EXPIRY_GRACE_MS = 60_000;
const RECONCILE_BATCH = 25;

/** When a payment's signature stops being valid. Lines written before 0.1.3 have no validBefore: assume the longest window. */
function expiresAt(p: LedgerLine): number {
  if (p.validBefore && /^\d+$/.test(p.validBefore)) return Number(p.validBefore) * 1000;
  return Date.parse(p.time) + (MAX_VALIDITY_SECONDS + 60) * 1000;
}

/**
 * Checks expired payments of the last 24 hours against USDG's EIP-3009 `authorizationState(payer, nonce)`.
 * false after expiry: the signature can never be settled, so the payment is marked "released" and stops counting
 * toward the caps. true: marked "settled". A payment with a settlement tx from the merchant is not checked.
 * Fails closed: if the chain cannot be read, nothing is released.
 */
export async function reconcile(payer: string | null = passAddress(), now = Date.now()): Promise<{ checked: number; released: string[]; settled: string[] }> {
  const out = { checked: 0, released: [] as string[], settled: [] as string[] };
  if (!payer || !isAddress(payer)) return out;
  const due = payments()
    .filter((p) => p.status !== "released" && p.status !== "settled" && !(p.status === "paid" && p.tx))
    .filter((p) => now - Date.parse(p.time) <= DAY_MS && expiresAt(p) + EXPIRY_GRACE_MS < now && /^0x[0-9a-fA-F]{64}$/.test(p.id))
    .slice(0, RECONCILE_BATCH);
  if (!due.length) return out;
  const client = createPublicClient({ chain: robinhood, transport: http(rpcUrl(), { timeout: 15_000, retryCount: 1 }) });
  const used = await Promise.all(
    due.map((p) => client.readContract({ address: USDG, abi: AUTHORIZATION_STATE_ABI, functionName: "authorizationState", args: [payer as Hex, p.id as Hex] })),
  );
  const time = new Date(now).toISOString();
  due.forEach((p, i) => {
    out.checked++;
    const status = used[i] ? "settled" : "released";
    appendLedger({ id: p.id, time, host: p.host, url: p.url, amount: p.amount, payTo: p.payTo, status });
    (used[i] ? out.settled : out.released).push(p.id);
  });
  return out;
}

export async function spendSummary(recent = 20) {
  await reconcile().catch(() => undefined);
  const caps = loadCaps();
  const t = totals24h();
  const list = payments();
  const left = parseUsdg(caps.perDay) - t.last24h;
  return {
    caps,
    last24h: { total: formatUsdg(t.last24h), payments: t.count24h, byMerchant: Object.fromEntries([...t.byHost].map(([h, v]) => [h, formatUsdg(v)])) },
    remaining24h: formatUsdg(left > 0n ? left : 0n),
    recent: list.slice(-recent).reverse(),
  };
}

export async function searchLanes(q: string, limit = 20) {
  const url = `${LANES_API}?q=${encodeURIComponent(q)}`;
  const res = await fetch(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(20_000) });
  const j: any = await res.json().catch(() => null);
  if (!res.ok || !Array.isArray(j?.lanes)) throw new PassError("lanes_unavailable", j?.message ?? `The lanes index answered ${res.status}.`);
  return j.lanes.slice(0, limit).map((l: any) => {
    const networks: string[] = Array.isArray(l.networks) ? l.networks : [];
    return { url: l.url, name: l.name, priceUsd: l.priceUsd, networks, payers30d: l.payers30d, payableByPass: networks.some((n) => /robinhood/i.test(n)) };
  });
}

export { CHAIN_ID };
