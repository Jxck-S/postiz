# Nostr channels

Connect a channel with an `nsec1…` key or a 64-character hex key (stored encrypted in the channel token, as hex).
Open the channel's **Preferences** (settings) to change how it publishes. Channels connected before these
settings existed show the defaults below and behave exactly as before: no reconnect is needed.

## Relays

| Relay mode | Publishes to |
| --- | --- |
| Own list only (default) | the relays in **Relays**, else `NOSTR_RELAYS`, else the built-in five |
| Load from Nostr only | the **write** relays of the account's NIP-65 relay list (kind 10002; an unmarked relay is read+write); falls back to own list / default when none is published |
| Load from Nostr and own list | both, de-duplicated |

Relay lists are looked up on `NOSTR_BOOTSTRAP_RELAYS` (built-in relays plus `wss://purplepag.es`) and on the
write relays of the account's last known list. The profile (kind 0) is read from the account's relays as well.
Only events whose id and signature verify and that belong to the account are used (newest wins).

**Keeping up with changes.** The relay list, the Blossom server list and the profile are looked up again at
post time once the cached copy is more than five minutes old, so edits made in any other Nostr client are
used on the next post. Only lookups that a relay actually answered are cached. When no relay answers (relays
down, network blip), the last list seen in the past 24 hours is used instead of silently falling back to the
defaults; with nothing known at all, the own list and then the server default are used.

**Publish relay list** (opt-in) is a one-time action: when the settings are saved, the own relays are published
right away as kind 10002, merged into the list already published (existing read/write markers are kept), and the
toggle switches itself off again. It never runs on a post, so later edits made in other clients are not
overwritten. When the current list cannot be loaded from any relay, nothing is published and the save fails with
the reason (merging into an unknown list could remove relays). Only **Replace the existing relay list** overwrites
the published list. Nothing is published when the merged list is unchanged.

## Blossom media

Blossom mode (own list / load from the account's BUD-03 kind 10063 list / both) and **Blossom servers** work like
the relay settings; `BLOSSOM_SERVERS` is the default. **Media storage** chooses what happens to attachments:

- **Postiz only** (default): the note links the files on this Postiz instance.
- **Blossom only**: files are uploaded (BUD-02, signed kind 24242 auth) to the first server that accepts them and
  returns the right sha256; the note links only the Blossom URL. If no server takes a file, the post fails with
  the reason rather than linking this server.
- **Both**: like Blossom only, but the Postiz URL is listed as an NIP-92 `fallback`, and a file no server takes
  keeps its Postiz URL.

The Postiz copy is never deleted: the same file is often attached to the post's other channels or reused from
the media library.

**Mirror** asks the other servers to copy the blob (BUD-04). **Publish Blossom server list** is the same one-time,
merge-by-default action for kind 10063. Every attachment gets an NIP-92 `imeta` tag.

## Notes, threads and links

Comments are NIP-10 threads (`root`/`reply` marked e-tags plus the author's p-tag). `nostr:npub…`/`nprofile…`
mentions (NIP-27) add p-tags. A post succeeds only when at least one relay answers `OK true`; otherwise it fails
with each relay's reason. The post link is `NOSTR_CLIENT_URL` (default `https://njump.me`) + a `nevent` with relay hints.

## Safety

Relays must be `wss://` (`ws://` only with `NOSTR_ALLOW_INSECURE_WS=true`) and Blossom servers `https://`.
Hosts are resolved at connect time and loopback, private, link-local and metadata addresses (IPv4 and IPv6) are
refused unless the hostname is in `NOSTR_ALLOWED_PRIVATE_HOSTS` (or `DISABLE_SSRF_PROTECTION=true`). Lists are
capped at 10 entries. Keys, auth events and tokens are never logged.

## Environment variables

`NOSTR_RELAYS`, `NOSTR_BOOTSTRAP_RELAYS`, `BLOSSOM_SERVERS`, `NOSTR_CLIENT_URL`, `NOSTR_ALLOW_INSECURE_WS`,
`NOSTR_ALLOWED_PRIVATE_HOSTS` (see `.env.example`).
