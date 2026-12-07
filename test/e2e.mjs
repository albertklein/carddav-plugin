#!/usr/bin/env node
// End-to-end test: starts a throwaway local Radicale server (pip install radicale),
// seeds two address books + one vCard, and drives the MCP server over stdio (JSON-RPC 2.0).
// Usage: node test/e2e.mjs [--radicale /path/to/radicale] [--keep]
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import net from "node:net";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const PKG_VERSION = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).version;
const arg = (k) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : undefined; };
const KEEP = process.argv.includes("--keep");
const RADICALE = arg("--radicale") ?? join(ROOT, ".venv-radicale/bin/radicale");
const USER = "tester";
const PASSWORD = randomBytes(12).toString("hex"); // random throwaway password, never printed

const results = [];
function check(step, cond, detail = "") {
  results.push({ step, pass: !!cond });
  console.log(`${cond ? "PASS" : "FAIL"}  ${step}${detail ? "  -- " + detail : ""}`);
}

const freePort = () => new Promise((res) => { const s = net.createServer(); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => res(p)); }); });
const basic = (u, p) => "Basic " + Buffer.from(`${u}:${p}`).toString("base64");

class McpClient {
  constructor(env) {
    this.p = spawn(process.execPath, [join(ROOT, "server/index.mjs")], { env: { PATH: process.env.PATH, ...env }, stdio: ["pipe", "pipe", "inherit"] });
    this.buf = ""; this.id = 0; this.pending = new Map();
    this.p.stdout.on("data", (d) => {
      this.buf += d;
      let i;
      while ((i = this.buf.indexOf("\n")) >= 0) {
        const line = this.buf.slice(0, i); this.buf = this.buf.slice(i + 1);
        if (!line.trim()) continue;
        const msg = JSON.parse(line);
        this.pending.get(msg.id)?.(msg);
        this.pending.delete(msg.id);
      }
    });
  }
  rpc(method, params) {
    const id = ++this.id;
    return new Promise((res, rej) => {
      const t = setTimeout(() => rej(new Error(`timeout waiting for ${method}`)), 15000);
      this.pending.set(id, (m) => { clearTimeout(t); res(m); });
      this.p.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }
  notify(method) { this.p.stdin.write(JSON.stringify({ jsonrpc: "2.0", method }) + "\n"); }
  /** Call a tool; returns { data, isError, text } */
  async call(name, args = {}) {
    const r = await this.rpc("tools/call", { name, arguments: args });
    if (r.error) return { isError: true, text: r.error.message, data: null };
    return { isError: !!r.result.isError, text: r.result.content[0].text, data: r.result.structuredContent };
  }
  close() { this.p.kill(); }
}

const show = (label, obj) => console.log(`      ${label}: ${JSON.stringify(obj)}`);

async function waitFor(url, auth) {
  for (let i = 0; i < 50; i++) {
    try { await fetch(url, { headers: { Authorization: auth } }); return; } catch { await new Promise((r) => setTimeout(r, 200)); }
  }
  throw new Error("Radicale did not start");
}

async function main() {
  const dir = mkdtempSync(join(tmpdir(), "carddav-e2e-"));
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  writeFileSync(join(dir, "users"), `${USER}:${PASSWORD}\n`, { mode: 0o600 });
  writeFileSync(join(dir, "config"), `[server]\nhosts = 127.0.0.1:${port}\n[auth]\ntype = htpasswd\nhtpasswd_filename = ${join(dir, "users")}\nhtpasswd_encryption = plain\n[storage]\nfilesystem_folder = ${join(dir, "collections")}\n[logging]\nlevel = error\n`);
  mkdirSync(join(dir, "collections"), { recursive: true });
  const radicale = spawn(RADICALE, ["--config", join(dir, "config")], { stdio: ["ignore", "ignore", "pipe"] });
  const auth = basic(USER, PASSWORD);
  let mcp, bad;
  try {
    await waitFor(base + "/", auth);
    for (const ab of ["contacts", "work"]) {
      const r = await fetch(`${base}/${USER}/${ab}/`, { method: "MKCOL", headers: { Authorization: auth, "Content-Type": "application/xml" },
        body: `<?xml version="1.0"?><d:mkcol xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:carddav"><d:set><d:prop><d:resourcetype><d:collection/><c:addressbook/></d:resourcetype><d:displayname>${ab}</d:displayname></d:prop></d:set></d:mkcol>` });
      if (r.status !== 201) throw new Error(`MKCOL ${ab} -> ${r.status}`);
    }
    // Seeded vCard 3.0 with structured fields (ADR, BDAY, NOTE, TITLE, URL) plus unknown ones (X-CUSTOM, PHOTO) and a folded line.
    const seed = ["BEGIN:VCARD", "VERSION:3.0", "UID:seed-anna", "FN:Anna Müller", "N:Müller;Anna;;;", "EMAIL;TYPE=WORK:anna@example.com",
      "TEL;TYPE=CELL:+49 170 1234567", "BDAY:1984-07-03", "TITLE:Researcher", "URL:https://anna.example/",
      "NICKNAME:Annie", "CATEGORIES:team-a\\,alpha,testers", "IMPP;TYPE=HOME:xmpp:anna@example.com",
      "ADR;TYPE=HOME:;;Hauptstr. 1;Berlin;;10115;Germany", "NOTE:Seeded note\\, with comma and a very long",
      "  continuation that was folded", "X-CUSTOM:keep-me", "PHOTO;ENCODING=b;TYPE=JPEG:AAAA", "END:VCARD", ""].join("\r\n");
    const s = await fetch(`${base}/${USER}/contacts/seed-anna.vcf`, { method: "PUT", headers: { Authorization: auth, "Content-Type": "text/vcard" }, body: seed });
    if (s.status !== 201) throw new Error(`seed PUT -> ${s.status}`);
    console.log(`Radicale ${RADICALE} on ${base} (user ${USER}, 2 address books, 1 seeded contact)\n`);

    mcp = new McpClient({ CARDDAV_URL: `${base}/`, CARDDAV_USERNAME: USER, CARDDAV_PASSWORD: PASSWORD });

    // 1 initialize
    const init = await mcp.rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "e2e", version: "0" } });
    mcp.notify("notifications/initialized");
    check("initialize", init.result?.serverInfo?.name === "carddav" && init.result?.protocolVersion === "2025-06-18" && init.result?.serverInfo?.version === PKG_VERSION, `protocol ${init.result?.protocolVersion}, version ${init.result?.serverInfo?.version}`);

    // 2 tools/list
    const tl = await mcp.rpc("tools/list");
    const names = tl.result.tools.map((t) => t.name);
    const expected = ["carddav_list_address_books", "carddav_list_contacts", "carddav_get_contact", "carddav_create_contact", "carddav_update_contact", "carddav_delete_contact"];
    check("tools/list", expected.every((n) => names.includes(n)) && names.length === 6, names.join(", "));

    // 3 list address books
    const books = await mcp.call("carddav_list_address_books");
    const bookHrefs = books.data?.addressBooks?.map((b) => b.href) ?? [];
    check("list address books (principal -> home set -> books)", bookHrefs.includes(`${base}/${USER}/contacts/`) && bookHrefs.includes(`${base}/${USER}/work/`), bookHrefs.join(", "));

    // 3b .well-known/carddav + direct address book URL
    const wk = new McpClient({ CARDDAV_URL: `${base}/.well-known/carddav`, CARDDAV_USERNAME: USER, CARDDAV_PASSWORD: PASSWORD });
    const wkBooks = await wk.call("carddav_list_address_books"); wk.close();
    check("discovery via /.well-known/carddav", (wkBooks.data?.addressBooks?.length ?? 0) === 2);
    const direct = new McpClient({ CARDDAV_URL: `${base}/${USER}/work/`, CARDDAV_USERNAME: USER, CARDDAV_PASSWORD: PASSWORD });
    const dBooks = await direct.call("carddav_list_address_books"); direct.close();
    check("discovery when URL points directly at an address book", dBooks.data?.addressBooks?.length === 1 && dBooks.data.addressBooks[0].href === `${base}/${USER}/work/`);

    // 4 create
    const created = await mcp.call("carddav_create_contact", { addressBook: `${base}/${USER}/work/`, fullName: "Bob Smith",
      emails: [{ value: "bob@example.com", type: "work" }], phones: [{ value: "+1 555 0100", type: "cell" }], org: "Acme, Inc.",
      bday: "1991-02-03", addresses: [{ type: "home", street: "Elbchaussee 7", city: "Hamburg", postalCode: "22765", country: "Germany" }],
      note: "Bob note alpha", title: "Designer", url: "https://bob.example/",
      nicknames: ["Bobby"], categories: ["vip"], impps: [{ value: "xmpp:bob@example.com", type: "home" }] });
    const bob = created.data;
    show("created", bob);
    check("create contact (PUT If-None-Match: *)", !created.isError && bob?.uid && bob.fullName === "Bob Smith" && bob.emails[0].type === "work" && bob.org === "Acme, Inc." && bob.etag
      && bob.bday === "1991-02-03" && bob.addresses?.length === 1 && bob.addresses[0].city === "Hamburg" && bob.addresses[0].type === "home"
      && bob.note === "Bob note alpha" && bob.title === "Designer" && bob.url === "https://bob.example/"
      && bob.nicknames?.[0] === "Bobby" && bob.categories?.[0] === "vip"
      && bob.impps?.[0]?.value === "xmpp:bob@example.com" && bob.impps?.[0]?.type === "home");

    // 5 get
    const got = await mcp.call("carddav_get_contact", { href: bob.href });
    check("get contact (+ raw vcard)", !got.isError && got.data.uid === bob.uid && got.data.etag === bob.etag && /^BEGIN:VCARD/.test(got.data.vcard)
      && got.data.bday === "1991-02-03" && got.data.addresses?.[0]?.street === "Elbchaussee 7" && got.data.note === "Bob note alpha"
      && got.data.title === "Designer" && got.data.url === "https://bob.example/"
      && got.data.nicknames?.[0] === "Bobby" && got.data.categories?.[0] === "vip" && got.data.impps?.[0]?.value === "xmpp:bob@example.com"
      && /BDAY:1991-02-03/.test(got.data.vcard) && /ADR;TYPE=HOME:;;Elbchaussee 7;Hamburg;;22765;Germany/.test(got.data.vcard)
      && /NICKNAME:Bobby/.test(got.data.vcard) && /CATEGORIES:vip/.test(got.data.vcard) && /IMPP;TYPE=HOME:xmpp:bob@example\.com/.test(got.data.vcard));

    // 6 list + search
    const all = await mcp.call("carddav_list_contacts");
    check("list contacts (all books)", all.data?.count === 2, `count=${all.data?.count}`);
    check("list returns structured fields", all.data?.contacts?.every((c) => Array.isArray(c.addresses) && "bday" in c && "note" in c && "title" in c && "url" in c
      && Array.isArray(c.nicknames) && Array.isArray(c.categories) && Array.isArray(c.impps)));
    const byName = await mcp.call("carddav_list_contacts", { query: "müller" });
    const byEmail = await mcp.call("carddav_list_contacts", { query: "BOB@example" });
    const byPhone = await mcp.call("carddav_list_contacts", { query: "555 0100" });
    const byNote = await mcp.call("carddav_list_contacts", { query: "seeded note" });
    const byTitle = await mcp.call("carddav_list_contacts", { query: "researcher" });
    const byTitleBob = await mcp.call("carddav_list_contacts", { query: "designer" });
    const byUrl = await mcp.call("carddav_list_contacts", { query: "anna.example" });
    const byAddr = await mcp.call("carddav_list_contacts", { query: "10115" });
    const byBday = await mcp.call("carddav_list_contacts", { query: "1984" });
    const byNick = await mcp.call("carddav_list_contacts", { query: "bobby" });
    const byNickSeed = await mcp.call("carddav_list_contacts", { query: "annie" });
    const byCat = await mcp.call("carddav_list_contacts", { query: "testers" });
    const none = await mcp.call("carddav_list_contacts", { query: "zzz-no-match" });
    check("search by name (case-insensitive, umlaut)", byName.data?.count === 1 && byName.data.contacts[0].uid === "seed-anna");
    check("search by email", byEmail.data?.count === 1 && byEmail.data.contacts[0].uid === bob.uid);
    check("search by phone (digits-insensitive)", byPhone.data?.count === 1 && byPhone.data.contacts[0].uid === bob.uid);
    check("search by note", byNote.data?.count === 1 && byNote.data.contacts[0].uid === "seed-anna");
    check("search by title", byTitle.data?.count === 1 && byTitle.data.contacts[0].uid === "seed-anna"
      && byTitleBob.data?.count === 1 && byTitleBob.data.contacts[0].uid === bob.uid);
    check("search by url", byUrl.data?.count === 1 && byUrl.data.contacts[0].uid === "seed-anna");
    check("search by address text", byAddr.data?.count === 1 && byAddr.data.contacts[0].uid === "seed-anna");
    check("search by birthday", byBday.data?.count === 1 && byBday.data.contacts[0].uid === "seed-anna");
    check("search by nickname", byNick.data?.count === 1 && byNick.data.contacts[0].uid === bob.uid
      && byNickSeed.data?.count === 1 && byNickSeed.data.contacts[0].uid === "seed-anna");
    check("search by category (escaped comma value)", byCat.data?.count === 1 && byCat.data.contacts[0].uid === "seed-anna");
    check("search with no match -> empty", none.data?.count === 0);

    // 7 update with etag: set title + replace addresses, keep BDAY/URL/NOTE/X-CUSTOM/PHOTO
    const seedHref = `${base}/${USER}/contacts/seed-anna.vcf`;
    const before = await mcp.call("carddav_get_contact", { href: seedHref });
    check("seed exposes structured fields", before.data?.bday === "1984-07-03" && before.data?.title === "Researcher"
      && before.data?.url === "https://anna.example/" && before.data?.addresses?.[0]?.city === "Berlin"
      && before.data?.nicknames?.[0] === "Annie" && before.data?.categories?.length === 2 && before.data?.categories?.[0] === "team-a,alpha"
      && before.data?.impps?.[0]?.value === "xmpp:anna@example.com" && before.data?.impps?.[0]?.type === "home");
    const upd = await mcp.call("carddav_update_contact", { href: seedHref, etag: before.data.etag, phones: [{ value: "+49 30 999", type: "work" }], org: "Müller GmbH",
      title: "Senior Researcher", addresses: [{ type: "work", street: "Neue Str. 5", city: "Hamburg", postalCode: "20354", country: "Germany" }] });
    const raw = (await fetch(seedHref, { headers: { Authorization: auth } }).then((r) => r.text()));
    show("updated", upd.data);
    check("update contact with correct etag (PUT If-Match)", !upd.isError && upd.data.etag !== before.data.etag && upd.data.phones[0].value === "+49 30 999" && upd.data.org === "Müller GmbH"
      && upd.data.title === "Senior Researcher" && upd.data.addresses?.length === 1 && upd.data.addresses[0].city === "Hamburg", `etag ${before.data.etag?.slice(0, 10)}… -> ${upd.data?.etag?.slice(0, 10)}…`);
    check("update sets title/addresses, preserves untouched properties (BDAY, URL, NOTE folded, X-CUSTOM, PHOTO)",
      raw.includes("ADR;TYPE=WORK:;;Neue Str. 5;Hamburg;;20354;Germany") && raw.includes("TITLE:Senior Researcher")
      && raw.includes("BDAY:1984-07-03") && raw.includes("URL:https://anna.example/")
      && raw.includes("NOTE:Seeded note\\, with comma and a very long continuation that was folded") && raw.includes("X-CUSTOM:keep-me") && raw.includes("PHOTO;ENCODING=b;TYPE=JPEG:AAAA") && raw.includes("EMAIL;TYPE=WORK:anna@example.com")
      && raw.includes("NICKNAME:Annie") && raw.includes("CATEGORIES:team-a\\,alpha,testers") && raw.includes("IMPP;TYPE=HOME:xmpp:anna@example.com"));

    // 7b empty/null removes the properties
    const upd2 = await mcp.call("carddav_update_contact", { href: seedHref, etag: upd.data.etag, note: "", url: null, addresses: [], bday: "" });
    const raw2 = (await fetch(seedHref, { headers: { Authorization: auth } }).then((r) => r.text()));
    check("empty/null removes note/url/addresses/bday", !upd2.isError && upd2.data.note === null && upd2.data.url === null
      && upd2.data.addresses?.length === 0 && upd2.data.bday === null && upd2.data.title === "Senior Researcher"
      && !raw2.includes("NOTE:") && !raw2.includes("URL:") && !/\bADR[;:]/.test(raw2) && !raw2.includes("BDAY:") && raw2.includes("TITLE:Senior Researcher"));

    // 7c nicknames/categories/impps round trip: set (incl escaped comma), then remove with []
    const upd3 = await mcp.call("carddav_update_contact", { href: seedHref, etag: upd2.data.etag,
      nicknames: ["Annie"], categories: ["new-cat"], impps: [{ value: "sip:anna@example.org", type: "work" }] });
    const raw3a = (await fetch(seedHref, { headers: { Authorization: auth } }).then((r) => r.text()));
    check("update sets nicknames/categories/impps", !upd3.isError
      && upd3.data.nicknames?.length === 1 && upd3.data.nicknames?.[0] === "Annie"
      && upd3.data.categories?.[0] === "new-cat" && upd3.data.impps?.[0]?.value === "sip:anna@example.org"
      && upd3.data.impps?.[0]?.type === "work"
      && raw3a.includes("NICKNAME:Annie") && raw3a.includes("CATEGORIES:new-cat")
      && raw3a.includes("IMPP;TYPE=WORK:sip:anna@example.org"), raw3a.split("\r\n").filter((l) => /NICKNAME|CATEGORIES|^IMPP/.test(l)).join("|"));
    const upd4 = await mcp.call("carddav_update_contact", { href: seedHref, etag: upd3.data.etag, nicknames: [], categories: [], impps: [] });
    const raw3b = (await fetch(seedHref, { headers: { Authorization: auth } }).then((r) => r.text()));
    check("empty arrays remove nicknames/categories/impps", !upd4.isError && upd4.data.nicknames?.length === 0
      && upd4.data.categories?.length === 0 && upd4.data.impps?.length === 0 && upd4.data.title === "Senior Researcher"
      && !raw3b.includes("NICKNAME:") && !raw3b.includes("CATEGORIES:") && !/\bIMPP[;:]/.test(raw3b)
      && raw3b.includes("TITLE:Senior Researcher"));

    // 7b rename keeps FN and N in sync
    const ren = await mcp.call("carddav_update_contact", { href: seedHref, etag: upd4.data.etag, fullName: "Anna Schmidt" });
    const raw3 = (await fetch(seedHref, { headers: { Authorization: auth } }).then((r) => r.text()));
    show("renamed", ren.data);
    check("rename updates FN and N together",
      !ren.isError && ren.data.fullName === "Anna Schmidt" && raw3.includes("FN:Anna Schmidt") && raw3.includes("N:Schmidt;Anna;;;"));

    // 8 stale etag -> 412
    const stale = await mcp.call("carddav_update_contact", { href: seedHref, etag: before.data.etag, org: "Should Not Apply" });
    const staleDel = await mcp.call("carddav_delete_contact", { href: seedHref, etag: before.data.etag });
    const afterStale = await mcp.call("carddav_get_contact", { href: seedHref });
    show("stale update error", stale.text);
    check("stale-etag update -> 412", stale.isError && stale.data?.status === 412);
    check("stale-etag delete -> 412", staleDel.isError && staleDel.data?.status === 412);
    check("stale writes did not change the contact", afterStale.data.org === "Müller GmbH");

    // 9 delete with current etag
    const del = await mcp.call("carddav_delete_contact", { href: bob.href, etag: bob.etag });
    const gone = await mcp.call("carddav_get_contact", { href: bob.href });
    check("delete contact with current etag (DELETE If-Match)", !del.isError && del.data.deleted === true);
    check("get after delete -> 404", gone.isError && gone.data?.status === 404, gone.text);

    // 10 bad password -> 401
    bad = new McpClient({ CARDDAV_URL: `${base}/`, CARDDAV_USERNAME: USER, CARDDAV_PASSWORD: "wrong-" + randomBytes(4).toString("hex") });
    const unauth = await bad.call("carddav_list_address_books");
    show("bad password error", unauth.text);
    check("bad password -> 401", unauth.isError && unauth.data?.status === 401);

    // 11 invalid arguments
    const invalid = await mcp.call("carddav_create_contact", { addressBook: `${base}/${USER}/work/`, fullname: "typo" });
    check("invalid tool arguments rejected at boundary", invalid.isError && /Invalid arguments/.test(invalid.text), invalid.text);
  } finally {
    mcp?.close(); bad?.close();
    radicale.kill();
    if (!KEEP) rmSync(dir, { recursive: true, force: true });
  }
  const failed = results.filter((r) => !r.pass).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error("E2E harness error:", e.message); process.exit(2); });
