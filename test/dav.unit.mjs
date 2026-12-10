#!/usr/bin/env node
// Unit tests for the CardDAV HTTP + multistatus layer (server/dav.mjs):
// statusError mapping, redirect policy, parseMultistatus, and discovery.
// No network: every test injects a fake fetch into CardDavClient.
// These tests assert the CURRENT behavior of server/dav.mjs; in particular
// HTTP 403 handling is only observed, never changed.
import assert from "node:assert/strict";
import { CardDavClient, CardDavError, parseMultistatus } from "../server/dav.mjs";

let n = 0;
const t = async (name, fn) => { await fn(); n++; console.log(`PASS  ${name}`); };

/* --- fakes -------------------------------------------------------------- */

const hdrs = (obj = {}) => {
  const map = new Map(Object.entries(obj).map(([k, v]) => [k.toLowerCase(), v]));
  return { get: (k) => map.get(String(k).toLowerCase()) ?? null, entries: () => map.entries() };
};
const fakeRes = (status, { headers = {}, text = "" } = {}) =>
  ({ status, headers: hdrs(headers), text: async () => text });
const asUrl = (u) => (u instanceof URL ? u : new URL(String(u)));
const davClient = (handler, base = "https://dav.example.com/") =>
  new CardDavClient({ url: base, username: "u", password: "p", fetchImpl: async (u, opts) => handler(asUrl(u), opts ?? {}) });

const msEnvelope = (inner) =>
  `<?xml version="1.0" encoding="utf-8"?><d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:carddav">${inner}</d:multistatus>`;
const resp = (href, prop, status = "HTTP/1.1 200 OK") =>
  `<d:response><d:href>${href}</d:href><d:propstat><d:prop>${prop}</d:prop><d:status>${status}</d:status></d:propstat></d:response>`;
const bookProp = (name) =>
  `<d:resourcetype><d:collection/><c:addressbook/></d:resourcetype><d:displayname>${name}</d:displayname>`;

async function throwsDav(promise, { status, code, match } = {}) {
  await assert.rejects(promise, (e) => {
    assert.ok(e instanceof CardDavError, `expected CardDavError, got ${e}`);
    if (status !== undefined) assert.equal(e.status, status);
    if (code !== undefined) assert.equal(e.code, code);
    if (match !== undefined) assert.match(e.message, match);
    return true;
  });
}

/* --- statusError mapping (via request, the only caller) ------------------ */

await t("statusError: 401 maps to the auth hint", async () => {
  const c = davClient(() => fakeRes(401));
  await throwsDav(c.request("GET", new URL("https://dav.example.com/a/b.vcf")),
    { status: 401, code: "http_401", match: /Authentication failed \(401\)/ });
});

await t("statusError: 403 default message (behavior unchanged)", async () => {
  const c = davClient(() => fakeRes(403));
  await throwsDav(c.request("GET", new URL("https://dav.example.com/a")),
    { status: 403, code: "http_403", match: /Forbidden \(403\)/ });
});

await t("statusError: 403 keeps the Allow-header note (behavior unchanged)", async () => {
  const c = davClient(() => fakeRes(403, { headers: { allow: "GET, HEAD, OPTIONS" } }));
  await throwsDav(c.request("PUT", new URL("https://dav.example.com/a/b.vcf")),
    { status: 403, code: "http_403", match: /Forbidden \(403\).*does not include PUT/s });
});

await t("statusError: 404/409/415 map", async () => {
  await throwsDav(davClient(() => fakeRes(404)).request("GET", new URL("https://dav.example.com/a")),
    { status: 404, code: "http_404", match: /Not found \(404\)/ });
  await throwsDav(davClient(() => fakeRes(409)).request("PUT", new URL("https://dav.example.com/a")),
    { status: 409, code: "http_409", match: /Conflict \(409\)/ });
  await throwsDav(davClient(() => fakeRes(415)).request("PUT", new URL("https://dav.example.com/a")),
    { status: 415, code: "http_415", match: /Unsupported media type \(415\)/ });
});

await t("statusError: 412 distinguishes create from update", async () => {
  const c = davClient(() => fakeRes(412));
  await throwsDav(c.request("PUT", new URL("https://dav.example.com/a/b.vcf"), { precondition: "create" }),
    { status: 412, code: "http_412", match: /already exists/ });
  await throwsDav(c.request("PUT", new URL("https://dav.example.com/a/b.vcf")),
    { status: 412, code: "http_412", match: /etag does not match/ });
});

await t("statusError: unknown status falls back to http_<status>", async () => {
  const c = davClient(() => fakeRes(500));
  await throwsDav(c.request("GET", new URL("https://dav.example.com/a")),
    { status: 500, code: "http_500", match: /HTTP 500/ });
});

await t("request: PROPFIND 404/405 pass through for discovery, other errors throw", async () => {
  for (const s of [404, 405]) {
    const r = await davClient(() => fakeRes(s)).request("PROPFIND", new URL("https://dav.example.com/a"));
    assert.equal(r.status, s);
  }
  await throwsDav(davClient(() => fakeRes(403)).request("PROPFIND", new URL("https://dav.example.com/a")),
    { status: 403, code: "http_403" });
});

await t("request: 207 multistatus is not an error", async () => {
  const c = davClient(() => fakeRes(207, { text: msEnvelope("") }));
  const r = await c.request("REPORT", new URL("https://dav.example.com/b/"));
  assert.equal(r.status, 207);
});

await t("request: network failure maps to code 'network'", async () => {
  const err = new Error("connect");
  err.cause = { code: "ECONNREFUSED" };
  const c = davClient(() => { throw err; });
  await throwsDav(c.request("GET", new URL("https://dav.example.com/a")),
    { code: "network", match: /ECONNREFUSED/ });
});

/* --- redirect policy ----------------------------------------------------- */

await t("request: PROPFIND 301/302/307/308 with Location return a resolved redirect", async () => {
  for (const s of [301, 302, 307, 308]) {
    const c = davClient(() => fakeRes(s, { headers: { location: "/next" } }));
    const r = await c.request("PROPFIND", new URL("https://dav.example.com/a"));
    assert.equal(r.status, s);
    assert.equal(r.redirect.href, "https://dav.example.com/next");
    assert.equal(r.text, "");
  }
});

await t("request: PROPFIND redirect without Location is a plain response", async () => {
  const c = davClient(() => fakeRes(301));
  const r = await c.request("PROPFIND", new URL("https://dav.example.com/a"));
  assert.equal(r.status, 301);
  assert.equal(r.redirect, undefined);
});

await t("contact operations reject redirects without retrying", async () => {
  const seen = [];
  const c = davClient((u, { method, redirect }) => {
    assert.equal(redirect, "manual");
    seen.push([method, u.pathname]);
    return fakeRes(302, { headers: { location: "/moved/" } });
  });
  const book = { href: "https://dav.example.com/book/" };
  const href = "/book/contact.vcf";
  const error = { status: 302, code: "http_302" };

  await throwsDav(c.delete(href), error);
  await throwsDav(c.get(href), error);
  await throwsDav(c.create(book, "contact.vcf", "vcard"), error);
  await throwsDav(c.update(href, "vcard"), error);
  await throwsDav(c.queryAll(book), error);
  await throwsDav(c.multiget(book, [href]), error);
  assert.deepEqual(seen, [
    ["DELETE", href],
    ["GET", href],
    ["PUT", href],
    ["PUT", href],
    ["REPORT", "/book/"],
    ["REPORT", "/book/"],
  ]);
});

await t("request: contact requests reject 3xx statuses even without Location", async () => {
  for (const status of [301, 303, 304, 307, 308]) {
    const c = davClient(() => fakeRes(status));
    await throwsDav(c.get("/book/contact.vcf"), { status, code: `http_${status}` });
  }
});

await t("propfind: follows same-origin redirects", async () => {
  const seen = [];
  const c = davClient((u) => {
    seen.push(u.pathname);
    if (u.pathname === "/start") return fakeRes(302, { headers: { location: "/real" } });
    return fakeRes(207, { text: msEnvelope(resp("/real/book/", bookProp("Book"))) });
  }, "https://dav.example.com/start");
  const r = await c.propfind(new URL("https://dav.example.com/start"), "<d:displayname/>");
  assert.equal(r.url.href, "https://dav.example.com/real");
  assert.equal(r.responses.length, 1);
  assert.deepEqual(seen, ["/start", "/real"]);
});

await t("propfind: refuses cross-origin redirects", async () => {
  const c = davClient(() => fakeRes(302, { headers: { location: "https://other.example/real" } }));
  await throwsDav(c.propfind(new URL("https://dav.example.com/start"), "<d:displayname/>"),
    { code: "redirect", match: /cross-origin/i });
});

await t("propfind: gives up after 5 redirect hops", async () => {
  let calls = 0;
  const c = davClient(() => { calls++; return fakeRes(301, { headers: { location: `/hop${calls}` } }); });
  await throwsDav(c.propfind(new URL("https://dav.example.com/a"), "<d:displayname/>"), { code: "redirects" });
  assert.equal(calls, 5);
});

await t("propfind: 404/405 yield empty responses", async () => {
  for (const s of [404, 405]) {
    const c = davClient(() => fakeRes(s));
    const r = await c.propfind(new URL("https://dav.example.com/a"), "<d:displayname/>");
    assert.equal(r.status, s);
    assert.deepEqual(r.responses, []);
  }
});

/* --- parseMultistatus ---------------------------------------------------- */

await t("parseMultistatus: book/contact/principal fields", async () => {
  const xml = msEnvelope(
    resp("/books/work/", `${bookProp("Work")}<d:getetag>"abc"</d:getetag>`) +
    `<d:response><d:href>/books/work/a.vcf</d:href><d:propstat><d:prop><d:getetag>"e1"</d:getetag>` +
    `<c:address-data>BEGIN:VCARD&#13;&#10;FN:A</c:address-data></d:prop>` +
    `<d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>` +
    resp("/p/", `<d:current-user-principal><d:href>/principals/u/</d:href></d:current-user-principal>` +
      `<c:addressbook-home-set><d:href>/h1/</d:href><d:href>/h2/</d:href></c:addressbook-home-set>`),
  );
  const [book, contact, princ] = parseMultistatus(xml);
  assert.equal(book.href, "/books/work/");
  assert.equal(book.etag, '"abc"');
  assert.equal(book.displayname, "Work");
  assert.equal(book.isAddressBook, true);
  assert.equal(contact.addressData, "BEGIN:VCARD\r\nFN:A");
  assert.equal(contact.etag, '"e1"');
  assert.equal(contact.isAddressBook, false);
  assert.equal(princ.principal, "/principals/u/");
  assert.equal(princ.addressbookHome, "/h1/");
  assert.deepEqual(princ.addressbookHomes, ["/h1/", "/h2/"]);
});

await t("parseMultistatus: only 200 propstats contribute props", async () => {
  const xml = msEnvelope(
    `<d:response><d:href>/a.vcf</d:href>` +
    `<d:propstat><d:prop><d:displayname>A</d:displayname></d:prop>` +
    `<d:status>HTTP/1.1 200 OK</d:status></d:propstat>` +
    `<d:propstat><d:prop><d:getetag>"x"</d:prop></d:prop>` +
    `<d:status>HTTP/1.1 404 Not Found</d:status></d:propstat></d:response>`,
  );
  const [r] = parseMultistatus(xml);
  assert.equal(r.displayname, "A");
  assert.equal(r.etag, null);
});

await t("parseMultistatus: prefix-insensitive, decodes entities, empty input", async () => {
  const xml = `<x:multistatus xmlns:x="DAV:"><x:response><x:href>/a&amp;b.vcf</x:href><x:propstat><x:prop>` +
    `<x:displayname>A&lt;B&gt;</x:displayname><x:getetag>&quot;e&quot;</x:getetag></x:prop>` +
    `<x:status>HTTP/1.1 200 OK</x:status></x:propstat></x:response></x:multistatus>`;
  const [r] = parseMultistatus(xml);
  assert.equal(r.href, "/a&b.vcf");
  assert.equal(r.displayname, "A<B>");
  assert.equal(r.etag, '"e"');
  assert.deepEqual(parseMultistatus(""), []);
});

await t("parseMultistatus: preserves vCard notes in CDATA and escaped XML", async () => {
  const header = "BEGIN:VCARD\nVERSION:3.0\nFN:Sample Contact\nN:Contact;Sample;;;\n";
  const note = "NOTE:Keep &amp; and &lt; literal and preserve < and &\n";
  const footer = "END:VCARD\n";
  const vcard = header + note + footer;
  const escapedNote = "NOTE:Keep &amp;amp; and &amp;lt; literal and preserve &lt; and &amp;\n";
  const mixedNote = "NOTE:Keep &#38;amp; and &#x26;lt; <![CDATA[literal and ]]><![CDATA[preserve <]]> and &amp;\n";
  const xml = msEnvelope(
    resp("/cdata.vcf", `<c:address-data><![CDATA[${vcard}]]></c:address-data>`) +
    resp("/escaped.vcf", `<c:address-data>${header}${escapedNote}${footer}</c:address-data>`) +
    resp("/mixed.vcf", `<c:address-data>${header}${mixedNote}${footer}</c:address-data>`),
  );
  const [cdata, escaped, mixed] = parseMultistatus(xml);
  assert.equal(escaped.addressData, vcard);
  assert.equal(cdata.addressData, vcard);
  assert.equal(mixed.addressData, vcard);
});

/* --- discovery ----------------------------------------------------------- */

await t("discover: URL pointing at an address book returns it directly", async () => {
  const c = davClient((u) => {
    assert.equal(u.pathname, "/books/home/");
    return fakeRes(207, { text: msEnvelope(resp("/books/home/", bookProp("Home"))) });
  }, "https://dav.example.com/books/home/");
  const books = await c.discover();
  assert.equal(books.length, 1);
  assert.equal(books[0].href, "https://dav.example.com/books/home/");
  assert.equal(books[0].name, "Home");
});

await t("discover: principal -> home set -> books", async () => {
  const c = davClient((u) => {
    if (u.pathname === "/contacts/") {
      return fakeRes(207, { text: msEnvelope(resp("/contacts/",
        `<d:resourcetype><d:collection/></d:resourcetype>` +
        `<d:current-user-principal><d:href>/principals/u/</d:href></d:current-user-principal>`)) });
    }
    if (u.pathname === "/principals/u/") {
      return fakeRes(207, { text: msEnvelope(resp("/principals/u/",
        `<c:addressbook-home-set><d:href>/addressbooks/u/</d:href></c:addressbook-home-set>`)) });
    }
    if (u.pathname === "/addressbooks/u/") {
      return fakeRes(207, { text: msEnvelope(
        resp("/addressbooks/u/personal/", bookProp("Personal")) +
        resp("/addressbooks/u/work/", bookProp("Work"))) });
    }
    throw new Error(`unexpected fetch ${u.href}`);
  }, "https://dav.example.com/contacts/");
  const books = await c.discover();
  assert.deepEqual(books.map((b) => b.href), [
    "https://dav.example.com/addressbooks/u/personal/",
    "https://dav.example.com/addressbooks/u/work/",
  ]);
  assert.deepEqual(books.map((b) => b.name), ["Personal", "Work"]);
  // Cached: a second call issues no further fetches.
  let extra = 0;
  const orig = c.fetch;
  c.fetch = async (...a) => { extra++; return orig(...a); };
  await c.discover();
  assert.equal(extra, 0);
});

await t("discover: addressbook-home-set on the start resource is used directly", async () => {
  const seen = [];
  const c = davClient((u) => {
    seen.push(u.pathname);
    if (u.pathname === "/contacts/") {
      return fakeRes(207, { text: msEnvelope(resp("/contacts/",
        `<d:resourcetype><d:collection/></d:resourcetype>` +
        `<c:addressbook-home-set><d:href>/books/</d:href></c:addressbook-home-set>`)) });
    }
    if (u.pathname === "/books/") {
      return fakeRes(207, { text: msEnvelope(resp("/books/work/", bookProp("Work"))) });
    }
    throw new Error(`unexpected fetch ${u.href}`);
  }, "https://dav.example.com/contacts/");
  const books = await c.discover();
  assert.equal(books.length, 1);
  assert.equal(books[0].href, "https://dav.example.com/books/work/");
  assert.ok(!seen.some((p) => p.startsWith("/principals/")), `no principal fetch, saw ${seen}`);
});

await t("discover: falls back to /.well-known/carddav", async () => {
  const c = davClient((u) => {
    if (u.pathname === "/") return fakeRes(404);
    if (u.pathname === "/.well-known/carddav") {
      return fakeRes(207, { text: msEnvelope(resp("/",
        `<d:resourcetype><d:collection/></d:resourcetype>` +
        `<d:current-user-principal><d:href>/principals/u/</d:href></d:current-user-principal>`)) });
    }
    if (u.pathname === "/principals/u/") {
      return fakeRes(207, { text: msEnvelope(resp("/principals/u/",
        `<c:addressbook-home-set><d:href>/books/</d:href></c:addressbook-home-set>`)) });
    }
    if (u.pathname === "/books/") {
      return fakeRes(207, { text: msEnvelope(resp("/books/b/", bookProp("B"))) });
    }
    throw new Error(`unexpected fetch ${u.href}`);
  });
  const books = await c.discover();
  assert.equal(books.length, 1);
  assert.equal(books[0].href, "https://dav.example.com/books/b/");
});

await t("discover: throws 'discovery' when no service answers", async () => {
  const c = davClient(() => fakeRes(404), "https://dav.example.com/x/");
  await throwsDav(c.discover(), { status: 404, code: "discovery", match: /No CardDAV service/ });
});

await t("discover: throws 'no_addressbooks' when authenticated but bookless", async () => {
  const c = davClient((u) => {
    if (u.pathname === "/contacts/") {
      return fakeRes(207, { text: msEnvelope(resp("/contacts/",
        `<d:current-user-principal><d:href>/principals/u/</d:href></d:current-user-principal>`)) });
    }
    if (u.pathname === "/principals/u/") {
      return fakeRes(207, { text: msEnvelope(resp("/principals/u/",
        `<c:addressbook-home-set><d:href>/home/</d:href></c:addressbook-home-set>`)) });
    }
    return fakeRes(207, { text: msEnvelope(resp("/home/",
      `<d:resourcetype><d:collection/></d:resourcetype><d:displayname>home</d:displayname>`)) });
  }, "https://dav.example.com/contacts/");
  await throwsDav(c.discover(), { code: "no_addressbooks", match: /no address books/i });
});

console.log(`\n${n}/${n} passed`);
