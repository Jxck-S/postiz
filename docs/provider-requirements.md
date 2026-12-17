# Provider server requirements

The Add channel screen splits providers into ready ones and a **Needs setup**
section. A provider is *configured* when the app credentials it needs on the
server are set. The check is declarative: a provider states what it needs and
`IntegrationManager.getConfiguration()` evaluates it.

## Declaring requirements

Add `requiredEnv()` to the provider. It returns alternatives, the provider is
configured when **every variable of at least one group** is set:

```ts
export class RedditProvider extends SocialAbstract implements SocialProvider {
  identifier = 'reddit';
  requiredEnv() {
    return [['REDDIT_CLIENT_ID', 'REDDIT_CLIENT_SECRET']];
  }
  docsSlug = 'reddit'; // docs.postiz.com/providers/reddit, only when the page exists
}
```

- Alternatives are more groups, e.g. Google My Business accepts its own
  `GOOGLE_GMB_*` credentials or the `YOUTUBE_*` ones.
- `requiredEnv()` is evaluated on every call, so it may depend on other
  variables (X returns the OAuth 2.0 keys when `X_OAUTH_VERSION=2`, the OAuth
  1.0a keys otherwise).
- A provider with no `requiredEnv()` (Nostr, Bluesky, Lemmy, WordPress, ...) is
  always ready.
- Empty and whitespace-only values count as unset.
- Only list credentials without which connecting is impossible. Never list
  optional or feature variables (`FRONTEND_URL`, `DISABLE_*`, storage
  settings, variables with a default such as `MASTODON_URL`).

## What it drives

- `GET /integrations` adds `configured`, `missingEnv` (variable **names**, never
  values) and, when the provider has `docsSlug`, `docsUrl` to every provider.
- `GET /integrations/social/:integration` answers `400` with the missing names
  for a provider that is not configured, instead of redirecting to a broken URL.
- The Add channel screen greys unconfigured providers out, shows the missing
  names on hover or tap and links the docs page.

## Tests

```
pnpm exec jest -c libraries/nestjs-libraries/jest.config.ts
```

`integration.manager.spec.ts` lists the rule of every provider and fails when a
new provider is added without a decision.
