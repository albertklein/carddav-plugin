#!/usr/bin/env node
// Issue #16: parseMultistatus must ignore non-200 propstats and must not fall
// back to the full <response> body when propstats exist but none are 200.
// Fake XML only — no network, no credentials, no live server.
import assert from "node:assert/strict";
import { parseMultistatus } from "../server/dav.mjs";

let n = 0;
let failed = 0;
const t = (name, fn) => {
  try {
    fn();
    n++;
    console.log(`PASS  ${name}`);
  } catch (e) {
    failed++;
    console.log(`FAIL  ${name}  -- ${e.message}`);
  }
};

const envelope = (inner) =>
  `<?xml version="1.0" encoding="utf-8"?><d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:carddav">${inner}</d:multistatus>`;

t("all-non-200 propstats yield missing props, not fallback body", () => {
  const xml = envelope(
    `<d:response><d:href>/book/a.vcf</d:href>` +
      `<d:propstat><d:prop><d:getetag>"e1"</d:getetag></d:prop><d:status>HTTP/1.1 404 Not Found</d:status></d:propstat>` +
      `<d:propstat><d:prop><c:address-data>BEGIN:VCARD</c:address-data></d:prop><d:status>HTTP/1.1 404 Not Found</d:status></d:propstat>` +
      `</d:response>`,
  );
  const [r] = parseMultistatus(xml);
  assert.equal(r.etag, null);
  assert.equal(r.addressData, null);
});

t("mixed 200 + non-200 exposes only the 200 props", () => {
  const xml = envelope(
    `<d:response><d:href>/book/b.vcf</d:href>` +
      `<d:propstat><d:prop><d:getetag>"e2"</d:getetag></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat>` +
      `<d:propstat><d:prop><c:address-data>BEGIN:VCARD</c:address-data></d:prop><d:status>HTTP/1.1 404 Not Found</d:status></d:propstat>` +
      `</d:response>`,
  );
  const [r] = parseMultistatus(xml);
  assert.equal(r.etag, '"e2"');
  assert.equal(r.addressData, null);
});

t("response without propstats still parses the body directly", () => {
  const xml = envelope(
    `<d:response><d:href>/book/c.vcf</d:href><d:prop><d:getetag>"e3"</d:getetag></d:prop></d:response>`,
  );
  const [r] = parseMultistatus(xml);
  assert.equal(r.etag, '"e3"');
});

console.log(`\n${n}/${n + failed} passed (parse-multistatus-no-200)`);
if (failed) process.exitCode = 1;
