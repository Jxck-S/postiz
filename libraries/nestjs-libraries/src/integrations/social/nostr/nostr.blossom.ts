import { createHash } from 'crypto';
import { finalizeEvent } from 'nostr-tools';
import {
  getSsrfSafeDispatcher,
} from '@gitroom/nestjs-libraries/dtos/webhooks/ssrf.safe.dispatcher';
import {
  isPrivateHostAllowed,
  normaliseBlossomUrl,
} from '@gitroom/nestjs-libraries/integrations/social/nostr/nostr.settings';

const UPLOAD_TIMEOUT = 60_000;
const MIRROR_TIMEOUT = 30_000;
const AUTH_LIFETIME = 5 * 60;

export type BlossomUpload = { url: string; sha256: string; server: string };

export const sha256Hex = (bytes: Buffer | Uint8Array) =>
  createHash('sha256').update(bytes).digest('hex');

// BUD-01/02: the authorization is a signed kind 24242 event with the verb
// (`t`), an expiration and the blob hash (`x`). It carries no `server` tag, so
// the same token is valid on every server (same construction as python-blossom).
// Sent as `Authorization: Nostr <base64(JSON)>`; some servers only decode the
// URL-safe unpadded form, so `urlSafe` produces that variant.
export function blossomAuthorization(
  secretKey: Uint8Array,
  verb: 'upload' | 'delete' | 'get' | 'list',
  sha256: string,
  options: { urlSafe?: boolean; now?: number; content?: string } = {}
): string {
  const createdAt = options.now ?? Math.floor(Date.now() / 1000);
  const event = finalizeEvent(
    {
      kind: 24242,
      created_at: createdAt,
      content: options.content || `${verb} ${sha256.slice(0, 8)}`,
      tags: [
        ['t', verb],
        ['x', sha256],
        ['expiration', String(createdAt + AUTH_LIFETIME)],
      ],
    },
    secretKey
  );
  const json = Buffer.from(JSON.stringify(event)).toString('base64');
  return `Nostr ${
    options.urlSafe
      ? json.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
      : json
  }`;
}

// Never put a token, an auth header or the server's response body in an error:
// only the status and the server's own X-Reason.
async function request(
  server: string,
  path: string,
  init: RequestInit,
  timeoutMs: number
): Promise<Response> {
  const url = normaliseBlossomUrl(server);
  if (!url) {
    throw new Error('Blossom server URL is not allowed');
  }
  const hostname = new URL(url).hostname;
  return fetch(`${url}${path}`, {
    ...init,
    redirect: 'error',
    signal: AbortSignal.timeout(timeoutMs),
    // @ts-ignore - undici-only option, not in the lib.dom RequestInit type
    dispatcher: isPrivateHostAllowed(hostname)
      ? undefined
      : getSsrfSafeDispatcher(),
  });
}

const reasonOf = (response: Response) =>
  `${response.status} ${(response.headers.get('x-reason') || '')
    .replace(/[\r\n]+/g, ' ')
    .slice(0, 200)}`.trim();

// BUD-02 descriptors must carry the sha256 of what was stored: a server that
// answers with another hash stored (or substituted) different bytes, and that
// URL must never end up in a signed note.
export function readDescriptor(
  descriptor: any,
  sha256: string,
  server: string
): BlossomUpload {
  const url = typeof descriptor?.url === 'string' ? descriptor.url : '';
  if (!/^https?:\/\//i.test(url) || /[\s"<>]/.test(url)) {
    throw new Error(`Blossom ${server} did not return a blob url`);
  }
  if (String(descriptor?.sha256 || '').toLowerCase() !== sha256) {
    throw new Error(`Blossom ${server} returned a different sha256`);
  }
  return { url, sha256, server };
}

// BUD-02: PUT /upload with the signed auth event
export async function uploadBlob(
  server: string,
  bytes: Buffer,
  mimeType: string,
  secretKey: Uint8Array
): Promise<BlossomUpload> {
  const sha256 = sha256Hex(bytes);
  let lastReason = '';

  for (const urlSafe of [false, true]) {
    const response = await request(
      server,
      '/upload',
      {
        method: 'PUT',
        headers: {
          Authorization: blossomAuthorization(secretKey, 'upload', sha256, {
            urlSafe,
            content: 'Upload blob',
          }),
          'Content-Type': mimeType,
          'X-SHA-256': sha256,
        },
        body: bytes as unknown as BodyInit,
      },
      UPLOAD_TIMEOUT
    );

    if (response.ok) {
      return readDescriptor(
        await response.json().catch(() => ({})),
        sha256,
        server
      );
    }

    lastReason = reasonOf(response);
    // only an auth decoding problem is worth the other token encoding
    if (![400, 401, 404].includes(response.status)) {
      break;
    }
  }

  throw new Error(`Blossom ${server} rejected the upload (${lastReason})`);
}

// BUD-04: PUT /mirror asks `server` to fetch the blob from `sourceUrl`
export async function mirrorBlob(
  server: string,
  sourceUrl: string,
  sha256: string,
  secretKey: Uint8Array
): Promise<BlossomUpload> {
  const response = await request(
    server,
    '/mirror',
    {
      method: 'PUT',
      headers: {
        Authorization: blossomAuthorization(secretKey, 'upload', sha256, {
          content: 'Mirror blob',
        }),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ url: sourceUrl }),
    },
    MIRROR_TIMEOUT
  );

  if (!response.ok) {
    throw new Error(`Blossom ${server} rejected the mirror (${reasonOf(response)})`);
  }
  return readDescriptor(await response.json().catch(() => ({})), sha256, server);
}

// Uploads to the first server that accepts the blob, falling back to the next
// on any failure. When `mirror` is set the remaining servers are then asked to
// mirror it (best effort: a failing mirror never fails the upload).
export async function uploadWithFallback(
  servers: string[],
  bytes: Buffer,
  mimeType: string,
  secretKey: Uint8Array,
  mirror = false
): Promise<BlossomUpload> {
  const errors: string[] = [];
  for (const server of servers) {
    try {
      const uploaded = await uploadBlob(server, bytes, mimeType, secretKey);
      if (mirror) {
        await Promise.all(
          servers
            .filter((other) => other !== server)
            .map((other) =>
              mirrorBlob(other, uploaded.url, uploaded.sha256, secretKey).catch(
                () => undefined
              )
            )
        );
      }
      return uploaded;
    } catch (err: any) {
      errors.push(err?.message || 'upload failed');
    }
  }
  throw new Error(`No Blossom server accepted the upload: ${errors.join('; ')}`);
}
