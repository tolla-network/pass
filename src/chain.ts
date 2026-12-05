// Robinhood Chain and USDG: the only network and asset Pass pays in this release.
import { defineChain } from "viem";

export const CHAIN_ID = 4663;
export const NETWORK = "eip155:4663";
export const USDG = "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168" as const;
export const USDG_DECIMALS = 6;
export const USDG_DOMAIN = { name: "Global Dollar", version: "1", chainId: CHAIN_ID, verifyingContract: USDG } as const;

export const DEFAULT_RPC = "https://rpc.mainnet.chain.robinhood.com";
export const rpcUrl = () => process.env.TOLLA_RPC_URL || DEFAULT_RPC;

export const LANES_API = process.env.TOLLA_LANES_URL || "https://tolla.network/api/lanes";

export const robinhood = defineChain({
  id: CHAIN_ID,
  name: "Robinhood Chain",
  nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  rpcUrls: { default: { http: [DEFAULT_RPC] } },
});

/** "0.05" -> 50000n. Up to 6 decimals, no sign, no exponent. */
export function parseUsdg(v: string): bigint {
  const s = String(v).trim();
  if (!/^\d+(\.\d{1,6})?$/.test(s)) throw new Error(`"${v}" is not a USDG amount (use a plain number like 0.05, at most 6 decimals).`);
  const [whole, frac = ""] = s.split(".");
  return BigInt(whole) * 10n ** 6n + BigInt(frac.padEnd(6, "0"));
}

/** 50000n -> "0.05" */
export function formatUsdg(v: bigint): string {
  const neg = v < 0n;
  const a = neg ? -v : v;
  const whole = a / 1_000_000n;
  const frac = (a % 1_000_000n).toString().padStart(6, "0").replace(/0+$/, "");
  return `${neg ? "-" : ""}${whole}${frac ? "." + frac : ""}`;
}
