// All HTTP is mocked: global fetch is replaced by a router, nothing here talks
// to the network.
jest.mock('@gitroom/helpers/utils/timer', () => ({
  timer: () => Promise.resolve(),
}));

const HOME = `<html><head>
<script type="module" src="/packages/entry.js"></script>
<link rel="modulepreload" href="/packages/chunk.js">
<script src="https://evil.example/x.js"></script></head></html>`;
const CLIENT_ID = 'id-0123456789abcdefghij';
const CLIENT_SECRET = 'secret-0123456789abcdefghij';
const CHUNK = `var a={client_id:\`${CLIENT_ID}\`,client_secret:\`${CLIENT_SECRET}\`,redirect_uri:"urn:ietf:wg:oauth:2.0:oob"};`;

type Call = {
  method: string;
  url: string;
  path: string;
  headers: any;
  body: any;
};
type Route = (call: Call) => Response | undefined;

const json = (
  status: number,
  body: any,
  headers: Record<string, string> = {}
) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });

const encode = (data: object) =>
  Buffer.from(JSON.stringify(data)).toString('base64');

const ACCOUNT = {
  id: '108',
  username: 'realuser',
  acct: 'realuser',
  display_name: 'Real User',
  avatar: 'https://truthsocial.com/a.png',
};

describe('TruthSocialProvider', () => {
  let calls: Call[];
  let routes: Route[];
  let mod: typeof import('./truthsocial.provider');
  let abstract: typeof import('@gitroom/nestjs-libraries/integrations/social.abstract');
  let redis: any;
  let provider: any;

  const callsTo = (path: string) => calls.filter((c) => c.path === path);

  // the static web client + the account endpoint every flow ends with
  const base: Route = (c) => {
    if (c.path === '/') {
      const headers = new Headers({ 'content-type': 'text/html' });
      headers.append('set-cookie', '__cf_bm=abc123; Path=/; HttpOnly');
      return new Response(HOME, { status: 200, headers });
    }
    if (c.path === '/packages/entry.js') return new Response('var x=1;');
    if (c.path === '/packages/chunk.js') return new Response(CHUNK);
    if (c.path === '/api/v1/accounts/verify_credentials') {
      return c.headers.Authorization
        ? json(200, ACCOUNT)
        : json(401, { error: 'The access token is invalid' });
    }
    return undefined;
  };

  beforeEach(() => {
    jest.resetModules();
    delete process.env.TRUTHSOCIAL_CLIENT_ID;
    delete process.env.TRUTHSOCIAL_CLIENT_SECRET;
    process.env.TRUTHSOCIAL_BASE_URL = 'https://truthsocial.test';
    process.env.JWT_SECRET = 'test-secret';
    calls = [];
    routes = [];
    (global as any).fetch = jest.fn(async (url: string, init: any = {}) => {
      const parsed = new URL(url);
      let body: any = init.body;
      if (typeof body === 'string') {
        try {
          body = JSON.parse(body);
        } catch (err) {
          /* keep the raw string */
        }
      }
      const call: Call = {
        method: init.method || 'GET',
        url,
        path: parsed.pathname,
        headers: init.headers || {},
        body,
      };
      calls.push(call);
      for (const route of [...routes, base]) {
        const response = route(call);
        if (response) return response;
      }
      return json(404, { error: 'not mocked' });
    });
    mod = require('./truthsocial.provider');
    abstract = require('@gitroom/nestjs-libraries/integrations/social.abstract');
    redis = require('@gitroom/nestjs-libraries/redis/redis.service').ioRedis;
    provider = new mod.TruthSocialProvider();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  const token = (extra: object = {}) => ({
    access_token: 'access-1',
    token_type: 'Bearer',
    ...extra,
  });

  const connect = (fields: object) =>
    provider.authenticate({ code: encode(fields), codeVerifier: 'none' });

  describe('connect', () => {
    it('discovers the app identity, logs in with the password and keeps cookies and a stable session id', async () => {
      routes.push((c) =>
        c.path === '/oauth/v2/token'
          ? json(200, token({ refresh_token: 'refresh-1', expires_in: 3600 }))
          : undefined
      );

      const result = await connect({ username: 'me', password: 'hunter2' });

      expect(result).toMatchObject({
        id: '108',
        name: 'Real User',
        username: 'realuser',
        accessToken: 'access-1',
        expiresIn: 3600,
      });
      const login = callsTo('/oauth/v2/token')[0];
      expect(login.body).toMatchObject({
        client_id: CLIENT_ID,
        client_secret: CLIENT_SECRET,
        grant_type: 'password',
        username: 'me',
      });
      // the evil.example script is never fetched
      expect(calls.some((c) => c.url.includes('evil.example'))).toBe(false);
      // cookie from the first response comes back, the session id is constant
      expect(login.headers.Cookie).toContain('__cf_bm=abc123');
      const sid = login.headers['X-Truth-Session-Id'];
      expect(sid).toBeTruthy();
      expect(calls.every((c) => c.headers['X-Truth-Session-Id'] === sid)).toBe(
        true
      );
      expect(login.headers['User-Agent']).toMatch(/^Postiz /);

      // the stored session holds the password, so it must never be readable
      expect((result as any).refreshToken).toMatch(/^tsv1:/);
      expect((result as any).refreshToken).not.toContain('pw');
      const stored = provider.parseSession((result as any).refreshToken);
      expect(stored).toMatchObject({
        sid,
        u: 'me',
        rt: 'refresh-1',
        at: 'access-1',
      });
    });

    it('uses the env override for the app identity without discovery', async () => {
      process.env.TRUTHSOCIAL_CLIENT_ID = 'env-id';
      process.env.TRUTHSOCIAL_CLIENT_SECRET = 'env-secret';
      routes.push((c) =>
        c.path === '/oauth/v2/token' ? json(200, token()) : undefined
      );

      await connect({ username: 'me', password: 'pw' });

      expect(callsTo('/')).toHaveLength(0);
      expect(callsTo('/oauth/v2/token')[0].body.client_id).toBe('env-id');
    });

    it('rediscovers the identity once on invalid_client and retries', async () => {
      await redis.set(
        'truthsocial:app-credentials',
        JSON.stringify({ clientId: 'stale-id', clientSecret: 'stale-secret' })
      );
      routes.push((c) => {
        if (c.path !== '/oauth/v2/token') return undefined;
        return c.body.client_id === CLIENT_ID
          ? json(200, token())
          : json(401, { error: 'invalid_client' });
      });

      const result = await connect({ username: 'me', password: 'pw' });

      expect(result).toMatchObject({ accessToken: 'access-1' });
      expect(callsTo('/oauth/v2/token').map((c) => c.body.client_id)).toEqual([
        'stale-id',
        CLIENT_ID,
      ]);
      expect(callsTo('/')).toHaveLength(1);
      // the new identity is what gets cached
      expect(
        JSON.parse(await redis.get('truthsocial:app-credentials'))
      ).toEqual({
        clientId: CLIENT_ID,
        clientSecret: CLIENT_SECRET,
      });
    });

    it('rejects a wrong password with the API message', async () => {
      routes.push((c) =>
        c.path === '/oauth/v2/token'
          ? json(400, {
              error: 'invalid_grant',
              error_description: 'Invalid username or password',
            })
          : undefined
      );
      expect(await connect({ username: 'me', password: 'bad' })).toBe(
        'Invalid username or password'
      );
    });

    it('treats a bodiless 403 as an edge block, never as bad credentials', async () => {
      routes.push((c) =>
        c.path === '/oauth/v2/token'
          ? new Response('', { status: 403 })
          : undefined
      );
      const result = await connect({ username: 'me', password: 'pw' });
      expect(result).toMatch(/blocked this request/);
    });

    describe('2FA', () => {
      const mfa = (c: Call) =>
        c.path === '/oauth/v2/token'
          ? json(403, {
              error: 'mfa_required',
              mfa_token: 'mfa-tok',
              supported_challenge_types: 'totp',
              errors: [{ error_message: 'The 2FA code entered is incorrect' }],
            })
          : c.path === '/oauth/mfa/challenge'
          ? c.body.code === '123456'
            ? json(200, token({ refresh_token: 'r' }))
            : json(401, { error: 'invalid_grant' })
          : undefined;

      it('asks for the code, keeps the challenge server side and finishes on the second submit', async () => {
        routes.push(mfa);

        const first = await connect({ username: 'me', password: 'pw' });
        expect(first).toMatch(/authenticator code/);
        // nothing sensitive is echoed, and the token lives only in Redis
        expect(first).not.toMatch(/mfa-tok|incorrect/);
        expect(callsTo('/oauth/mfa/challenge')).toHaveLength(0);

        const second = await connect({
          username: 'me',
          password: 'pw',
          code: ' 123456 ',
        });
        expect(second).toMatchObject({ id: '108', accessToken: 'access-1' });
        expect(callsTo('/oauth/mfa/challenge')[0].body).toMatchObject({
          challenge_type: 'totp',
          mfa_token: 'mfa-tok',
          code: '123456',
          client_id: CLIENT_ID,
        });
        // the password grant is not repeated for the second submit
        expect(callsTo('/oauth/v2/token')).toHaveLength(1);
      });

      it('answers the challenge at once when the code comes with the first submit', async () => {
        routes.push(mfa);
        const result = await connect({
          username: 'me',
          password: 'pw',
          code: '123456',
        });
        expect(result).toMatchObject({ accessToken: 'access-1' });
      });

      it('answers with a code made from the stored secret and keeps the secret for later renewals', async () => {
        routes.push((c) =>
          c.path === '/oauth/mfa/challenge' ? json(200, token()) : mfa(c)
        );
        jest.spyOn(Date, 'now').mockReturnValue(59_000);
        // RFC 6238 test secret ("12345678901234567890"), T=59 -> ...287082
        const result = await connect({
          username: 'me',
          password: 'pw',
          totpSecret: 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ',
        });
        expect(callsTo('/oauth/mfa/challenge')[0].body.code).toBe('287082');
        expect(provider.parseSession((result as any).refreshToken).t).toBe(
          'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ'
        );
      });

      it('does not accept a wrong code and keeps the attempt open for another try', async () => {
        routes.push(mfa);
        await connect({ username: 'me', password: 'pw' });
        const wrong = await connect({
          username: 'me',
          password: 'pw',
          code: '000000',
        });
        expect(wrong).toMatch(/not accepted/);
        const right = await connect({
          username: 'me',
          password: 'pw',
          code: '123456',
        });
        expect(right).toMatchObject({ accessToken: 'access-1' });
      });

      it("does not let a different password reuse someone else's attempt", async () => {
        routes.push(mfa);
        await connect({ username: 'me', password: 'pw' });
        await connect({ username: 'me', password: 'other', code: '123456' });
        // the stored challenge belongs to the first password, so the second
        // submit starts over with its own password grant
        expect(callsTo('/oauth/v2/token').map((c) => c.body.password)).toEqual([
          'pw',
          'other',
        ]);
      });

      it('rejects a TOTP secret that is not base32', async () => {
        expect(
          await connect({
            username: 'me',
            password: 'pw',
            totpSecret: '!!!not-base32!!!',
          })
        ).toMatch(/not a valid/);
      });
    });

    describe('new device challenge', () => {
      const device = (c: Call) => {
        if (c.path === '/oauth/v2/token') {
          return json(403, {
            error: 'security_code_required',
            challenge_id: 'chal-1',
            supported_delivery_methods: [
              { kind: 'sms', value: '+1 ***' },
              { kind: 'email', value: 'm***@example.com' },
            ],
          });
        }
        if (c.path === '/oauth/v2/choose_delivery_method') return json(200, {});
        if (c.path === '/oauth/v2/verify_security_code') {
          return c.body.security_code === '654321'
            ? json(200, token())
            : json(400, { error: 'invalid_grant' });
        }
        return undefined;
      };

      it('sends the code by email, tells the user, and completes with the code', async () => {
        routes.push(device);

        const first = await connect({ username: 'me', password: 'pw' });
        expect(first).toMatch(/security code by email to m\*\*\*@example\.com/);
        expect(callsTo('/oauth/v2/choose_delivery_method')[0].body).toEqual({
          username: 'me',
          challenge_id: 'chal-1',
          delivery_method: 'email',
        });

        const second = await connect({
          username: 'me',
          password: 'pw',
          code: '654321',
        });
        expect(second).toMatchObject({ id: '108' });
        expect(callsTo('/oauth/v2/verify_security_code')[0].body).toMatchObject(
          {
            grant_type: 'password',
            username: 'me',
            password: 'pw',
            challenge_id: 'chal-1',
            security_code: '654321',
          }
        );
      });
    });
  });

  describe('refreshToken', () => {
    const session = (extra: object = {}) =>
      provider.encodeSession({
        v: 1,
        sid: 'sid-1',
        u: 'me',
        p: 'pw',
        at: 'old-access',
        ...extra,
      });

    it('uses the refresh_token grant when there is one and rotates the stored session', async () => {
      routes.push((c) =>
        c.path === '/oauth/v2/token'
          ? json(
              200,
              token({
                access_token: 'new-access',
                refresh_token: 'rt-2',
                expires_in: 7200,
              })
            )
          : undefined
      );

      const result = await provider.refreshToken(session({ rt: 'rt-1' }));

      expect(callsTo('/oauth/v2/token')).toHaveLength(1);
      expect(callsTo('/oauth/v2/token')[0].body).toMatchObject({
        grant_type: 'refresh_token',
        refresh_token: 'rt-1',
      });
      expect(result).toMatchObject({
        accessToken: 'new-access',
        expiresIn: 7200,
        id: '108',
      });
      expect(provider.parseSession(result.refreshToken!)).toMatchObject({
        rt: 'rt-2',
        at: 'new-access',
        u: 'me',
        p: 'pw',
      });
    });

    it('logs in again with the stored credentials when the refresh token is refused', async () => {
      routes.push((c) => {
        if (c.path !== '/oauth/v2/token') return undefined;
        return c.body.grant_type === 'refresh_token'
          ? json(400, { error: 'invalid_grant' })
          : json(200, token({ access_token: 'relogin' }));
      });

      const result = await provider.refreshToken(session({ rt: 'dead' }));

      expect(callsTo('/oauth/v2/token').map((c) => c.body.grant_type)).toEqual([
        'refresh_token',
        'password',
      ]);
      expect(result.accessToken).toBe('relogin');
    });

    it('logs in again when no refresh token was issued', async () => {
      routes.push((c) =>
        c.path === '/oauth/v2/token'
          ? json(200, token({ access_token: 'relogin' }))
          : undefined
      );
      const result = await provider.refreshToken(session());
      expect(callsTo('/oauth/v2/token')[0].body.grant_type).toBe('password');
      expect(result.accessToken).toBe('relogin');
    });

    it('answers 2FA with the stored secret during a re-login', async () => {
      routes.push((c) => {
        if (c.path === '/oauth/v2/token') {
          return json(403, { error: 'mfa_required', mfa_token: 'm' });
        }
        if (c.path === '/oauth/mfa/challenge')
          return json(200, token({ access_token: 'via-totp' }));
        return undefined;
      });
      const result = await provider.refreshToken(
        session({ t: 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ' })
      );
      expect(result.accessToken).toBe('via-totp');
      expect(callsTo('/oauth/mfa/challenge')[0].body.code).toMatch(/^\d{6}$/);
    });

    it('needs a human for 2FA without a stored secret', async () => {
      routes.push((c) =>
        c.path === '/oauth/v2/token'
          ? json(403, { error: 'mfa_required', mfa_token: 'm' })
          : undefined
      );
      const err = await provider.refreshToken(session()).catch((e: any) => e);
      expect(err.humanNeeded).toBe(true);
      expect(provider.refreshErrorMessage(err)).toMatch(/2FA code/);
      expect(callsTo('/oauth/mfa/challenge')).toHaveLength(0);
    });

    it('needs a human for a new device challenge and never sends a code by itself', async () => {
      routes.push((c) =>
        c.path === '/oauth/v2/token'
          ? json(403, {
              error: 'security_code_required',
              challenge_id: 'c',
              supported_delivery_methods: [{ kind: 'email' }],
            })
          : undefined
      );
      const err = await provider.refreshToken(session()).catch((e: any) => e);
      expect(err.humanNeeded).toBe(true);
      expect(callsTo('/oauth/v2/choose_delivery_method')).toHaveLength(0);
    });

    it('needs a human when the saved login is rejected, and for a session it cannot read', async () => {
      routes.push((c) =>
        c.path === '/oauth/v2/token'
          ? json(400, { error: 'invalid_grant' })
          : undefined
      );
      expect(
        (await provider.refreshToken(session()).catch((e: any) => e))
          .humanNeeded
      ).toBe(true);
      expect(
        (await provider.refreshToken('opaque').catch((e: any) => e)).humanNeeded
      ).toBe(true);
    });

    it('keeps the held token on a bodiless 403 instead of flagging the channel', async () => {
      routes.push((c) =>
        c.path === '/oauth/v2/token'
          ? new Response('', { status: 403 })
          : undefined
      );
      const stored = session({ rt: 'rt-1' });
      const result = await provider.refreshToken(stored);
      expect(result.accessToken).toBe('old-access');
      expect(result.refreshToken).toBe(stored);
      // a refused refresh token was not "tried again" as a login
      expect(callsTo('/oauth/v2/token')).toHaveLength(1);
    });
  });

  describe('stored session', () => {
    it('refuses a session stored in the clear or tampered with', async () => {
      const plain = JSON.stringify({ v: 1, sid: 's', u: 'me', p: 'pw' });
      expect(provider.parseSession(plain)).toBeUndefined();
      const sealed: string = provider.encodeSession({
        v: 1,
        sid: 's',
        u: 'me',
        p: 'pw',
      });
      const bytes = Buffer.from(sealed.slice(5), 'base64');
      bytes[14] ^= 1;
      expect(
        provider.parseSession('tsv1:' + bytes.toString('base64'))
      ).toBeUndefined();
      const err = await provider.refreshToken(plain).catch((e: any) => e);
      expect(err.humanNeeded).toBe(true);
    });

    it('cannot be opened with another server secret', () => {
      const sealed = provider.encodeSession({ v: 1, sid: 's', u: 'me', p: 'pw' });
      process.env.JWT_SECRET = 'another-secret';
      expect(provider.parseSession(sealed)).toBeUndefined();
    });

    it('keeps only a keyed hash of the password with a pending challenge', async () => {
      routes.push((c) =>
        c.path === '/oauth/v2/token'
          ? json(403, { error: 'mfa_required', mfa_token: 'mfa-1' })
          : undefined
      );
      await connect({ username: 'me', password: 'pw' });
      const raw: string = await redis.get(provider.challengeKey('me'));
      expect(raw).toContain('mfa-1');
      const sha = require('crypto')
        .createHash('sha256')
        .update('pw')
        .digest('hex');
      expect(raw).not.toContain(sha);
      expect(JSON.parse(raw).pw).toMatch(/^[0-9a-f]{64}$/);
    });
  });

  describe('error classification', () => {
    it('keeps the edge, auth failures and rate limits apart', () => {
      expect(provider.handleErrors('{"error":"boom"}', 500)?.type).toBe('retry');
      expect(provider.handleErrors('', 502)?.type).toBe('retry');
      expect(provider.handleErrors('{}', 403)?.type).toBe('retry');
      expect(provider.handleErrors('<html>blocked</html>', 403)?.type).toBe(
        'retry'
      );
      expect(
        provider.handleErrors('{"error":"The access token is invalid"}', 403)
          ?.type
      ).toBe('refresh-token');
      expect(
        provider.handleErrors('{"error":"Validation failed"}', 403)?.type
      ).toBe('bad-body');
      expect(provider.handleErrors('{}', 401)?.type).toBe('refresh-token');
      expect(provider.handleErrors('{}', 429)?.type).toBe('retry');
    });
  });

  describe('posting', () => {
    const integration: any = {
      id: 'int-1',
      profile: 'realuser',
    };
    beforeEach(() => {
      integration.refreshToken = provider.encodeSession({
        v: 1,
        sid: 'sid-9',
        u: 'me',
        p: 'pw',
      });
    });

    it('posts text with an idempotency key and returns the release url', async () => {
      routes.push((c) =>
        c.path === '/api/v1/statuses'
          ? json(200, {
              id: '999',
              url: 'https://truthsocial.test/@realuser/999',
            })
          : undefined
      );

      const result = await provider.post(
        '108',
        'tok',
        [{ id: 'db-1', message: 'hello', settings: {} }],
        integration
      );

      expect(result).toEqual([
        {
          id: 'db-1',
          postId: '999',
          releaseURL: 'https://truthsocial.test/@realuser/999',
          status: 'completed',
        },
      ]);
      const call = callsTo('/api/v1/statuses')[0];
      expect(call.headers.Authorization).toBe('Bearer tok');
      expect(call.headers['Idempotency-Key']).toBe('postiz-db-1');
      expect(call.headers['X-Truth-Session-Id']).toBe('sid-9');
      expect(call.body).toMatchObject({
        status: 'hello',
        in_reply_to_id: '',
        media_ids: [],
        visibility: 'public',
        content_type: 'text/plain',
      });
    });

    it('uploads media first, attaches it, then threads a comment on the last post', async () => {
      jest.spyOn(provider, 'mediaSize').mockResolvedValue(1024);
      jest.spyOn(provider, 'readOrFetch').mockResolvedValue(Buffer.from('img'));
      let n = 0;
      routes.push((c) => {
        if (c.path === '/api/v1/instance') {
          return json(200, {
            configuration: { statuses: { max_media_attachments: 2 } },
          });
        }
        if (c.path === '/api/v1/media') return json(200, { id: `m${++n}` });
        if (c.path === '/api/v1/statuses')
          return json(200, { id: `s${calls.length}`, url: 'https://x/y' });
        return undefined;
      });

      await provider.post(
        '108',
        'tok',
        [
          {
            id: 'db-1',
            message: 'with pics',
            settings: {},
            media: [
              { type: 'image', path: 'https://cdn.test/a.png', alt: 'first' },
              { type: 'image', path: 'https://cdn.test/b.png' },
            ],
          },
        ],
        integration
      );

      const uploads = callsTo('/api/v1/media');
      expect(uploads).toHaveLength(2);
      expect(uploads[0].body).toBeInstanceOf(FormData);
      expect((uploads[0].body as FormData).get('description')).toBe('first');
      expect(callsTo('/api/v1/statuses')[0].body.media_ids).toEqual([
        'm1',
        'm2',
      ]);

      await provider.comment(
        '108',
        'post-1',
        'comment-1',
        'tok',
        [{ id: 'db-2', message: 'reply', settings: {} }],
        integration
      );
      const reply = callsTo('/api/v1/statuses')[1];
      expect(reply.body.in_reply_to_id).toBe('comment-1');
      expect(reply.headers['Idempotency-Key']).toBe('postiz-db-2');

      await provider.comment(
        '108',
        'post-1',
        undefined,
        'tok',
        [{ id: 'db-3', message: 'first reply', settings: {} }],
        integration
      );
      expect(callsTo('/api/v1/statuses')[2].body.in_reply_to_id).toBe('post-1');
    });

    it('refuses more media than the instance allows and media over the size limit', async () => {
      jest.spyOn(provider, 'mediaSize').mockResolvedValue(50 * 1024 * 1024);
      routes.push((c) =>
        c.path === '/api/v1/instance'
          ? json(200, {
              configuration: { statuses: { max_media_attachments: 1 } },
            })
          : undefined
      );
      const media = (n: number) =>
        Array.from({ length: n }, () => ({
          type: 'image' as const,
          path: 'https://cdn.test/a.png',
        }));

      await expect(
        provider.post(
          '108',
          'tok',
          [{ id: 'd', message: 'x', settings: {}, media: media(2) }],
          integration
        )
      ).rejects.toThrow(/at most 1 media/);
      await expect(
        provider.post(
          '108',
          'tok',
          [{ id: 'd', message: 'x', settings: {}, media: media(1) }],
          integration
        )
      ).rejects.toThrow(/larger than Truth Social allows/);
      expect(callsTo('/api/v1/media')).toHaveLength(0);
    });

    it('surfaces a bodiless 403 as a retryable error, not a reconnect', async () => {
      routes.push((c) =>
        c.path === '/api/v1/statuses'
          ? new Response('', { status: 403 })
          : undefined
      );
      const err = await provider
        .post(
          '108',
          'tok',
          [{ id: 'd', message: 'x', settings: {} }],
          integration
        )
        .catch((e: any) => e);
      expect(err).toBeInstanceOf(abstract.BadBody);
      expect(err).not.toBeInstanceOf(abstract.RefreshToken);
      expect(err.message).toMatch(/blocked the request/);
      // retried before giving up
      expect(callsTo('/api/v1/statuses').length).toBeGreaterThan(1);
    });

    it('asks for a refresh on a 401 and on a JSON auth 403', async () => {
      routes.push((c) =>
        c.path === '/api/v1/statuses'
          ? json(401, { error: 'The access token is invalid' })
          : undefined
      );
      await expect(
        provider.post(
          '108',
          'tok',
          [{ id: 'd', message: 'x', settings: {} }],
          integration
        )
      ).rejects.toBeInstanceOf(abstract.RefreshToken);

      routes.length = 0;
      routes.push((c) =>
        c.path === '/api/v1/statuses'
          ? json(403, { error: 'The access token is invalid' })
          : undefined
      );
      await expect(
        provider.post(
          '108',
          'tok',
          [{ id: 'd', message: 'x', settings: {} }],
          integration
        )
      ).rejects.toBeInstanceOf(abstract.RefreshToken);
    });

    it('verifies a token that is about to expire before posting', async () => {
      routes.push((c) =>
        c.path === '/api/v1/statuses'
          ? json(200, { id: '1', url: 'u' })
          : undefined
      );
      await provider.post(
        '108',
        'tok',
        [{ id: 'd', message: 'x', settings: {} }],
        { ...integration, tokenExpiration: new Date(Date.now() + 60_000) }
      );
      expect(calls[0].path).toBe('/api/v1/accounts/verify_credentials');
      expect(calls[1].path).toBe('/api/v1/statuses');
    });
  });

  it('never logs secrets while connecting', async () => {
    const spy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    routes.push((c) =>
      c.path === '/oauth/v2/token'
        ? json(200, token({ refresh_token: 'rt-secret' }))
        : undefined
    );
    await connect({
      username: 'me',
      password: 'hunter2',
      totpSecret: 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ',
    });
    expect(JSON.stringify(spy.mock.calls)).not.toMatch(
      /hunter2|rt-secret|GEZDG|access-1/
    );
  });
});
