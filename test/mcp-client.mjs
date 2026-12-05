// Starts `tolla-pass mcp` over stdio, lists tools and makes a few calls. Prints one JSON object.
// Usage: node test/mcp-client.mjs <path to dist/cli.js> [refusedUrl] [paidUrl]
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const [cli, refusedUrl, paidUrl] = process.argv.slice(2);
const transport = new StdioClientTransport({ command: process.execPath, args: [cli, "mcp"], env: { ...process.env }, stderr: "pipe" });
const client = new Client({ name: "tolla-pass-test", version: "0.0.0" });
await client.connect(transport);

const out = {};
const tools = await client.listTools();
out.tools = tools.tools.map((t) => t.name).sort();
const parse = (r) => {
  const t = r.content?.[0]?.text ?? "";
  if (r.isError) return { isError: true, text: t };
  try {
    return JSON.parse(t);
  } catch {
    return { text: t };
  }
};
out.wallet = parse(await client.callTool({ name: "tolla_wallet", arguments: {} }));
if (refusedUrl) out.refused = parse(await client.callTool({ name: "tolla_call", arguments: { url: refusedUrl } }));
if (paidUrl) {
  out.paid = parse(await client.callTool({ name: "tolla_call", arguments: { url: paidUrl, maxPrice: "0.01" } }));
  out.maxPrice = parse(await client.callTool({ name: "tolla_call", arguments: { url: paidUrl, maxPrice: "0.001" } }));
}
out.spend = parse(await client.callTool({ name: "tolla_spend", arguments: { limit: 3 } }));
await client.close();
console.log(JSON.stringify(out));
