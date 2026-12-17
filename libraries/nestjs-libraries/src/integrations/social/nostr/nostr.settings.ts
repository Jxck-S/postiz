import dns from 'node:dns';
import net from 'node:net';
import { nip19, verifyEvent } from 'nostr-tools';
import { isBlockedIp } from '@gitroom/nestjs-libraries/dtos/webhooks/webhook.url.validator';

// ---------------------------------------------------------------------------
// Defaults and environment
// ---------------------------------------------------------------------------

// The relays every channel published to before per-channel settings existed.
export const BUILT_IN_RELAYS = [
  'wss://nos.lol',
  'wss://relay.damus.io',
  'wss://relay.snort.social',
  'wss://temp.iris.to',
  'wss://vault.iris.to',
];

// Relays that are asked where an account keeps its lists (kind 0/10002/10063).
export const BUILT_IN_BOOTSTRAP_RELAYS = [...BUILT_IN_RELAYS, 'wss://purplepag.es'];

export const MAX_URLS = 10;

export type ListMode = 'load' | 'own' | 'both';
export type MediaMode = 'postiz' | 'blossom' | 'both';

export const SETTING = {
  relayMode: 'Relay mode',
  relays: 'Relays',
  publishRelayList: 'Publish relay list (kind 10002)',
  replaceRelayList: 'Replace the existing relay list',
  blossomMode: 'Blossom server mode',
  blossomServers: 'Blossom servers',
  mediaMode: 'Media storage',
  mirror: 'Mirror uploads to the other Blossom servers',
  publishBlossomList: 'Publish Blossom server list (kind 10063)',
  replaceBlossomList: 'Replace the existing Blossom server list',
} as const;

export type NostrChannelSettings = {
  relayMode: ListMode;
  relays: string;
  publishRelayList: boolean;
  replaceRelayList: boolean;
  blossomMode: ListMode;
  blossomServers: string;
  mediaMode: MediaMode;
  mirror: boolean;
  publishBlossomList: boolean;
  replaceBlossomList: boolean;
};

const LIST_MODES = [
  { label: 'Own list only', value: 'own' },
  { label: 'Load from Nostr only', value: 'load' },
  { label: 'Load from Nostr and own list', value: 'both' },
];

// Shown by the settings modal for every Nostr channel, also for channels that
// were connected before these settings existed (the stored values win). The
// defaults reproduce the behaviour from before: the server relay list, media
// links to this instance, nothing published.
export function nostrDefaultAdditionalSettings() {
  return [
    {
      title: SETTING.relayMode,
      description:
        'Where this channel publishes: its own list, the write relays of its NIP-65 relay list (kind 10002, looked up again every few minutes), or both.',
      type: 'select' as const,
      options: LIST_MODES,
      value: 'own',
    },
    {
      title: SETTING.relays,
      description:
        'Own relays, one wss:// URL per line (max 10). Empty uses the server default (NOSTR_RELAYS).',
      type: 'textarea' as const,
      value: '',
    },
    {
      title: SETTING.publishRelayList,
      description:
        'When saved, publish the own relays once as the NIP-65 relay list (kind 10002), merged into the list already published. Switches itself off afterwards.',
      type: 'checkbox' as const,
      value: false,
    },
    {
      title: SETTING.replaceRelayList,
      description:
        'With the toggle above: replace the published relay list with the own relays instead of merging. Other clients lose any relay not listed here.',
      type: 'checkbox' as const,
      value: false,
    },
    {
      title: SETTING.blossomMode,
      description:
        'Which Blossom servers store media: own list, the server list of the account (kind 10063, looked up again every few minutes), or both.',
      type: 'select' as const,
      options: LIST_MODES,
      value: 'own',
    },
    {
      title: SETTING.blossomServers,
      description:
        'Own Blossom servers, one https:// URL per line (max 10). Empty uses the server default (BLOSSOM_SERVERS).',
      type: 'textarea' as const,
      value: '',
    },
    {
      title: SETTING.mediaMode,
      description:
        'Postiz only links media on this server. Blossom only links the Blossom copy (a post fails if no server takes the file). Both links the Blossom copy with this server as a fallback. The Postiz copy is always kept.',
      type: 'select' as const,
      options: [
        { label: 'Postiz only', value: 'postiz' },
        { label: 'Blossom only', value: 'blossom' },
        { label: 'Both', value: 'both' },
      ],
      value: 'postiz',
    },
    {
      title: SETTING.mirror,
      description:
        'After an upload, ask the other Blossom servers to mirror it (BUD-04).',
      type: 'checkbox' as const,
      value: false,
    },
    {
      title: SETTING.publishBlossomList,
      description:
        'When saved, publish the own Blossom servers once as the server list (kind 10063), merged into the list already published. Switches itself off afterwards.',
      type: 'checkbox' as const,
      value: false,
    },
    {
      title: SETTING.replaceBlossomList,
      description:
        'With the toggle above: replace the published server list with the own servers instead of merging.',
      type: 'checkbox' as const,
      value: false,
    },
  ];
}

const pick = <T extends string>(value: any, allowed: readonly T[], def: T): T =>
  allowed.includes(value) ? value : def;

// Never throws: anything unreadable falls back to the defaults, so a channel
// with odd stored settings keeps posting the way it always did.
export function parseNostrSettings(raw: unknown): NostrChannelSettings {
  let list: any[] = [];
  try {
    const parsed = typeof raw === 'string' ? JSON.parse(raw || '[]') : raw;
    list = Array.isArray(parsed) ? parsed : [];
  } catch {
    list = [];
  }

  const value = (title: string) =>
    list.find((entry) => entry?.title === title)?.value;
  const text = (title: string) =>
    typeof value(title) === 'string' ? (value(title) as string) : '';

  return {
    relayMode: pick(value(SETTING.relayMode), ['own', 'load', 'both'], 'own'),
    relays: text(SETTING.relays),
    publishRelayList: value(SETTING.publishRelayList) === true,
    replaceRelayList: value(SETTING.replaceRelayList) === true,
    blossomMode: pick(
      value(SETTING.blossomMode),
      ['own', 'load', 'both'],
      'own'
    ),
    blossomServers: text(SETTING.blossomServers),
    mediaMode: pick(
      value(SETTING.mediaMode),
      ['postiz', 'blossom', 'both'],
      'postiz'
    ),
    mirror: value(SETTING.mirror) === true,
    publishBlossomList: value(SETTING.publishBlossomList) === true,
    replaceBlossomList: value(SETTING.replaceBlossomList) === true,
  };
}

// ---------------------------------------------------------------------------
// URL validation (SSRF)
// ---------------------------------------------------------------------------

const allowedPrivateHosts = () =>
  (process.env.NOSTR_ALLOWED_PRIVATE_HOSTS || '')
    .split(/[\s,]+/)
    .map((host) => host.trim().toLowerCase())
    .filter(Boolean);

// DISABLE_SSRF_PROTECTION is the install wide opt out the rest of Postiz uses
export const isPrivateHostAllowed = (hostname: string) =>
  process.env.DISABLE_SSRF_PROTECTION === 'true' ||
  allowedPrivateHosts().includes(hostname.replace(/^\[|\]$/g, '').toLowerCase());

const insecureRelaysAllowed = () => process.env.NOSTR_ALLOW_INSECURE_WS === 'true';

function normaliseUrl(
  input: string,
  protocols: string[]
): string | undefined {
  let url: URL;
  try {
    url = new URL((input || '').trim());
  } catch {
    return undefined;
  }

  if (!protocols.includes(url.protocol) || !url.hostname) {
    return undefined;
  }

  // credentials, queries and fragments have no place in a relay/server URL
  if (url.username || url.password || url.search || url.hash) {
    return undefined;
  }

  const hostname = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!isPrivateHostAllowed(hostname)) {
    if (hostname === 'localhost' || hostname.endsWith('.localhost')) {
      return undefined;
    }
    // IP literals (any notation the URL parser normalises) never reach the
    // DNS lookup, so they are checked here
    if (net.isIP(hostname) && isBlockedIp(hostname)) {
      return undefined;
    }
  }

  const path = url.pathname.replace(/\/+$/, '');
  return `${url.protocol}//${url.host}${path}`;
}

// wss:// only, ws:// when NOSTR_ALLOW_INSECURE_WS=true
export function normaliseRelayUrl(input: string): string | undefined {
  return normaliseUrl(
    input,
    insecureRelaysAllowed() ? ['wss:', 'ws:'] : ['wss:']
  );
}

// https:// only
export function normaliseBlossomUrl(input: string): string | undefined {
  return normaliseUrl(input, ['https:']);
}

// Trims, normalises, drops invalid entries, dedupes and caps. Never throws.
export function parseUrlList(
  value: string | string[] | undefined | null,
  normalise: (input: string) => string | undefined,
  max = MAX_URLS
): string[] {
  const entries = Array.isArray(value) ? value : (value || '').split(/[\s,]+/);
  const seen = new Set<string>();
  for (const entry of entries) {
    const url = normalise(entry);
    if (url) {
      seen.add(url);
    }
    if (seen.size >= max) {
      break;
    }
  }
  return [...seen];
}

// The server wide defaults: NOSTR_RELAYS / BLOSSOM_SERVERS, else built-in
export function defaultRelays(): string[] {
  const configured = parseUrlList(process.env.NOSTR_RELAYS, normaliseRelayUrl);
  return configured.length
    ? configured
    : parseUrlList(BUILT_IN_RELAYS, normaliseRelayUrl);
}

export function bootstrapRelays(): string[] {
  const configured = parseUrlList(
    process.env.NOSTR_BOOTSTRAP_RELAYS,
    normaliseRelayUrl
  );
  return configured.length
    ? configured
    : parseUrlList(BUILT_IN_BOOTSTRAP_RELAYS, normaliseRelayUrl);
}

export function defaultBlossomServers(): string[] {
  return parseUrlList(process.env.BLOSSOM_SERVERS, normaliseBlossomUrl);
}

// Resolves the host and rejects when any address is loopback, private,
// link-local or a metadata address. The socket/HTTP layers repeat the check at
// connect time (see safeLookup), which is what closes the DNS rebinding window.
export function safeLookup(
  hostname: string,
  options: any,
  callback: (err: NodeJS.ErrnoException | null, address: any, family?: number) => void
) {
  const opts = typeof options === 'object' && options ? options : {};
  dns.lookup(hostname, { ...opts, all: true }, (err, addresses: any) => {
    if (err) {
      return callback(err, '', 0);
    }
    const list = addresses as dns.LookupAddress[];
    if (
      !isPrivateHostAllowed(hostname) &&
      list.some((entry) => isBlockedIp(entry.address))
    ) {
      return callback(new Error('Blocked address'), '', 0);
    }
    if (opts.all) {
      return callback(null, list as any);
    }
    return callback(null, list[0].address, list[0].family);
  });
}

// ---------------------------------------------------------------------------
// Keys
// ---------------------------------------------------------------------------

// Accepts a 64 character hex key or an nsec1... key
export function parseSecretKey(
  input: string
): { hex: string } | { error: string } {
  const value = (input || '').trim();
  if (!value) {
    return {
      error: 'Paste your Nostr private key: an nsec1… key or its 64-character hex form.',
    };
  }

  if (value.toLowerCase().startsWith('nsec1')) {
    try {
      const decoded = nip19.decode(value.toLowerCase());
      if (decoded.type !== 'nsec') {
        return { error: 'That is not an nsec1… private key.' };
      }
      return { hex: Buffer.from(decoded.data).toString('hex') };
    } catch {
      return {
        error: 'That nsec1… key is not valid (bad checksum or character). Copy it again from your signer.',
      };
    }
  }

  if (/^[0-9a-fA-F]{64}$/.test(value)) {
    return { hex: value.toLowerCase() };
  }

  if (/^[0-9a-fA-F]+$/.test(value)) {
    return {
      error: `A hex Nostr private key must be exactly 64 characters (32 bytes); this one is ${value.length}.`,
    };
  }

  return {
    error: 'Unrecognised Nostr key: paste an nsec1… key or a 64-character hex private key.',
  };
}

// ---------------------------------------------------------------------------
// NIP-65 relay list / BUD-03 server list
// ---------------------------------------------------------------------------

export type RelayEntry = { url: string; read: boolean; write: boolean };

type NostrEventLike = {
  id: string;
  pubkey: string;
  kind: number;
  created_at: number;
  tags: string[][];
  content: string;
  sig: string;
};

// The newest event of this kind and author whose id and signature verify.
// A relay can return anything, so unsigned/foreign/forged events are dropped.
export function pickNewestValid(
  events: NostrEventLike[],
  kind: number,
  pubkey: string
): NostrEventLike | undefined {
  let best: NostrEventLike | undefined;
  for (const event of events) {
    if (
      !event ||
      event.kind !== kind ||
      event.pubkey !== pubkey ||
      !Array.isArray(event.tags)
    ) {
      continue;
    }
    if (best && event.created_at <= best.created_at) {
      continue;
    }
    let valid = false;
    try {
      // a plain copy: nostr-tools caches a verified result on the object
      valid = verifyEvent({
        id: event.id,
        pubkey: event.pubkey,
        created_at: event.created_at,
        kind: event.kind,
        tags: event.tags,
        content: event.content,
        sig: event.sig,
      } as any);
    } catch {
      valid = false;
    }
    if (valid) {
      best = event;
    }
  }
  return best;
}

// NIP-65: ["r", url] is read+write, ["r", url, "read"|"write"] only that one
export function parseRelayListEvent(
  event: Pick<NostrEventLike, 'tags'> | undefined
): RelayEntry[] {
  const entries = new Map<string, RelayEntry>();
  for (const tag of event?.tags || []) {
    if (tag[0] !== 'r' || typeof tag[1] !== 'string') {
      continue;
    }
    const url = normaliseRelayUrl(tag[1]);
    if (!url) {
      continue;
    }
    const marker = tag[2];
    const read = marker !== 'write';
    const write = marker !== 'read';
    const existing = entries.get(url);
    entries.set(url, {
      url,
      read: (existing?.read || false) || read,
      write: (existing?.write || false) || write,
    });
  }
  return [...entries.values()].slice(0, MAX_URLS * 3);
}

// BUD-03: ["server", url]
export function parseServerListEvent(
  event: Pick<NostrEventLike, 'tags'> | undefined
): string[] {
  return parseUrlList(
    (event?.tags || [])
      .filter((tag) => tag[0] === 'server' && typeof tag[1] === 'string')
      .map((tag) => tag[1]),
    normaliseBlossomUrl,
    MAX_URLS * 3
  );
}

export const relayUrls = (entries: RelayEntry[], mode: 'read' | 'write') =>
  entries.filter((entry) => entry[mode]).map((entry) => entry.url);

// Combines a loaded list, the channel's own list and the server default
// according to the mode. A mode that ends up with nothing falls back, so a
// channel never has nowhere to post.
export function resolveList(
  mode: ListMode,
  loaded: string[],
  own: string[],
  fallback: string[],
  max = MAX_URLS
): string[] {
  const picked =
    mode === 'load' ? loaded : mode === 'own' ? own : [...loaded, ...own];
  const unique = [...new Set(picked)].slice(0, max);
  if (unique.length) {
    return unique;
  }
  // 'load' with no list published still honours an own list before the default
  const second = mode === 'load' ? own : [];
  return [...new Set(second.length ? second : fallback)].slice(0, max);
}

export type ListMerge = { tags: string[][]; changed: boolean };

// Relay list to publish: the existing entries (markers kept) plus the
// configured relays as read+write, or only the configured relays when
// `replace` is set. `changed` is false when publishing would not alter the
// list, so a post never re-publishes an identical list.
export function mergeRelayList(
  existing: RelayEntry[],
  configured: string[],
  replace: boolean
): ListMerge {
  const merged = new Map<string, RelayEntry>();
  if (!replace) {
    for (const entry of existing) {
      merged.set(entry.url, { ...entry });
    }
  }
  for (const url of configured) {
    if (!merged.has(url)) {
      merged.set(url, { url, read: true, write: true });
    }
  }

  const entries = [...merged.values()].slice(0, MAX_URLS * 3);
  const tags = entries.map((entry) =>
    entry.read && entry.write
      ? ['r', entry.url]
      : ['r', entry.url, entry.read ? 'read' : 'write']
  );

  const key = (list: RelayEntry[]) =>
    list
      .map((e) => `${e.url}|${e.read}|${e.write}`)
      .sort()
      .join(',');
  return { tags, changed: key(entries) !== key(existing) };
}

export function mergeServerList(
  existing: string[],
  configured: string[],
  replace: boolean
): ListMerge {
  const merged = [
    ...new Set(replace ? configured : [...existing, ...configured]),
  ].slice(0, MAX_URLS * 3);
  return {
    tags: merged.map((url) => ['server', url]),
    changed: [...merged].sort().join(',') !== [...existing].sort().join(','),
  };
}

// ---------------------------------------------------------------------------
// Notes: NIP-10 threads, NIP-27 mentions, NIP-92 media
// ---------------------------------------------------------------------------

// NIP-10 marked tags. A direct reply to the root carries one `root` e-tag,
// a deeper reply carries `root` and `reply`. Every pubkey involved gets a
// p-tag once.
export function buildThreadTags(input: {
  rootId: string;
  parentId?: string;
  authorPubkey: string;
  relayHint?: string;
}): string[][] {
  const hint = input.relayHint || '';
  const tags: string[][] = [
    ['e', input.rootId, hint, 'root', input.authorPubkey],
  ];
  if (input.parentId && input.parentId !== input.rootId) {
    tags.push(['e', input.parentId, hint, 'reply', input.authorPubkey]);
  }
  tags.push(['p', input.authorPubkey]);
  return tags;
}

// NIP-27: a p-tag for each nostr:npub1… / nostr:nprofile1… in the text
export function mentionTags(message: string): string[][] {
  const tags: string[][] = [];
  const seen = new Set<string>();
  for (const match of (message || '').matchAll(
    /nostr:(n(?:pub|profile)1[02-9ac-hj-np-z]{20,400})/gi
  )) {
    try {
      const decoded = nip19.decode(match[1].toLowerCase()) as any;
      const pubkey =
        decoded.type === 'npub'
          ? decoded.data
          : decoded.type === 'nprofile'
          ? decoded.data.pubkey
          : undefined;
      if (pubkey && !seen.has(pubkey)) {
        seen.add(pubkey);
        tags.push(['p', pubkey]);
      }
    } catch {
      // not a valid entity: left as text
    }
  }
  return tags;
}

export type ImetaInfo = {
  url: string;
  mime?: string;
  sha256?: string;
  size?: number;
  dim?: string;
  alt?: string;
  fallback?: string[];
};

// NIP-92: ["imeta", "url <url>", "m <mime>", "x <sha256>", ...]
export function buildImetaTag(info: ImetaInfo): string[] {
  const clean = (value: string) => value.replace(/[\r\n]+/g, ' ').trim();
  const tag = ['imeta', `url ${info.url}`];
  if (info.mime) tag.push(`m ${clean(info.mime)}`);
  if (info.sha256) tag.push(`x ${info.sha256}`);
  if (info.size) tag.push(`size ${info.size}`);
  if (info.dim) tag.push(`dim ${info.dim}`);
  if (info.alt) tag.push(`alt ${clean(info.alt)}`);
  for (const fallback of info.fallback || []) {
    tag.push(`fallback ${fallback}`);
  }
  return tag;
}

// Base of the link given to the user for a published note. Any client that
// resolves a NIP-19 entity works, njump.me is the neutral default.
export function clientBaseUrl(): string {
  try {
    const url = new URL(process.env.NOSTR_CLIENT_URL || '');
    if (url.protocol === 'https:' || url.protocol === 'http:') {
      return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
    }
  } catch {
    // default below
  }
  return 'https://njump.me';
}

export function releaseUrl(input: {
  id: string;
  author: string;
  relays: string[];
}): string {
  const nevent = nip19.neventEncode({
    id: input.id,
    author: input.author,
    relays: input.relays.slice(0, 3),
  });
  return `${clientBaseUrl()}/${nevent}`;
}
