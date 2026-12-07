// Single source of truth for the plugin version: package.json (repo root).
// Reads package.json relative to this module so the server works from any cwd.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

function loadVersion() {
  try {
    const pkg = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "package.json"), "utf8"));
    if (typeof pkg.version === "string" && pkg.version) return pkg.version;
  } catch { /* unreadable package.json: fall through to "unknown" */ }
  return "unknown";
}

export const VERSION = loadVersion();
export const USER_AGENT = `carddav-plugin/${VERSION}`;
