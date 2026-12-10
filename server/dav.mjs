import { appendFileSync } from "node:fs";
import { USER_AGENT } from "./version.mjs";
// CardDAV/WebDAV transport: HTTP + Basic auth, discovery, REPORT listing, PUT/DELETE.
// Boundary: all server responses and status codes are translated to CardDavError here.

export class CardDavError extends Error {
  constructor(message, { status, code } = {}) {
    super(message);
    this.name = "CardDavError";
    this.status = status;
    this.code = code;
  }
}

const NS = { d: "DAV:", c: "urn:ietf:params:xml:ns:carddav", cs: "http://calendarserver.org/ns/" };


function redactHeaders(headers) {
  const out = {};
  const entries = headers?.entries ? headers.entries() : Object.entries(headers || {});
  for (const [k, v] of entries) out[k] = /^(authorization|proxy-authorization)$/i.test(k) ? "<redacted>" : v;
  return out;
}

/** Optional HTTP trace (CARDDAV_TRACE=1). Authorization is always redacted. */
function traceHttp({ method, url, status, error, reqHeaders, reqBody, resHeaders, resBody, location }) {
  if (!process.env.CARDDAV_TRACE) return;
  const rec = { method, url, status: status ?? null, error: error ?? null, location: location ?? null, reqHeaders: redactHeaders(reqHeaders), resHeaders: redactHeaders(resHeaders), reqBody: reqBody ?? "", resBody: resBody ?? "" };
  const line = JSON.stringify(rec);
  if (process.env.CARDDAV_TRACE_FILE) {
    try { appendFileSync(process.env.CARDDAV_TRACE_FILE, line + "\n"); } catch { /* ignore trace I/O */ }
  } else {
    console.error(line);
  }
}

export class CardDavClient {
  constructor({ url, username, password, fetchImpl = fetch }) {
    this.base = new URL(url);
    this.auth = "Basic " + Buffer.from(`${username}:${password}`, "utf8").toString("base64");
    this.fetch = fetchImpl;
    this._books = null;
  }

  resolve(href, from = this.base) {
    return new URL(href, from);
  }

  async request(method, url, { headers = {}, body, precondition } = {}) {
    const reqHeaders = { Authorization: this.auth, "User-Agent": USER_AGENT, ...headers };
    let res;
    try {
      res = await this.fetch(url, { method, headers: reqHeaders, body, redirect: "manual" });
    } catch (e) {
      traceHttp({ method, url: url.href, error: e.cause?.code ?? e.message, reqHeaders, reqBody: body });
      throw new CardDavError(`Network error talking to ${url.origin}: ${e.cause?.code ?? e.message}`, { code: "network" });
    }
    const isPropfind = method === "PROPFIND";
    if (isPropfind && [301, 302, 307, 308].includes(res.status)) {
      const loc = res.headers.get("location");
      traceHttp({ method, url: url.href, status: res.status, reqHeaders, reqBody: body, resHeaders: res.headers, location: loc, resBody: "" });
      if (loc) return { status: res.status, headers: res.headers, text: "", redirect: this.resolve(loc, url) };
    }
    const text = res.status === 204 ? "" : await res.text();
    traceHttp({ method, url: url.href, status: res.status, reqHeaders, reqBody: body, resHeaders: res.headers, resBody: text });
    if (res.status >= (isPropfind ? 400 : 300)) {
      // PROPFIND 404/405 is meaningful during discovery and is interpreted by propfind().
      if (!(isPropfind && [404, 405].includes(res.status))) throw statusError(res.status, method, url, precondition, res.headers.get("allow"));
    }
    return { status: res.status, headers: res.headers, text };
  }

  async propfind(url, props, depth = "0") {
    const body = `<?xml version="1.0" encoding="utf-8"?>\n<d:propfind xmlns:d="${NS.d}" xmlns:c="${NS.c}" xmlns:cs="${NS.cs}"><d:prop>${props}</d:prop></d:propfind>`;
    let target = url;
    for (let hop = 0; hop < 5; hop++) {
      const r = await this.request("PROPFIND", target, { headers: { Depth: depth, "Content-Type": "application/xml; charset=utf-8" }, body });
      if (r.redirect) {
        if (r.redirect.origin !== target.origin) throw new CardDavError(`Refusing cross-origin redirect from ${target.origin} to ${r.redirect.origin}.`, { code: "redirect" });
        target = r.redirect; continue;
      }
      if (r.status === 404 || r.status === 405) return { url: target, status: r.status, responses: [] };
      if (r.status >= 400) throw statusError(r.status, "PROPFIND", target);
      return { url: target, status: r.status, responses: parseMultistatus(r.text) };
    }
    throw new CardDavError("Too many redirects during discovery", { code: "redirects" });
  }

  /** Discover address books. Order: configured URL -> /.well-known/carddav -> principal -> home -> books. */
  async discover() {
    if (this._books) return this._books;
    const props = "<d:current-user-principal/><d:resourcetype/><d:displayname/>";
    let start = this.base;
    let r = await this.propfind(start, props);
    if (r.status === 404 || r.status === 405 || !r.responses.length) {
      const wk = new URL("/.well-known/carddav", this.base);
      r = await this.propfind(wk, props);
      if (r.status === 404 || r.status === 405 || !r.responses.length) {
        if (this.base.pathname !== "/") r = await this.propfind(new URL("/", this.base), props);
      }
      if (r.status >= 400 || !r.responses.length) {
        throw new CardDavError(
          `No CardDAV service found at ${this.base.href} (PROPFIND ${r.status}). Check CARDDAV_URL.`,
          { status: r.status, code: "discovery" },
        );
      }
    }
    start = r.url;
    const self = r.responses[0];
    const books = [];

    if (self.isAddressBook) {
      books.push(bookFrom(self, start));
    } else {
      let homes = [];
      if (self.addressbookHome) {
        homes = [this.resolve(self.addressbookHome, start)];
      } else if (self.principal) {
        const p = await this.propfind(this.resolve(self.principal, start), "<c:addressbook-home-set/>");
        homes = p.responses.flatMap((x) => x.addressbookHomes).map((h) => this.resolve(h, p.url));
      } else {
        // URL may itself be a home set: list children with Depth 1.
        homes = [start];
      }
      for (const home of homes) {
        const h = await this.propfind(home, "<d:resourcetype/><d:displayname/>", "1");
        for (const x of h.responses) if (x.isAddressBook) books.push(bookFrom(x, h.url));
      }
    }
    if (!books.length) {
      throw new CardDavError(`Authenticated, but no address books were found under ${this.base.href}.`, { code: "no_addressbooks" });
    }
    this._books = dedupe(books);
    return this._books;
  }

  async addressBook(ref) {
    const books = await this.discover();
    if (!ref) {
      if (books.length === 1) return books[0];
      throw new CardDavError(
        `Several address books exist; pass "addressBook" as one of: ${books.map((b) => b.href).join(", ")}`,
        { code: "addressbook_required" },
      );
    }
    const wanted = this.resolve(ref).href;
    const book = books.find((b) => b.href === wanted || b.href === wanted + "/" || this.resolve(b.href).pathname === this.resolve(ref).pathname);
    if (!book) throw new CardDavError(`Unknown address book "${ref}". Known: ${books.map((b) => b.href).join(", ")}`, { code: "unknown_addressbook" });
    return book;
  }

  /** List all contact resources in a book via REPORT addressbook-query (all vcards). */
  async queryAll(book) {
    const body = `<?xml version="1.0" encoding="utf-8"?>\n<c:addressbook-query xmlns:d="${NS.d}" xmlns:c="${NS.c}"><d:prop><d:getetag/><c:address-data/></d:prop><c:filter/></c:addressbook-query>`;
    let r = null;
    try {
      r = await this.request("REPORT", new URL(book.href), { headers: { Depth: "1", "Content-Type": "application/xml; charset=utf-8" }, body });
    } catch (e) {
      if (e?.status !== 405 && e?.status !== 501) throw e;
    }
    if (r?.status === 207) return parseMultistatus(r.text).filter((x) => x.addressData).map((x) => resourceFrom(x, book));
    // Fallback: Depth 1 PROPFIND for hrefs, then addressbook-multiget.
    const p = await this.propfind(new URL(book.href), "<d:getetag/><d:resourcetype/>", "1");
    const hrefs = p.responses.filter((x) => !x.isAddressBook && /\.vcf$/i.test(x.href)).map((x) => x.href);
    return this.multiget(book, hrefs);
  }

  async multiget(book, hrefs) {
    if (!hrefs.length) return [];
    const body = `<?xml version="1.0" encoding="utf-8"?>\n<c:addressbook-multiget xmlns:d="${NS.d}" xmlns:c="${NS.c}"><d:prop><d:getetag/><c:address-data/></d:prop>${hrefs.map((h) => `<d:href>${escapeXml(h)}</d:href>`).join("")}</c:addressbook-multiget>`;
    const r = await this.request("REPORT", new URL(book.href), { headers: { Depth: "1", "Content-Type": "application/xml; charset=utf-8" }, body });
    return parseMultistatus(r.text).filter((x) => x.addressData).map((x) => resourceFrom(x, book));
  }

  /** GET one contact by href. */
  async get(href) {
    const url = this.resolve(href);
    const r = await this.request("GET", url, { headers: { Accept: "text/vcard, text/x-vcard" } });
    if (r.status === 404) throw statusError(404, "GET", url);
    return { href: url.href, etag: r.headers.get("etag"), vcard: r.text };
  }

  /** PUT new resource with If-None-Match: * (never overwrite). */
  async create(book, filename, vcard) {
    const url = new URL(encodeURIComponent(filename), ensureSlash(book.href));
    const r = await this.request("PUT", url, {
      headers: { "Content-Type": "text/vcard; charset=utf-8", "If-None-Match": "*" },
      body: vcard,
      precondition: "create",
    });
    return { href: url.href, etag: r.headers.get("etag") };
  }

  async update(href, vcard, etag) {
    const url = this.resolve(href);
    const headers = { "Content-Type": "text/vcard; charset=utf-8" };
    if (etag) headers["If-Match"] = etag;
    const r = await this.request("PUT", url, { headers, body: vcard });
    return { href: url.href, etag: r.headers.get("etag") };
  }

  async delete(href, etag) {
    const url = this.resolve(href);
    await this.request("DELETE", url, { headers: etag ? { "If-Match": etag } : {} });
    return { href: url.href, deleted: true };
  }
}

function ensureSlash(href) {
  return href.endsWith("/") ? href : href + "/";
}

function statusError(status, method, url, precondition, allow) {
  const path = url.pathname;
  const stale = "the etag does not match the current version on the server (the contact changed since it was read). Re-read it with carddav_get_contact and retry with the fresh etag.";
  const allowNote = allow && !allow.split(/,\s*/).includes(method)
    ? ` The server's Allow header is "${allow}", which does not include ${method} (RFC 6352 requires PUT and DELETE on address book objects).`
    : allow ? ` Allow: ${allow}.` : "";
  const map = {
    401: `Authentication failed (401) for ${method} ${path}: check CARDDAV_USERNAME and CARDDAV_PASSWORD (iCloud/Fastmail/Nextcloud need an app-specific password).`,
    403: `Forbidden (403) for ${method} ${path}: the account lacks permission for this resource.${allowNote}`,
    404: `Not found (404) for ${method} ${path}: the contact or address book does not exist (it may have been deleted or moved).`,
    409: `Conflict (409) for ${method} ${path}: parent collection missing or UID conflict.`,
    412: precondition === "create"
      ? `Precondition failed (412) for ${method} ${path}: a contact already exists at this location; nothing was overwritten.`
      : `Precondition failed (412) for ${method} ${path}: ${stale}`,
    415: `Unsupported media type (415) for ${method} ${path}.`,
  };
  return new CardDavError(map[status] ?? `CardDAV server returned HTTP ${status} for ${method} ${path}.`, { status, code: `http_${status}` });
}

function bookFrom(x, base) {
  return { href: new URL(x.href, base).href, name: x.displayname || decodeURIComponent(new URL(x.href, base).pathname.split("/").filter(Boolean).pop() ?? "") };
}

function resourceFrom(x, book) {
  return { href: new URL(x.href, book.href).href, etag: x.etag ?? null, vcard: x.addressData };
}

function dedupe(books) {
  const seen = new Set();
  return books.filter((b) => (seen.has(b.href) ? false : seen.add(b.href)));
}

export function escapeXml(s) {
  return String(s).replace(/[<>&"']/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&apos;" })[c]);
}

/** Minimal namespace-agnostic multistatus parser (prefix-insensitive, handles self-closing tags). */
export function parseMultistatus(xml) {
  const responses = [];
  const respRe = /<(?:[\w.-]+:)?response\b[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?response>/gi;
  let m;
  while ((m = respRe.exec(xml))) {
    const body = m[1];
    const href = tagText(body, "href");
    // Only inspect props with a 200 propstat when propstats exist.
    // A response with propstats but no 200 yields empty props (missing), never the full body.
    const propstats = [...body.matchAll(/<(?:[\w.-]+:)?propstat\b[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?propstat>/gi)];
    const okProps = propstats.length
      ? propstats
        .filter((p) => !/HTTP\/\d(?:\.\d)?\s+(?!2\d\d)/.test(tagText(p[1], "status") ?? "HTTP/1.1 200 OK"))
        .map((p) => p[1])
        .join("\n")
      : body;
    const resourcetype = tagInner(okProps, "resourcetype") ?? "";
    const principalBlock = tagInner(okProps, "current-user-principal");
    const homeBlock = tagInner(okProps, "addressbook-home-set");
    responses.push({
      href: href?.trim() ?? "",
      etag: tagText(okProps, "getetag")?.trim() || null,
      displayname: tagText(okProps, "displayname") || null,
      isAddressBook: /<(?:[\w.-]+:)?addressbook\b/i.test(resourcetype),
      principal: principalBlock ? tagText(principalBlock, "href")?.trim() || null : null,
      addressbookHome: homeBlock ? tagText(homeBlock, "href")?.trim() || null : null,
      addressbookHomes: homeBlock ? [...homeBlock.matchAll(/<(?:[\w.-]+:)?href\b[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?href>/gi)].map((h) => decodeText(h[1]).trim()) : [],
      addressData: tagText(okProps, "address-data"),
    });
  }
  return responses;
}

function tagInner(xml, name) {
  const m = new RegExp(`<(?:[\\w.-]+:)?${name}\\b[^>]*?(?:/>|>([\\s\\S]*?)</(?:[\\w.-]+:)?${name}>)`, "i").exec(xml);
  return m ? (m[1] ?? "") : null;
}
function tagText(xml, name) {
  const inner = tagInner(xml, name);
  return inner === null ? null : decodeText(inner);
}
function decodeText(inner) {
  let text = "";
  let offset = 0;
  for (const section of inner.matchAll(/<!\[CDATA\[([\s\S]*?)\]\]>/g)) {
    text += decodeEntities(inner.slice(offset, section.index)) + section[1];
    offset = section.index + section[0].length;
  }
  return text + decodeEntities(inner.slice(offset));
}

const XML_ENTITIES = { lt: "<", gt: ">", quot: '"', apos: "'", amp: "&" };

function decodeEntities(text) {
  return text.replace(/&(?:(lt|gt|quot|apos|amp)|#(\d+)|#[xX]([0-9a-fA-F]+));/g, (_, name, decimal, hex) => {
    if (name) return XML_ENTITIES[name];
    return String.fromCodePoint(decimal === undefined ? parseInt(hex, 16) : Number(decimal));
  });
}
