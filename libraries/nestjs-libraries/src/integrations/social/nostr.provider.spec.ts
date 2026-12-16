import { generateSecretKey, getPublicKey, nip19 } from 'nostr-tools';

jest.mock('@gitroom/nestjs-libraries/integrations/social/nostr/nostr.relay', () => ({
  ...jest.requireActual('@gitroom/nestjs-libraries/integrations/social/nostr/nostr.relay'),
  publishEvent: jest.fn(),
  loadRelayList: jest.fn(),
  loadServerList: jest.fn(),
  loadProfile: jest.fn(),
}));
jest.mock('@gitroom/nestjs-libraries/integrations/social/nostr/nostr.blossom', () => ({
  ...jest.requireActual('@gitroom/nestjs-libraries/integrations/social/nostr/nostr.blossom'),
  uploadWithFallback: jest.fn(),
}));
jest.mock('@gitroom/helpers/auth/auth.service', () => ({
  AuthService: {
    signJWT: (v: any) => JSON.stringify(v),
    verifyJWT: (t: string) => JSON.parse(t),
  },
}));

import * as relay from '@gitroom/nestjs-libraries/integrations/social/nostr/nostr.relay';
import * as blossom from '@gitroom/nestjs-libraries/integrations/social/nostr/nostr.blossom';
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

  const withSettings = (provider: NostrProvider, values: Record<string, any>) =>
    provider.defaultAdditionalSettings().map((s) => (s.title in values ? { ...s, value: values[s.title] } : s));
  const integration = { token } as any;

  it('does nothing on save when no list should be published', async () => {
    const provider = new NostrProvider();
    const settings = provider.defaultAdditionalSettings();
    expect(await provider.applyAdditionalSettings(integration, settings)).toBe(settings);
    expect(relay.loadRelayList).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
  });

  it('never merges into a relay list it could not load (would wipe it)', async () => {
    (relay.loadRelayList as jest.Mock).mockResolvedValue({ entries: [], answered: false, stale: false });
    const provider = new NostrProvider();
    const settings = withSettings(provider, { Relays: 'wss://mine.example.com', 'Publish relay list (kind 10002)': true });
    await expect(provider.applyAdditionalSettings(integration, settings)).rejects.toThrow(/Could not load the current relay list/);
    expect(publish).not.toHaveBeenCalled();
  });

  it('publishes the merged relay list once and switches the toggle off', async () => {
    (relay.loadRelayList as jest.Mock).mockResolvedValue({
      entries: [{ url: 'wss://existing.example.com', read: true, write: false }],
      answered: true,
      stale: false,
    });
    const provider = new NostrProvider();
    const settings = withSettings(provider, { Relays: 'wss://mine.example.com', 'Publish relay list (kind 10002)': true });
    const saved = await provider.applyAdditionalSettings(integration, settings);
    const event = publish.mock.calls[0][1];
    expect(event.kind).toBe(10002);
    expect(event.tags).toEqual([['r', 'wss://existing.example.com', 'read'], ['r', 'wss://mine.example.com']]);
    expect(saved.find((s) => s.title === 'Publish relay list (kind 10002)')!.value).toBe(false);
    expect(saved.find((s) => s.title === 'Relays')!.value).toBe('wss://mine.example.com');
  });

  it('does not publish lists or touch storage when posting', async () => {
    const provider = new NostrProvider();
    const settings = withSettings(provider, { Relays: 'wss://mine.example.com', 'Publish relay list (kind 10002)': true });
    await provider.post(pk, token, [{ id: 'p', message: 'x', settings: {} }], { additionalSettings: JSON.stringify(settings) } as any);
    expect(publish).toHaveBeenCalledTimes(1);
    expect(publish.mock.calls[0][1].kind).toBe(1);
  });

  it('fails a Blossom-only post when no server takes the file, instead of linking Postiz', async () => {
    jest.spyOn(NostrProvider.prototype as any, 'readOrFetch').mockResolvedValue(Buffer.from('img'));
    (blossom.uploadWithFallback as jest.Mock).mockRejectedValue(new Error('No Blossom server accepted the upload'));
    const provider = new NostrProvider();
    const settings = withSettings(provider, { 'Media storage': 'blossom', 'Blossom servers': 'https://b.example.com' });
    const post = [{ id: 'p', message: 'x', settings: {}, media: [{ path: 'https://piz.example.com/uploads/a.png', type: 'image' }] }] as any;
    await expect(provider.post(pk, token, post, { additionalSettings: JSON.stringify(settings) } as any)).rejects.toThrow(/Could not store media on Blossom/);
    expect(publish).not.toHaveBeenCalled();
  });

  it('keeps the Postiz link in "both" mode when the upload fails', async () => {
    jest.spyOn(NostrProvider.prototype as any, 'readOrFetch').mockResolvedValue(Buffer.from('img'));
    (blossom.uploadWithFallback as jest.Mock).mockRejectedValue(new Error('down'));
    const provider = new NostrProvider();
    const settings = withSettings(provider, { 'Media storage': 'both', 'Blossom servers': 'https://b.example.com' });
    const post = [{ id: 'p', message: 'x', settings: {}, media: [{ path: 'https://piz.example.com/uploads/a.png', type: 'image' }] }] as any;
    await provider.post(pk, token, post, { additionalSettings: JSON.stringify(settings) } as any);
    expect(publish.mock.calls[0][1].content).toContain('https://piz.example.com/uploads/a.png');
  });
});

