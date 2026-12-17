// nostr-tools ships ESM only dependencies jest can't load, the pool is only constructed
jest.mock('nostr-tools', () => ({ SimplePool: class {} }));

import {
  IntegrationManager,
  socialIntegrationList,
} from '@gitroom/nestjs-libraries/integrations/integration.manager';

const manager = new IntegrationManager();
const original = { ...process.env };

const provider = (identifier: string) =>
  socialIntegrationList.find((p) => p.identifier === identifier)!;

const configuration = (identifier: string) =>
  manager.getConfiguration(provider(identifier));

const setAll = (names: string[], value = 'value') =>
  names.forEach((name) => (process.env[name] = value));

// identifier -> the variables that must all be set
const SIMPLE: Record<string, string[]> = {
  reddit: ['REDDIT_CLIENT_ID', 'REDDIT_CLIENT_SECRET'],
  facebook: ['FACEBOOK_APP_ID', 'FACEBOOK_APP_SECRET'],
  instagram: ['FACEBOOK_APP_ID', 'FACEBOOK_APP_SECRET'],
  'instagram-standalone': ['INSTAGRAM_APP_ID', 'INSTAGRAM_APP_SECRET'],
  threads: ['THREADS_APP_ID', 'THREADS_APP_SECRET'],
  linkedin: ['LINKEDIN_CLIENT_ID', 'LINKEDIN_CLIENT_SECRET'],
  'linkedin-page': ['LINKEDIN_CLIENT_ID', 'LINKEDIN_CLIENT_SECRET'],
  youtube: ['YOUTUBE_CLIENT_ID', 'YOUTUBE_CLIENT_SECRET'],
  tiktok: ['TIKTOK_CLIENT_ID', 'TIKTOK_CLIENT_SECRET'],
  'tiktok-business': [
    'TIKTOK_BUSINESS_CLIENT_ID',
    'TIKTOK_BUSINESS_CLIENT_SECRET',
  ],
  pinterest: ['PINTEREST_CLIENT_ID', 'PINTEREST_CLIENT_SECRET'],
  dribbble: ['DRIBBBLE_CLIENT_ID', 'DRIBBBLE_CLIENT_SECRET'],
  discord: [
    'DISCORD_CLIENT_ID',
    'DISCORD_CLIENT_SECRET',
    'DISCORD_BOT_TOKEN_ID',
  ],
  slack: ['SLACK_ID', 'SLACK_SECRET'],
  kick: ['KICK_CLIENT_ID', 'KICK_SECRET'],
  twitch: ['TWITCH_CLIENT_ID', 'TWITCH_CLIENT_SECRET'],
  tumblr: ['TUMBLR_CLIENT_ID', 'TUMBLR_CLIENT_SECRET'],
  vk: ['VK_ID'],
  whop: ['WHOP_CLIENT_ID'],
  mewe: ['MEWE_APP_ID', 'MEWE_API_KEY'],
  telegram: ['TELEGRAM_TOKEN'],
  wrapcast: ['NEYNAR_SECRET_KEY', 'NEYNAR_APP_FID', 'NEYNAR_APP_MNEMONIC'],
  mastodon: ['MASTODON_CLIENT_ID', 'MASTODON_CLIENT_SECRET'],
};

// Providers that connect with no server side setup
const ALWAYS_READY = [
  'bluesky',
  'devto',
  'hashnode',
  'lemmy',
  'listmonk',
  'medium',
  'moltbook',
  'nostr',
  'skool',
  'truthsocial',
  'wordpress',
];

const ALL_VARIABLES = [
  ...Object.values(SIMPLE).flat(),
  'GOOGLE_GMB_CLIENT_ID',
  'GOOGLE_GMB_CLIENT_SECRET',
  'X_API_KEY',
  'X_API_SECRET',
  'X_CLIENT_ID',
  'X_CLIENT_SECRET',
  'X_OAUTH_VERSION',
  'HIDDEN_PROVIDERS',
];

describe('provider configuration', () => {
  beforeEach(() => {
    ALL_VARIABLES.forEach((name) => delete process.env[name]);
  });

  afterAll(() => {
    process.env = original;
  });

  it('decides every provider of the list', () => {
    const decided = new Set([
      ...Object.keys(SIMPLE),
      ...ALWAYS_READY,
      'x',
      'gmb',
    ]);
    expect(socialIntegrationList.map((p) => p.identifier).sort()).toEqual(
      [...decided].sort()
    );
  });

  describe.each(Object.entries(SIMPLE))('%s', (identifier, names) => {
    it('lists every missing variable when nothing is set', () => {
      expect(configuration(identifier)).toEqual({
        configured: false,
        missingEnv: names,
      });
    });

    it('is configured when all are set', () => {
      setAll(names);
      expect(configuration(identifier)).toEqual({
        configured: true,
        missingEnv: [],
      });
    });

    it.each(names)('is not configured without %s', (missing) => {
      setAll(names);
      delete process.env[missing];
      expect(configuration(identifier)).toEqual({
        configured: false,
        missingEnv: [missing],
      });
    });

    it.each(['', '   ', '\t'])('treats %j as unset', (empty) => {
      setAll(names);
      process.env[names[0]] = empty;
      expect(configuration(identifier).missingEnv).toEqual([names[0]]);
    });
  });

  it.each(ALWAYS_READY)('%s needs no setup', (identifier) => {
    expect(configuration(identifier)).toEqual({
      configured: true,
      missingEnv: [],
    });
  });

  describe('x', () => {
    it('uses the OAuth 1.0a keys by default', () => {
      expect(configuration('x').missingEnv).toEqual([
        'X_API_KEY',
        'X_API_SECRET',
      ]);
      setAll(['X_API_KEY', 'X_API_SECRET']);
      expect(configuration('x').configured).toBe(true);
    });

    it('ignores the OAuth 2.0 keys without X_OAUTH_VERSION=2', () => {
      setAll(['X_CLIENT_ID', 'X_CLIENT_SECRET']);
      expect(configuration('x').configured).toBe(false);
    });

    it('uses the OAuth 2.0 keys with X_OAUTH_VERSION=2', () => {
      process.env.X_OAUTH_VERSION = '2';
      expect(configuration('x').missingEnv).toEqual([
        'X_CLIENT_ID',
        'X_CLIENT_SECRET',
      ]);
      setAll(['X_CLIENT_ID', 'X_CLIENT_SECRET']);
      expect(configuration('x').configured).toBe(true);
    });

    it('ignores the OAuth 1.0a keys with X_OAUTH_VERSION=2', () => {
      process.env.X_OAUTH_VERSION = '2';
      setAll(['X_API_KEY', 'X_API_SECRET']);
      expect(configuration('x').configured).toBe(false);
    });

    it('treats empty strings as unset', () => {
      setAll(['X_API_KEY', 'X_API_SECRET'], '');
      expect(configuration('x').missingEnv).toEqual([
        'X_API_KEY',
        'X_API_SECRET',
      ]);
    });
  });

  describe('gmb', () => {
    it('lists the GMB variables when nothing is set', () => {
      expect(configuration('gmb')).toEqual({
        configured: false,
        missingEnv: ['GOOGLE_GMB_CLIENT_ID', 'GOOGLE_GMB_CLIENT_SECRET'],
      });
    });

    it('is configured with its own credentials', () => {
      setAll(['GOOGLE_GMB_CLIENT_ID', 'GOOGLE_GMB_CLIENT_SECRET']);
      expect(configuration('gmb').configured).toBe(true);
    });

    it('falls back to the YouTube credentials', () => {
      setAll(['YOUTUBE_CLIENT_ID', 'YOUTUBE_CLIENT_SECRET']);
      expect(configuration('gmb')).toEqual({
        configured: true,
        missingEnv: [],
      });
    });

    it('falls back for the id and the secret independently', () => {
      setAll(['GOOGLE_GMB_CLIENT_ID', 'YOUTUBE_CLIENT_SECRET']);
      expect(configuration('gmb').configured).toBe(true);
    });

    it('reports the alternative that is closest to complete', () => {
      process.env.YOUTUBE_CLIENT_ID = 'id';
      expect(configuration('gmb').missingEnv).toEqual([
        'YOUTUBE_CLIENT_SECRET',
      ]);
    });

    it('ignores an empty GMB id when YouTube is set', () => {
      process.env.GOOGLE_GMB_CLIENT_ID = '';
      setAll(['YOUTUBE_CLIENT_ID', 'YOUTUBE_CLIENT_SECRET']);
      expect(configuration('gmb').configured).toBe(true);
    });
  });
});

describe('getAllIntegrations', () => {
  beforeEach(() => {
    ALL_VARIABLES.forEach((name) => delete process.env[name]);
  });

  it('adds configured and missingEnv to every provider, keeping the rest', async () => {
    const { social } = await manager.getAllIntegrations();

    expect(social).toHaveLength(socialIntegrationList.length);
    for (const item of social) {
      expect(typeof item.configured).toBe('boolean');
      expect(Array.isArray(item.missingEnv)).toBe(true);
      expect(item.configured).toBe(item.missingEnv.length === 0);
      expect(typeof item.name).toBe('string');
      expect(typeof item.identifier).toBe('string');
      expect(typeof item.isWeb3).toBe('boolean');
      expect(typeof item.isChromeExtension).toBe('boolean');
      expect(typeof item.isExternal).toBe('boolean');
    }
  });

  it('keeps the order of the providers', async () => {
    const { social } = await manager.getAllIntegrations();
    expect(social.map((p) => p.identifier)).toEqual(
      socialIntegrationList.map((p) => p.identifier)
    );
  });

  it('only returns variable names, never values', async () => {
    process.env.REDDIT_CLIENT_ID = 'super-secret-value';
    const { social } = await manager.getAllIntegrations();
    expect(JSON.stringify(social)).not.toContain('super-secret-value');
    expect(social.find((p) => p.identifier === 'reddit')!.missingEnv).toEqual([
      'REDDIT_CLIENT_SECRET',
    ]);
  });

  it('flips to configured once the variables are set', async () => {
    setAll(SIMPLE.reddit);
    const { social } = await manager.getAllIntegrations();
    expect(social.find((p) => p.identifier === 'reddit')).toMatchObject({
      configured: true,
      missingEnv: [],
      docsUrl: 'https://docs.postiz.com/providers/reddit',
    });
  });

  it('links the docs page of the provider only when it has one', async () => {
    const { social } = await manager.getAllIntegrations();
    const docs = (identifier: string) =>
      (social.find((p) => p.identifier === identifier) as any).docsUrl;
    expect(docs('gmb')).toBe(
      'https://docs.postiz.com/providers/google-my-business'
    );
    expect(docs('wrapcast')).toBe(
      'https://docs.postiz.com/providers/farcaster'
    );
    expect(docs('x')).toBeUndefined();
  });

  it('still hides the hidden providers', async () => {
    process.env.HIDDEN_PROVIDERS = 'reddit, x';
    const { social } = await manager.getAllIntegrations();
    expect(social.map((p) => p.identifier)).not.toContain('reddit');
    expect(social.map((p) => p.identifier)).not.toContain('x');
  });
});
