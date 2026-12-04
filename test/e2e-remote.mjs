#!/usr/bin/env node
// Drive the CardDAV MCP server against a real server.
// Reads CARDDAV_URL, CARDDAV_USERNAME, CARDDAV_PASSWORD from the environment.
// Never prints the password or Authorization headers.
// Usage: CARDDAV_URL=... CARDDAV_USERNAME=... CARDDAV_PASSWORD=... node test/e2e-remote.mjs
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes, randomUUID } from "node:crypto";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const MARKER = "carddav-plugin-e2e";
const FULL_NAME = `Ada Lovelace (${MARKER})`;
const results = [];
const created = []; // hrefs we must clean up

function check(step, cond, detail = "") {
  results.push({ step, pass: !!cond, detail: detail || undefined });
  const safe = redactSecrets(String(detail ?? ""));
  console.log(`${cond ? "PASS" : "FAIL"}  ${step}${safe ? "  -- " + safe : ""}`);
}

function requiredEnv() {
  const missing = ["CARDDAV_URL", "CARDDAV_USERNAME", "CARDDAV_PASSWORD"].filter((k) => !process.env[k]);
  if (missing.length) {
    console.error(`Missing env: ${missing.join(", ")}. Set CARDDAV_URL, CARDDAV_USERNAME, CARDDAV_PASSWORD.`);
    process.exit(2);
  }
  let url;
  try { url = new URL(process.env.CARDDAV_URL); } catch {
    console.error("CARDDAV_URL is not a valid URL.");
    process.exit(2);
  }
  return { url: url.href, origin: url.origin, username: process.env.CARDDAV_USERNAME, password: process.env.CARDDAV_PASSWORD };
}

function redactSecrets(s) {
  const { username, password } = requiredEnv.cached ?? { username: process.env.CARDDAV_USERNAME, password: process.env.CARDDAV_PASSWORD };
  let out = String(s ?? "");
  if (password) out = out.split(password).join("<password>");
  if (username) out = out.split(username).join("<username>");
  out = out.replace(/Basic [A-Za-z0-9+/=]+/g, "Basic <redacted>");
  out = out.replace(/Authorization":\s*"[^"]+"/gi, 'Authorization": "<redacted>"');
  return out;
}

function redactHeaders(headers) {
  const out = {};
  const entries = headers?.entries ? headers.entries() : Object.entries(headers || {});
  for (const [k, v] of entries) out[k] = /^(authorization|proxy-authorization)$/i.test(k) ? "<redacted>" : v;
  return out;
}

class McpClient {
  constructor(env, { timeoutMs = 30000 } = {}) {
    this.timeoutMs = timeoutMs;
    this.p = spawn(process.execPath, [join(ROOT, "server/index.mjs")], {
      env: { PATH: process.env.PATH, CARDDAV_TRACE: process.env.CARDDAV_TRACE || "1", CARDDAV_TRACE_FILE: process.env.CARDDAV_TRACE_FILE, ...env },
      stdio: ["pipe", "pipe", "inherit"],
    });
    this.buf = ""; this.id = 0; this.pending = new Map();
    this.p.stdout.on("data", (d) => {
      this.buf += d;
      let i;
      while ((i = this.buf.indexOf("\n")) >= 0) {
        const line = this.buf.slice(0, i); this.buf = this.buf.slice(i + 1);
        if (!line.trim()) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        this.pending.get(msg.id)?.(msg);
        this.pending.delete(msg.id);
      }
    });
  }
  rpc(method, params) {
    const id = ++this.id;
    return new Promise((res, rej) => {
      const t = setTimeout(() => rej(new Error(`timeout waiting for ${method}`)), this.timeoutMs);
      this.pending.set(id, (m) => { clearTimeout(t); res(m); });
      this.p.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }
  notify(method) { this.p.stdin.write(JSON.stringify({ jsonrpc: "2.0", method }) + "\n"); }
  async call(name, args = {}) {
    const r = await this.rpc("tools/call", { name, arguments: args });
    if (r.error) return { isError: true, text: r.error.message, data: null };
    return { isError: !!r.result.isError, text: r.result.content[0].text, data: r.result.structuredContent };
  }
  close() { this.p.kill(); }
}

const show = (label, obj) => console.log(`      ${label}: ${redactSecrets(JSON.stringify(obj))}`);

async function http(method, url, { headers = {}, body, auth } = {}) {
  const reqHeaders = { Authorization: auth, "User-Agent": "carddav-plugin-e2e-remote/0.1", ...headers };
  const res = await fetch(url, { method, headers: reqHeaders, body, redirect: "manual" });
  const text = res.status === 204 ? "" : await res.text();
  return { status: res.status, headers: res.headers, text, location: res.headers.get("location"),
    dump: () => redactSecrets(JSON.stringify({ method, url: String(url), status: res.status, location: res.headers.get("location"), reqHeaders: redactHeaders(reqHeaders), resHeaders: redactHeaders(res.headers), body: text }, null, 2)) };
}

async function main() {
  const cfg = requiredEnv();
  requiredEnv.cached = cfg;
  const auth = "Basic " + Buffer.from(`${cfg.username}:${cfg.password}`, "utf8").toString("base64");
  const wellKnown = new URL("/.well-known/carddav", cfg.origin).href;
  const traceDir = mkdtempSync(join(tmpdir(), "carddav-remote-trace-"));
  const traceFile = join(traceDir, "http.ndjson");
  process.env.CARDDAV_TRACE_FILE = traceFile;
  process.env.CARDDAV_TRACE = "1";
  const env = { CARDDAV_URL: cfg.url, CARDDAV_USERNAME: cfg.username, CARDDAV_PASSWORD: cfg.password, CARDDAV_TRACE: "1", CARDDAV_TRACE_FILE: traceFile };

  let mcp, wk, bad;
  const started = new Date().toISOString();
  console.log(`Remote CardDAV e2e against ${cfg.origin}${new URL(cfg.url).pathname} (username redacted, started ${started} UTC)\n`);

  const cleanup = async () => {
    const client = new McpClient(env);
    try {
      const hrefs = new Set(created.filter(Boolean));
      const listed = await client.call("carddav_list_contacts", { query: MARKER });
      for (const c of listed.data?.contacts ?? []) if (c.href) hrefs.add(c.href);
      for (const href of hrefs) {
        const r = await client.call("carddav_delete_contact", { href });
        console.log(`      cleanup ${href}: ${r.isError ? "error " + redactSecrets(r.text) : "deleted"}`);
      }
    } catch (e) {
      console.log(`      cleanup error: ${redactSecrets(e.message)}`);
    } finally {
      client.close();
    }
  };

  try {
    mcp = new McpClient(env);

    const init = await mcp.rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "e2e-remote", version: "0" } });
    mcp.notify("notifications/initialized");
    check("initialize", init.result?.serverInfo?.name === "carddav" && init.result?.protocolVersion === "2025-06-18", `protocol ${init.result?.protocolVersion}`);

    const tl = await mcp.rpc("tools/list");
    const names = tl.result.tools.map((t) => t.name);
    const expected = ["carddav_list_address_books", "carddav_list_contacts", "carddav_get_contact", "carddav_create_contact", "carddav_update_contact", "carddav_delete_contact"];
    check("tools/list", expected.every((n) => names.includes(n)) && names.length === 6, names.join(", "));

    const books = await mcp.call("carddav_list_address_books");
    const bookHrefs = books.data?.addressBooks?.map((b) => b.href) ?? [];
    show("address books", books.isError ? books.text : books.data);
    check("list address books (from CARDDAV_URL)", !books.isError && bookHrefs.length >= 1, bookHrefs.join(", ") || books.text);

    wk = new McpClient({ ...env, CARDDAV_URL: wellKnown });
    const wkBooks = await wk.call("carddav_list_address_books");
    const wkHrefs = wkBooks.data?.addressBooks?.map((b) => b.href) ?? [];
    show("well-known address books", wkBooks.isError ? wkBooks.text : wkBooks.data);
    check("discovery via /.well-known/carddav", !wkBooks.isError && wkHrefs.length >= 1 && JSON.stringify(wkHrefs.slice().sort()) === JSON.stringify(bookHrefs.slice().sort()), wkHrefs.join(", ") || wkBooks.text);
    wk.close(); wk = null;

    // The account should be empty; record a baseline so we only clean what we add.
    const before = await mcp.call("carddav_list_contacts");
    check("list contacts (baseline, expected empty or no marker contacts)", !before.isError && !(before.data?.contacts ?? []).some((c) => (c.fullName || "").includes(MARKER)), `count=${before.data?.count} err=${before.text ?? ""}`);

    const createdContact = await mcp.call("carddav_create_contact", {
      addressBook: bookHrefs.length === 1 ? undefined : bookHrefs[0],
      fullName: FULL_NAME,
      emails: [{ value: "ada@example.com", type: "work" }, { value: "ada.home@example.com", type: "home" }],
      phones: [{ value: "+44 20 7946 0958", type: "cell" }],
      org: "Analytical Engine, Ltd.",
    });
    const ada = createdContact.data;
    if (ada?.href) created.push(ada.href);
    show("created", createdContact.isError ? createdContact.text : ada);
    check("create contact (name, 2 typed emails, phone, org)", !createdContact.isError && ada?.uid && ada.fullName === FULL_NAME && ada.emails?.length === 2 && ada.emails[0].type === "work" && ada.emails[1].type === "home" && ada.phones?.[0]?.value.includes("7946") && ada.org === "Analytical Engine, Ltd." && ada.etag && ada.href, createdContact.isError ? createdContact.text : "");

    const blocked = createdContact.isError || !ada?.href;
    if (blocked) {
      const why = `blocked: create failed (${createdContact.text})`;
      for (const step of [
        "get contact (+ raw vcard)",
        "list contacts includes the new one",
        "search by name",
        "search by email",
        "search by phone (digits-insensitive)",
        "search with no match -> empty",
        "update contact with correct etag (PUT If-Match)",
        "update preserves unknown properties (ADR, NOTE, X-CUSTOM)",
        "stale-etag update -> 412",
        "stale-etag delete -> 412",
        "stale writes did not change the contact",
        "delete contact with current etag (DELETE If-Match)",
        "get after delete -> 404",
      ]) check(step, false, why);
    } else {
      const got = await mcp.call("carddav_get_contact", { href: ada.href });
      show("get vcard snippet", got.data?.vcard?.slice(0, 400));
      check("get contact (+ raw vcard)", !got.isError && got.data.uid === ada.uid && /^BEGIN:VCARD/m.test(got.data.vcard || "") && /EMAIL/i.test(got.data.vcard || "") && got.data.etag, got.isError ? got.text : `vcard ${got.data.vcard?.length ?? 0} bytes, version ${/VERSION:([^\r\n]+)/.exec(got.data.vcard)?.[1]}`);

      const listed = await mcp.call("carddav_list_contacts");
      check("list contacts includes the new one", !listed.isError && (listed.data?.contacts ?? []).some((c) => c.href === ada.href), `count=${listed.data?.count} err=${listed.text ?? ""}`);

      const byName = await mcp.call("carddav_list_contacts", { query: "Lovelace" });
      const byEmail = await mcp.call("carddav_list_contacts", { query: "ADA@example.com" });
      const byPhone = await mcp.call("carddav_list_contacts", { query: "2079460958" });
      const none = await mcp.call("carddav_list_contacts", { query: "zzz-no-match-e2e" });
      check("search by name", byName.data?.count >= 1 && byName.data.contacts.some((c) => c.uid === ada.uid), byName.isError ? byName.text : `count=${byName.data?.count}`);
      check("search by email", byEmail.data?.count >= 1 && byEmail.data.contacts.some((c) => c.uid === ada.uid), byEmail.isError ? byEmail.text : `count=${byEmail.data?.count}`);
      check("search by phone (digits-insensitive)", byPhone.data?.count >= 1 && byPhone.data.contacts.some((c) => c.uid === ada.uid), byPhone.isError ? byPhone.text : `count=${byPhone.data?.count}`);
      check("search with no match -> empty", none.data?.count === 0, none.isError ? none.text : `count=${none.data?.count}`);

      // Inject properties outside the Contact shape, then update via MCP and check they survive.
      const rawGet = await http("GET", ada.href, { auth, headers: { Accept: "text/vcard, text/x-vcard" } });
      const currentEtag = rawGet.headers.get("etag") || ada.etag;
      if (!/^BEGIN:VCARD/m.test(rawGet.text)) {
        check("inject unknown vCard properties for preservation test", false, `GET ${ada.href} -> ${rawGet.status}\n${rawGet.dump()}`);
      } else {
        const injected = rawGet.text.replace(/END:VCARD\s*$/i, "ADR;TYPE=HOME:;;St James's Square;London;;SW1;United Kingdom\r\nNOTE:Seeded note\\, keep me\r\nX-CUSTOM:keep-me\r\nEND:VCARD\r\n");
        const rawPut = await http("PUT", ada.href, { auth, headers: { "Content-Type": "text/vcard; charset=utf-8", "If-Match": currentEtag }, body: injected });
        check("inject unknown vCard properties for preservation test", rawPut.status >= 200 && rawPut.status < 300, `PUT ${rawPut.status}${rawPut.status >= 300 ? "\n" + rawPut.dump() : ""}`);
        if (rawPut.status >= 200 && rawPut.status < 300) {
          const afterInject = await mcp.call("carddav_get_contact", { href: ada.href });
          const etagForUpdate = afterInject.data?.etag;
          const upd = await mcp.call("carddav_update_contact", { href: ada.href, etag: etagForUpdate, org: "Countess of Lovelace Lab", phones: [{ value: "+44 20 7946 0000", type: "work" }] });
          if (upd.data?.href) created.push(upd.data.href);
          show("updated", upd.isError ? upd.text : upd.data);
          check("update contact with correct etag (PUT If-Match)", !upd.isError && upd.data?.org === "Countess of Lovelace Lab" && upd.data.phones?.[0]?.value.includes("0000") && upd.data.etag && upd.data.etag !== etagForUpdate, upd.isError ? upd.text : `etag changed ${Boolean(upd.data?.etag && upd.data.etag !== etagForUpdate)}`);

          const after = await mcp.call("carddav_get_contact", { href: ada.href });
          const vcard = after.data?.vcard || "";
          check("update preserves unknown properties (ADR, NOTE, X-CUSTOM)", !after.isError && /ADR;TYPE=HOME:/i.test(vcard) && /X-CUSTOM:keep-me/.test(vcard) && /NOTE:Seeded note/.test(vcard) && /EMAIL;TYPE=WORK:ada@example.com/i.test(vcard), after.isError ? after.text : vcard.replace(/\r\n/g, "\\n").slice(0, 800));

          // Stale etag from before the update.
          const staleUpd = await mcp.call("carddav_update_contact", { href: ada.href, etag: etagForUpdate, org: "Should Not Apply" });
          const staleDel = await mcp.call("carddav_delete_contact", { href: ada.href, etag: etagForUpdate });
          const afterStale = await mcp.call("carddav_get_contact", { href: ada.href });
          show("stale update error", staleUpd.text);
          show("stale delete error", staleDel.text);
          check("stale-etag update -> 412", staleUpd.isError && staleUpd.data?.status === 412, staleUpd.isError ? `${staleUpd.data?.status} ${staleUpd.text}` : `no error, server accepted stale If-Match (org now ${afterStale.data?.org})`);
          check("stale-etag delete -> 412", staleDel.isError && staleDel.data?.status === 412, staleDel.isError ? `${staleDel.data?.status} ${staleDel.text}` : "no error, contact may have been deleted");
          check("stale writes did not change the contact", !afterStale.isError && afterStale.data?.org === "Countess of Lovelace Lab", afterStale.isError ? afterStale.text : afterStale.data?.org);

          const current = afterStale.isError ? after : afterStale;
          if (!current.isError) {
            const del = await mcp.call("carddav_delete_contact", { href: current.data.href, etag: current.data.etag });
            check("delete contact with current etag (DELETE If-Match)", !del.isError && del.data?.deleted === true, del.isError ? del.text : JSON.stringify(del.data));
            if (!del.isError) created.splice(0, created.length); // already deleted
            const gone = await mcp.call("carddav_get_contact", { href: current.data.href });
            check("get after delete -> 404", gone.isError && gone.data?.status === 404, gone.isError ? `${gone.data?.status} ${gone.text}` : "contact still exists");
          } else {
            check("delete contact with current etag (DELETE If-Match)", false, "skipped; contact missing after stale-etag tests");
            check("get after delete -> 404", false, "skipped");
          }
        } else {
          // Still try update/delete on the created contact so we exercise the server and can clean up.
          const upd = await mcp.call("carddav_update_contact", { href: ada.href, etag: ada.etag, org: "Countess of Lovelace Lab" });
          check("update contact with correct etag (PUT If-Match)", !upd.isError, upd.text);
          check("update preserves unknown properties (ADR, NOTE, X-CUSTOM)", false, "skipped; could not inject extra properties");
        }
      }
    }

    bad = new McpClient({ ...env, CARDDAV_PASSWORD: "wrong-" + randomBytes(8).toString("hex") });
    const unauth = await bad.call("carddav_list_address_books");
    show("bad password error", unauth.text);
    check("bad password -> 401", unauth.isError && unauth.data?.status === 401, unauth.isError ? `${unauth.data?.status} ${unauth.text}` : "authenticated with a wrong password");
    bad.close(); bad = null;
  } finally {
    try { await cleanup(); } catch (e) { console.log("cleanup failed:", redactSecrets(e.message)); }
    mcp?.close(); wk?.close(); bad?.close();
    // Keep the trace file path in the report, but do not dump it wholesale (may be large).
    console.log(`\nRedacted HTTP trace: ${traceFile}`);
  }

  const failed = results.filter((r) => !r.pass).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error("Remote e2e harness error:", redactSecrets(e.stack || e.message)); process.exit(2); });
