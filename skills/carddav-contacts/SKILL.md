---
name: carddav-contacts
description: Look up, search, create, update or delete contacts on the user's CardDAV address book (Nextcloud, iCloud, Fastmail, Radicale, Baikal, SOGo, ...) via the carddav MCP tools.
---

# CardDAV contacts

Use the `carddav_*` MCP tools when the user asks about their address book or contacts: find someone, get a phone number or email, add a contact, change details, or delete a contact.

## Which tool

| Goal | Tool | Notes |
| --- | --- | --- |
| See which address books exist | `carddav_list_address_books` | Do this first if create fails because several books exist. |
| List or search contacts | `carddav_list_contacts` | Optional `query` matches name, org, email, phone, address, note, title, url, birthday, nickname or category; optional `addressBook`, `limit`. |
| Read one contact (incl. raw vCard) | `carddav_get_contact` | Needs `href`. Returns the current `etag`. |
| Add a contact | `carddav_create_contact` | `fullName` required; `emails`/`phones`/`impps` are lists of strings or `{value, type}`; also `org`, `bday`, `addresses` (list of `{type?, street?, city?, region?, postalCode?, country?, poBox?, extended?}`), `note`, `title`, `url`, `nicknames`/`categories` (lists of strings). Never overwrites. |
| Change a contact | `carddav_update_contact` | Needs `href`; `etag` is optional but recommended (when omitted, the fresh etag is re-read and sent as `If-Match` when the server provides one). Only the fields you pass change; pass the full list for `emails`/`phones`/`addresses`/`nicknames`/`categories`/`impps` (it replaces them); `null`/`""` removes `org`/`bday`/`note`/`title`/`url`, `[]` removes `emails`/`phones`/`addresses`/`nicknames`/`categories`/`impps`. Changing `fullName` also updates the `N` family and given components while leaving additional names, honorific prefixes and suffixes untouched. |
| Remove a contact | `carddav_delete_contact` | Needs `href`; pass `etag`. Irreversible: confirm with the user first. |

## Rules

- Never invent contact data. Only report what the tools return; if nothing matches, say so.
- Contacts are identified by `href`. Keep the `etag` from the latest list/get and pass it to update/delete.
- On a 412 (precondition failed) the contact changed on the server: call `carddav_get_contact`, show the user the current data, and retry with the fresh `etag` only if they still want the change.
- On a 401, the configured username/password is wrong or not an app password; tell the user to check the plugin settings. Never ask them to paste passwords into chat.
- Before deleting, or before replacing emails/phones, read the contact and confirm the exact change.
