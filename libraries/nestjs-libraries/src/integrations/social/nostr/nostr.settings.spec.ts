import { finalizeEvent, generateSecretKey, getPublicKey, nip19 } from 'nostr-tools';
import {
  buildImetaTag,
  buildThreadTags,
  mentionTags,
  mergeRelayList,
  mergeServerList,
  normaliseBlossomUrl,
  normaliseRelayUrl,
  nostrDefaultAdditionalSettings,
  parseNostrSettings,
  parseRelayListEvent,
  parseSecretKey,
  parseServerListEvent,
  parseUrlList,
  pickNewestValid,
  releaseUrl,
  resolveList,
  safeLookup,
} from './nostr.settings';

const sk = generateSecretKey();
const pk = getPublicKey(sk);
const sign = (kind: number, tags: string[][], created_at: number, key = sk) =>
  finalizeEvent({ kind, tags, content: '', created_at }, key);

describe('relay list parsing (NIP-65)', () => {
  it('treats unmarked as read+write and honours markers', () => {
    const entries = parseRelayListEvent({
      tags: [
        ['r', 'wss://a.example.com'],
        ['r', 'wss://b.example.com', 'read'],
        ['r', 'wss://c.example.com', 'write'],
        ['r', 'ws://insecure.example.com'],
        ['r', 'wss://127.0.0.1'],
        ['p', 'x'],
      ],
    });
    expect(entries).toEqual([
      { url: 'wss://a.example.com', read: true, write: true },
      { url: 'wss://b.example.com', read: true, write: false },
      { url: 'wss://c.example.com', read: false, write: true },
    ]);
  });
});

describe('fetched event verification', () => {
  it('picks the newest valid event and ignores forged/foreign ones', () => {
    const older = sign(10002, [['r', 'wss://old.example.com']], 100);
    const newer = sign(10002, [['r', 'wss://new.example.com']], 200);
    const forged = { ...sign(10002, [['r', 'wss://x.example.com']], 300) };
    forged.tags = [['r', 'wss://evil.example.com']]; // id/sig no longer match
    const foreign = sign(10002, [['r', 'wss://f.example.com']], 400, generateSecretKey());
    const wrongKind = sign(3, [], 500);
    expect(pickNewestValid([older, forged, newer, foreign, wrongKind], 10002, pk)).toEqual(newer);
    expect(pickNewestValid([forged], 10002, pk)).toBeUndefined();
  });
});

describe('list modes', () => {
  const fallback = ['wss://default.example.com'];
  it('own / load / both', () => {
    expect(resolveList('own', ['wss://l'], ['wss://o'], fallback)).toEqual(['wss://o']);
    expect(resolveList('load', ['wss://l'], ['wss://o'], fallback)).toEqual(['wss://l']);
    expect(resolveList('both', ['wss://l', 'wss://o'], ['wss://o', 'wss://p'], fallback)).toEqual([
      'wss://l',
      'wss://o',
      'wss://p',
    ]);
  });
  it('falls back so a channel is never left without relays', () => {
    expect(resolveList('own', [], [], fallback)).toEqual(fallback);
    expect(resolveList('load', [], [], fallback)).toEqual(fallback);
    expect(resolveList('load', [], ['wss://o'], fallback)).toEqual(['wss://o']);
  });
  it('caps the list', () => {
    const many = Array.from({ length: 30 }, (_, i) => `wss://r${i}.example.com`);
    expect(resolveList('own', [], many, fallback)).toHaveLength(10);
  });
});

describe('list publishing merge', () => {
  const existing = [
    { url: 'wss://a.example.com', read: true, write: false },
    { url: 'wss://b.example.com', read: true, write: true },
  ];
  it('merges by default, keeping existing markers', () => {
    const merge = mergeRelayList(existing, ['wss://a.example.com', 'wss://c.example.com'], false);
    expect(merge.tags).toEqual([
      ['r', 'wss://a.example.com', 'read'],
      ['r', 'wss://b.example.com'],
      ['r', 'wss://c.example.com'],
    ]);
    expect(merge.changed).toBe(true);
  });
  it('replaces only on explicit choice', () => {
    expect(mergeRelayList(existing, ['wss://c.example.com'], true).tags).toEqual([
      ['r', 'wss://c.example.com'],
    ]);
  });
  it('reports no change when nothing would differ', () => {
    expect(mergeRelayList(existing, ['wss://b.example.com'], false).changed).toBe(false);
    expect(mergeServerList(['https://s.example.com'], ['https://s.example.com'], false).changed).toBe(false);
  });
  it('merges and replaces Blossom server lists', () => {
    expect(mergeServerList(['https://a.example.com'], ['https://b.example.com'], false).tags).toEqual([
      ['server', 'https://a.example.com'],
      ['server', 'https://b.example.com'],
    ]);
    expect(mergeServerList(['https://a.example.com'], ['https://b.example.com'], true).tags).toEqual([
      ['server', 'https://b.example.com'],
    ]);
    expect(parseServerListEvent({ tags: [['server', 'https://a.example.com/'], ['server', 'http://no.example.com']] })).toEqual([
      'https://a.example.com',
    ]);
  });
});

describe('URL / SSRF validation', () => {
  const OLD = { ...process.env };
  afterEach(() => {
    process.env = { ...OLD };
  });

  it('accepts only wss:// relays by default and normalises', () => {
    expect(normaliseRelayUrl(' WSS://Relay.Example.com/ ')).toBe('wss://relay.example.com');
    expect(normaliseRelayUrl('ws://relay.example.com')).toBeUndefined();
    expect(normaliseRelayUrl('https://relay.example.com')).toBeUndefined();
    expect(normaliseRelayUrl('wss://user:pw@relay.example.com')).toBeUndefined();
    expect(normaliseRelayUrl('wss://relay.example.com/?a=1')).toBeUndefined();
    expect(normaliseRelayUrl('not a url')).toBeUndefined();
  });
  it('allows ws:// only when enabled', () => {
    process.env.NOSTR_ALLOW_INSECURE_WS = 'true';
    expect(normaliseRelayUrl('ws://relay.example.com')).toBe('ws://relay.example.com');
  });
  it('blocks loopback, private, link-local, metadata (IPv4 and IPv6)', () => {
    for (const host of [
      'localhost',
      'foo.localhost',
      '127.0.0.1',
      '10.1.2.3',
      '192.168.0.5',
      '172.16.0.1',
      '169.254.169.254',
      '[::1]',
      '[fe80::1]',
      '[fd00::1]',
      '[::ffff:127.0.0.1]',
      '2130706433',
    ]) {
      expect(normaliseRelayUrl(`wss://${host}`)).toBeUndefined();
      expect(normaliseBlossomUrl(`https://${host}`)).toBeUndefined();
    }
  });
  it('lets an allowlisted private host through', () => {
    process.env.NOSTR_ALLOWED_PRIVATE_HOSTS = 'relay.internal, 10.0.0.7';
    expect(normaliseRelayUrl('wss://10.0.0.7:7777')).toBe('wss://10.0.0.7:7777');
    expect(normaliseBlossomUrl('https://10.0.0.8')).toBeUndefined();
  });
  it('accepts https:// only for Blossom', () => {
    expect(normaliseBlossomUrl('https://blossom.example.com/')).toBe('https://blossom.example.com');
    expect(normaliseBlossomUrl('http://blossom.example.com')).toBeUndefined();
  });
  it('dedupes, drops invalid entries and caps', () => {
    const input = ['wss://a.example.com', 'WSS://A.example.com/', 'ws://x.example.com', ...Array.from({ length: 20 }, (_, i) => `wss://r${i}.example.com`)].join('\n');
    const list = parseUrlList(input, normaliseRelayUrl);
    expect(list).toHaveLength(10);
    expect(list[0]).toBe('wss://a.example.com');
    expect(list.filter((u) => u === 'wss://a.example.com')).toHaveLength(1);
  });
  it('resolves hosts and rejects blocked addresses at connect time', async () => {
    const result = await new Promise<any>((resolve) =>
      safeLookup('localhost', {}, (err) => resolve(err))
    );
    expect(result).toBeInstanceOf(Error);
    expect(result.message).toBe('Blocked address');
    process.env.NOSTR_ALLOWED_PRIVATE_HOSTS = 'localhost';
    const ok = await new Promise<any>((resolve) =>
      safeLookup('localhost', {}, (err, address) => resolve({ err, address }))
    );
    expect(ok.err).toBeNull();
  });
});

describe('keys', () => {
  it('accepts hex (any case) and nsec', () => {
    const hex = Buffer.from(sk).toString('hex');
    expect(parseSecretKey(hex)).toEqual({ hex });
    expect(parseSecretKey(`  ${hex.toUpperCase()} `)).toEqual({ hex });
    expect(parseSecretKey(nip19.nsecEncode(sk))).toEqual({ hex });
  });
  it('rejects bad keys with a reason', () => {
    expect(parseSecretKey('')).toHaveProperty('error');
    expect(parseSecretKey('abcd')).toHaveProperty('error');
    expect(parseSecretKey('zz'.repeat(32))).toHaveProperty('error');
    // flip the last character to a different one, so the checksum breaks
    const nsec = nip19.nsecEncode(sk);
    expect(parseSecretKey(nsec.slice(0, -1) + (nsec.endsWith('q') ? 'p' : 'q'))).toHaveProperty('error');
    expect(parseSecretKey(nip19.npubEncode(pk))).toHaveProperty('error');
  });
});

describe('tags', () => {
  it('NIP-10: a direct reply has one root tag, a deeper reply root + reply', () => {
    expect(buildThreadTags({ rootId: 'r', authorPubkey: pk, relayHint: 'wss://a' })).toEqual([
      ['e', 'r', 'wss://a', 'root', pk],
      ['p', pk],
    ]);
    expect(buildThreadTags({ rootId: 'r', parentId: 'c1', authorPubkey: pk })).toEqual([
      ['e', 'r', '', 'root', pk],
      ['e', 'c1', '', 'reply', pk],
      ['p', pk],
    ]);
    expect(buildThreadTags({ rootId: 'r', parentId: 'r', authorPubkey: pk })).toHaveLength(2);
  });
  it('NIP-27 mentions become deduplicated p-tags', () => {
    const npub = nip19.npubEncode(pk);
    expect(mentionTags(`hi nostr:${npub} and again nostr:${npub} nostr:npub1bad`)).toEqual([['p', pk]]);
  });
  it('NIP-92 imeta', () => {
    expect(buildImetaTag({ url: 'https://b/x.png', mime: 'image/png', sha256: 'ab', size: 3, dim: '1x2', fallback: ['https://p/x.png'] })).toEqual([
      'imeta', 'url https://b/x.png', 'm image/png', 'x ab', 'size 3', 'dim 1x2', 'fallback https://p/x.png',
    ]);
  });
  it('release URL is a client neutral nevent with relay hints', () => {
    const id = 'a'.repeat(64);
    const url = releaseUrl({ id, author: pk, relays: ['wss://a.example.com', 'wss://b.example.com', 'wss://c.example.com', 'wss://d.example.com'] });
    expect(url.startsWith('https://njump.me/nevent1')).toBe(true);
    const decoded = nip19.decode(url.split('/').pop()!) as any;
    expect(decoded.data.id).toBe(id);
    expect(decoded.data.relays).toHaveLength(3);
    process.env.NOSTR_CLIENT_URL = 'https://primal.net/e/';
    expect(releaseUrl({ id, author: pk, relays: [] }).startsWith('https://primal.net/e/nevent1')).toBe(true);
    delete process.env.NOSTR_CLIENT_URL;
  });
});

describe('channel settings', () => {
  it('defaults for a channel with no stored settings keep the old behaviour', () => {
    for (const raw of [undefined, null, '', '[]', 'not json', '{"a":1}']) {
      expect(parseNostrSettings(raw)).toMatchObject({
        relayMode: 'own', relays: '', mediaMode: 'postiz', blossomMode: 'own',
        publishRelayList: false, publishBlossomList: false,
      });
    }
  });
  it('reads stored values and ignores invalid ones', () => {
    const stored = nostrDefaultAdditionalSettings().map((s) =>
      s.title === 'Relay mode' ? { ...s, value: 'both' } : s.title === 'Media storage' ? { ...s, value: 'bogus' } : s
    );
    const parsed = parseNostrSettings(JSON.stringify(stored));
    expect(parsed.relayMode).toBe('both');
    expect(parsed.mediaMode).toBe('postiz');
  });
});
