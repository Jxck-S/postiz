# Truth Social channel

Truth Social has no public OAuth flow for third parties, so the channel logs in
with the account's own credentials, the way the web client does. The behaviour
is ported from [`truthsocial-py`](https://github.com/Jxck-S/truthsocial-py);
the provider is `libraries/nestjs-libraries/src/integrations/social/truthsocial.provider.ts`.

## Connecting

Add channel, **Truth Social**, then fill in:

| Field | Notes |
| --- | --- |
| Username or email | required |
| Password | required |
| 2FA or security code | optional, only when asked (see below) |
| 2FA secret | optional base32 secret behind the authenticator QR code, for unattended renewal |

**Accounts with 2FA.** Submit username and password. Postiz answers
"Enter your authenticator code"; open the form again, type the same username and
password plus the 6-digit code, and submit. If you fill the code on the very
first submit it is used straight away. If you also give the 2FA secret, Postiz
generates the codes itself, so no code is ever typed and the channel renews
without you.

**New device.** When Truth Social wants to verify the device it is sent a code
by email (SMS if email is not offered). Postiz tells you where it went; open the
form again with the same username and password and the code.

The half-finished attempt (the `mfa_token` or `challenge_id`) is kept in Redis
for 10 minutes, bound to a keyed hash (HMAC with `JWT_SECRET`) of the password,
and never goes to the browser.
Wrong code: connect again, the attempt stays open until it expires.

## Keeping the session alive

Tokens, the refresh token (when Truth Social issues one) and the login are kept
in the channel's refresh token field. Because that includes the password (and
the TOTP secret when given), the provider always seals it itself with
AES-256-GCM, a random IV and a key derived from `JWT_SECRET`, whether or not
`ENCRYPTION_PROVIDER` is set. A session stored in the clear or tampered with
is refused and the channel asks to be reconnected. Changing `JWT_SECRET`
therefore means reconnecting Truth Social channels. When the token expires or
a post gets a 401:

1. the `refresh_token` grant is used if there is one;
2. otherwise Postiz logs in again with the stored password (answering 2FA from
   the stored secret when you gave one).

If renewal needs you (2FA without a stored secret, a new-device challenge, or
the saved password was changed) the channel is marked **reconnect** and you are
told why, instead of every post failing. A reconnect is the same form again.

Cloudflare's edge sometimes refuses non-browser clients. A **403 without a JSON
body is not treated as bad credentials**: the channel is not disconnected, the
call is retried and, when it keeps failing, the post fails with a retry-later
message. Only a 401, or a 403 whose JSON says the token is bad, asks for a
refresh.

## Posting

Text, up to 4 images/videos, comments/threads (`in_reply_to_id`, each comment
replies to the previous one), 500 characters. Media is uploaded to
`/api/v1/media` first and attached by id. The media count and size limits come
from `/api/v1/instance` when it reports them; otherwise the defaults are 4
files, 16MB per image and 100MB per video (conservative guesses, not published
limits). Each post carries an `Idempotency-Key` so a retried activity cannot
publish twice. `@` mentions are searched through `/api/v2/search`.

Secrets are never logged: passwords, the TOTP secret, codes and tokens only
exist in the request bodies and the sealed session.

## Environment variables (all optional)

| Variable | Default | Purpose |
| --- | --- | --- |
| `TRUTHSOCIAL_CLIENT_ID`, `TRUTHSOCIAL_CLIENT_SECRET` | discovered | Override the OAuth app identity. By default it is read from the deployed web client's JavaScript, cached in Redis for 6h and rediscovered once when Truth Social answers `invalid_client`. Both must be set to take effect. |
| `TRUTHSOCIAL_BASE_URL` | `https://truthsocial.com` | Only for testing against a mock. |
| `TRUTHSOCIAL_USER_AGENT` | `Postiz (+https://github.com/gitroomhq/postiz-app)` | Sent on every request. An honest identity by default, as truthsocial-py does; set your own if needed. |

Requests use HTTP/1.1 (Cloudflare scores the h2 fingerprint of non-browser
clients worse), keep cookies such as `__cf_bm` per channel, and send a stable
`X-Truth-Session-Id` per channel. Outbound requests go through Postiz's
SSRF-safe dispatcher.

## Tests

```
pnpm exec jest -c libraries/nestjs-libraries/jest.config.ts
```

HTTP is mocked; nothing contacts Truth Social.

## Risks

This is an unofficial integration. Truth Social can change its login flow, the
web client's bundle layout (discovery fails closed when it finds zero or
several identities) or its bot protection at any time, and automated logins may
conflict with its terms of service.
