// The settings each "continue with" sign-in needs, as the backend providers
// (apps/backend/src/services/auth/providers) read them. A blank value counts
// as unset. WALLET needs none (the pages show it with billing).
const authProviderSettings: Record<string, string[]> = {
  GOOGLE: ['YOUTUBE_CLIENT_ID', 'YOUTUBE_CLIENT_SECRET'],
  GITHUB: ['GITHUB_CLIENT_ID', 'GITHUB_CLIENT_SECRET'],
  APPLE: [
    'APPLE_CLIENT_ID',
    'APPLE_TEAM_ID',
    'APPLE_KEY_ID',
    'APPLE_PRIVATE_KEY',
  ],
  // the pages also need NEYNAR_CLIENT_ID to show the button
  FARCASTER: ['NEYNAR_SECRET_KEY'],
  GENERIC: [
    'POSTIZ_OAUTH_AUTH_URL',
    'POSTIZ_OAUTH_CLIENT_ID',
    'POSTIZ_OAUTH_CLIENT_SECRET',
    'POSTIZ_OAUTH_TOKEN_URL',
    'POSTIZ_OAUTH_USERINFO_URL',
    'FRONTEND_URL',
  ],
  WALLET: [],
};

export const isAuthProviderConfigured = (
  provider: string,
  env: Record<string, string | undefined> = process.env
) => {
  const settings = authProviderSettings[provider?.toUpperCase()];
  if (!settings) {
    return false;
  }
  return settings.every((name) => !!(env[name] || '').trim());
};

// The sign-in providers the login and sign-up pages can show
export const configuredAuthProviders = (
  env: Record<string, string | undefined> = process.env
) => {
  return Object.keys(authProviderSettings).filter((provider) =>
    isAuthProviderConfigured(provider, env)
  );
};
