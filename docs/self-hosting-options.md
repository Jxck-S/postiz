# Self-hosting options for the login and sign-up pages

All of these are read by the server on each request (the auth pages are
`force-dynamic`), so changing them only needs a restart of the frontend and
backend, not a rebuild.

## `DISABLE_REGISTRATION`

Only the exact value `true` turns it on, as the backend checks it.

The backend (`AuthService.canRegister`) then refuses to create an account:

- with email and password, including when the person follows a team invite
  (an invite only adds an **existing** account to the organization when it
  signs in);
- with a "continue with" sign-in (Google, GitHub, Apple, Farcaster, wallet)
  for someone who has no account yet. People who already have an account keep
  signing in with it.

Two cases still create accounts:

- the generic OIDC sign-in (`POSTIZ_GENERIC_OAUTH`), for instances whose
  identity provider decides who may sign in;
- the first user of an empty instance (no organization yet), so a new
  instance can be set up with registration already disabled.

On the frontend, when `GET /auth/can-register` answers no:

- `/auth` (the sign-up page) redirects to `/auth/login`, keeping the query
  string (for example `returnUrl`). The return from a "continue with"
  sign-in (`/auth?provider=...`) is not redirected, so existing accounts sign
  in and the backend decides about new ones.
- The login page hides its "Don't have an account? Sign up" link.

Invite links (`/auth?org=...`) keep working: the invite is stored in a cookie
first, then the person lands on the login page and joins the organization
when they sign in.

## `DISABLE_AUTH_MARKETING`

`true`, `1` or `yes` (any case) hides the panel next to the login and
sign-up forms (the "20,000+ Entrepreneurs" headline and the testimonials) and
centers the form card, at most 600px wide, on wide screens. Unset, the pages
are unchanged.

## "Continue with" buttons

A sign-in button is shown only when the settings its backend provider needs
are all set. Empty and whitespace-only values count as unset.

| Button | Shown when | Needs |
| --- | --- | --- |
| Google | `IS_GENERAL` set, `POSTIZ_GENERIC_OAUTH` not | `YOUTUBE_CLIENT_ID`, `YOUTUBE_CLIENT_SECRET` |
| GitHub | `IS_GENERAL` not set | `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` |
| Apple | `IS_GENERAL` set | `APPLE_CLIENT_ID`, `APPLE_TEAM_ID`, `APPLE_KEY_ID`, `APPLE_PRIVATE_KEY` |
| Farcaster | `IS_GENERAL` set | `NEYNAR_SECRET_KEY`, and `NEYNAR_CLIENT_ID` which turns the button on |
| Generic OIDC | `IS_GENERAL` and `POSTIZ_GENERIC_OAUTH` set | `POSTIZ_OAUTH_AUTH_URL`, `POSTIZ_OAUTH_TOKEN_URL`, `POSTIZ_OAUTH_USERINFO_URL`, `POSTIZ_OAUTH_CLIENT_ID`, `POSTIZ_OAUTH_CLIENT_SECRET`, `FRONTEND_URL` |
| Wallet | billing on (`STRIPE_PUBLISHABLE_KEY`) | nothing |

With `POSTIZ_GENERIC_OAUTH` the login page shows only the OIDC button and the
sign-up page shows it in place of Google. When no button is left, the
"Continue With" title and the "or" divider are hidden as well.

`GET /auth/oauth/:provider`, which starts a sign-in, answers 400
`<PROVIDER> sign-in is not configured` when those settings are missing.

The list lives in `libraries/helpers/src/utils/auth.providers.configured.ts`;
change it together with the provider in
`apps/backend/src/services/auth/providers/` when a provider starts reading
another setting.
