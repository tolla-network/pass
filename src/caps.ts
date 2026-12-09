// The cap check that runs before anything is signed.
import { formatUsdg, NETWORK, parseUsdg } from "./chain.js";
import { payments, type Caps, type LedgerLine } from "./store.js";

export class PassError extends Error {
  constructor(
    public code: string,
    message: string,
  ) {
    super(message);
  }
}

export const DAY_MS = 24 * 60 * 60 * 1000;

export function hostAllowed(host: string, allow: string[]): boolean {
  const h = host.toLowerCase();
  return allow.some((a) => a === "*" || a === h || (a.startsWith("*.") && h.endsWith(a.slice(1))));
}

export type Totals = { last24h: bigint; byHost: Map<string, bigint>; count24h: number };

export function totals24h(now = Date.now(), list: LedgerLine[] = payments()): Totals {
  const byHost = new Map<string, bigint>();
  let last24h = 0n;
  let count24h = 0;
  for (const p of list) {
    if (now - Date.parse(p.time) > DAY_MS || p.status === "released") continue;
    const v = parseUsdg(p.amount);
    last24h += v;
    count24h++;
    byHost.set(p.host, (byHost.get(p.host) ?? 0n) + v);
  }
  return { last24h, byHost, count24h };
}

/** Throws a PassError when a payment of `price` (base units) to `host` would break a cap. */
export function checkCaps(caps: Caps, host: string, price: bigint, maxPrice?: string) {
  if (caps.network !== NETWORK) throw new PassError("unsupported_network", `caps.json names network ${caps.network}; this release pays only on ${NETWORK} (Robinhood Chain).`);
  if (!hostAllowed(host, caps.allow)) throw new PassError("host_not_allowed", `${host} is not on the allow-list. Nothing was signed. Only the wallet owner can add it with \`tolla-pass allow add ${host}\`.`);
  const perCall = parseUsdg(caps.perCall);
  if (price > perCall) throw new PassError("over_per_call_cap", `Price ${formatUsdg(price)} USDG is above the per-call cap of ${caps.perCall} USDG. Nothing was signed.`);
  if (maxPrice !== undefined) {
    const m = parseUsdg(maxPrice);
    if (price > m) throw new PassError("over_max_price", `Price ${formatUsdg(price)} USDG is above the maxPrice of ${maxPrice} USDG for this call. Nothing was signed.`);
  }
  const t = totals24h();
  const perDay = parseUsdg(caps.perDay);
  if (t.last24h + price > perDay) throw new PassError("over_daily_cap", `Paying ${formatUsdg(price)} USDG would bring the last 24 hours to ${formatUsdg(t.last24h + price)} USDG, above the daily cap of ${caps.perDay} USDG. Nothing was signed.`);
  const perMerchant = parseUsdg(caps.perMerchant);
  const spent = t.byHost.get(host) ?? 0n;
  if (spent + price > perMerchant) throw new PassError("over_merchant_cap", `Paying ${formatUsdg(price)} USDG would bring ${host} to ${formatUsdg(spent + price)} USDG in the last 24 hours, above the per-merchant cap of ${caps.perMerchant} USDG. Nothing was signed.`);
}
