import assert from "node:assert/strict";
import test from "node:test";
import { callTool } from "../server/tools.mjs";

for (const [tool, required] of [
  ["carddav_create_contact", { fullName: "Example" }],
  ["carddav_update_contact", { href: "/example.vcf" }],
]) {
  for (const field of ["emails", "phones", "impps"]) {
    test(`${tool} validates and normalizes ${field} entries before dispatch`, async () => {
      const handlers = { [tool]: (args) => args[field] };
      for (const invalid of [{ value: "x", tyep: "work" }, { value: "x", type: 123 }, { type: "work" }]) {
        await assert.rejects(callTool(handlers, tool, { ...required, [field]: [invalid] }), { code: "invalid_arguments" });
      }
      const valid = ["a", { value: "b" }, { value: "c", type: "work" }];
      assert.deepEqual(await callTool(handlers, tool, { ...required, [field]: valid }), [{ value: "a" }, ...valid.slice(1)]);
    });
  }
}
