import { generateSecretKey, getPublicKey, nip19 } from 'nostr-tools';

jest.mock('@gitroom/nestjs-libraries/integrations/social/nostr/nostr.relay', () => ({
  ...jest.requireActual('@gitroom/nestjs-libraries/integrations/social/nostr/nostr.relay'),
  publishEvent: jest.fn(),
  loadRelayList: jest.fn(),
  loadServerList: jest.fn(),
  loadProfile: jest.fn(),
}));
jest.mock('@gitroom/nestjs-libraries/upload/upload.factory', () => ({ UploadFactory: { createStorage: jest.fn() } }));
jest.mock('@gitroom/helpers/auth/auth.service', () => ({
  AuthService: {
    signJWT: (v: any) => JSON.stringify(v),
    verifyJWT: (t: string) => JSON.parse(t),
  },
}));

import * as relay from '@gitroom/nestjs-libraries/integrations/social/nostr/nostr.relay';
import { NostrProvider } from './nostr.provider';

const sk = generateSecretKey();
const hex = Buffer.from(sk).toString('hex');
const pk = getPublicKey(sk);
const token = JSON.stringify({ password: hex });
const publish = relay.publishEvent as jest.Mock;

beforeEach(() => {
  jest.resetAllMocks();
  publish.mockImplementation(async (relays: string[]) =>
    relays.map((r, i) => ({ relay: r, ok: i === 0, reason: i === 0 ? '' : 'nope' }))
  );
});

describe('NostrProvider', () => {
  it('returns the signed event id and a neutral nevent link, existing channels use default relays', async () => {
    const [res] = await new NostrProvider().post(pk, token, [{ id: 'p1', message: 'hello', settings: {} }], {
      additionalSettings: '[]',
    } as any);
    const [relays, event] = publish.mock.calls[0];
    expect(relays).toEqual(expect.arrayContaining(['wss://nos.lol', 'wss://relay.damus.io']));
    expect(res.postId).toBe(event.id);
    expect(event.pubkey).toBe(pk);
    expect(res.releaseURL).toMatch(/^https:\/\/njump\.me\/nevent1/);
    expect((nip19.decode(res.releaseURL.split('/').pop()!) as any).data.relays).toEqual([relays[0]]);
  });

  it('propagates the failure when no relay accepts the event', async () => {
    publish.mockRejectedValue(new Error('No relay accepted Nostr event'));
    await expect(
      new NostrProvider().post(pk, token, [{ id: 'p1', message: 'x', settings: {} }], {} as any)
    ).rejects.toThrow('No relay accepted');
  });

  it('threads comments with NIP-10 root/reply tags', async () => {
    await new NostrProvider().comment(pk, 'root1', 'prev1', token, [{ id: 'c', message: 'c', settings: {} }], {} as any);
    const event = publish.mock.calls[0][1];
    expect(event.tags.filter((t: string[]) => t[0] === 'e').map((t: string[]) => [t[1], t[3]])).toEqual([
      ['root1', 'root'],
      ['prev1', 'reply'],
    ]);
  });

  it('accepts an nsec at connect time and stores the hex key; rejects garbage', async () => {
    (relay.loadRelayList as jest.Mock).mockResolvedValue({ entries: [] });
    (relay.loadProfile as jest.Mock).mockResolvedValue({ name: 'jack' });
    const code = (password: string) => Buffer.from(JSON.stringify({ password })).toString('base64');
    const ok: any = await new NostrProvider().authenticate({ code: code(nip19.nsecEncode(sk)), codeVerifier: '' });
    expect(ok.id).toBe(pk);
    expect(JSON.parse(ok.accessToken)).toEqual({ password: hex });
    expect(await new NostrProvider().authenticate({ code: code('nope'), codeVerifier: '' })).toEqual(expect.any(String));
  });

  it('loads relays from Nostr per the channel mode (write relays only)', async () => {
    (relay.loadRelayList as jest.Mock).mockResolvedValue({
      entries: [
        { url: 'wss://w.example.com', read: false, write: true },
        { url: 'wss://r.example.com', read: true, write: false },
      ],
    });
    const provider = new NostrProvider();
    const settings = provider.defaultAdditionalSettings().map((s) => (s.title === 'Relay mode' ? { ...s, value: 'load' } : s));
    await provider.post(pk, token, [{ id: 'p', message: 'x', settings: {} }], { additionalSettings: JSON.stringify(settings) } as any);
    expect(publish.mock.calls[0][0]).toEqual(['wss://w.example.com']);
  });

  it('rejects invalid channel settings with a message', async () => {
    const provider = new NostrProvider();
    const bad = provider.defaultAdditionalSettings().map((s) => (s.title === 'Relays' ? { ...s, value: 'ws://nope.example.com' } : s));
    expect(await provider.validateAdditionalSettings(bad)).toMatch(/Relays must be wss/);
    expect(await provider.validateAdditionalSettings(provider.defaultAdditionalSettings())).toBeUndefined();
  });
});
