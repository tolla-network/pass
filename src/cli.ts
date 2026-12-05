// The `tolla-pass` command. Run `tolla-pass help` for the list.
import { createInterface } from "node:readline";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { PassError } from "./caps.js";
import { formatUsdg, parseUsdg, rpcUrl } from "./chain.js";
import { balanceOf, Pass, spendSummary } from "./pass.js";
import { CAP_KEYS, capsExist, capsPath, DEFAULT_CAPS, hasPass, home, loadCaps, passAddress, saveCaps, savePass, type CapKey } from "./store.js";
import { VERSION } from "./version.js";

const HELP = `tolla-pass ${VERSION}: an agent wallet for x402 tolls in USDG on Robinhood Chain

  init [--force]                 create a new encrypted pass (prints the address only)
  address                        show the pass address
  balance                        USDG balance on Robinhood Chain
  caps                           show caps and allow-list
  caps set <key> <value>         key: perCall | perDay | perMerchant (USDG)
  allow add <host>               allow a merchant host ("*" allows all, "*.example.com" a domain)
  allow remove <host>
  spend                          last 24h totals and the last 20 ledger lines
  call <url> [--method POST] [--data '{}'] [--header 'k: v'] [--max-price 0.01]
  mcp                            start the MCP stdio server

State lives in ${home()} (override with TOLLA_HOME).
Passphrase: TOLLA_PASS_PASSPHRASE, or you are asked for it.
RPC: TOLLA_RPC_URL (default https://rpc.mainnet.chain.robinhood.com).`;

type Args = { _: string[]; flags: Record<string, string | true>; headers: string[] };
function parse(argv: string[]): Args {
  const out: Args = { _: [], flags: {}, headers: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const [k, v] = a.slice(2).split(/=(.*)/s, 2);
      const val = v !== undefined ? v : argv[i + 1] !== undefined && !argv[i + 1].startsWith("--") && k !== "force" ? argv[++i] : true;
      if (k === "header" && typeof val === "string") out.headers.push(val);
      else out.flags[k] = val;
    } else out._.push(a);
  }
  return out;
}

function die(msg: string): never {
  console.error(`x ${msg}`);
  process.exit(1);
}

function ask(question: string, hidden = false): Promise<string> {
  if (!process.stdin.isTTY) die("No terminal to ask for the passphrase. Set TOLLA_PASS_PASSPHRASE.");
  return new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    if (hidden) {
      const out = process.stdout;
      (rl as any)._writeToOutput = (s: string) => out.write(s.includes(question) ? question : s === "\r\n" || s === "\n" ? s : "");
    }
    rl.question(question, (a) => {
      rl.close();
      if (hidden) process.stdout.write("\n");
      resolve(a);
    });
  });
}

const passphrase = async () => process.env.TOLLA_PASS_PASSPHRASE ?? (await ask("Pass passphrase: ", true));
const json = (v: unknown) => console.log(JSON.stringify(v, null, 2));

async function main() {
  const a = parse(process.argv.slice(2));
  const [cmd, sub, ...rest] = a._;

  switch (cmd) {
    case "init": {
      if (hasPass() && a.flags.force !== true) die(`A pass already exists (${passAddress()}). Use --force to replace it; the old key is then lost for good.`);
      let pw = process.env.TOLLA_PASS_PASSPHRASE;
      if (!pw) {
        pw = await ask("New passphrase (8+ characters): ", true);
        if ((await ask("Repeat passphrase: ", true)) !== pw) die("Passphrases do not match.");
      }
      // The key goes straight from generation into the encrypted file; it is never printed or returned.
      const key = generatePrivateKey();
      const account = privateKeyToAccount(key);
      savePass(key, account.address, pw);
      if (!capsExist()) saveCaps({ ...DEFAULT_CAPS, allow: [...DEFAULT_CAPS.allow] });
      console.log(account.address);
      console.error(`Pass saved in ${home()}. Caps: ${capsPath()}. Send USDG on Robinhood Chain to the address above to fund it.`);
      return;
    }
    case "address": {
      const addr = passAddress();
      if (!addr) die("No pass yet. Run `tolla-pass init`.");
      console.log(addr);
      return;
    }
    case "balance": {
      const addr = passAddress();
      if (!addr) die("No pass yet. Run `tolla-pass init`.");
      try {
        json({ address: addr, usdg: formatUsdg(await balanceOf(addr)), network: "eip155:4663", rpc: rpcUrl() });
      } catch (e: any) {
        die(`Could not read the balance from ${rpcUrl()}: ${e?.shortMessage ?? e?.message ?? e}`);
      }
      return;
    }
    case "caps": {
      if (!sub) return json(loadCaps());
      if (sub !== "set") die("Usage: tolla-pass caps | tolla-pass caps set <perCall|perDay|perMerchant> <USDG>");
      const [key, value] = rest;
      if (!CAP_KEYS.includes(key as CapKey)) die(`Key must be one of ${CAP_KEYS.join(", ")}.`);
      if (value === undefined) die("Give a value in USDG, e.g. 10 or 0.05.");
      try {
        parseUsdg(value);
      } catch (e: any) {
        die(e.message);
      }
      const caps = loadCaps();
      caps[key as CapKey] = value;
      saveCaps(caps);
      return json(caps);
    }
    case "allow": {
      const host = rest[0]?.toLowerCase();
      if (!["add", "remove"].includes(sub ?? "") || !host) die("Usage: tolla-pass allow add|remove <host>");
      if (host !== "*" && !/^(\*\.)?[a-z0-9.-]+(:\d+)?$/.test(host)) die(`"${host}" is not a host name (no scheme or path, e.g. api.example.com).`);
      const caps = loadCaps();
      caps.allow = sub === "add" ? [...new Set([...caps.allow, host])] : caps.allow.filter((h) => h !== host);
      saveCaps(caps);
      if (sub === "add" && host !== "*" && caps.allow.includes("*")) console.error('Note: "*" is still on the list, so every host is allowed. Remove it with `tolla-pass allow remove "*"`.');
      return json(caps);
    }
    case "spend":
      return json(spendSummary(20));
    case "call": {
      const url = sub;
      if (!url) die("Usage: tolla-pass call <url> [--method POST] [--data '{}'] [--max-price 0.01]");
      const headers: Record<string, string> = {};
      for (const h of a.headers) {
        const i = h.indexOf(":");
        if (i > 0) headers[h.slice(0, i).trim()] = h.slice(i + 1).trim();
      }
      const data = typeof a.flags.data === "string" ? a.flags.data : undefined;
      let parsed: unknown;
      if (data !== undefined) {
        try {
          parsed = JSON.parse(data);
        } catch {
          /* raw body */
        }
      }
      const pass = Pass.open(await passphrase());
      try {
        const r = await pass.call({
          url,
          method: typeof a.flags.method === "string" ? a.flags.method : undefined,
          ...(parsed !== undefined ? { json: parsed } : data !== undefined ? { body: data } : {}),
          headers,
          maxPrice: typeof a.flags["max-price"] === "string" ? a.flags["max-price"] : undefined,
        });
        json(r);
        if (r.status >= 400) process.exitCode = 2;
      } catch (e: any) {
        die(e instanceof PassError ? `${e.code}: ${e.message}` : String(e?.message ?? e));
      }
      return;
    }
    case "mcp": {
      const { runMcp } = await import("./mcp.js");
      return runMcp();
    }
    case "version":
    case "--version":
      console.log(VERSION);
      return;
    case undefined:
    case "help":
    case "--help":
      console.log(HELP);
      return;
    default:
      die(`Unknown command "${cmd}". Run \`tolla-pass help\`.`);
  }
}

main().catch((e) => die(e instanceof PassError ? `${e.code}: ${e.message}` : String(e?.message ?? e)));
