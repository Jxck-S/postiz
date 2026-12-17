// The settings helpers of the login and sign-up pages live in
// libraries/helpers, which has no test setup of its own
import {
  configuredAuthProviders,
  isAuthProviderConfigured,
} from '@gitroom/helpers/utils/auth.providers.configured';
import { isTruthyEnv } from '@gitroom/helpers/utils/is.truthy.env';

describe('isTruthyEnv', () => {
  it.each(['true', 'TRUE', ' True ', '1', 'yes', 'YES'])('%p is on', (v) => {
    expect(isTruthyEnv(v)).toBe(true);
  });

  it.each([undefined, '', ' ', 'false', '0', 'no', 'on', 'truthy'])(
    '%p is off',
    (v) => {
      expect(isTruthyEnv(v)).toBe(false);
    }
  );
});

describe('isAuthProviderConfigured', () => {
  const REQUIRED: Record<string, string[]> = {
    GOOGLE: ['YOUTUBE_CLIENT_ID', 'YOUTUBE_CLIENT_SECRET'],
    GITHUB: ['GITHUB_CLIENT_ID', 'GITHUB_CLIENT_SECRET'],
    APPLE: [
      'APPLE_CLIENT_ID',
      'APPLE_TEAM_ID',
      'APPLE_KEY_ID',
      'APPLE_PRIVATE_KEY',
    ],
    FARCASTER: ['NEYNAR_SECRET_KEY'],
    GENERIC: [
      'POSTIZ_OAUTH_AUTH_URL',
      'POSTIZ_OAUTH_CLIENT_ID',
      'POSTIZ_OAUTH_CLIENT_SECRET',
      'POSTIZ_OAUTH_TOKEN_URL',
      'POSTIZ_OAUTH_USERINFO_URL',
      'FRONTEND_URL',
    ],
  };
  const all = (names: string[], value = 'value') =>
    Object.fromEntries(names.map((name) => [name, value]));

  describe.each(Object.entries(REQUIRED))('%s', (provider, names) => {
    it('is configured when every setting is set', () => {
      expect(isAuthProviderConfigured(provider, all(names))).toBe(true);
    });

    it('accepts the provider name in any case', () => {
      expect(
        isAuthProviderConfigured(provider.toLowerCase(), all(names))
      ).toBe(true);
    });

    it.each(names)('is not configured without %s', (missing) => {
      const env = all(names);
      delete env[missing];
      expect(isAuthProviderConfigured(provider, env)).toBe(false);
    });

    it.each(names)('treats a blank %s as unset', (blank) => {
      expect(
        isAuthProviderConfigured(provider, { ...all(names), [blank]: '  ' })
      ).toBe(false);
    });
  });

  it('needs nothing for WALLET', () => {
    expect(isAuthProviderConfigured('WALLET', {})).toBe(true);
  });

  it('refuses an unknown provider', () => {
    expect(isAuthProviderConfigured('LOCAL', {})).toBe(false);
    expect(isAuthProviderConfigured('NOPE', all(['NOPE']))).toBe(false);
  });
});

describe('configuredAuthProviders', () => {
  it('lists only WALLET with nothing set', () => {
    expect(configuredAuthProviders({})).toEqual(['WALLET']);
  });

  it('lists the providers whose settings are complete', () => {
    expect(
      configuredAuthProviders({
        YOUTUBE_CLIENT_ID: 'id',
        YOUTUBE_CLIENT_SECRET: 'secret',
        GITHUB_CLIENT_ID: 'id',
        APPLE_CLIENT_ID: 'id',
      })
    ).toEqual(['GOOGLE', 'WALLET']);
  });
});
