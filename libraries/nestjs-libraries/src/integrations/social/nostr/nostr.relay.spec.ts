import { WebSocketServer } from 'ws';
import { AddressInfo } from 'net';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools';
import {
  clearNostrCache,
  loadRelayList,
  publishEvent,
  queryRelay,
} from './nostr.relay';

const sk = generateSecretKey();
const pk = getPublicKey(sk);
const note = () =>
  finalizeEvent({ kind: 1, content: 'hi', tags: [], created_at: Math.floor(Date.now() / 1000) }, sk);

type Behaviour = (ws: any, message: any[], server: WebSocketServer) => void;
const servers: WebSocketServer[] = [];

// A local mock relay: no real network involved
const relay = async (behaviour: Behaviour) => {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise((r) => server.on('listening', r));
  server.on('connection', (ws) =>
    ws.on('message', (data) => behaviour(ws, JSON.parse(data.toString()), server))
  );
  servers.push(server);
  return `ws://127.0.0.1:${(server.address() as AddressInfo).port}`;
};

const okRelay = (ok: boolean, reason = '') =>
  relay((ws, m) => m[0] === 'EVENT' && ws.send(JSON.stringify(['OK', m[1].id, ok, reason])));

beforeAll(() => {
  process.env.NOSTR_ALLOW_INSECURE_WS = 'true';
  process.env.NOSTR_ALLOWED_PRIVATE_HOSTS = '127.0.0.1';
});
afterEach(() => clearNostrCache());
afterAll(async () => {
  await Promise.all(servers.map((s) => new Promise((r) => { s.clients.forEach((c) => c.terminate()); s.close(r); })));
});

describe('publishEvent', () => {
  it('succeeds with one OK=true among failures and reports every relay', async () => {
    const good = await okRelay(true);
    const rejecting = await okRelay(false, 'blocked: nope');
    const silent = await relay(() => undefined);
    const event = note();
    const results = await publishEvent([good, rejecting, silent], event, { timeoutMs: 500 });
    expect(results.find((r) => r.relay === good)).toMatchObject({ ok: true });
    expect(results.find((r) => r.relay === rejecting)).toMatchObject({ ok: false, reason: 'blocked: nope' });
    expect(results.find((r) => r.relay === silent)).toMatchObject({ ok: false, reason: 'timeout' });
  });

  it('throws when no relay accepts (rate limited, rejected, down)', async () => {
    const limited = await okRelay(false, 'rate-limited: slow down');
    const down = 'ws://127.0.0.1:1';
    await expect(publishEvent([limited, down], note(), { timeoutMs: 500 })).rejects.toThrow(/No relay accepted/);
  });

  it('ignores OK messages for other events', async () => {
    const wrong = await relay((ws, m) => m[0] === 'EVENT' && ws.send(JSON.stringify(['OK', 'f'.repeat(64), true, ''])));
    await expect(publishEvent([wrong], note(), { timeoutMs: 300 })).rejects.toThrow(/timeout/);
  });

  it('answers a NIP-42 challenge and retries after auth-required', async () => {
    let authed = false;
    const url = await relay((ws, m) => {
      if (m[0] === 'EVENT') {
        if (authed) return ws.send(JSON.stringify(['OK', m[1].id, true, '']));
        ws.send(JSON.stringify(['OK', m[1].id, false, 'auth-required: sign in']));
      } else if (m[0] === 'AUTH') {
        authed = m[1].kind === 22242 && m[1].tags.some((t: string[]) => t[0] === 'challenge' && t[1] === 'c1');
      }
    });
    // the relay sends its challenge on connect: patch by wrapping the server
    const server = servers[servers.length - 1];
    server.on('connection', (ws) => ws.send(JSON.stringify(['AUTH', 'c1'])));
    const results = await publishEvent([url], note(), { secretKey: sk, timeoutMs: 1000 });
    expect(results[0].ok).toBe(true);
    expect(authed).toBe(true);
  });

  it('closes every socket, even for relays that never answer', async () => {
    const silent = await relay(() => undefined);
    const server = servers[servers.length - 1];
    await publishEvent([await okRelay(true), silent], note(), { timeoutMs: 300 });
    await new Promise((r) => setTimeout(r, 100));
    expect(server.clients.size).toBe(0);
  });
});

describe('lookups', () => {
  const list = (created_at: number, url: string, key = sk) =>
    finalizeEvent({ kind: 10002, created_at, content: '', tags: [['r', url]] }, key);

  it('uses the newest valid relay list and drops forged events', async () => {
    const forged = { ...list(900, 'wss://evil.example.com'), sig: 'a'.repeat(128) };
    const events = [list(100, 'wss://old.example.com'), list(200, 'wss://new.example.com'), forged, list(999, 'wss://foreign.example.com', generateSecretKey())];
    const a = await relay((ws, m) => m[0] === 'REQ' && (events.slice(0, 2).forEach((e) => ws.send(JSON.stringify(['EVENT', m[1], e]))), ws.send(JSON.stringify(['EOSE', m[1]]))));
    const b = await relay((ws, m) => m[0] === 'REQ' && (events.slice(2).forEach((e) => ws.send(JSON.stringify(['EVENT', m[1], e]))), ws.send(JSON.stringify(['EOSE', m[1]]))));
    const { entries } = await loadRelayList(pk, [a, b]);
    expect(entries).toEqual([{ url: 'wss://new.example.com', read: true, write: true }]);
  });

  it('keeps events received before a relay times out and survives dead relays', async () => {
    const e = list(5, 'wss://kept.example.com');
    const slow = await relay((ws, m) => m[0] === 'REQ' && ws.send(JSON.stringify(['EVENT', m[1], e])));
    const events = await queryRelay(slow, { kinds: [10002], authors: [pk] }, { timeoutMs: 300 });
    expect(events).toHaveLength(1);
    expect(await queryRelay('ws://127.0.0.1:1', {}, { timeoutMs: 300 })).toEqual([]);
  });

  it('refuses private relays that are not allowlisted', async () => {
    const saved = process.env.NOSTR_ALLOWED_PRIVATE_HOSTS;
    process.env.NOSTR_ALLOWED_PRIVATE_HOSTS = '';
    const url = await okRelay(true);
    expect(await queryRelay(url, {}, { timeoutMs: 300 })).toEqual([]);
    await expect(publishEvent([url], note(), { timeoutMs: 300 })).rejects.toThrow(/Blocked or invalid/);
    process.env.NOSTR_ALLOWED_PRIVATE_HOSTS = saved;
  });

  describe('refreshing over time', () => {
    const serve = (getEvent: () => any) =>
      relay((ws, m) => {
        if (m[0] !== 'REQ') return;
        const e = getEvent();
        if (e) ws.send(JSON.stringify(['EVENT', m[1], e]));
        ws.send(JSON.stringify(['EOSE', m[1]]));
      });
    let now = Date.now();
    beforeEach(() => {
      now = Date.now();
      jest.spyOn(Date, 'now').mockImplementation(() => now);
    });
    afterEach(() => jest.restoreAllMocks());

    it('looks the list up again once the cached copy is five minutes old', async () => {
      let current = list(100, 'wss://first.example.com');
      const url = await serve(() => current);
      expect((await loadRelayList(pk, [url])).entries[0].url).toBe('wss://first.example.com');
      current = list(200, 'wss://second.example.com');
      now += 60_000;
      expect((await loadRelayList(pk, [url])).entries[0].url).toBe('wss://first.example.com');
      now += 5 * 60_000;
      expect((await loadRelayList(pk, [url])).entries[0].url).toBe('wss://second.example.com');
    });

    it('never caches a lookup no relay answered, and falls back to the last list seen', async () => {
      const url = await serve(() => list(100, 'wss://known.example.com'));
      await loadRelayList(pk, [url]);
      now += 10 * 60_000;
      const down = await loadRelayList(pk, ['ws://127.0.0.1:1']);
      expect(down).toMatchObject({ answered: false, stale: true });
      expect(down.entries[0].url).toBe('wss://known.example.com');

      clearNostrCache();
      const nothing = await loadRelayList(pk, ['ws://127.0.0.1:1']);
      expect(nothing).toMatchObject({ answered: false, stale: false, entries: [] });
      // the failure was not cached: a relay that answers now is used at once
      expect((await loadRelayList(pk, [url])).answered).toBe(true);
    });

    it('stops using a stale list after a day', async () => {
      const url = await serve(() => list(100, 'wss://known.example.com'));
      await loadRelayList(pk, [url]);
      now += 25 * 60 * 60_000;
      expect(await loadRelayList(pk, ['ws://127.0.0.1:1'])).toMatchObject({ answered: false, stale: false, entries: [] });
    });

    it('does not go back to an older list when a relay lags behind', async () => {
      let current = list(200, 'wss://new.example.com');
      const url = await serve(() => current);
      await loadRelayList(pk, [url]);
      current = list(100, 'wss://old.example.com');
      expect((await loadRelayList(pk, [url], { force: true })).entries[0].url).toBe('wss://new.example.com');
    });

    it('treats a relay that answers with no list as an answer (account has none)', async () => {
      const url = await serve(() => undefined);
      expect(await loadRelayList(pk, [url])).toMatchObject({ answered: true, entries: [] });
    });
  });
});

