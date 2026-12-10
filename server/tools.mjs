// MCP tool definitions and handlers. Argument validation happens here (the tool-call boundary).
import { randomUUID } from "node:crypto";
import { CardDavError } from "./dav.mjs";
import { toContact, buildVCard, patchVCard, matches, isBirthday } from "./contact.mjs";

const str = (description) => ({ type: "string", description });
const typedList = (what) => ({
  type: "array",
  description: `Full replacement list of ${what}. Each item is a string or { value, type? } (type e.g. "home", "work", "cell"). [] removes all.`,
  items: {
    oneOf: [
      { type: "string" },
      { type: "object", properties: { value: { type: "string" }, type: { type: "string" } }, required: ["value"], additionalProperties: false },
    ],
  },
});
const bookArg = str("Address book href from carddav_list_address_books. Optional when the server has exactly one address book.");
const nullableStr = (description) => ({ type: ["string", "null"], description });
const addressList = (verb) => ({
  type: "array",
  description: `${verb} list of postal addresses. Each item is { type?, street?, city?, region?, postalCode?, country?, poBox?, extended? } (type e.g. "home", "work"). [] removes all addresses.`,
  items: {
    type: "object",
    properties: {
      type: { type: "string", description: "Address type, e.g. home, work." },
      street: { type: "string" }, city: { type: "string" }, region: { type: "string" },
      postalCode: { type: "string" }, country: { type: "string" },
      poBox: { type: "string", description: "PO box component (preserved on round-trips)." },
      extended: { type: "string", description: "Extended address component (preserved on round-trips)." },
    },
    additionalProperties: false,
  },
});
const birthdayFormats = "Birthday in YYYY-MM-DD, --MM-DD, or --MMDD format.";
const noteArg = str("Note (NOTE).");
const titleArg = str("Job title (TITLE).");
const urlArg = str("Homepage or profile URL (URL).");
const nicknamesArg = {
  type: "array",
  description: "Nicknames (NICKNAME, comma-separated in the vCard). [] removes the property.",
  items: { type: "string" },
};
const categoriesArg = {
  type: "array",
  description: "Tags/groups (CATEGORIES, comma-separated in the vCard). [] removes the property.",
  items: { type: "string" },
};
const imppsArg = {
  type: "array",
  description: "Instant-messaging handles (IMPP, e.g. xmpp:, sip:, skype:). Each item is a string or { value, type? } (type e.g. \"home\", \"work\"). [] removes all.",
  items: {
    oneOf: [
      { type: "string" },
      { type: "object", properties: { value: { type: "string" }, type: { type: "string" } }, required: ["value"], additionalProperties: false },
    ],
  },
};
const contactShape =
  "Contact = { uid, fullName, emails: [{value, type?}], phones: [{value, type?}], org, bday, addresses: [{type?, street?, city?, region?, postalCode?, country?, poBox?, extended?}], note, title, url, nicknames: string[], categories: string[], impps: [{value, type?}], etag, href }";

export const TOOLS = [
  {
    name: "carddav_list_address_books",
    description: "List the address books on the configured CardDAV server (discovers principal and home set).",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true },
  },
  {
    name: "carddav_list_contacts",
    description: `List contacts in an address book, optionally filtered by a query that matches name, org, email, phone, address, note, title, url, birthday, nickname or category. Returns ${contactShape}.`,
    inputSchema: {
      type: "object",
      properties: { addressBook: bookArg, query: str("Optional search text (name, email, phone, org, address, note, title, url, birthday, nickname or category)."), limit: { type: "integer", minimum: 1, description: "Max contacts to return (default 100)." } },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "carddav_get_contact",
    description: `Get one contact by its href. Returns ${contactShape} plus the raw vcard text. Use the returned etag for updates/deletes.`,
    inputSchema: { type: "object", properties: { href: str("Contact href from a list/search result.") }, required: ["href"], additionalProperties: false },
    annotations: { readOnlyHint: true },
  },
  {
    name: "carddav_create_contact",
    description: `Create a new contact (never overwrites an existing one). Returns the created ${contactShape}.`,
    inputSchema: {
      type: "object",
      properties: {
        addressBook: bookArg, fullName: str("Display name (FN)."), emails: typedList("email addresses"), phones: typedList("phone numbers"), org: str("Organization"),
        bday: str(birthdayFormats), addresses: addressList("Full replacement"), note: noteArg, title: titleArg, url: urlArg,
        nicknames: nicknamesArg, categories: categoriesArg, impps: imppsArg,
      },
      required: ["fullName"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  },
  {
    name: "carddav_update_contact",
    description: `Update fields of an existing contact. Only the fields you pass change; all other vCard properties (addresses, notes, photos...) are preserved. Updating fullName also updates the N family and given components while leaving additional names, honorific prefixes and suffixes untouched. Uses optimistic locking when an etag is available (a stale etag fails with 412); omitting etag re-reads the contact and sends If-Match with the fresh etag when the server provided one. Returns the updated ${contactShape}.`,
    inputSchema: {
      type: "object",
      properties: {
        href: str("Contact href."),
        etag: str("Current etag of the contact (from get/list). If omitted, the fresh etag is re-read and sent as If-Match when the server provided one; if no etag is available the update goes without If-Match."),
        fullName: str("New display name."),
        emails: typedList("email addresses"),
        phones: typedList("phone numbers"),
        org: { type: ["string", "null"], description: "New organization; null or \"\" removes it." },
        bday: nullableStr(`${birthdayFormats} null or "" removes it.`),
        addresses: addressList("Full replacement"),
        note: nullableStr("New note; null or \"\" removes it."),
        title: nullableStr("New job title; null or \"\" removes it."),
        url: nullableStr("New URL; null or \"\" removes it."),
        nicknames: nicknamesArg, categories: categoriesArg, impps: imppsArg,
      },
      required: ["href"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
  },
  {
    name: "carddav_delete_contact",
    description: "Permanently delete a contact. Pass the current etag to avoid deleting a contact that changed since you read it.",
    inputSchema: {
      type: "object",
      properties: { href: str("Contact href."), etag: str("Current etag (recommended).") },
      required: ["href"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
  },
];

function invalid(msg) {
  return new CardDavError(`Invalid arguments: ${msg}`, { code: "invalid_arguments" });
}

function checkArgs(tool, args) {
  const schema = tool.inputSchema;
  if (args === undefined || args === null) args = {};
  if (typeof args !== "object" || Array.isArray(args)) throw invalid("arguments must be an object");
  for (const k of Object.keys(args)) if (!(k in schema.properties)) throw invalid(`unknown argument "${k}"`);
  for (const k of schema.required ?? []) if (args[k] === undefined) throw invalid(`"${k}" is required`);
  for (const [k, v] of Object.entries(args)) {
    if (v === undefined) continue;
    const p = schema.properties[k];
    const types = [].concat(p.type);
    if (k === "addresses") {
      if (!Array.isArray(v)) throw invalid('"addresses" must be an array');
      const fields = ["type", "street", "city", "region", "postalCode", "country", "poBox", "extended"];
      args[k] = v.map((e, i) => {
        if (!e || typeof e !== "object" || Array.isArray(e)) throw invalid(`"addresses[${i}]" must be an object`);
        for (const key of Object.keys(e)) if (!fields.includes(key)) throw invalid(`unknown address field "${key}"`);
        const out = {};
        for (const key of fields) {
          if (e[key] === undefined) continue;
          if (typeof e[key] !== "string") throw invalid(`"addresses[${i}].${key}" must be a string`);
          out[key] = e[key];
        }
        return out;
      });
      continue;
    }
    if (k === "nicknames" || k === "categories") {
      if (!Array.isArray(v)) throw invalid(`"${k}" must be an array`);
      for (const [i, e] of v.entries()) if (typeof e !== "string") throw invalid(`"${k}[${i}]" must be a string`);
      continue;
    }
    if (types.includes("array")) {
      if (!Array.isArray(v)) throw invalid(`"${k}" must be an array`);
      args[k] = v.map((e, i) => {
        if (typeof e === "string") return { value: e };
        if (!e || typeof e !== "object" || Array.isArray(e) || typeof e.value !== "string") {
          throw invalid(`"${k}[${i}]" must be a string or { value, type? }`);
        }
        for (const key of Object.keys(e)) {
          if (key !== "value" && key !== "type") throw invalid(`unknown field "${key}" in "${k}[${i}]"`);
        }
        if (e.type !== undefined && typeof e.type !== "string") throw invalid(`"${k}[${i}].type" must be a string`);
        return e;
      });
    } else if (types.includes("integer")) {
      if (!Number.isInteger(v) || v < 1) throw invalid(`"${k}" must be a positive integer`);
    } else if (!(typeof v === "string" && types.includes("string")) && !(v === null && types.includes("null"))) {
      throw invalid(`"${k}" must be a ${types.join(" or ")}`);
    } else if (k === "bday" && typeof v === "string" && v !== "" && !isBirthday(v)) {
      throw invalid('"bday" must be a valid calendar date in YYYY-MM-DD, --MM-DD, or --MMDD format');
    }
  }
  return args;
}

export function createHandlers(client) {
  return {
    async carddav_list_address_books() {
      client._books = null; // always fresh
      return { addressBooks: await client.discover() };
    },

    async carddav_list_contacts({ addressBook, query, limit = 100 }) {
      const books = addressBook ? [await client.addressBook(addressBook)] : await client.discover();
      const contacts = [];
      for (const b of books) {
        for (const r of await client.queryAll(b)) {
          const c = toContact(r);
          if (matches(c, query)) contacts.push(c);
        }
      }
      return { count: contacts.length, truncated: contacts.length > limit, contacts: contacts.slice(0, limit) };
    },

    async carddav_get_contact({ href }) {
      return toContact({ ...(await client.get(href)), includeVcard: true });
    },

    async carddav_create_contact({ addressBook, ...input }) {
      const book = await client.addressBook(addressBook);
      const uid = randomUUID();
      const { text } = buildVCard(input, uid);
      const created = await client.create(book, `${uid}.vcf`, text);
      const fresh = await client.get(created.href);
      return toContact({ ...fresh, etag: fresh.etag ?? created.etag });
    },

    async carddav_update_contact({ href, etag, ...input }) {
      if (!["fullName", "emails", "phones", "org", "bday", "addresses", "note", "title", "url", "nicknames", "categories", "impps"].some((k) => input[k] !== undefined)) {
        throw invalid("nothing to update; pass at least one of fullName, emails, phones, org, bday, addresses, note, title, url, nicknames, categories, impps");
      }
      const current = await client.get(href);
      const text = patchVCard(current.vcard, input);
      const guard = etag ?? current.etag ?? undefined; // If-Match on the server closes the read-modify-write race
      const res = await client.update(href, text, guard);
      const fresh = await client.get(res.href);
      return toContact(fresh);
    },

    async carddav_delete_contact({ href, etag }) {
      return client.delete(href, etag);
    },
  };
}


export async function callTool(handlers, name, args) {
  const tool = TOOLS.find((t) => t.name === name);
  if (!tool) throw new CardDavError(`Unknown tool "${name}"`, { code: "unknown_tool" });
  return handlers[name](checkArgs(tool, structuredClone(args)));
}
