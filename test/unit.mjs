#!/usr/bin/env node
import "./parse-multistatus-no-200.unit.mjs";
// Unit tests for the pure vCard/Contact functions (no network).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseVCard, serializeVCard } from "../server/vcard.mjs";
import { toContact, buildVCard, patchVCard, matches } from "../server/contact.mjs";
import { VERSION, USER_AGENT } from "../server/version.mjs";
import { CardDavClient, CardDavError } from "../server/dav.mjs";

let n = 0;
const t = (name, fn) => { fn(); n++; console.log(`PASS  ${name}`); };

t("unfolds folded lines (CRLF + space/tab)", () => {
  const c = parseVCard("BEGIN:VCARD\r\nVERSION:3.0\r\nNOTE:abc\r\n def\r\n\tghi\r\nEND:VCARD\r\n");
  assert.equal(c.lines.find((l) => l.name === "NOTE").value, "abcdefghi");
});

t("parses TYPE params, quoted params and v2.1 bare types", () => {
  const c = parseVCard('BEGIN:VCARD\nVERSION:3.0\nEMAIL;TYPE=WORK,INTERNET:"a@b.c"\nTEL;HOME:+1\nitem1.TEL;TYPE="cell","voice":+2\nEND:VCARD');
  const tel = c.lines.filter((l) => l.name === "TEL");
  assert.deepEqual(tel[0].params, [["TYPE", ["HOME"]]]);
  assert.equal(tel[1].group, "item1");
  assert.deepEqual(tel[1].params, [["TYPE", ["cell", "voice"]]]);
});

t("maps vCard to Contact shape with typed emails/phones", () => {
  const v = "BEGIN:VCARD\r\nVERSION:3.0\r\nUID:u1\r\nFN:Jane Doe\r\nEMAIL;TYPE=HOME:j@example.com\r\nTEL;TYPE=CELL:+49 1\r\nORG:ACME;Sales\r\nEND:VCARD\r\n";
  assert.deepEqual(toContact({ href: "/x/u1.vcf", etag: '"e"', vcard: v }), {
    uid: "u1", fullName: "Jane Doe", emails: [{ value: "j@example.com", type: "home" }], phones: [{ value: "+49 1", type: "cell" }],
    org: "ACME, Sales", bday: null, addresses: [], note: null, title: null, url: null,
    nicknames: [], categories: [], impps: [], etag: '"e"', href: "/x/u1.vcf",
  });
});

t("parses structured ADR, BDAY, NOTE, TITLE and URL", () => {
  const v = ["BEGIN:VCARD", "VERSION:3.0", "UID:u9", "FN:Ann", "BDAY:1990-04-15",
    "ADR;TYPE=HOME:PO 12;Ext A;Main 1;Town;Region;12345;Wonderland",
    "ADR;TYPE=WORK:;;Office Rd;Capital;;;", "NOTE:line1\\nline2", "TITLE:Engineer", "URL:https://example.com/~ann",
    "END:VCARD", ""].join("\r\n");
  const c = toContact({ href: "/x", vcard: v });
  assert.equal(c.bday, "1990-04-15");
  assert.deepEqual(c.addresses, [
    { type: "home", poBox: "PO 12", extended: "Ext A", street: "Main 1", city: "Town", region: "Region", postalCode: "12345", country: "Wonderland" },
    { type: "work", street: "Office Rd", city: "Capital" },
  ]);
  assert.equal(c.note, "line1\nline2");
  assert.equal(c.title, "Engineer");
  assert.equal(c.url, "https://example.com/~ann");
});

t("reads birthdays from Apple and vCard 4.0 without a year", () => {
  for (const [line, expected] of [
    ["BDAY;X-APPLE-OMIT-YEAR=1604:1604-04-15", "--0415"],
    ['BDAY;x-apple-omit-year="1604":16040229', "--0229"],
    ["BDAY;X-APPLE-OMIT-YEAR=1604:1980-04-15", "1980-04-15"],
    ["BDAY:--0415", "--0415"],
    ["BDAY:--04-15", "--0415"],
    ["BDAY:19800415", "1980-04-15"],
    ["BDAY;VALUE=text:19800415", "19800415"],
    ["BDAY:19800415T093000Z", "19800415T093000Z"],
  ]) {
    const vcard = `BEGIN:VCARD\r\nVERSION:4.0\r\nFN:Ann\r\n${line}\r\nEND:VCARD\r\n`;
    assert.equal(toContact({ vcard }).bday, expected, line);
  }
});

t("creates yearless birthdays in Apple's vCard 3.0 form", () => {
  for (const bday of ["--02-29", "--0229"]) {
    const { text } = buildVCard({ fullName: "Ann", bday }, "u");
    assert.match(text, /^VERSION:3\.0\r$/m);
    assert.match(text, /^BDAY;X-APPLE-OMIT-YEAR=1604:1604-02-29\r$/m);
    assert.equal(toContact({ vcard: text }).bday, "--0229");
  }
});

t("updates birthdays in place using vCard 3.0 or 4.0 date syntax", () => {
  for (const [version, yearlessLine, fullLine] of [
    ["3.0", "item1.BDAY;X-APPLE-OMIT-YEAR=1604:1604-02-29", "item1.BDAY:2000-02-29"],
    ["4.0", "item1.BDAY:--0229", "item1.BDAY:20000229"],
  ]) {
    const vcard = `BEGIN:VCARD\r\nVERSION:${version}\r\nFN:Ann\r\nitem1.BDAY;X-APPLE-OMIT-YEAR=1604;VALUE=text:1604-04-15\r\nEND:VCARD\r\n`;
    const unrelated = patchVCard(vcard, { title: "Engineer" });
    assert.ok(unrelated.includes("item1.BDAY;X-APPLE-OMIT-YEAR=1604;VALUE=text:1604-04-15\r\n"));
    const yearless = patchVCard(vcard, { bday: "--02-29" });
    assert.ok(yearless.includes(`\r\n${yearlessLine}\r\n`), yearless);
    assert.equal(toContact({ vcard: yearless }).bday, "--0229");
    const withYear = patchVCard(yearless, { bday: "2000-02-29" });
    assert.ok(withYear.includes(`\r\n${fullLine}\r\n`), withYear);
    assert.equal(toContact({ vcard: withYear }).bday, "2000-02-29");
    for (const bday of [null, ""]) {
      const removed = patchVCard(yearless, { bday });
      assert.doesNotMatch(removed, /\bBDAY[;:]/);
      assert.equal(toContact({ vcard: removed }).bday, null);
    }
  }
});

t("retains birthday metadata compatible with the new date", () => {
  for (const [version, before, expected] of [
    ["3.0", "VALUE=date;X-CUSTOM=keep", "VALUE=date;X-CUSTOM=keep:2000-02-29"],
    ["4.0", "VALUE=date-and-or-time;CALSCALE=gregorian;X-CUSTOM=keep", "VALUE=date-and-or-time;CALSCALE=gregorian;X-CUSTOM=keep:20000229"],
    ["4.0", "VALUE=text;LANGUAGE=fr;CALSCALE=julian;X-CUSTOM=keep", "X-CUSTOM=keep:20000229"],
  ]) {
    const vcard = `BEGIN:VCARD\r\nVERSION:${version}\r\nFN:Ann\r\nBDAY;${before}:1980-04-15\r\nEND:VCARD\r\n`;
    const updated = patchVCard(vcard, { bday: "2000-02-29" });
    const line = parseVCard(updated).lines.find(({ name }) => name === "BDAY");
    const actualParams = line.params.map(([key, values]) => `${key}=${values.join(",")}`);
    assert.equal(`${actualParams.join(";")}:${line.value}`, expected);
  }
});

t("buildVCard writes new fields and round-trips incl poBox/extended", () => {
  const input = {
    fullName: "Bob", bday: "1985-12-01",
    addresses: [{ type: "work", poBox: "Box 5", extended: "Floor 2", street: "Main 1", city: "Berlin", postalCode: "10115", country: "Germany" }],
    note: "hello, world; bye\nline2", title: "Dr.", url: "https://example.com/bob",
  };
  const { text } = buildVCard(input, "u10");
  const c = toContact({ href: "/x", vcard: text });
  assert.equal(c.bday, "1985-12-01");
  assert.deepEqual(c.addresses, [{ type: "work", poBox: "Box 5", extended: "Floor 2", street: "Main 1", city: "Berlin", postalCode: "10115", country: "Germany" }]);
  assert.equal(c.note, "hello, world; bye\nline2");
  assert.equal(c.title, "Dr.");
  assert.equal(c.url, "https://example.com/bob");
});

t("patchVCard sets and removes bday/addresses/note/title/url", () => {
  const v = "BEGIN:VCARD\nVERSION:3.0\nUID:u\nFN:A\nEND:VCARD\n";
  const out = patchVCard(v, { bday: "2000-01-02", note: "hi", title: "T", url: "https://x.example/", addresses: [{ type: "home", city: "Oslo" }] });
  assert.ok(out.includes("BDAY:2000-01-02") && out.includes("NOTE:hi") && out.includes("TITLE:T") && out.includes("URL:https://x.example/"), out);
  assert.ok(out.includes("ADR;TYPE=HOME:;;;Oslo;;;"), out);
  const removed = patchVCard(out, { bday: null, note: "", title: null, url: "", addresses: [] });
  assert.ok(!/BDAY:|NOTE:|TITLE:|URL:|\bADR[;:]/.test(removed), removed);
});

t("patchVCard preserves ADR poBox/extended and params when updating other fields", () => {
  const v = ["BEGIN:VCARD", "VERSION:3.0", "UID:u11", "FN:Al", "ADR;TYPE=HOME;PREF=1:Box 1;Ext;Street;City;;123;Country",
    "BDAY:1970-01-01", "NOTE:keep", "TITLE:keep", "URL:https://keep.example/", "END:VCARD", ""].join("\r\n");
  const out = patchVCard(v, { org: "New" });
  assert.ok(out.includes("ADR;TYPE=HOME;PREF=1:Box 1;Ext;Street;City;;123;Country"), out);
  assert.ok(out.includes("BDAY:1970-01-01") && out.includes("NOTE:keep") && out.includes("TITLE:keep") && out.includes("URL:https://keep.example/"), out);
  const c = toContact({ href: "/x", vcard: out });
  assert.deepEqual(c.addresses, [{ type: "home", poBox: "Box 1", extended: "Ext", street: "Street", city: "City", postalCode: "123", country: "Country" }]);
  // A read-modify-write round-trip keeps the full ADR value.
  const out2 = patchVCard(out, { addresses: c.addresses, title: "New title" });
  assert.ok(out2.includes(":Box 1;Ext;Street;City;;123;Country"), out2);
});

t("falls back to N when FN is missing; vCard 4 tel: URI", () => {
  const c = toContact({ href: "/x", vcard: "BEGIN:VCARD\nVERSION:4.0\nN:Hopper;Grace;;;\nTEL;VALUE=uri:tel:+1-555\nEND:VCARD" });
  assert.equal(c.fullName, "Grace Hopper");
  assert.equal(c.phones[0].value, "+1-555");
});

t("buildVCard escapes commas/semicolons and round-trips", () => {
  const { text } = buildVCard({ fullName: "Bob", org: "Acme, Inc.; R&D" }, "u2");
  const c = toContact({ href: "/x", vcard: text });
  assert.equal(c.org, "Acme, Inc.; R&D");
  assert.match(text, /N:.*;Bob;;;/);
});

t("patchVCard changes only requested fields, keeps ADR/NOTE/X-*/PHOTO and email params", () => {
  const v = ["BEGIN:VCARD", "VERSION:3.0", "UID:u3", "FN:Ann", "N:M;Ann;;;", "EMAIL;TYPE=WORK;PREF=1:ann@example.com", "TEL;TYPE=CELL:+1",
    "ADR;TYPE=HOME:;;Main 1;Town;;12345;X", "NOTE:hello", "X-ABLABEL:custom", "PHOTO;ENCODING=b:AAAA", "END:VCARD", ""].join("\r\n");
  const out = patchVCard(v, { phones: [{ value: "+2", type: "work" }], emails: [{ value: "ann@example.com" }] });
  for (const keep of ["ADR;TYPE=HOME:;;Main 1;Town;;12345;X", "NOTE:hello", "X-ABLABEL:custom", "PHOTO;ENCODING=b:AAAA", "EMAIL;TYPE=WORK;PREF=1:ann@example.com", "N:M;Ann;;;"]) assert.ok(out.includes(keep), keep);
  assert.ok(out.includes("TEL;TYPE=WORK:+2") && !out.includes("TEL;TYPE=CELL:+1"));
  assert.ok(out.endsWith("END:VCARD\r\n"));
});

t("patchVCard preserves TYPE metadata when retained entries keep their type", () => {
  const kept = [
    "item1.EMAIL;TYPE=WORK,INTERNET;TYPE=PREF:ann@example.com",
    "item1.X-ABLABEL:Office",
    "TEL;TYPE=WORK,VOICE,PREF:+1-555-0100",
    "ADR;TYPE=HOME,PREF:;;Main Street;Town;;;",
    "IMPP;TYPE=WORK,PREF:xmpp:ann@example.com",
  ];
  const vcard = ["BEGIN:VCARD", "VERSION:3.0", "FN:Ann", ...kept, "END:VCARD", ""].join("\r\n");
  const { emails, phones, addresses, impps } = toContact({ href: "/ann.vcf", vcard });
  const out = patchVCard(vcard, {
    emails: [...emails, { value: "ann@home.example", type: "home" }],
    phones,
    addresses,
    impps,
  });
  for (const line of [...kept, "EMAIL;TYPE=HOME:ann@home.example"]) {
    assert.ok(out.includes(`${line}\r\n`), line);
  }

  const changed = patchVCard(vcard, { phones: [{ ...phones[0], type: "cell" }] });
  assert.ok(changed.includes("TEL;TYPE=CELL:+1-555-0100\r\n"), changed);
});

t("patchVCard reserves the preferred address when inserting another address of the same type", () => {
  const preferred = "item1.ADR;TYPE=HOME,PREF:;;Main Street;Town;;;";
  const added = { type: "home", street: "Side Street", city: "Town" };
  for (const existing of [preferred, preferred.replace("Main Street", " Main Street ")]) {
    const vcard = ["BEGIN:VCARD", "VERSION:3.0", "FN:Ann", existing, "END:VCARD", ""].join("\r\n");
    const { addresses } = toContact({ href: "/ann.vcf", vcard });
    const out = patchVCard(vcard, { addresses: [added, ...addresses] });
    const written = out.split("\r\n").filter((line) => line.includes("ADR;"));
    assert.deepEqual(written, ["ADR;TYPE=HOME:;;Side Street;Town;;;", preferred]);
  }
});

t("patchVCard gives each existing email with a repeated value only one match", () => {
  const work = "item1.EMAIL;TYPE=WORK,PREF:ann@example.com";
  const home = "item2.EMAIL;TYPE=HOME:ann@example.com";
  const vcard = ["BEGIN:VCARD", "VERSION:3.0", "FN:Ann", work, home, "END:VCARD", ""].join("\r\n");
  const { emails } = toContact({ href: "/ann.vcf", vcard });
  const out = patchVCard(vcard, { emails: [emails[1], emails[0], emails[0]] });
  const written = out.split("\r\n").filter((line) => line.includes("EMAIL;"));
  assert.deepEqual(written, [home, work, "EMAIL;TYPE=WORK:ann@example.com"]);
});

t("patchVCard fullName update syncs N family/given, keeps additional/prefix/suffix", () => {
  const v = "BEGIN:VCARD\nVERSION:3.0\nUID:u4\nFN:John Smith\nN:Smith;John;Q;Dr;Jr\nEND:VCARD";
  const out = patchVCard(v, { fullName: "Jane Doe" });
  assert.ok(out.includes("FN:Jane Doe"));
  assert.ok(out.includes("N:Doe;Jane;Q;Dr;Jr"), out);
  const single = patchVCard(v, { fullName: "Madonna" });
  assert.ok(single.includes("N:;Madonna;Q;Dr;Jr"), single);
});

t("patchVCard fullName update creates N when missing", () => {
  const out = patchVCard("BEGIN:VCARD\nVERSION:3.0\nUID:u5\nFN:Ann\nEND:VCARD", { fullName: "Ann Lee" });
  assert.ok(out.includes("FN:Ann Lee") && out.includes("N:Lee;Ann;;;"));
});

t("patchVCard org null removes ORG; empty arrays remove emails", () => {
  const out = patchVCard("BEGIN:VCARD\nVERSION:3.0\nFN:A\nORG:X\nEMAIL:a@b\nEND:VCARD", { org: null, emails: [] });
  assert.ok(!out.includes("ORG:") && !out.includes("EMAIL:"));
});

t("serialize folds long lines at 75 octets without splitting UTF-8", () => {
  const long = "NOTE:" + "ü".repeat(80);
  const out = serializeVCard(parseVCard(`BEGIN:VCARD\r\n${long}\r\nEND:VCARD\r\n`));
  for (const l of out.split("\r\n")) assert.ok(Buffer.byteLength(l) <= 75);
  assert.equal(parseVCard(out).lines[0].value, "ü".repeat(80));
});

t("search matches name/org/email case-insensitively and phone by digits", () => {
  const c = { fullName: "Zoë Müller", org: "Acme", emails: [{ value: "Z@Example.com" }], phones: [{ value: "+49 (170) 123-45" }] };
  assert.ok(matches(c, "zoë") && matches(c, "acme") && matches(c, "z@example") && matches(c, "170123") && matches(c, ""));
  assert.ok(!matches(c, "bob") && !matches(c, "12"));
});

t("version matches package.json; User-Agent derives from it", () => {
  const pkg = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "package.json"), "utf8"));
  assert.equal(VERSION, pkg.version);
  assert.equal(USER_AGENT, `carddav-plugin/${pkg.version}`);
});

const VCARD_A = "BEGIN:VCARD\nVERSION:3.0\nUID:a1\nFN:Alice\nEND:VCARD";
const PROPFIND_XML = `<d:multistatus xmlns:d="DAV:"><d:response><d:href>/book/a.vcf</d:href><d:propstat><d:prop><d:getetag>"e1"</d:getetag><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`;
const MULTIGET_XML = `<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:carddav"><d:response><d:href>/book/a.vcf</d:href><d:propstat><d:prop><d:getetag>"e1"</d:getetag><c:address-data>${VCARD_A}</c:address-data></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`;
const stubHeaders = { get: () => null };
// Simulates a server whose addressbook-query REPORT fails with `queryStatus`
// (or returns non-207 `queryStatus` 200) while PROPFIND + multiget succeed.
function fallbackFetch(queryStatus, seen) {
  return async (url, { method, body }) => {
    seen.push(method);
    if (method === "REPORT" && String(body).includes("addressbook-query"))
      return { status: queryStatus, headers: stubHeaders, text: async () => "" };
    if (method === "PROPFIND") return { status: 207, headers: stubHeaders, text: async () => PROPFIND_XML };
    if (method === "REPORT" && String(body).includes("addressbook-multiget"))
      return { status: 207, headers: stubHeaders, text: async () => MULTIGET_XML };
    throw new Error(`unexpected ${method}`);
  };
}
const bookClient = (fetchImpl) => new CardDavClient({ url: "http://x/", username: "u", password: "p", fetchImpl });
const BOOK = { href: "http://x/book/" };

const deferred = [];
const ta = (name, fn) => { deferred.push([name, fn]); };

ta("queryAll falls back to PROPFIND + multiget on REPORT 405", async () => {
  const seen = [];
  const out = await bookClient(fallbackFetch(405, seen)).queryAll(BOOK);
  assert.equal(out.length, 1);
  assert.equal(out[0].href, "http://x/book/a.vcf");
  assert.ok(out[0].vcard.includes("UID:a1"));
  assert.ok(seen.includes("PROPFIND"));
});

ta("queryAll falls back to PROPFIND + multiget on REPORT 501", async () => {
  const seen = [];
  const out = await bookClient(fallbackFetch(501, seen)).queryAll(BOOK);
  assert.equal(out.length, 1);
  assert.ok(out[0].vcard.includes("UID:a1"));
  assert.ok(seen.includes("PROPFIND"));
});

ta("queryAll keeps the non-207 success fallback (REPORT 200 -> PROPFIND + multiget)", async () => {
  const seen = [];
  const out = await bookClient(fallbackFetch(200, seen)).queryAll(BOOK);
  assert.equal(out.length, 1);
  assert.ok(out[0].vcard.includes("UID:a1"));
  assert.ok(seen.includes("PROPFIND"));
});

ta("queryAll surfaces non-fallback REPORT errors (403) without PROPFIND", async () => {
  const seen = [];
  await assert.rejects(() => bookClient(fallbackFetch(403, seen)).queryAll(BOOK),
    (e) => e instanceof CardDavError && e.status === 403);
  assert.ok(!seen.includes("PROPFIND"));
});

ta("queryAll surfaces non-fallback REPORT errors (500) without PROPFIND", async () => {
  const seen = [];
  await assert.rejects(() => bookClient(fallbackFetch(500, seen)).queryAll(BOOK),
    (e) => e instanceof CardDavError && e.status === 500);
  assert.ok(!seen.includes("PROPFIND"));
});

for (const [name, fn] of deferred) { await fn(); n++; console.log(`PASS  ${name}`); }

t("search matches note/title/url/address text/bday", () => {
  const c = {
    fullName: "Ann", org: "", emails: [], phones: [], note: "Met at Conf 2024", title: "Engineer",
    url: "https://example.com/ann", bday: "1990-04-15",
    addresses: [{ type: "home", street: "Hauptstr. 1", city: "Berlin", postalCode: "10115", country: "Germany" }],
  };
  assert.ok(matches(c, "conf 2024") && matches(c, "ENGINEER") && matches(c, "example.com/ann"));
  assert.ok(matches(c, "hauptstr") && matches(c, "10115") && matches(c, "germany") && matches(c, "1990"));
  assert.ok(!matches(c, "zzz-no-match"));
});

console.log(`\n${n}/${n} passed`);

// ---------------------------------------------------------------------------
// Issue #5 (update-etag docs vs. If-Match behavior): new tests live here only,
// at the END of this file, to minimise merge conflicts with other branches.
// Behaviour locked in: carddav_update_contact sends If-Match when an etag
// is available. Omitting `etag` re-reads the contact and guards with the
// fresh etag; when neither caller nor server supplies an etag the update
// goes without If-Match.
// ---------------------------------------------------------------------------
import { callTool, createHandlers, TOOLS } from "../server/tools.mjs";

const VCARD = "BEGIN:VCARD\r\nVERSION:3.0\r\nUID:u5\r\nFN:Ann\r\nEND:VCARD\r\n";
const fakeClient = (seen) => ({
  async get(href) { return { href, etag: '"fresh-etag"', vcard: VCARD }; },
  async update(href, text, etag) { seen.etag = etag; return { href }; },
});
const updateTool = TOOLS.find((t) => t.name === "carddav_update_contact");

let m = 0;
const asyncT = async (name, fn) => { await fn(); m++; console.log(`PASS  ${name}`); };

await asyncT("issue #5: update without etag still sends If-Match with the fresh etag", async () => {
  const seen = {};
  const h = createHandlers(fakeClient(seen));
  await h.carddav_update_contact({ href: "/book/c.vcf", fullName: "Ann New" });
  assert.equal(seen.etag, '"fresh-etag"');
});

await asyncT("issue #5: update with explicit etag sends that etag", async () => {
  const seen = {};
  const h = createHandlers(fakeClient(seen));
  await h.carddav_update_contact({ href: "/book/c.vcf", etag: '"caller-etag"', fullName: "Ann New" });
  assert.equal(seen.etag, '"caller-etag"');
});

await asyncT("issue #5: update schema no longer claims force-overwrite without a conflict check", async () => {
  const etagDesc = updateTool.inputSchema.properties.etag.description;
  assert.ok(!/force-overwrite|without a conflict check/i.test(etagDesc), etagDesc);
  assert.match(updateTool.description, /If-Match/i);
});

await asyncT("issue #5: update without any etag sends no If-Match guard (undefined)", async () => {
  const seen = {};
  const noEtagClient = {
    async get(href) { return { href, etag: null, vcard: VCARD }; },
    async update(href, text, etag) { seen.etag = etag; return { href }; },
  };
  const h = createHandlers(noEtagClient);
  await h.carddav_update_contact({ href: "/book/c.vcf", fullName: "Ann New" });
  assert.equal(seen.etag, undefined);
});

// Real omitted-etag coverage through CardDavClient with a fake fetch:
// asserts the PUT wire request carries If-Match equal to the freshly read
// ETag when etag is omitted, omits it when the server provides none, and
// surfaces 412 when the contact changes between re-read and PUT.
const hdrs = (etag) => new Headers(etag ? { ETag: etag } : {});
const clientWithFetch = (fakeFetch) =>
  createHandlers(new CardDavClient({ url: "http://x/", username: "u", password: "p", fetchImpl: fakeFetch }));

await asyncT("issue #5: omitted etag PUT carries If-Match equal to the freshly read ETag", async () => {
  const seen = {};
  const h = clientWithFetch(async (url, { method, headers }) => {
    if (method === "GET") return { status: 200, headers: hdrs('"fresh-etag"'), text: async () => VCARD };
    if (method === "PUT") {
      seen.ifMatch = headers["If-Match"];
      seen.hasIfMatch = "If-Match" in headers;
      return { status: 200, headers: hdrs('"new-etag"'), text: async () => "" };
    }
    throw new Error(`unexpected ${method}`);
  });
  await h.carddav_update_contact({ href: "http://x/book/c.vcf", fullName: "Ann New" });
  assert.equal(seen.ifMatch, '"fresh-etag"');
  assert.equal(seen.hasIfMatch, true);
});

await asyncT("issue #5: omitted etag with no server etag sends no If-Match header", async () => {
  const seen = {};
  const h = clientWithFetch(async (url, { method, headers }) => {
    if (method === "GET") return { status: 200, headers: hdrs(null), text: async () => VCARD };
    if (method === "PUT") {
      seen.hasIfMatch = "If-Match" in headers;
      return { status: 200, headers: hdrs(null), text: async () => "" };
    }
    throw new Error(`unexpected ${method}`);
  });
  await h.carddav_update_contact({ href: "http://x/book/c.vcf", fullName: "Ann New" });
  assert.equal(seen.hasIfMatch, false);
});

await asyncT("issue #5: concurrent change between re-read and PUT surfaces 412", async () => {
  const h = clientWithFetch(async (url, { method }) => {
    if (method === "GET") return { status: 200, headers: hdrs('"v1"'), text: async () => VCARD };
    // Server state moved on after our re-read: our If-Match (v1) is stale.
    if (method === "PUT") return { status: 412, headers: hdrs(null), text: async () => "precondition failed" };
    throw new Error(`unexpected ${method}`);
  });
  await assert.rejects(
    h.carddav_update_contact({ href: "http://x/book/c.vcf", fullName: "Ann New" }),
    (e) => e?.status === 412,
  );
});

console.log(`\n${m}/${m} issue-#5 tests passed`);

// ---------------------------------------------------------------------------
// Issue #18 (NICKNAME, CATEGORIES, IMPP): new tests live here only,
// at the END of this file, to minimise merge conflicts with other branches.
// ---------------------------------------------------------------------------
const n18 = n;

t("issue #18: parses NICKNAME/CATEGORIES/IMPP incl escaped commas", () => {
  const v = ["BEGIN:VCARD", "VERSION:3.0", "UID:u18", "FN:Ann",
    "NICKNAME:Bob\\,Bobby,Jim",
    "CATEGORIES:friends\\,close,coworkers",
    "IMPP;TYPE=HOME:xmpp:ann@example.com",
    "IMPP:sip:ann@example.org",
    "END:VCARD", ""].join("\r\n");
  const c = toContact({ href: "/x", vcard: v });
  assert.deepEqual(c.nicknames, ["Bob,Bobby", "Jim"]);
  assert.deepEqual(c.categories, ["friends,close", "coworkers"]);
  assert.deepEqual(c.impps, [{ value: "xmpp:ann@example.com", type: "home" }, { value: "sip:ann@example.org" }]);
});

t("issue #18: absent NICKNAME/CATEGORIES/IMPP give empty arrays", () => {
  const c = toContact({ href: "/x", vcard: "BEGIN:VCARD\nVERSION:3.0\nUID:u\nFN:Ann\nEND:VCARD" });
  assert.deepEqual(c.nicknames, []);
  assert.deepEqual(c.categories, []);
  assert.deepEqual(c.impps, []);
});

t("issue #18: buildVCard writes new fields and round-trips incl escaping", () => {
  const { text } = buildVCard({
    fullName: "Bob", nicknames: ["Bob,Bobby", "Jim"], categories: ["friends,close"],
    impps: [{ value: "xmpp:bob@example.com", type: "home" }, { value: "sip:bob@example.org" }],
  }, "u19");
  assert.ok(text.includes("NICKNAME:Bob\\,Bobby,Jim"), text);
  assert.ok(text.includes("CATEGORIES:friends\\,close"), text);
  assert.ok(text.includes("IMPP;TYPE=HOME:xmpp:bob@example.com"), text);
  assert.ok(text.includes("IMPP:sip:bob@example.org"), text);
  const c = toContact({ href: "/x", vcard: text });
  assert.deepEqual(c.nicknames, ["Bob,Bobby", "Jim"]);
  assert.deepEqual(c.categories, ["friends,close"]);
  assert.deepEqual(c.impps, [{ value: "xmpp:bob@example.com", type: "home" }, { value: "sip:bob@example.org" }]);
});

t("issue #18: patchVCard sets and removes nicknames/categories/impps", () => {
  const v = "BEGIN:VCARD\nVERSION:3.0\nUID:u\nFN:A\nEND:VCARD\n";
  const out = patchVCard(v, {
    nicknames: ["Al"], categories: ["a,b", "c"],
    impps: [{ value: "xmpp:a@example.com", type: "work" }],
  });
  assert.ok(out.includes("NICKNAME:Al"), out);
  assert.ok(out.includes("CATEGORIES:a\\,b,c"), out);
  assert.ok(out.includes("IMPP;TYPE=WORK:xmpp:a@example.com"), out);
  const removed = patchVCard(out, { nicknames: [], categories: [], impps: [] });
  assert.ok(!/NICKNAME:|CATEGORIES:|\bIMPP[;:]/.test(removed), removed);
  assert.deepEqual(toContact({ href: "/x", vcard: removed }).nicknames, []);
  assert.deepEqual(toContact({ href: "/x", vcard: removed }).categories, []);
  assert.deepEqual(toContact({ href: "/x", vcard: removed }).impps, []);
});

t("issue #18: patchVCard changes only requested fields, keeps NICKNAME/CATEGORIES/IMPP", () => {
  const v = ["BEGIN:VCARD", "VERSION:3.0", "UID:u20", "FN:Al", "NICKNAME:Ally",
    "CATEGORIES:friends", "IMPP;TYPE=HOME:xmpp:al@example.com", "X-KEEP:yes", "END:VCARD", ""].join("\r\n");
  const out = patchVCard(v, { title: "Dr." });
  assert.ok(out.includes("NICKNAME:Ally") && out.includes("CATEGORIES:friends")
    && out.includes("IMPP;TYPE=HOME:xmpp:al@example.com") && out.includes("X-KEEP:yes"), out);
});

t("issue #18: search matches nicknames and categories", () => {
  const c = {
    fullName: "Ann", org: "", emails: [], phones: [], note: null, title: null, url: null, bday: null,
    addresses: [], nicknames: ["Bob,Bobby"], categories: ["bookclub"], impps: [],
  };
  assert.ok(matches(c, "bobby") && matches(c, "BOOKCLUB"));
  assert.ok(!matches(c, "zzz-no-match"));
});

console.log(`\n${n - n18}/${n - n18} issue-#18 tests passed`);

for (const [tool, required] of [
  ["carddav_create_contact", { fullName: "Ann" }],
  ["carddav_update_contact", { href: "/book/c.vcf" }],
]) {
  const handlers = { [tool]: ({ bday }) => bday };
  for (const bday of ["15/04", "20000229", "1900-02-29", "2024-02-30", "--04-31", "--0030", "--0100", "--1301", "2024-02-29\n"]) {
    await assert.rejects(callTool(handlers, tool, { ...required, bday }), {
      code: "invalid_arguments",
      message: /"bday".*YYYY-MM-DD, --MM-DD, or --MMDD/,
    });
  }
  for (const bday of ["2000-02-29", "--02-29", "--0229", ""]) {
    assert.equal(await callTool(handlers, tool, { ...required, bday }), bday);
  }
}
assert.equal(await callTool({ carddav_update_contact: ({ bday }) => bday }, "carddav_update_contact", {
  href: "/book/c.vcf",
  bday: null,
}), null);
console.log("PASS  validates calendar birthdays for create and update");
