// A local x402 v2 merchant for tests. It answers 402 with USDG-on-Robinhood requirements and, on a paid
// retry, recovers the EIP-712 signer and checks value, payee, payer and the validity window. It settles nothing.
import { createServer } from "node:http";
import { recoverTypedDataAddress } from "viem";

export const USDG = "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168";
export const PAY_TO = "0x1111111111111111111111111111111111111111";
const TYPES = {
  TransferWithAuthorization: [
    { name: "from", type: "address" },
    { name: "to", type: "address" },
    { name: "value", type: "uint256" },
    { name: "validAfter", type: "uint256" },
    { name: "validBefore", type: "uint256" },
    { name: "nonce", type: "bytes32" },
  ],
};

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64");

export function startMock() {
  const state = { signatures: 0, verified: [], failures: [], settledNonces: new Set(), rpcCalls: 0 };
  const server = createServer(async (req, res) => {
    const u = new URL(req.url, "http://x");
    // A tiny JSON-RPC node: answers USDG authorizationState(address,bytes32) from state.settledNonces.
    if (u.pathname === "/rpc" && req.method === "POST") {
      let raw = "";
      for await (const c of req) raw += c;
      const one = (m) => {
        state.rpcCalls++;
        const data = String(m?.params?.[0]?.data ?? "").toLowerCase();
        if (m?.method !== "eth_call" || !data.startsWith("0xe94a0102")) return { jsonrpc: "2.0", id: m?.id, error: { code: -32601, message: "unsupported" } };
        const nonce = "0x" + data.slice(10 + 64, 10 + 128);
        return { jsonrpc: "2.0", id: m.id, result: "0x" + (state.settledNonces.has(nonce) ? "1" : "0").padStart(64, "0") };
      };
      const msg = JSON.parse(raw);
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify(Array.isArray(msg) ? msg.map(one) : one(msg)));
    }
    if (u.pathname === "/free") {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ ok: true, free: true }));
    }
    const amount = u.searchParams.get("amt") ?? "10000";
    const network = u.pathname === "/base" ? "eip155:8453" : "eip155:4663";
    const asset = u.pathname === "/base" ? "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" : USDG;
    const resource = { url: `http://${req.headers.host}${req.url}`, description: "test lane", mimeType: "application/json" };
    const accepts = [{ scheme: "exact", network, amount, asset, payTo: PAY_TO, maxTimeoutSeconds: 120, extra: { name: "Global Dollar", version: "1" } }];
    const required = { x402Version: 2, error: "payment_required", resource, accepts };

    const sig = req.headers["payment-signature"];
    if (!sig) {
      const headers = { "content-type": "application/json" };
      // Malformed offers: Pass must refuse all of these without signing.
      if (u.pathname === "/badheader") {
        res.writeHead(402, { ...headers, "PAYMENT-REQUIRED": "%%not-base64%%" });
        return res.end("not json");
      }
      if (u.pathname === "/arrayheader") {
        res.writeHead(402, { ...headers, "PAYMENT-REQUIRED": b64([required]) });
        return res.end("");
      }
      const bad = {
        "/v1": { ...required, x402Version: 1 },
        "/zero": { ...required, accepts: [{ ...accepts[0], amount: "0" }] },
        "/zeropayto": { ...required, accepts: [{ ...accepts[0], payTo: "0x0000000000000000000000000000000000000000" }] },
        "/flood": { ...required, accepts: Array.from({ length: 40 }, () => accepts[0]) },
        "/empty": { ...required, accepts: [] },
      }[u.pathname];
      const offer = bad ?? required;
      if (u.pathname !== "/bodyonly") headers["PAYMENT-REQUIRED"] = b64(offer);
      res.writeHead(402, headers);
      return res.end(JSON.stringify(offer));
    }
    state.signatures++;
    try {
      const p = JSON.parse(Buffer.from(String(sig), "base64").toString("utf8"));
      const a = p.payload.authorization;
      if (p.x402Version !== 2) throw new Error("x402Version");
      if (JSON.stringify(p.accepted) !== JSON.stringify(accepts[0])) throw new Error("accepted mismatch");
      if (p.resource?.url !== resource.url) throw new Error("resource mismatch");
      for (const k of ["value", "validAfter", "validBefore"]) if (typeof a[k] !== "string" || !/^\d+$/.test(a[k])) throw new Error(`${k} not a decimal string`);
      if (a.value !== amount) throw new Error(`value ${a.value} != ${amount}`);
      if (a.to.toLowerCase() !== PAY_TO.toLowerCase()) throw new Error("to mismatch");
      const now = Math.floor(Date.now() / 1000);
      if (!(Number(a.validAfter) <= now && Number(a.validBefore) > now && Number(a.validBefore) - now <= 300)) throw new Error("validity window");
      const signer = await recoverTypedDataAddress({
        domain: { name: "Global Dollar", version: "1", chainId: 4663, verifyingContract: USDG },
        types: TYPES,
        primaryType: "TransferWithAuthorization",
        message: { from: a.from, to: a.to, value: BigInt(a.value), validAfter: BigInt(a.validAfter), validBefore: BigInt(a.validBefore), nonce: a.nonce },
        signature: p.payload.signature,
      });
      if (signer.toLowerCase() !== a.from.toLowerCase()) throw new Error(`signer ${signer} != from ${a.from}`);
      state.verified.push({ signer, value: a.value, to: a.to, path: u.pathname });
      res.writeHead(200, {
        "content-type": "application/json",
        "PAYMENT-RESPONSE": b64({ success: true, transaction: "0x" + "ab".repeat(32), network: "eip155:4663", payer: signer }),
        "TOLLA-RECEIPT": `rcpt_test_${state.verified.length}`,
      });
      res.end(JSON.stringify({ ok: true, paidBy: signer }));
    } catch (e) {
      state.failures.push(String(e.message ?? e));
      res.writeHead(402, { "content-type": "application/json" });
      res.end(JSON.stringify({ ...required, error: `invalid_payment: ${e.message}` }));
    }
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, state, port: server.address().port })));
}
