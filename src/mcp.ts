// `tolla-pass mcp`: a stdio MCP server that lets an agent pay x402 APIs from the local Pass.
// There is deliberately no tool that changes caps or the allow-list: only the owner can, with the CLI.
// The passphrase comes from TOLLA_PASS_PASSPHRASE in the MCP client's config.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { NETWORK } from "./chain.js";
import { PassError } from "./caps.js";
import { Pass, searchLanes, spendSummary } from "./pass.js";
import { VERSION } from "./version.js";

const CAPS_NOTE =
  "Spend caps (per call, per rolling 24 hours, per merchant host, and a merchant allow-list) are enforced by Pass before anything is signed. They are set by the wallet owner and cannot be changed or bypassed through this server.";

const text = (v: unknown) => ({ content: [{ type: "text" as const, text: typeof v === "string" ? v : JSON.stringify(v, null, 2) }] });
const failure = (e: any) => ({ isError: true, content: [{ type: "text" as const, text: e instanceof PassError ? `${e.code}: ${e.message}` : String(e?.message ?? e) }] });

export async function runMcp() {
  const passphrase = process.env.TOLLA_PASS_PASSPHRASE;
  if (!passphrase) {
    process.stderr.write("Set TOLLA_PASS_PASSPHRASE in your MCP client's env for this server.\n");
    process.exit(1);
  }
  let pass: Pass;
  try {
    pass = Pass.open(passphrase);
  } catch (e: any) {
    process.stderr.write(`${e?.message ?? e}\n`);
    process.exit(1);
  }

  const server = new McpServer({ name: "tolla-pass", version: VERSION });

  server.registerTool(
    "tolla_wallet",
    {
      title: "Pass wallet status",
      description: `The Pass address, its USDG balance on Robinhood Chain, the current caps and the last 24 hours of spend. ${CAPS_NOTE}`,
      inputSchema: {},
    },
    async () => {
      try {
        const s = await spendSummary(0);
        let balance: string | null = null;
        let balanceError: string | undefined;
        try {
          balance = await pass.balance();
        } catch (e: any) {
          balanceError = `Balance could not be read: ${e?.shortMessage ?? e?.message ?? e}`;
        }
        return text({ address: pass.address, network: NETWORK, usdgBalance: balance, ...(balanceError ? { balanceError } : {}), caps: s.caps, spent24h: s.last24h, remaining24h: s.remaining24h });
      } catch (e) {
        return failure(e);
      }
    },
  );

  server.registerTool(
    "tolla_lanes",
    {
      title: "Search paid API lanes",
      description:
        "Search the TOLLA lanes index of x402 APIs. Each result has url, name, priceUsd, networks, payers30d and payableByPass. Pass can only pay lanes that accept USDG on Robinhood Chain; lanes on other networks cannot be paid by Pass yet.",
      inputSchema: { query: z.string().min(2).describe("What you need, in a few words."), limit: z.number().int().min(1).max(20).optional() },
    },
    async ({ query, limit }) => {
      try {
        return text(await searchLanes(query, limit ?? 10));
      } catch (e) {
        return failure(e);
      }
    },
  );

  server.registerTool(
    "tolla_call",
    {
      title: "Call an x402 API and pay its toll",
      description: `Call a URL. If it answers 402 with an x402 v2 USDG-on-Robinhood-Chain price, Pass signs a payment for exactly that price and repeats the request. ${CAPS_NOTE} A refused call signs nothing. Use maxPrice to set a lower limit for this one call (it can only make the cap stricter). Returns status, body (cut at 20,000 characters) and payment info.`,
      inputSchema: {
        url: z.string().describe("https:// URL to call."),
        method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]).optional().describe("Defaults to GET, or POST when body or json is given."),
        json: z.any().optional().describe("JSON request body (sets content-type: application/json)."),
        body: z.string().optional().describe("Raw request body, when json is not used."),
        headers: z.record(z.string(), z.string()).optional(),
        maxPrice: z.string().regex(/^\d+(\.\d{1,6})?$/).optional().describe('Highest USDG price you accept for this call, e.g. "0.01". Stricter only.'),
      },
    },
    async ({ url, method, json, body, headers, maxPrice }) => {
      try {
        return text(await pass.call({ url, method, json, body, headers, maxPrice }));
      } catch (e) {
        return failure(e);
      }
    },
  );

  server.registerTool(
    "tolla_spend",
    {
      title: "Spend summary",
      description: `Totals for the last 24 hours (overall and per merchant host), the remaining daily budget, and recent payments. ${CAPS_NOTE}`,
      inputSchema: { limit: z.number().int().min(1).max(100).optional().describe("How many recent payments to list (default 20).") },
    },
    async ({ limit }) => {
      try {
        return text(await spendSummary(limit ?? 20));
      } catch (e) {
        return failure(e);
      }
    },
  );

  await server.connect(new StdioServerTransport());
  process.stderr.write(`TOLLA Pass MCP ${VERSION} ready, pass ${pass.address}\n`);
}
