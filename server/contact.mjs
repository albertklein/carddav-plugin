// Contact domain model: mapping between vCard text and
// Contact = { uid, fullName, emails: [{value,type?}], phones: [{value,type?}], org,
//   bday, addresses: [{type?,street?,city?,region?,postalCode?,country?,poBox?,extended?}],
//   note, title, url, nicknames: string[], categories: string[],
//   impps: [{value,type?}], etag, href }
import { randomUUID } from "node:crypto";
import { parseVCard, serializeVCard, unescapeText, escapeText, getProp, getTypes, setProp } from "./vcard.mjs";

const APPLE_OMIT_YEAR = "X-APPLE-OMIT-YEAR";
const APPLE_PLACEHOLDER_YEAR = "1604";
const FULL_BIRTHDAY = /^(\d{4})-(\d{2})-(\d{2})$/;
const BASIC_BIRTHDAY = /^(\d{4})(\d{2})(\d{2})$/;
const YEARLESS_BIRTHDAY = /^--(\d{2})-?(\d{2})$/;

export function toContact({ href, etag, vcard, includeVcard = false }) {
  const card = parseVCard(vcard);
  const fn = getProp(card, "FN");
  const n = getProp(card, "N");
  let fullName = fn ? unescapeText(fn.value).trim() : "";
  if (!fullName && n) {
    const [family, given, middle] = splitComponents(n.value).map((p) => unescapeText(p).trim());
    fullName = [given, middle, family].filter(Boolean).join(" ");
  }
  const org = getProp(card, "ORG");
  const single = (name, { text = true } = {}) => {
    const line = getProp(card, name);
    if (!line) return null;
    const v = text ? unescapeText(line.value).trim() : line.value.trim();
    return v || null;
  };
  const contact = {
    uid: getProp(card, "UID")?.value.trim() ?? null,
    fullName,
    emails: card.lines.filter((l) => l.name === "EMAIL").map(typedValue),
    phones: card.lines.filter((l) => l.name === "TEL").map((l) => {
      const t = typedValue(l);
      if (t.value.toLowerCase().startsWith("tel:")) t.value = t.value.slice(4);
      return t;
    }),
    org: org ? splitComponents(org.value).map((p) => unescapeText(p).trim()).filter(Boolean).join(", ") || null : null,
    bday: birthdayValue(getProp(card, "BDAY")),
    addresses: card.lines.filter((l) => l.name === "ADR").map(adrValue),
    note: single("NOTE"),
    title: single("TITLE"),
    url: single("URL", { text: false }),
    nicknames: listValues(card, "NICKNAME"),
    categories: listValues(card, "CATEGORIES"),
    impps: card.lines.filter((l) => l.name === "IMPP").map(typedValue),
    etag: etag ?? null,
    href,
  };
  if (includeVcard) contact.vcard = vcard;
  return contact;
}

export function isBirthday(value) {
  const yearless = YEARLESS_BIRTHDAY.exec(value);
  const full = yearless ? `${APPLE_PLACEHOLDER_YEAR}-${yearless[1]}-${yearless[2]}` : value;
  if (!FULL_BIRTHDAY.test(full)) return false;
  const date = new Date(`${full}T00:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === full;
}

function birthdayValue(line) {
  const value = line?.value.trim();
  if (!value) return null;
  const valueType = line.params.find(([name]) => name === "VALUE")?.[1][0];
  if (valueType?.toLowerCase() === "text") return value;
  const yearless = YEARLESS_BIRTHDAY.exec(value);
  if (yearless) return `--${yearless[1]}${yearless[2]}`;
  const full = FULL_BIRTHDAY.exec(value) ?? BASIC_BIRTHDAY.exec(value);
  if (!full) return value;
  const [, year, month, day] = full;
  const omitYear = line.params.find(([name]) => name === APPLE_OMIT_YEAR)?.[1][0];
  return omitYear === year ? `--${month}${day}` : `${year}-${month}-${day}`;
}

/** Split a structured value (N, ORG) on unescaped ';'. */
function splitComponents(v) {
  return v.split(/(?<!\\);/);
}

/** Split a comma-separated list value (NICKNAME, CATEGORIES) on unescaped ','. */
function splitList(v) {
  return v.split(/(?<!\\),/);
}

// NICKNAME / CATEGORIES: comma-separated TEXT values; empty arrays when absent.
function listValues(card, name) {
  return card.lines.filter((l) => l.name === name)
    .flatMap((l) => splitList(l.value).map((p) => unescapeText(p).trim()))
    .filter(Boolean);
}

function typedValue(line) {
  const value = unescapeText(line.value).trim();
  const type = getTypes(line)[0];
  return type ? { value, type } : { value };
}

// ADR value: POBox;Extended;Street;City;Region;Postal;Country. Empty components are
// omitted from the object; poBox/extended are kept so a read-modify-write round-trips them.
function adrValue(line) {
  const comps = splitComponents(line.value).map((p) => unescapeText(p).trim());
  while (comps.length < 7) comps.push("");
  const [poBox, extended, street, city, region, postalCode, country] = comps;
  const addr = {};
  const type = getTypes(line)[0];
  if (type) addr.type = type;
  if (poBox) addr.poBox = poBox;
  if (extended) addr.extended = extended;
  if (street) addr.street = street;
  if (city) addr.city = city;
  if (region) addr.region = region;
  if (postalCode) addr.postalCode = postalCode;
  if (country) addr.country = country;
  return addr;
}

function serializeAdr(e) {
  return [e.poBox, e.extended, e.street, e.city, e.region, e.postalCode, e.country]
    .map((c) => escapeText(String(c ?? "")))
    .join(";");
}

const hasAdrContent = (e) => ["poBox", "extended", "street", "city", "region", "postalCode", "country"]
  .some((k) => String(e[k] ?? "").trim() !== "");

/** Build a new vCard 3.0 for create. input: { fullName, emails?, phones?, org?, bday?, addresses?, note?, title?, url?, nicknames?, categories?, impps? } */
export function buildVCard(input, uid = randomUUID()) {
  const card = { version: "3.0", lines: [] };
  setProp(card, "VERSION", "3.0");
  setProp(card, "UID", uid);
  applyFields(card, { ...input, fullName: input.fullName }, true);
  setProp(card, "REV", new Date().toISOString().replace(/\.\d{3}Z$/, "Z"));
  return { uid, text: serializeVCard(card) };
}

/**
 * Patch an existing vCard. Only provided fields change; every other property
 * (photos, X-* ...) is kept byte-for-byte as parsed.
 * A provided array replaces all EMAIL/TEL lines; [] removes them. org: null/"" removes ORG.
 * Same convention for the new fields: bday/note/title/url null/"" removes the
 * property; addresses/impps: [] removes all ADR/IMPP lines;
 * nicknames/categories: [] removes the NICKNAME/CATEGORIES property.
 */
export function patchVCard(existingText, input) {
  const card = parseVCard(existingText);
  applyFields(card, input, false);
  const rev = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
  if (getProp(card, "REV")) setProp(card, "REV", rev);
  return serializeVCard(card);
}

function applyFields(card, input, isNew) {
  if (input.fullName !== undefined) {
    setProp(card, "FN", escapeText(input.fullName));
    // Derive Family (last token) and Given (rest) from FN.
    const tokens = input.fullName.trim().split(/\s+/).filter(Boolean);
    const family = tokens.length > 1 ? tokens.pop() : "";
    const given = tokens.join(" ");
    const n = getProp(card, "N");
    if (isNew || !n || !n.value.trim()) {
      setProp(card, "N", [family, given, "", "", ""].map(escapeText).join(";"));
    } else {
      // On update, replace only family and given; keep additional names,
      // honorific prefixes and suffixes untouched (already escaped, kept raw).
      const parts = splitComponents(n.value);
      while (parts.length < 5) parts.push("");
      parts[0] = escapeText(family);
      parts[1] = escapeText(given);
      setProp(card, "N", parts.join(";"));
    }
  }
  if (input.emails !== undefined) replaceMulti(card, "EMAIL", input.emails);
  if (input.phones !== undefined) replaceMulti(card, "TEL", input.phones, (v) => (card.version.startsWith("4") ? `tel:${v}` : v));
  if (input.org !== undefined) {
    if (input.org === null || input.org === "") card.lines = card.lines.filter((l) => l.name !== "ORG");
    else setProp(card, "ORG", escapeText(input.org));
  }
  if (input.bday !== undefined) setBirthday(card, input.bday);
  if (input.note !== undefined) setSingle(card, "NOTE", input.note);
  if (input.title !== undefined) setSingle(card, "TITLE", input.title);
  if (input.url !== undefined) {
    if (input.url === null || input.url === "") card.lines = card.lines.filter((l) => l.name !== "URL");
    else {
      // A contact exposes a single url; replace any existing URL lines with one.
      const value = String(input.url).trim();
      const first = card.lines.findIndex((l) => l.name === "URL");
      card.lines = card.lines.filter((l) => l.name !== "URL");
      card.lines.splice(first === -1 ? card.lines.length : first, 0, { group: null, name: "URL", params: [], value });
    }
  }
  if (input.addresses !== undefined) replaceAdr(card, input.addresses);
  if (input.nicknames !== undefined) setList(card, "NICKNAME", input.nicknames);
  if (input.categories !== undefined) setList(card, "CATEGORIES", input.categories);
  if (input.impps !== undefined) replaceMulti(card, "IMPP", input.impps);
}

// Set a comma-separated list property (NICKNAME, CATEGORIES); [] removes it.
function setList(card, name, values) {
  card.lines = card.lines.filter((l) => l.name !== name);
  const items = (values ?? []).map((v) => escapeText(String(v)).trim()).filter(Boolean);
  if (items.length) card.lines.push({ group: null, name, params: [], value: items.join(",") });
}

function setBirthday(card, input) {
  if (input === null || input === "") {
    card.lines = card.lines.filter((l) => l.name !== "BDAY");
    return;
  }
  const isV4 = card.version === "4.0";
  const dateType = isV4 ? "date-and-or-time" : "date";
  const previous = getProp(card, "BDAY");
  const params = (previous?.params ?? []).filter(([name, values]) => {
    if (name === "VALUE") return values.length === 1 && values[0].toLowerCase() === dateType;
    if (name === "CALSCALE") return isV4 && values.length === 1 && values[0].toLowerCase() === "gregorian";
    return ![APPLE_OMIT_YEAR, "LANGUAGE", "ENCODING", "CHARSET"].includes(name);
  });
  const yearless = YEARLESS_BIRTHDAY.exec(input);
  let value = input;
  if (yearless) {
    const [, month, day] = yearless;
    if (isV4) {
      value = `--${month}${day}`;
    } else {
      value = `${APPLE_PLACEHOLDER_YEAR}-${month}-${day}`;
      params.push([APPLE_OMIT_YEAR, [APPLE_PLACEHOLDER_YEAR]]);
    }
  } else if (isV4) {
    value = input.replace(/-/g, "");
  }
  setProp(card, "BDAY", value, params);
}

// Set a single-occurrence TEXT property; null/"" removes it.
function setSingle(card, name, input) {
  if (input === null || input === "") {
    card.lines = card.lines.filter((l) => l.name !== name);
  } else {
    setProp(card, name, escapeText(input));
  }
}

function replaceAdr(card, entries) {
  const old = card.lines.filter((l) => l.name === "ADR");
  const first = card.lines.findIndex((l) => l.name === "ADR");
  const fresh = entries.filter(hasAdrContent).map((e, i) => {
    // Reuse the params/group of the matching existing line (same value, else same
    // TYPE, else same position) so PREF, X-ABLABEL groups, ... survive a round-trip.
    const prev = old.find((l) => l.value === serializeAdr(e))
      ?? old.find((l) => (getTypes(l)[0] ?? "") === String(e.type ?? "").toLowerCase())
      ?? old[i];
    let params = prev ? prev.params : [];
    if (e.type) params = [...params.filter(([k]) => k !== "TYPE"), ["TYPE", [String(e.type).toUpperCase()]]];
    return { group: prev?.group ?? null, name: "ADR", params, value: serializeAdr(e) };
  });
  card.lines = card.lines.filter((l) => l.name !== "ADR");
  card.lines.splice(first === -1 ? card.lines.length : first, 0, ...fresh);
}

function replaceMulti(card, name, entries, mapValue = (v) => v) {
  const old = card.lines.filter((l) => l.name === name);
  const first = card.lines.findIndex((l) => l.name === name);
  const fresh = entries.map((e) => {
    // Reuse the params of the existing line with the same value (keeps PREF, X-ABLABEL groups, ...).
    const prev = old.find((l) => unescapeText(l.value).replace(/^tel:/i, "").trim() === e.value.trim());
    let params = prev ? prev.params : [];
    if (e.type) params = [...params.filter(([k]) => k !== "TYPE"), ["TYPE", [e.type.toUpperCase()]]];
    return { group: prev?.group ?? null, name, params, value: prev ? prev.value : escapeText(mapValue(e.value)) };
  });
  card.lines = card.lines.filter((l) => l.name !== name);
  card.lines.splice(first === -1 ? card.lines.length : first, 0, ...fresh);
}

const digits = (s) => String(s).replace(/\D+/g, "");

/** Client-side search matcher: case-insensitive substring on name/org/email/note/title/url/bday/address/nickname/category text, digits-only substring on phone. */
export function matches(contact, query) {
  if (!query || !query.trim()) return true;
  const q = query.trim().toLowerCase();
  const qd = digits(q);
  const hay = [contact.fullName, contact.org ?? "", contact.note ?? "", contact.title ?? "", contact.url ?? "", contact.bday ?? "",
    ...(contact.nicknames ?? []), ...(contact.categories ?? []),
    ...(contact.addresses ?? []).map((a) => [a.street, a.city, a.region, a.postalCode, a.country, a.poBox, a.extended].filter(Boolean).join(" "))];
  if (hay.some((s) => s.toLowerCase().includes(q))) return true;
  if (contact.emails.some((e) => e.value.toLowerCase().includes(q))) return true;
  if (qd.length >= 3 && !/[a-z@]/i.test(q) && contact.phones.some((p) => digits(p.value).includes(qd))) return true;
  return false;
}
