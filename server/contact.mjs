// Contact domain model: mapping between vCard text and
// Contact = { uid, fullName, emails: [{value,type?}], phones: [{value,type?}], org, etag, href }
import { randomUUID } from "node:crypto";
import { parseVCard, serializeVCard, unescapeText, escapeText, getProp, getTypes, setProp } from "./vcard.mjs";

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
    etag: etag ?? null,
    href,
  };
  if (includeVcard) contact.vcard = vcard;
  return contact;
}

/** Split a structured value (N, ORG) on unescaped ';'. */
function splitComponents(v) {
  return v.split(/(?<!\\);/);
}

function typedValue(line) {
  const value = unescapeText(line.value).trim();
  const type = getTypes(line)[0];
  return type ? { value, type } : { value };
}

/** Build a new vCard 3.0 for create. input: { fullName, emails?, phones?, org? } */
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
 * (addresses, notes, photos, X-* ...) is kept byte-for-byte as parsed.
 * A provided array replaces all EMAIL/TEL lines; [] removes them. org: null/"" removes ORG.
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
    const n = getProp(card, "N");
    if (isNew || !n) {
      // Derive N = Family;Given;Middle;Prefix;Suffix from FN (last token = family).
      const tokens = input.fullName.trim().split(/\s+/).filter(Boolean);
      const family = tokens.length > 1 ? tokens.pop() : "";
      setProp(card, "N", [family, tokens.join(" "), "", "", ""].map(escapeText).join(";"));
    }
  }
  if (input.emails !== undefined) replaceMulti(card, "EMAIL", input.emails);
  if (input.phones !== undefined) replaceMulti(card, "TEL", input.phones, (v) => (card.version.startsWith("4") ? `tel:${v}` : v));
  if (input.org !== undefined) {
    if (input.org === null || input.org === "") card.lines = card.lines.filter((l) => l.name !== "ORG");
    else setProp(card, "ORG", escapeText(input.org));
  }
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

/** Client-side search matcher: case-insensitive substring on name/org/email, digits-only substring on phone. */
export function matches(contact, query) {
  if (!query || !query.trim()) return true;
  const q = query.trim().toLowerCase();
  const qd = digits(q);
  if ([contact.fullName, contact.org ?? ""].some((s) => s.toLowerCase().includes(q))) return true;
  if (contact.emails.some((e) => e.value.toLowerCase().includes(q))) return true;
  if (qd.length >= 3 && !/[a-z@]/i.test(q) && contact.phones.some((p) => digits(p.value).includes(qd))) return true;
  return false;
}
