import {
  AuthTokenDetails,
  PostDetails,
  PostResponse,
  SocialProvider,
} from '@gitroom/nestjs-libraries/integrations/social/social.integrations.interface';
import {
  BadBody,
  SocialAbstract,
  ValidityMedia,
} from '@gitroom/nestjs-libraries/integrations/social.abstract';
import { getSsrfSafeDispatcher } from '@gitroom/nestjs-libraries/dtos/webhooks/ssrf.safe.dispatcher';
import { ioRedis } from '@gitroom/nestjs-libraries/redis/redis.service';
import { makeSecureId } from '@gitroom/nestjs-libraries/services/make.secure.id';
import { setHeartbeatDetails } from '@gitroom/nestjs-libraries/temporal/temporal.heartbeat';
import { Integration } from '@prisma/client';
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  randomUUID,
} from 'crypto';
import dayjs from 'dayjs';
import { TOTP, Secret } from 'otpauth';

const DEFAULT_BASE_URL = 'https://truthsocial.com';
// An honest identity by default, as truthsocial-py does; an operator who wants
// something else sets TRUTHSOCIAL_USER_AGENT.
const DEFAULT_USER_AGENT =
  'Postiz (+https://github.com/gitroomhq/postiz-app)';
const SCOPE = 'read write follow push';
const OOB_REDIRECT_URI = 'urn:ietf:wg:oauth:2.0:oob';

const TOKEN_PATH = '/oauth/v2/token';
const CHOOSE_DELIVERY_METHOD_PATH = '/oauth/v2/choose_delivery_method';
const VERIFY_SECURITY_CODE_PATH = '/oauth/v2/verify_security_code';
const MFA_CHALLENGE_PATH = '/oauth/mfa/challenge';

const CHALLENGE_TTL = 600; // seconds a half-finished connect is remembered
const CREDENTIALS_TTL = 6 * 60 * 60; // seconds the discovered app identity is cached
const REQUEST_TIMEOUT = 30_000;
const EXPIRY_MARGIN = 5 * 60; // seconds before expiry a token is verified first

const DEFAULT_MAX_MEDIA = 4;
const DEFAULT_IMAGE_LIMIT = 16 * 1024 * 1024;
const DEFAULT_VIDEO_LIMIT = 100 * 1024 * 1024;

// Discovery fails closed, same caps as truthsocial-py.
const MAX_DISCOVERY_HTML = 1_000_000;
const MAX_DISCOVERY_SCRIPT = 4_000_000;
const MAX_DISCOVERY_TOTAL = 12_000_000;
const MAX_DISCOVERY_SCRIPTS = 128;
const OAUTH_PAIR =
  /["'`]?client_id["'`]?\s*:\s*(?:[^,]{0,160}?\|\|\s*)?["'`]([A-Za-z0-9._~+\-/=]{20,256})["'`]\s*,\s*["'`]?client_secret["'`]?\s*:\s*(?:[^,]{0,160}?\|\|\s*)?["'`]([A-Za-z0-9._~+\-/=]{20,256})["'`]\s*,\s*["'`]?redirect_uri["'`]?\s*:\s*["'`]urn:ietf:wg:oauth:2\.0:oob["'`]/g;

type AppCredentials = { clientId: string; clientSecret: string };

// What travels inside the refresh token column: enough to renew the session
// without the user. It holds the password, so it is always stored encrypted
// (AES-256-GCM, random IV, key derived from JWT_SECRET), whether or not
// ENCRYPTION_PROVIDER encrypts the column as well. `at` is the access token last issued,
// kept so a refresh blocked by the edge can hand back a still-valid token.
type StoredSession = {
  v: 1;
  sid: string;
  u: string;
  p: string;
  t?: string; // base32 TOTP secret
  rt?: string; // OAuth refresh token
  at?: string;
};

type Challenge =
  | { kind: 'mfa'; mfaToken: string; pw: string }
  | { kind: 'device'; challengeId: string; pw: string };

type TsResponse = {
  status: number;
  ok: boolean;
  text: string;
  json: any;
  headers: Headers;
};

type TokenPayload = {
  access_token: string;
  refresh_token?: string;
  expires_in?: number;
};

// A failure of a call made outside this.fetch (login and discovery), with the
// classification truthsocial-py makes: a bodiless 403 is the edge, not auth.
class TsError extends Error {
  constructor(
    public kind:
      | 'invalid_client'
      | 'auth'
      | 'mfa'
      | 'device'
      | 'edge'
      | 'rate'
      | 'network'
      | 'api',
    message: string,
    public status = 0,
    public body: any = undefined
  ) {
    super(message);
  }
}

// Module level so every provider instance in a process shares one cache of
// cookies per channel session (Cloudflare's __cf_bm must come back) and one of
// the app identity.
const cookieJars = new Map<string, Map<string, string>>();
const MAX_JARS = 500;
let memoryCredentials: { value: AppCredentials; expires: number } | undefined;

const sha = (value: string) => createHash('sha256').update(value).digest('hex');
// keyed with the server secret, so a value read from Redis cannot be checked
// against guessed passwords offline
const SESSION_PREFIX = 'tsv1:';
const sessionKey = () =>
  createHash('sha256')
    .update(`postiz-truthsocial-session:${process.env.JWT_SECRET || ''}`)
    .digest();
const sealSession = (plain: string) => {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', sessionKey(), iv);
  const data = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return (
    SESSION_PREFIX +
    Buffer.concat([iv, data, cipher.getAuthTag()]).toString('base64')
  );
};
const openSession = (sealed: string) => {
  const raw = Buffer.from(sealed.slice(SESSION_PREFIX.length), 'base64');
  const decipher = createDecipheriv(
    'aes-256-gcm',
    sessionKey(),
    raw.subarray(0, 12)
  );
  decipher.setAuthTag(raw.subarray(raw.length - 16));
  return Buffer.concat([
    decipher.update(raw.subarray(12, raw.length - 16)),
    decipher.final(),
  ]).toString('utf8');
};
const keyedHash = (value: string) =>
  createHmac('sha256', process.env.JWT_SECRET || 'postiz-truthsocial')
    .update(value)
    .digest('hex');

export class TruthSocialProvider
  extends SocialAbstract
  implements SocialProvider
{
  override maxConcurrentJob = 3;
  identifier = 'truthsocial';
  name = 'Truth Social';
  isBetweenSteps = false;
  scopes = [] as string[];
  editor = 'normal' as const;
  toolTip =
    'Connect with your Truth Social login. If the account has 2FA or Truth Social asks to verify a new device, the first attempt tells you what to enter - then submit the form again with the code.';

  maxLength() {
    return 500;
  }

  private baseUrl() {
    return (process.env.TRUTHSOCIAL_BASE_URL || DEFAULT_BASE_URL).replace(
      /\/+$/,
      ''
    );
  }

  async customFields() {
    return [
      {
        key: 'username',
        label: 'Username or email',
        validation: `/^.{2,}$/`,
        type: 'text' as const,
      },
      {
        key: 'password',
        label: 'Password',
        validation: `/^.{3,}$/`,
        type: 'password' as const,
      },
      {
        key: 'code',
        label: '2FA or security code (only when asked)',
        validation: `/^(\\s*\\d{6,8}\\s*)?$/`,
        type: 'text' as const,
        optional: true,
        hint: 'Leave empty the first time. If Truth Social asks for your authenticator code, or sends a security code by email/SMS for a new device, enter it here and connect again.',
      },
      {
        key: 'totpSecret',
        label: '2FA secret for automatic re-login (optional)',
        validation: `/^([A-Za-z2-7\\s=]{16,})?$/`,
        type: 'password' as const,
        optional: true,
        hint: 'The base32 secret behind your authenticator QR code. When given, Postiz renews the session by itself; without it a 2FA account has to be reconnected whenever the session expires.',
      },
    ];
  }

  async generateAuthUrl() {
    const state = makeSecureId(6);
    return {
      url: state,
      codeVerifier: makeSecureId(10),
      state,
    };
  }

  // ---------------------------------------------------------------- errors

  override handleErrors(
    body: string,
    status: number
  ):
    | {
        type: 'refresh-token' | 'bad-body' | 'retry' | 'disconnect';
        value: string;
      }
    | undefined {
    let json: any;
    try {
      json = JSON.parse(body);
    } catch (err) {
      json = undefined;
    }
    const isObject = json && typeof json === 'object' && !Array.isArray(json);
    const message = this.errorMessage(json);

    if (status === 429) {
      return {
        type: 'retry',
        value: 'Truth Social rate limit reached, it will be retried later',
      };
    }

    if (status === 401) {
      return {
        type: 'refresh-token',
        value: message || 'The Truth Social session is no longer valid',
      };
    }

    if (status === 403) {
      // The API explains its own refusals in a JSON body. No usable body is
      // Cloudflare in front of it: the token is fine, so never reconnect.
      if (!isObject || !(json.error || json.errors)) {
        return {
          type: 'retry',
          value:
            'Truth Social temporarily blocked the request (edge protection), it will be retried later',
        };
      }

      if (
        /token|unauthori|authenticat|login|credential|session/i.test(message)
      ) {
        return {
          type: 'refresh-token',
          value: message || 'The Truth Social session is no longer valid',
        };
      }

      return {
        type: 'bad-body',
        value: message || 'Truth Social refused the request',
      };
    }

    if (status >= 500) {
      // safe to repeat: every status carries an Idempotency-Key
      return {
        type: 'retry',
        value: 'Truth Social is temporarily unavailable',
      };
    }

    if (isObject && message) {
      return { type: 'bad-body', value: message };
    }

    return undefined;
  }

  refreshErrorMessage(err: any): string | undefined {
    return err?.message && err?.humanNeeded ? err.message : undefined;
  }

  private errorMessage(json: any): string {
    if (!json || typeof json !== 'object') {
      return '';
    }
    for (const item of Array.isArray(json.errors) ? json.errors : []) {
      if (item?.error_message && typeof item.error_message === 'string') {
        return item.error_message;
      }
    }
    for (const key of ['error_description', 'error', 'message']) {
      if (typeof json[key] === 'string' && json[key]) {
        return json[key];
      }
    }
    return '';
  }

  // -------------------------------------------------------------- transport

  private jar(sid: string) {
    let jar = cookieJars.get(sid);
    if (!jar) {
      if (cookieJars.size >= MAX_JARS) {
        cookieJars.delete(cookieJars.keys().next().value as string);
      }
      jar = new Map();
      cookieJars.set(sid, jar);
    }
    return jar;
  }

  private storeCookies(sid: string, headers: Headers) {
    const list: string[] =
      (headers as any).getSetCookie?.() ||
      (headers.get('set-cookie') ? [headers.get('set-cookie')!] : []);
    for (const cookie of list) {
      const [pair] = cookie.split(';');
      const index = pair.indexOf('=');
      if (index > 0) {
        this.jar(sid).set(pair.slice(0, index).trim(), pair.slice(index + 1));
      }
    }
  }

  private headersFor(
    sid: string,
    token?: string,
    extra: Record<string, string> = {}
  ) {
    const cookies = [...this.jar(sid)].map(([k, v]) => `${k}=${v}`).join('; ');
    return {
      Accept: 'application/json',
      'User-Agent': process.env.TRUTHSOCIAL_USER_AGENT || DEFAULT_USER_AGENT,
      'X-Truth-Session-Id': sid,
      ...(cookies ? { Cookie: cookies } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...extra,
    };
  }

  // Node's fetch speaks HTTP/1.1 unless the dispatcher opts into h2, and the
  // SSRF-safe dispatcher does not: Cloudflare scores the h2 fingerprint of
  // non-browser clients worse (truthsocial-py measured it).
  private async raw(
    method: string,
    pathOrUrl: string,
    sid: string,
    options: {
      token?: string;
      json?: any;
      accept?: string;
    } = {}
  ): Promise<TsResponse> {
    const url = pathOrUrl.startsWith('http')
      ? pathOrUrl
      : `${this.baseUrl()}${pathOrUrl}`;
    setHeartbeatDetails(`truthsocial ${method} ${new URL(url).pathname}`);
    let response: Response;
    try {
      response = await fetch(url, {
        method,
        redirect: 'manual',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT),
        headers: this.headersFor(sid, options.token, {
          ...(options.json ? { 'Content-Type': 'application/json' } : {}),
          ...(options.accept ? { Accept: options.accept } : {}),
        }),
        body: options.json ? JSON.stringify(options.json) : undefined,
        // @ts-ignore - undici-only option
        dispatcher: getSsrfSafeDispatcher(),
      });
    } catch (err: any) {
      throw new TsError('network', 'Could not reach Truth Social');
    }

    this.storeCookies(sid, response.headers);
    const text = await response.text().catch(() => '');
    let json: any;
    try {
      json = JSON.parse(text);
    } catch (err) {
      json = undefined;
    }
    return {
      status: response.status,
      ok: response.ok,
      text,
      json,
      headers: response.headers,
    };
  }

  // The classification of truthsocial-py's _raise_for_error for the auth
  // endpoints.
  private fail(res: TsResponse): never {
    const json =
      res.json && typeof res.json === 'object' ? res.json : undefined;
    const code: string = typeof json?.error === 'string' ? json.error : '';
    const message =
      this.errorMessage(json) || `Truth Social returned HTTP ${res.status}`;

    if (res.status === 429) {
      throw new TsError(
        'rate',
        'Truth Social rate limit reached, try again later',
        429
      );
    }
    if (res.status === 403 && code === 'security_code_required' && json) {
      throw new TsError('device', message, 403, json);
    }
    if (res.status === 403 && code === 'mfa_required' && json) {
      // the API's sentence here is a misleading "code is incorrect"
      throw new TsError('mfa', 'Authentication code required', 403, json);
    }
    if (res.status === 403 && !json) {
      throw new TsError(
        'edge',
        'Truth Social blocked the request at the edge',
        403
      );
    }
    const lower = `${code} ${message}`.toLowerCase().replace(/_/g, ' ');
    if (
      ['invalid client', 'unauthorized client', 'client credentials'].some(
        (m) => lower.includes(m)
      )
    ) {
      throw new TsError('invalid_client', message, res.status, json);
    }
    if (res.status === 401 || res.status === 403 || res.status === 400) {
      throw new TsError('auth', message, res.status, json);
    }
    throw new TsError('api', message, res.status, json);
  }

  // --------------------------------------------------------- app identity

  private async discover(sid: string): Promise<AppCredentials> {
    const home = await this.raw('GET', '/', sid, {
      accept: 'text/html,application/xhtml+xml',
    });
    if (!home.ok) {
      throw new TsError(
        home.status === 403 ? 'edge' : 'api',
        `Truth Social web client could not be read (HTTP ${home.status})`,
        home.status
      );
    }
    if (home.text.length > MAX_DISCOVERY_HTML) {
      throw new TsError('api', 'Truth Social homepage is larger than expected');
    }

    const origin = new URL(this.baseUrl()).origin;
    const sources = new Set<string>();
    for (const match of home.text.matchAll(/<(script|link)\b[^>]*>/gi)) {
      const tag = match[0];
      const isScript = match[1].toLowerCase() === 'script';
      const attr = (name: string) =>
        tag.match(new RegExp(`\\b${name}\\s*=\\s*["']([^"']+)["']`, 'i'))?.[1];
      const source = isScript
        ? attr('src')
        : /modulepreload/i.test(attr('rel') || '')
        ? attr('href')
        : undefined;
      if (!source) {
        continue;
      }
      try {
        const url = new URL(source, `${origin}/`);
        // same origin only, never follow a script to another host
        if (url.origin === origin && !url.username && !url.password) {
          sources.add(url.toString());
        }
      } catch (err) {
        /* an invalid URL is skipped */
      }
    }

    if (!sources.size || sources.size > MAX_DISCOVERY_SCRIPTS) {
      throw new TsError(
        'api',
        'Truth Social web client has no readable scripts'
      );
    }

    const found = new Map<string, AppCredentials>();
    let total = 0;
    for (const url of sources) {
      const script = await this.raw('GET', url, sid, {
        accept: 'text/javascript,application/javascript,*/*;q=0.1',
      });
      if (!script.ok || script.text.length > MAX_DISCOVERY_SCRIPT) {
        throw new TsError('api', 'Truth Social web client could not be read');
      }
      total += script.text.length;
      if (total > MAX_DISCOVERY_TOTAL) {
        throw new TsError(
          'api',
          'Truth Social web client is larger than expected'
        );
      }
      for (const m of script.text.matchAll(OAUTH_PAIR)) {
        found.set(`${m[1]}:${m[2]}`, { clientId: m[1], clientSecret: m[2] });
      }
    }

    if (found.size !== 1) {
      throw new TsError(
        'api',
        found.size
          ? 'Several OAuth identities were found in the Truth Social web client'
          : 'No OAuth identity was found in the Truth Social web client'
      );
    }
    return [...found.values()][0];
  }

  private async appCredentials(
    sid: string,
    rediscover = false
  ): Promise<AppCredentials> {
    const clientId = process.env.TRUTHSOCIAL_CLIENT_ID;
    const clientSecret = process.env.TRUTHSOCIAL_CLIENT_SECRET;
    if (clientId && clientSecret) {
      return { clientId, clientSecret };
    }

    const key = 'truthsocial:app-credentials';
    if (!rediscover) {
      if (memoryCredentials && memoryCredentials.expires > Date.now()) {
        return memoryCredentials.value;
      }
      try {
        const cached = await ioRedis.get(key);
        if (cached) {
          const value = JSON.parse(cached);
          memoryCredentials = { value, expires: Date.now() + 5 * 60_000 };
          return value;
        }
      } catch (err) {
        /* an unreadable cache is a cache miss */
      }
    }

    const value = await this.discover(sid);
    memoryCredentials = { value, expires: Date.now() + CREDENTIALS_TTL * 1000 };
    try {
      await ioRedis.set(key, JSON.stringify(value), 'EX', CREDENTIALS_TTL);
    } catch (err) {
      /* the in-memory copy still serves this process */
    }
    return value;
  }

  // Runs an auth call with the app identity; on invalid_client the identity is
  // rediscovered once and the call repeated (never for a challenge, the
  // credentials were already accepted then).
  private async withApp<T>(
    sid: string,
    run: (app: AppCredentials) => Promise<T>
  ): Promise<T> {
    try {
      return await run(await this.appCredentials(sid));
    } catch (err) {
      if (
        !(err instanceof TsError) ||
        err.kind !== 'invalid_client' ||
        (process.env.TRUTHSOCIAL_CLIENT_ID &&
          process.env.TRUTHSOCIAL_CLIENT_SECRET)
      ) {
        throw err;
      }
    }
    return run(await this.appCredentials(sid, true));
  }

  // ---------------------------------------------------------- login grants

  private async tokenCall(
    sid: string,
    path: string,
    body: Record<string, any>
  ) {
    const res = await this.raw('POST', path, sid, { json: body });
    if (!res.ok) {
      this.fail(res);
    }
    if (
      !res.json ||
      typeof res.json.access_token !== 'string' ||
      !res.json.access_token
    ) {
      throw new TsError(
        'api',
        'Truth Social did not return an access token',
        res.status
      );
    }
    return res.json as TokenPayload;
  }

  private passwordGrant(sid: string, u: string, p: string) {
    return this.withApp(sid, (app) =>
      this.tokenCall(sid, TOKEN_PATH, {
        client_id: app.clientId,
        client_secret: app.clientSecret,
        redirect_uri: OOB_REDIRECT_URI,
        grant_type: 'password',
        scope: SCOPE,
        username: u,
        password: p,
      })
    );
  }

  private mfaGrant(sid: string, mfaToken: string, code: string) {
    return this.withApp(sid, (app) =>
      this.tokenCall(sid, MFA_CHALLENGE_PATH, {
        client_id: app.clientId,
        client_secret: app.clientSecret,
        challenge_type: 'totp',
        redirect_uri: OOB_REDIRECT_URI,
        scope: SCOPE,
        mfa_token: mfaToken,
        code,
      })
    );
  }

  private securityCodeGrant(
    sid: string,
    u: string,
    p: string,
    challengeId: string,
    code: string
  ) {
    return this.withApp(sid, (app) =>
      this.tokenCall(sid, VERIFY_SECURITY_CODE_PATH, {
        client_id: app.clientId,
        client_secret: app.clientSecret,
        redirect_uri: OOB_REDIRECT_URI,
        grant_type: 'password',
        scope: SCOPE,
        username: u,
        password: p,
        challenge_id: challengeId,
        security_code: code,
      })
    );
  }

  private refreshGrant(sid: string, refreshToken: string) {
    return this.withApp(sid, (app) =>
      this.tokenCall(sid, TOKEN_PATH, {
        client_id: app.clientId,
        client_secret: app.clientSecret,
        redirect_uri: OOB_REDIRECT_URI,
        grant_type: 'refresh_token',
        scope: SCOPE,
        refresh_token: refreshToken,
      })
    );
  }

  private totpCode(secret: string) {
    return new TOTP({
      issuer: 'Truth Social',
      algorithm: 'SHA1',
      digits: 6,
      period: 30,
      secret: Secret.fromBase32(secret.replace(/[\s=]/g, '').toUpperCase()),
    }).generate();
  }

  // ---------------------------------------------------------------- connect

  private challengeKey(username: string) {
    return `truthsocial:challenge:${sha(username.trim().toLowerCase())}`;
  }

  private async loadChallenge(username: string, password: string) {
    try {
      const stored = await ioRedis.get(this.challengeKey(username));
      const challenge = stored ? (JSON.parse(stored) as Challenge) : undefined;
      // only the one who started the attempt can finish it
      return challenge && challenge.pw === keyedHash(password)
        ? challenge
        : undefined;
    } catch (err) {
      return undefined;
    }
  }

  private async saveChallenge(username: string, challenge: Challenge) {
    await ioRedis.set(
      this.challengeKey(username),
      JSON.stringify(challenge),
      'EX',
      CHALLENGE_TTL
    );
  }

  private async clearChallenge(username: string) {
    await ioRedis.del(this.challengeKey(username)).catch(() => 0);
  }

  async authenticate(params: {
    code: string;
    codeVerifier: string;
    refresh?: string;
  }): Promise<AuthTokenDetails | string> {
    let body: any;
    try {
      body = JSON.parse(Buffer.from(params.code, 'base64').toString());
    } catch (err) {
      return 'Invalid credentials';
    }

    const username = String(body.username || '').trim();
    const password = String(body.password || '');
    const code = String(body.code || '').replace(/\s/g, '');
    const totpSecret = String(body.totpSecret || '').trim();
    if (!username || !password) {
      return 'Enter your Truth Social username and password';
    }

    if (totpSecret) {
      try {
        this.totpCode(totpSecret);
      } catch (err) {
        return 'The 2FA secret is not a valid base32 key';
      }
    }

    const sid = randomUUID();
    try {
      const token = await this.login(sid, username, password, code, totpSecret);
      await this.clearChallenge(username);
      return await this.details(sid, username, password, totpSecret, token);
    } catch (err) {
      if (err instanceof TsError) {
        return this.connectMessage(err);
      }
      // never log the error object itself: it can carry request bodies
      console.log('Truth Social connect failed', (err as Error)?.message);
      return 'Authentication failed';
    }
  }

  private connectMessage(err: TsError) {
    switch (err.kind) {
      case 'edge':
        return 'Truth Social blocked this request (edge protection). Wait a few minutes and try again.';
      case 'rate':
        return 'Truth Social rate limit reached, try again in a few minutes.';
      case 'network':
        return 'Could not reach Truth Social, try again in a few minutes.';
      case 'auth':
        return err.message || 'Invalid username or password';
      default:
        return err.message || 'Authentication failed';
    }
  }

  // Walks the login challenges. Anything that needs the human ends with a
  // TsError whose message says what to enter; the challenge stays server-side
  // in Redis for the next submit.
  private async login(
    sid: string,
    username: string,
    password: string,
    code: string,
    totpSecret: string
  ): Promise<TokenPayload> {
    const pending = await this.loadChallenge(username, password);

    if (pending && code) {
      try {
        return pending.kind === 'mfa'
          ? await this.mfaGrant(sid, pending.mfaToken, code)
          : await this.securityCodeGrant(
              sid,
              username,
              password,
              pending.challengeId,
              code
            );
      } catch (err) {
        if (err instanceof TsError && err.kind === 'auth') {
          throw new TsError(
            'auth',
            'That code was not accepted. Check it and connect again (codes expire, request a new one by leaving the code empty).'
          );
        }
        throw err;
      }
    }

    try {
      return await this.passwordGrant(sid, username, password);
    } catch (err) {
      if (!(err instanceof TsError)) {
        throw err;
      }

      if (err.kind === 'mfa') {
        const mfaToken = err.body?.mfa_token;
        if (typeof mfaToken !== 'string' || !mfaToken) {
          throw new TsError(
            'api',
            'Truth Social asked for 2FA without a challenge'
          );
        }
        // a code typed on the first submit, or one made from the secret,
        // answers the challenge right away
        const answer = code || (totpSecret ? this.totpCode(totpSecret) : '');
        if (answer) {
          return this.mfaGrant(sid, mfaToken, answer);
        }
        await this.saveChallenge(username, {
          kind: 'mfa',
          mfaToken,
          pw: keyedHash(password),
        });
        throw new TsError(
          'mfa',
          'Enter your authenticator code: open the connect form again and type the 6-digit 2FA code (the code field), with the same username and password.'
        );
      }

      if (err.kind === 'device') {
        const challengeId = err.body?.challenge_id;
        const options: { kind?: string; value?: string }[] = Array.isArray(
          err.body?.supported_delivery_methods
        )
          ? err.body.supported_delivery_methods
          : [];
        if (
          typeof challengeId !== 'string' ||
          !challengeId ||
          !options.length
        ) {
          throw new TsError(
            'api',
            'Truth Social asked to verify this device without a way to do so'
          );
        }
        const option =
          options.find((o) => o.kind?.toLowerCase() === 'email') || options[0];
        const method = String(option.kind || '').toLowerCase();
        const sent = await this.raw('POST', CHOOSE_DELIVERY_METHOD_PATH, sid, {
          json: {
            username,
            challenge_id: challengeId,
            delivery_method: method,
          },
        });
        if (!sent.ok) {
          this.fail(sent);
        }
        await this.saveChallenge(username, {
          kind: 'device',
          challengeId,
          pw: keyedHash(password),
        });
        throw new TsError(
          'device',
          `Truth Social sent a security code by ${
            method === 'sms' ? 'SMS' : 'email'
          }${
            option.value ? ` to ${option.value}` : ''
          }. Open the connect form again and enter it in the code field, with the same username and password.`
        );
      }

      throw err;
    }
  }

  private async details(
    sid: string,
    username: string,
    password: string,
    totpSecret: string,
    token: TokenPayload
  ): Promise<AuthTokenDetails> {
    const account = await this.verifyCredentials(sid, token.access_token);
    const session: StoredSession = {
      v: 1,
      sid,
      u: username,
      p: password,
      ...(totpSecret ? { t: totpSecret } : {}),
      ...(token.refresh_token ? { rt: token.refresh_token } : {}),
      at: token.access_token,
    };

    return {
      id: String(account.id),
      name: account.display_name || account.username || username,
      accessToken: token.access_token,
      refreshToken: this.encodeSession(session),
      expiresIn: this.expiresIn(token),
      picture: account.avatar || '',
      username: account.username || account.acct || username,
    };
  }

  // Mastodon-style tokens do not expire; when none is given the token is held
  // for good and a 401 sends it through refreshToken.
  private expiresIn(token: TokenPayload) {
    return token.expires_in && token.expires_in > 0
      ? token.expires_in
      : dayjs().add(100, 'years').unix() - dayjs().unix();
  }

  private async verifyCredentials(sid: string, accessToken: string) {
    const res = await this.raw(
      'GET',
      '/api/v1/accounts/verify_credentials',
      sid,
      {
        token: accessToken,
      }
    );
    if (!res.ok || !res.json?.id) {
      if (res.ok) {
        throw new TsError('api', 'Truth Social did not return the account');
      }
      this.fail(res);
    }
    return res.json;
  }

  // ---------------------------------------------------------------- refresh

  private encodeSession(session: StoredSession) {
    return sealSession(JSON.stringify(session));
  }

  private parseSession(refreshToken: string): StoredSession | undefined {
    try {
      // only sealed sessions are accepted: a plain one would mean a password
      // stored in the clear
      if (!refreshToken?.startsWith(SESSION_PREFIX)) {
        return undefined;
      }
      const session = JSON.parse(openSession(refreshToken));
      return session?.v === 1 && session.u && session.p && session.sid
        ? session
        : undefined;
    } catch (err) {
      return undefined;
    }
  }

  private humanNeeded(message: string) {
    return Object.assign(new Error(message), { humanNeeded: true });
  }

  async refreshToken(refreshToken: string): Promise<AuthTokenDetails> {
    const session = this.parseSession(refreshToken);
    if (!session) {
      throw this.humanNeeded('Reconnect this Truth Social channel');
    }
    const sid = session.sid;

    try {
      let token: TokenPayload | undefined;

      if (session.rt) {
        try {
          token = await this.refreshGrant(sid, session.rt);
        } catch (err) {
          // a refused refresh token falls through to a login; anything else
          // (edge, network, rate limit) is not a reason to log in again
          if (!(err instanceof TsError) || err.kind !== 'auth') {
            throw err;
          }
        }
      }

      if (!token) {
        try {
          token = await this.passwordGrant(sid, session.u, session.p);
        } catch (err) {
          if (err instanceof TsError && err.kind === 'mfa') {
            if (!session.t || typeof err.body?.mfa_token !== 'string') {
              throw this.humanNeeded(
                'Truth Social needs a 2FA code to renew this channel, please reconnect it'
              );
            }
            token = await this.mfaGrant(
              sid,
              err.body.mfa_token,
              this.totpCode(session.t)
            );
          } else if (err instanceof TsError && err.kind === 'device') {
            throw this.humanNeeded(
              'Truth Social wants to verify this device again, please reconnect this channel'
            );
          } else if (err instanceof TsError && err.kind === 'auth') {
            throw this.humanNeeded(
              'Truth Social rejected the saved login, please reconnect this channel'
            );
          } else {
            throw err;
          }
        }
      }

      const updated: StoredSession = {
        ...session,
        rt: token.refresh_token || undefined,
        at: token.access_token,
      };
      const account = await this.verifyCredentials(sid, token.access_token);
      return {
        id: String(account.id),
        name: account.display_name || account.username,
        accessToken: token.access_token,
        refreshToken: this.encodeSession(updated),
        expiresIn: this.expiresIn(token),
        picture: account.avatar || '',
        username: account.username || account.acct,
      };
    } catch (err: any) {
      // Edge blocks, rate limits and network errors say nothing about the
      // login: hand back the token already held for a short while instead of
      // flagging the channel, the post path retries and re-checks it.
      if (
        err instanceof TsError &&
        ['edge', 'rate', 'network'].includes(err.kind) &&
        session.at
      ) {
        return {
          id: '',
          name: '',
          username: '',
          accessToken: session.at,
          refreshToken,
          expiresIn: 15 * 60,
        };
      }
      throw err;
    }
  }

  // ---------------------------------------------------------------- posting

  private sessionId(integration?: Integration) {
    const session = integration?.refreshToken
      ? this.parseSession(integration.refreshToken)
      : undefined;
    // a channel without a stored session still keeps one id per channel
    return (
      session?.sid ||
      (integration?.id
        ? sha(`truthsocial:${integration.id}`).slice(0, 32)
        : randomUUID())
    );
  }

  private async api(
    path: string,
    accessToken: string,
    integration: Integration | undefined,
    init: RequestInit = {}
  ) {
    const sid = this.sessionId(integration);
    const response = await this.fetch(
      `${this.baseUrl()}${path}`,
      {
        ...init,
        headers: {
          ...this.headersFor(sid, accessToken),
          ...((init.headers as Record<string, string>) || {}),
        },
      },
      this.identifier
    );
    this.storeCookies(sid, response.headers);
    return response;
  }

  private async instanceLimits(accessToken: string, integration: Integration) {
    const limits = {
      media: DEFAULT_MAX_MEDIA,
      image: DEFAULT_IMAGE_LIMIT,
      video: DEFAULT_VIDEO_LIMIT,
    };
    try {
      const res = await this.api('/api/v1/instance', accessToken, integration);
      const config = (await res.json())?.configuration;
      const media = Number(config?.statuses?.max_media_attachments);
      const image = Number(config?.media_attachments?.image_size_limit);
      const video = Number(config?.media_attachments?.video_size_limit);
      limits.media = media > 0 ? media : limits.media;
      limits.image = image > 0 ? image : limits.image;
      limits.video = video > 0 ? video : limits.video;
    } catch (err) {
      /* the defaults apply when the instance does not say */
    }
    return limits;
  }

  override async checkValidity(
    posts: Array<ValidityMedia[]>,
    settings: any,
    additionalSettings: any[]
  ): Promise<string | true> {
    if (posts?.some((p) => (p?.length ?? 0) > DEFAULT_MAX_MEDIA)) {
      return `There can be maximum ${DEFAULT_MAX_MEDIA} media files in a post.`;
    }
    return true;
  }

  private async uploadMedia(
    media: NonNullable<PostDetails['media']>[number],
    accessToken: string,
    integration: Integration,
    limits: { image: number; video: number }
  ): Promise<string> {
    const limit = media.type === 'video' ? limits.video : limits.image;
    const size = await this.mediaSize(media.path, this.identifier);
    if (size > limit) {
      throw new BadBody(
        this.identifier,
        JSON.stringify({ size, limit }),
        '{}',
        `The ${media.type} is larger than Truth Social allows (${Math.floor(
          limit / 1024 / 1024
        )}MB)`
      );
    }

    const buffer = await this.readOrFetch(media.path);
    const filename = media.path.split('?')[0].split('/').pop() || 'media';
    const form = new FormData();
    form.append('file', new Blob([new Uint8Array(buffer)]), filename);
    if (media.alt) {
      form.append('description', media.alt);
    }

    const res = await this.api('/api/v1/media', accessToken, integration, {
      method: 'POST',
      body: form,
    });
    const json: any = await res.json();
    if (!json?.id) {
      throw new BadBody(
        this.identifier,
        '{}',
        '{}',
        'Truth Social did not accept the media'
      );
    }
    return String(json.id);
  }

  private async publish(
    postDetails: PostDetails,
    accessToken: string,
    integration: Integration,
    replyTo?: string
  ): Promise<PostResponse> {
    // verify a token that is about to expire before spending a post on it
    if (
      integration?.tokenExpiration &&
      dayjs(integration.tokenExpiration).diff(dayjs(), 'second') < EXPIRY_MARGIN
    ) {
      await this.api(
        '/api/v1/accounts/verify_credentials',
        accessToken,
        integration
      );
    }

    const media = postDetails.media || [];
    const limits = media.length
      ? await this.instanceLimits(accessToken, integration)
      : {
          media: DEFAULT_MAX_MEDIA,
          image: DEFAULT_IMAGE_LIMIT,
          video: DEFAULT_VIDEO_LIMIT,
        };
    if (media.length > limits.media) {
      throw new BadBody(
        this.identifier,
        '{}',
        '{}',
        `Truth Social allows at most ${limits.media} media files in a post`
      );
    }

    const mediaIds: string[] = [];
    for (const item of media) {
      mediaIds.push(
        await this.uploadMedia(item, accessToken, integration, limits)
      );
    }

    const res = await this.api('/api/v1/statuses', accessToken, integration, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        // a retried activity must not publish twice
        'Idempotency-Key': `postiz-${postDetails.id}`,
      },
      body: JSON.stringify({
        content_type: 'text/plain',
        in_reply_to_id: replyTo || '',
        media_ids: mediaIds,
        poll: null,
        published: true,
        status: postDetails.message,
        title: '',
        visibility: 'public',
        group_timeline_visible: false,
      }),
    });
    const status: any = await res.json();
    const statusId = String(status.id);

    return {
      id: postDetails.id,
      postId: statusId,
      releaseURL:
        status.url ||
        `${this.baseUrl()}/@${
          status.account?.username || integration?.profile || ''
        }/${statusId}`,
      status: 'completed',
    };
  }

  async post(
    id: string,
    accessToken: string,
    postDetails: PostDetails[],
    integration: Integration
  ): Promise<PostResponse[]> {
    const [firstPost] = postDetails;
    return [await this.publish(firstPost, accessToken, integration)];
  }

  async comment(
    id: string,
    postId: string,
    lastCommentId: string | undefined,
    accessToken: string,
    postDetails: PostDetails[],
    integration: Integration
  ): Promise<PostResponse[]> {
    const [commentPost] = postDetails;
    return [
      await this.publish(
        commentPost,
        accessToken,
        integration,
        lastCommentId || postId
      ),
    ];
  }

  // --------------------------------------------------------------- mentions

  override async mention(
    token: string,
    d: { query: string },
    id: string,
    integration: Integration
  ) {
    const query = new URLSearchParams({
      q: d.query,
      type: 'accounts',
      limit: '10',
      resolve: 'false',
    });
    const res = await this.api(`/api/v2/search?${query}`, token, integration);
    const json: any = await res.json();
    return (json?.accounts || []).map((a: any) => ({
      id: a.acct || a.username,
      label: a.display_name || a.username,
      image: a.avatar || '',
    }));
  }

  mentionFormat(idOrHandle: string, name: string) {
    return `@${idOrHandle}`;
  }
}
