import { generateSecretKey, getPublicKey, verifyEvent } from 'nostr-tools';
import {
  blossomAuthorization,
  readDescriptor,
  sha256Hex,
  uploadWithFallback,
} from './nostr.blossom';

const sk = generateSecretKey();
const bytes = Buffer.from('hello blossom');
const hash = sha256Hex(bytes);

const decode = (header: string) => {
  const token = header.replace(/^Nostr /, '').replace(/-/g, '+').replace(/_/g, '/');
  return JSON.parse(Buffer.from(token, 'base64').toString());
};

describe('Blossom auth (BUD-01/02)', () => {
  it('signs a kind 24242 event with t, x and expiration and no server tag', () => {
    const event = decode(blossomAuthorization(sk, 'upload', hash, { now: 1_000 }));
    expect(verifyEvent(event)).toBe(true);
    expect(event.kind).toBe(24242);
    expect(event.pubkey).toBe(getPublicKey(sk));
    expect(event.tags).toEqual([['t', 'upload'], ['x', hash], ['expiration', '1300']]);
  });
  it('has a url-safe unpadded variant', () => {
    const header = blossomAuthorization(sk, 'upload', hash, { urlSafe: true });
    expect(header).not.toMatch(/[+/=]/);
    expect(verifyEvent(decode(header))).toBe(true);
  });
});

describe('descriptor sha256 check', () => {
  it('accepts a matching descriptor and rejects mismatches / bad urls', () => {
    expect(readDescriptor({ url: 'https://b.example.com/x', sha256: hash.toUpperCase() }, hash, 's')).toMatchObject({ url: 'https://b.example.com/x' });
    expect(() => readDescriptor({ url: 'https://b.example.com/x', sha256: 'b'.repeat(64) }, hash, 's')).toThrow(/different sha256/);
    expect(() => readDescriptor({ url: 'javascript:alert(1)', sha256: hash }, hash, 's')).toThrow(/blob url/);
    expect(() => readDescriptor({}, hash, 's')).toThrow();
  });
});

describe('upload with fallback, verification and mirror', () => {
  const realFetch = global.fetch;
  afterEach(() => {
    global.fetch = realFetch;
  });

  const json = (body: any, status = 200, headers: any = {}) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

  it('falls back to the next server when one fails or lies about the hash', async () => {
    const calls: string[] = [];
    global.fetch = jest.fn(async (url: any, init: any) => {
      calls.push(`${init.method} ${url}`);
      if (String(url).startsWith('https://a.example.com')) return json({}, 500);
      if (String(url).startsWith('https://b.example.com')) return json({ url: 'https://b.example.com/x', sha256: 'c'.repeat(64) });
      return json({ url: 'https://c.example.com/x', sha256: hash });
    }) as any;

    const result = await uploadWithFallback(['https://a.example.com', 'https://b.example.com', 'https://c.example.com'], bytes, 'text/plain', sk);
    expect(result).toMatchObject({ url: 'https://c.example.com/x', server: 'https://c.example.com' });
    expect(calls.filter((c) => c.endsWith('/upload'))).toHaveLength(3); // a (500), b (wrong hash), c ok
  });

  it('retries once with the url-safe token on 401', async () => {
    const auth: string[] = [];
    global.fetch = jest.fn(async (_url: any, init: any) => {
      auth.push(init.headers.Authorization);
      return auth.length === 1 ? json({}, 401, { 'x-reason': 'bad token' }) : json({ url: 'https://a.example.com/x', sha256: hash });
    }) as any;
    await uploadWithFallback(['https://a.example.com'], bytes, 'text/plain', sk);
    expect(auth).toHaveLength(2);
    expect(auth[1]).not.toMatch(/[+/=]$/);
  });

  it('mirrors to the other servers (BUD-04) without failing the upload', async () => {
    const mirrored: string[] = [];
    global.fetch = jest.fn(async (url: any, init: any) => {
      if (String(url).endsWith('/mirror')) {
        mirrored.push(`${url} ${init.body}`);
        return json({}, 500);
      }
      return json({ url: 'https://a.example.com/x', sha256: hash });
    }) as any;
    await uploadWithFallback(['https://a.example.com', 'https://b.example.com'], bytes, 'text/plain', sk, true);
    expect(mirrored).toEqual([`https://b.example.com/mirror {"url":"https://a.example.com/x"}`]);
  });

  it('throws when every server fails and refuses non-https/private servers', async () => {
    global.fetch = jest.fn(async () => json({}, 500)) as any;
    await expect(uploadWithFallback(['https://a.example.com'], bytes, 'text/plain', sk)).rejects.toThrow(/No Blossom server/);
    await expect(uploadWithFallback(['http://a.example.com', 'https://127.0.0.1'], bytes, 'text/plain', sk)).rejects.toThrow(/not allowed/);
  });
});
