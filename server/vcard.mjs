// Minimal vCard 3.0/4.0 parse/serialize. Pure functions, no I/O.
// A card is { version, lines: Line[] }; Line = { group, name, params: [[k, v[]]], value }

const CRLF = "\r\n";

export function parseVCard(text) {
  const unfolded = String(text).replace(/\r\n/g, "\n").replace(/\n[ \t]/g, "");
  const lines = [];
  let version = "3.0";
  for (const raw of unfolded.split("\n")) {
    if (!raw.trim()) continue;
    const line = parseLine(raw);
    if (line.name === "BEGIN" || line.name === "END") continue;
    if (line.name === "VERSION") version = line.value.trim();
    lines.push(line);
  }
  return { version, lines };
}

function parseLine(raw) {
  // Split head/value at the first ':' outside double quotes.
  let inQuotes = false, colon = -1;
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    if (c === '"') inQuotes = !inQuotes;
    else if (c === ":" && !inQuotes) { colon = i; break; }
  }
  const head = colon === -1 ? raw : raw.slice(0, colon);
  const value = colon === -1 ? "" : raw.slice(colon + 1);
  const parts = splitUnquoted(head, ";");
  let name = parts.shift();
  let group = null;
  const dot = name.indexOf(".");
  if (dot !== -1) { group = name.slice(0, dot); name = name.slice(dot + 1); }
  const params = parts.map((p) => {
    const eq = p.indexOf("=");
    if (eq === -1) return ["TYPE", [stripQuotes(p)]]; // vCard 2.1 bare type, e.g. TEL;HOME:
    return [p.slice(0, eq).toUpperCase(), splitUnquoted(p.slice(eq + 1), ",").map(stripQuotes)];
  });
  return { group, name: name.toUpperCase(), params, value };
}

function splitUnquoted(s, sep) {
  const out = []; let cur = "", inQuotes = false;
  for (const c of s) {
    if (c === '"') inQuotes = !inQuotes;
    if (c === sep && !inQuotes) { out.push(cur); cur = ""; } else cur += c;
  }
  out.push(cur);
  return out;
}

const stripQuotes = (s) => s.replace(/^"(.*)"$/, "$1");

export function serializeVCard(card) {
  const body = card.lines.filter((l) => l.name !== "BEGIN" && l.name !== "END");
  const out = ["BEGIN:VCARD", ...body.map(serializeLine), "END:VCARD"];
  return out.join(CRLF) + CRLF;
}

function serializeLine(l) {
  const name = l.group ? `${l.group}.${l.name}` : l.name;
  const params = l.params.map(([k, vs]) => `;${k}=${vs.map((v) => (/[,;:]/.test(v) ? `"${v}"` : v)).join(",")}`).join("");
  return foldLine(`${name}${params}:${l.value}`);
}

function foldLine(line) {
  // Fold at 75 octets, continuation lines start with a single space.
  const bytes = Buffer.from(line, "utf8");
  if (bytes.length <= 75) return line;
  const chunks = []; let start = 0, limit = 75;
  while (start < bytes.length) {
    let end = Math.min(start + limit, bytes.length);
    while (end < bytes.length && (bytes[end] & 0xc0) === 0x80) end--; // don't split UTF-8
    chunks.push(bytes.subarray(start, end).toString("utf8"));
    start = end; limit = 74;
  }
  return chunks.join(CRLF + " ");
}

// --- value helpers ---
export function unescapeText(v) {
  return v.replace(/\\([\\,;nN])/g, (_, c) => (c === "n" || c === "N" ? "\n" : c));
}
export function escapeText(v) {
  return String(v).replace(/\\/g, "\\\\").replace(/\n/g, "\\n").replace(/,/g, "\\,").replace(/;/g, "\\;");
}

export function getProp(card, name) {
  return card.lines.find((l) => l.name === name);
}

export function getTypes(line) {
  return line.params.filter(([k]) => k === "TYPE").flatMap(([, vs]) => vs.map((v) => v.toLowerCase()))
    .filter((t) => !["internet", "pref", "voice"].includes(t));
}

export function setProp(card, name, value, params = []) {
  const idx = card.lines.findIndex((l) => l.name === name);
  const line = { group: null, name, params, value };
  if (idx === -1) card.lines.push(line);
  else card.lines[idx] = { ...card.lines[idx], value, params: params.length ? params : card.lines[idx].params };
}
