import WebSocket from 'ws';
import { finalizeEvent } from 'nostr-tools';
import {
  bootstrapRelays,
  normaliseRelayUrl,
  parseRelayListEvent,
  parseServerListEvent,
  pickNewestValid,
  RelayEntry,
  safeLookup,
} from '@gitroom/nestjs-libraries/integrations/social/nostr/nostr.settings';

const CONNECT_TIMEOUT = 6_000;
const QUERY_TIMEOUT = 8_000;
const PUBLISH_TIMEOUT = 10_000;
const CONCURRENCY = 5;
const CACHE_MAX = 500;
const MAX_QUERY_EVENTS = 20;
const MAX_LOOKUP_RELAYS = 20;
const MAX_PAYLOAD = 1024 * 1024;

export type NostrEvent = {
  id: string;
  pubkey: string;
  kind: number;
  created_at: number;
  tags: string[][];
  content: string;
  sig: string;
};

export type RelayResult = { relay: string; ok: boolean; reason: string };

// Runs `fn` over `items` with at most `limit` in flight
export async function mapLimit<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from(
    { length: Math.min(limit, items.length) },
    async () => {
      while (next < items.length) {
        const index = next++;
        results[index] = await fn(items[index]);
      }
    }
  );
  await Promise.all(workers);
  return results;
}

// One connection to one relay. Always settles, never throws, and always
// closes the socket: a timer, a close, an error and the caller finishing all
// end in `terminate()`, so a relay that goes silent cannot leak a descriptor.
// Handles NIP-42: when the relay sends AUTH and a key is given, the challenge
// is answered with a signed kind 22242 event.
function session<T>(
  url: string,
  timeoutMs: number,
  secretKey: Uint8Array | undefined,
  handlers: {
    onOpen: (send: (message: any[]) => void) => void;
    onMessage: (
      message: any[],
      api: {
        send: (message: any[]) => void;
        finish: (value: T) => void;
        authenticate: () => boolean;
      }
    ) => void;
    onEnd: (reason: string) => T;
  }
): Promise<T> {
  return new Promise<T>((resolve) => {
    let settled = false;
    let socket: WebSocket | undefined;
    let timer: NodeJS.Timeout | undefined;
    let challenge = '';

    const end = (reason: string, value?: T) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      try {
        socket?.terminate();
      } catch {
        // already closed
      }
      resolve(value !== undefined ? value : handlers.onEnd(reason));
    };

    const send = (message: any[]) => {
      if (socket?.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify(message));
      }
    };

    const authenticate = () => {
      if (!secretKey || !challenge) {
        return false;
      }
      const auth = finalizeEvent(
        {
          kind: 22242,
          created_at: Math.floor(Date.now() / 1000),
          tags: [
            ['relay', url],
            ['challenge', challenge],
          ],
          content: '',
        },
        secretKey
      );
      send(['AUTH', auth]);
      return true;
    };

    // Node never resolves IP literals through `lookup`, so every URL is
    // validated here again (scheme, credentials, blocked literal addresses)
    if (!normaliseRelayUrl(url)) {
      return end('Blocked or invalid relay URL');
    }

    timer = setTimeout(() => end('timeout'), timeoutMs);

    try {
      socket = new WebSocket(url, {
        handshakeTimeout: Math.min(CONNECT_TIMEOUT, timeoutMs),
        maxPayload: MAX_PAYLOAD,
        followRedirects: false,
        // pins the DNS answer that is checked to the one that is connected to
        lookup: safeLookup as any,
      });
    } catch (err: any) {
      return end(err?.message || 'connect failed');
    }

    socket.on('open', () => handlers.onOpen(send));
    socket.on('error', (err) => end(err?.message || 'socket error'));
    socket.on('close', () => end('closed'));
    socket.on('unexpected-response', () => end('unexpected response'));
    socket.on('message', (data) => {
      let message: any;
      try {
        message = JSON.parse(data.toString());
      } catch {
        return;
      }
      if (!Array.isArray(message)) {
        return;
      }
      if (message[0] === 'AUTH' && typeof message[1] === 'string') {
        challenge = message[1];
        return;
      }
      handlers.onMessage(message, {
        send,
        finish: (value) => end('done', value),
        authenticate,
      });
    });
  });
}

export type QueryAnswer = {
  events: NostrEvent[];
  // true once the relay finished the query (EOSE) or sent events: a relay
  // that timed out, refused or was unreachable did not answer
  answered: boolean;
};

export function queryRelayDetailed(
  url: string,
  filter: Record<string, any>,
  options: { secretKey?: Uint8Array; timeoutMs?: number } = {}
): Promise<QueryAnswer> {
  const events: NostrEvent[] = [];
  const subId = Math.random().toString(36).slice(2, 12);
  let authTried = false;
  const req = ['REQ', subId, filter];

  return session<QueryAnswer>(
    url,
    options.timeoutMs ?? QUERY_TIMEOUT,
    options.secretKey,
    {
      onOpen: (send) => send(req),
      onMessage: (message, api) => {
        if (message[0] === 'EVENT' && message[1] === subId) {
          if (events.length < MAX_QUERY_EVENTS) {
            events.push(message[2]);
          }
        } else if (message[0] === 'EOSE' && message[1] === subId) {
          api.send(['CLOSE', subId]);
          api.finish({ events, answered: true });
        } else if (message[0] === 'CLOSED' && message[1] === subId) {
          // NIP-42: retry once after answering the auth challenge
          if (
            !authTried &&
            String(message[2] || '').startsWith('auth-required') &&
            api.authenticate()
          ) {
            authTried = true;
            api.send(req);
          } else {
            api.finish({ events, answered: events.length > 0 });
          }
        }
      },
      // whatever arrived before a timeout or close is still usable
      onEnd: () => ({ events, answered: events.length > 0 }),
    }
  );
}

export async function queryRelay(
  url: string,
  filter: Record<string, any>,
  options: { secretKey?: Uint8Array; timeoutMs?: number } = {}
): Promise<NostrEvent[]> {
  return (await queryRelayDetailed(url, filter, options)).events;
}

export function publishToRelay(
  url: string,
  event: NostrEvent,
  options: { secretKey?: Uint8Array; timeoutMs?: number } = {}
): Promise<RelayResult> {
  let authTried = false;

  return session<RelayResult>(
    url,
    options.timeoutMs ?? PUBLISH_TIMEOUT,
    options.secretKey,
    {
      onOpen: (send) => send(['EVENT', event]),
      onMessage: (message, api) => {
        if (message[0] === 'OK' && message[1] === event.id) {
          const reason = String(message[3] || '');
          if (
            message[2] !== true &&
            !authTried &&
            reason.startsWith('auth-required') &&
            api.authenticate()
          ) {
            authTried = true;
            api.send(['EVENT', event]);
            return;
          }
          api.finish({ relay: url, ok: message[2] === true, reason });
        }
      },
      onEnd: (reason) => ({
        relay: url,
        ok: false,
        reason: reason === 'closed' ? 'connection closed' : reason,
      }),
    }
  );
}

// Publishes to every relay (bounded concurrency) and returns each relay's own
// answer. Throws when no relay answered OK=true, so a post can never be
// reported as published when it was not.
export async function publishEvent(
  relays: string[],
  event: NostrEvent,
  options: { secretKey?: Uint8Array; timeoutMs?: number } = {}
): Promise<RelayResult[]> {
  const results = await mapLimit(relays, CONCURRENCY, (relay) =>
    publishToRelay(relay, event, options)
  );
  if (!results.some((result) => result.ok)) {
    throw new Error(
      `No relay accepted Nostr event ${event.id}: ` +
        results
          .map((result) => `${result.relay} (${result.reason || 'no answer'})`)
          .join(', ')
    );
  }
  return results;
}

// ---------------------------------------------------------------------------
// Lookups of the account's own events
// ---------------------------------------------------------------------------
//
// The account's lists change whenever the user edits them in any Nostr client,
// so they are looked up again at post time once the cached copy is older than
// FRESH_TTL. Only lookups that some relay actually answered are cached. When a
// lookup gets no answer at all (relays down, network blip), the last list that
// was seen is used for up to STALE_TTL instead of silently dropping to the
// defaults, and callers can tell from `answered` that nothing current is known.

const FRESH_TTL = 5 * 60 * 1000;
const STALE_TTL = 24 * 60 * 60 * 1000;

type CacheEntry = { at: number; event?: NostrEvent };
const cache = new Map<string, CacheEntry>();

const cacheKey = (kind: number, pubkey: string) => `${kind}:${pubkey}`;

function remember(kind: number, pubkey: string, event?: NostrEvent) {
  const key = cacheKey(kind, pubkey);
  cache.delete(key);
  if (cache.size >= CACHE_MAX) {
    cache.delete(cache.keys().next().value as string);
  }
  cache.set(key, { at: Date.now(), event });
}

export const clearNostrCache = () => cache.clear();

// After this server publishes one of the account's lists, it is the newest
// version there is, so later lookups start from it
export function rememberPublishedList(event: NostrEvent) {
  remember(event.kind, event.pubkey, event);
}

export type Lookup = {
  event?: NostrEvent;
  // some relay answered this lookup (or the cached copy is still fresh)
  answered: boolean;
  // `event` is the last known version, used because no relay answered now
  stale: boolean;
};

// Newest valid replaceable event of `kind` for `pubkey`. Signature, id, author
// and kind of every returned event are verified before it is trusted.
async function lookupLatest(
  relays: string[],
  pubkey: string,
  kind: number,
  options: { force?: boolean } = {}
): Promise<Lookup> {
  const key = cacheKey(kind, pubkey);
  const hit = cache.get(key);
  const age = hit ? Date.now() - hit.at : Infinity;
  if (!options.force && hit && age < FRESH_TTL) {
    return { event: hit.event, answered: true, stale: false };
  }

  const answers = await mapLimit(relays, CONCURRENCY, (relay) =>
    queryRelayDetailed(relay, { kinds: [kind], authors: [pubkey], limit: 1 })
  );
  const answered = answers.some((answer) => answer.answered);
  const found = pickNewestValid(
    answers.flatMap((answer) => answer.events),
    kind,
    pubkey
  ) as NostrEvent | undefined;
  // a relay may lag behind: never go back to an older version than known
  const event =
    hit?.event && (!found || hit.event.created_at > found.created_at)
      ? hit.event
      : found;

  if (answered || found) {
    remember(kind, pubkey, event);
    return { event, answered: true, stale: false };
  }
  if (hit && age < STALE_TTL) {
    return { event: hit.event, answered: false, stale: true };
  }
  return { event: undefined, answered: false, stale: false };
}

// Where to look for an account's lists: the bootstrap/indexer relays plus the
// write relays of its last known relay list (NIP-65 outbox)
function lookupRelaysFor(pubkey: string, extra: string[] = []) {
  const known = cache.get(cacheKey(10002, pubkey))?.event;
  const outbox = parseRelayListEvent(known)
    .filter((entry) => entry.write)
    .map((entry) => entry.url);
  return [...new Set([...extra, ...bootstrapRelays(), ...outbox])].slice(
    0,
    MAX_LOOKUP_RELAYS
  );
}

export type AccountRelayList = Lookup & { entries: RelayEntry[] };

export async function loadRelayList(
  pubkey: string,
  lookupRelays?: string[],
  options: { force?: boolean } = {}
): Promise<AccountRelayList> {
  const result = await lookupLatest(
    lookupRelays || lookupRelaysFor(pubkey),
    pubkey,
    10002,
    options
  );
  return { ...result, entries: parseRelayListEvent(result.event) };
}

export type AccountServerList = Lookup & { servers: string[] };

export async function loadServerList(
  pubkey: string,
  lookupRelays: string[] = [],
  options: { force?: boolean } = {}
): Promise<AccountServerList> {
  const result = await lookupLatest(
    lookupRelaysFor(pubkey, lookupRelays),
    pubkey,
    10063,
    options
  );
  return { ...result, servers: parseServerListEvent(result.event) };
}

export async function loadProfile(
  pubkey: string,
  relays: string[] = []
): Promise<Record<string, any>> {
  const { event } = await lookupLatest(
    lookupRelaysFor(pubkey, relays),
    pubkey,
    0
  );
  if (!event) {
    return {};
  }
  try {
    const content = JSON.parse(event.content || '{}');
    return content && typeof content === 'object' && !Array.isArray(content)
      ? content
      : {};
  } catch {
    return {};
  }
}
