# CardDAV Contacts (`carddav-contacts`)

Agent Plugin (MCP server + skill) for contacts on any CardDAV server: Nextcloud, iCloud, Fastmail, Radicale, Baikal, SOGo, and others. Basic auth (username + password or app password).

## Tools

| Tool | What it does |
| --- | --- |
| `carddav_list_address_books` | Discover and list address books |
| `carddav_list_contacts` | List contacts, optionally filtered by `query` (name, org, email, phone) |
| `carddav_get_contact` | Get one contact by `href`, including the raw vCard |
| `carddav_create_contact` | Create a contact (`PUT` with `If-None-Match: *`) |
| `carddav_update_contact` | Patch fields of a contact (`PUT` with `If-Match: <etag>`), other vCard properties preserved |
| `carddav_delete_contact` | Delete a contact (`DELETE` with `If-Match: <etag>` when given) |

All tools return the same shape:

```ts
type Contact = {
  uid: string | null;
  fullName: string;
  emails: { value: string; type?: string }[];
  phones: { value: string; type?: string }[];
  org: string | null;
  etag: string | null;
  href: string;
  vcard?: string; // only on carddav_get_contact
};
```

## Setup

Set three plugin variables (in Cursor: **Plugins → Configure**, or at install time). Never commit their values.

| Variable | Example |
| --- | --- |
| `CARDDAV_URL` | `https://contacts.example.com/` |
| `CARDDAV_USERNAME` | your account name or email |
| `CARDDAV_PASSWORD` | password or app-specific password (secret) |

The server discovers address books from the URL: it tries the URL, then `/.well-known/carddav`, then follows `current-user-principal` → `addressbook-home-set`. A URL that already points at an address book works too.

Provider notes (general guidance; providers change their UIs, so check their current help pages):

- **iCloud**: URL `https://contacts.icloud.com/`. Username is your Apple ID email. Use an app-specific password generated at account.apple.com, not your Apple ID password.
- **Fastmail**: URL `https://carddav.fastmail.com/`. Use an app password with Contacts access.
- **Nextcloud**: URL `https://<host>/remote.php/dav/`. Username is your Nextcloud login. Use an app password from Settings → Security.

### About `variables` and `${CURSOR_PLUGIN_ROOT}`

Cursor reads configuration variables from `.cursor-plugin/plugin.json` (the Cursor Plugin format), not from the Agent Plugins root `plugin.json`. The three `CARDDAV_*` names are declared there as a JSON Schema and substituted into `${CARDDAV_URL}`, `${CARDDAV_USERNAME}` and `${CARDDAV_PASSWORD}` in `mcp.json`. Values are set in the dashboard under **Plugins → Configure**; they are never stored in the repo.

Cursor does not expand the Agent Plugins `${PLUGIN_ROOT}` / `${PLUGIN_DATA}` placeholders. `mcp.json` therefore uses `${CURSOR_PLUGIN_ROOT}` for the plugin install path (`cwd`). See the [Plugins reference](https://cursor.com/docs/reference/plugins).

If you run the MCP server outside Cursor, set `CARDDAV_URL`, `CARDDAV_USERNAME` and `CARDDAV_PASSWORD` in the process environment and run it with the working directory set to this repository root.

### Private team marketplace

This repo is ready to be added to a Cursor **team marketplace** (Teams or Enterprise plan). Do not submit it to the public Cursor Marketplace. A team admin imports it from [Dashboard → Plugins & MCPs](https://cursor.com/dashboard/plugins); see that dashboard page for the exact click path. The Cursor GitHub App needs access to this private repository for import refresh / auto-refresh.

## Layout

```
.cursor-plugin/plugin.json   Cursor Plugin manifest (name, variables schema)
.cursor-plugin/marketplace.json  Team marketplace catalog (single plugin at repo root)
plugin.json                  Agent Plugins manifest (portable; no Cursor variables)
mcp.json                     stdio MCP server: node server/index.mjs  (cwd: ${CURSOR_PLUGIN_ROOT})
server/index.mjs             JSON-RPC 2.0 over stdio, config boundary
server/tools.mjs             tool schemas, argument validation, handlers
server/dav.mjs               CardDAV transport, discovery, XML multistatus parsing, HTTP error mapping
server/vcard.mjs             minimal vCard 3.0/4.0 parser/serializer
server/contact.mjs           vCard <-> Contact mapping, patching, search matcher
skills/carddav-contacts/     skill: which tool to use, safety rules
test/e2e.mjs                 end-to-end test against a local Radicale
test/e2e-remote.mjs          same CRUD steps against a real server (env credentials)
test/unit.mjs                unit tests for vCard/Contact functions
```

No runtime dependencies; needs Node.js 18+ (global `fetch`).

## Test

```sh
python3 -m venv .venv-radicale && .venv-radicale/bin/pip install radicale
node test/unit.mjs
node test/e2e.mjs          # starts a throwaway Radicale with a random test password
CARDDAV_URL=... CARDDAV_USERNAME=... CARDDAV_PASSWORD=... node test/e2e-remote.mjs
```
