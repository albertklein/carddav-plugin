#!/usr/bin/env node
// Zero-dependency stdio MCP server (JSON-RPC 2.0, newline-delimited) for CardDAV contacts.
import { createInterface } from "node:readline";
import { CardDavClient, CardDavError } from "./dav.mjs";
import { TOOLS, createHandlers, callTool } from "./tools.mjs";
import { VERSION } from "./version.mjs";

const SERVER_INFO = { name: "carddav", version: VERSION };
const SUPPORTED_PROTOCOLS = ["2025-06-18", "2025-03-26", "2024-11-05"];

function loadConfig(env = process.env) {
  const missing = ["CARDDAV_URL", "CARDDAV_USERNAME", "CARDDAV_PASSWORD"].filter((k) => !env[k] || /^\$\{.*\}$/.test(env[k]));
  if (missing.length) return { error: `Missing configuration: ${missing.join(", ")}. Set the plugin variables (Plugins → Configure).` };
  let url;
  try { url = new URL(env.CARDDAV_URL); } catch { return { error: "CARDDAV_URL is not a valid URL." }; }
  if (!["https:", "http:"].includes(url.protocol)) return { error: "CARDDAV_URL must use https:// (http:// only for local testing)." };
  return { url: url.href, username: env.CARDDAV_USERNAME, password: env.CARDDAV_PASSWORD };
}

const config = loadConfig();
const handlers = config.error ? null : createHandlers(new CardDavClient(config));

const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\n");
const ok = (id, result) => send({ jsonrpc: "2.0", id, result });
const fail = (id, code, message, data) => send({ jsonrpc: "2.0", id, error: { code, message, ...(data ? { data } : {}) } });

async function handle(msg) {
  const { id, method, params } = msg;
  const isNotification = id === undefined || id === null;
  switch (method) {
    case "initialize": {
      const requested = params?.protocolVersion;
      const protocolVersion = SUPPORTED_PROTOCOLS.includes(requested) ? requested : SUPPORTED_PROTOCOLS[0];
      return ok(id, {
        protocolVersion,
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
        instructions: "CardDAV contacts. Contacts are identified by href; pass etag on update/delete for conflict safety.",
      });
    }
    case "notifications/initialized":
    case "notifications/cancelled":
      return;
    case "ping":
      return ok(id, {});
    case "tools/list":
      return ok(id, { tools: TOOLS });
    case "tools/call": {
      const name = params?.name;
      try {
        if (!handlers) throw new CardDavError(config.error, { code: "not_configured" });
        const result = await callTool(handlers, name, params?.arguments);
        return ok(id, { content: [{ type: "text", text: JSON.stringify(result, null, 2) }], structuredContent: result });
      } catch (e) {
        const err = e instanceof CardDavError ? e : new CardDavError(`Unexpected error: ${e.message}`, { code: "internal" });
        return ok(id, {
          content: [{ type: "text", text: err.message }],
          isError: true,
          structuredContent: { error: err.message, ...(err.status ? { status: err.status } : {}), ...(err.code ? { code: err.code } : {}) },
        });
      }
    }
    default:
      if (isNotification) return;
      return fail(id, -32601, `Method not found: ${method}`);
  }
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", async (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return fail(null, -32700, "Parse error"); }
  try { await handle(msg); } catch (e) { if (msg.id !== undefined) fail(msg.id, -32603, `Internal error: ${e.message}`); }
});
