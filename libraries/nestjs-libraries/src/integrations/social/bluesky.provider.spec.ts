import http from 'node:http';
import { AddressInfo } from 'node:net';
import { gzipSync } from 'node:zlib';
import { RichText } from '@atproto/api';
import sharp from 'sharp';
import {
  blueskyLength,
  blueskySliceEnd,
  graphemeLength,
} from '@gitroom/helpers/utils/bluesky.short.url';
import {
  fetchLinkCardMeta,
  parseLinkCardMeta,
  shortenLinks,
} from '@gitroom/nestjs-libraries/integrations/social/bluesky.card';
import { BlueskyProvider } from '@gitroom/nestjs-libraries/integrations/social/bluesky.provider';

// The test server listens on 127.0.0.1, so only that address is let through;
// every other private address stays blocked. `mockAllowLocal = false` restores
// the real check.
let mockAllowLocal = true;
jest.mock(
  '@gitroom/nestjs-libraries/dtos/webhooks/webhook.url.validator',
  () => {
    const actual = jest.requireActual(
      '@gitroom/nestjs-libraries/dtos/webhooks/webhook.url.validator'
    );
    return {
      ...actual,
      isBlockedIp: (ip: string) =>
        !(mockAllowLocal && ip === '127.0.0.1') && actual.isBlockedIp(ip),
    };
  }
);

type Handler = (req: http.IncomingMessage, res: http.ServerResponse) => void;

const routes: Record<string, Handler> = {};
const requests: string[] = [];
const closed: string[] = [];
let server: http.Server;
let base = '';

const html =
  (body: string, headers: Record<string, string> = {}): Handler =>
  (req, res) => {
    res.writeHead(200, { 'content-type': 'text/html', ...headers });
    res.end(body);
  };

const page = (image?: string) =>
  html(
    `<head><title>Fallback</title>
    <meta property="og:title" content="It&#x27;s &quot;A &gt; B&quot; &amp; more &rsquo;">
    <meta property="og:description" content='Some description'>
    ${image ? `<meta property="og:image" content="${image}">` : ''}</head>`
  );

const drip =
  (contentType: string): Handler =>
  (req, res) => {
    res.writeHead(200, { 'content-type': contentType });
    const interval = setInterval(() => res.write(' '), 20);
    res.on('close', () => {
      clearInterval(interval);
      closed.push(req.url!);
    });
  };

const endless =
  (contentType: string, chunk: Buffer): Handler =>
  (req, res) => {
    res.writeHead(200, { 'content-type': contentType });
    const write = () => {
      while (!res.destroyed && res.write(chunk));
    };
    res.on('drain', write);
    res.on('close', () => closed.push(req.url!));
    write();
  };

const makeAgent = () => {
  const blobs: { data: Buffer; encoding?: string }[] = [];
  const agent = {
    blobs,
    uploadBlob: jest.fn(async (data: any, opts?: any) => {
      const bytes = Buffer.from(
        data instanceof Blob ? await data.arrayBuffer() : data
      );
      blobs.push({ data: bytes, encoding: opts?.encoding });
      return { data: { blob: { ref: `blob${blobs.length}` } } };
    }),
    post: jest.fn(async (_record: any) => ({ uri: 'at://did/post/abc' })),
    getPostThread: jest.fn(async () => ({
      data: { thread: { post: { cid: 'parent', record: {} } } },
    })),
    com: {
      atproto: {
        identity: {
          resolveHandle: async () => ({ data: { did: 'did:plc:x' } }),
        },
      },
    },
  };
  return agent;
};

const finalize = async (
  message: string,
  media: any[] = [],
  agent = makeAgent()
) => {
  const provider = new BlueskyProvider();
  jest.spyOn(provider as any, 'getAgent').mockResolvedValue(agent);
  const result = await provider.finalizePost(
    'token',
    { jobId: '', message, media, attempting: true, confirmed: true } as any,
    { internalId: 'did' } as any
  );
  return { result, agent, record: agent.post.mock.calls[0]?.[0] };
};

const linkText = (rt: { text: string; facets?: any[] }) =>
  (rt.facets || []).map((f) => [
    Buffer.from(rt.text)
      .subarray(f.index.byteStart, f.index.byteEnd)
      .toString(),
    f.features[0].uri,
  ]);

beforeAll(async () => {
  server = http.createServer((req, res) => {
    requests.push(req.url!);
    const handler = routes[req.url!];
    if (!handler) {
      res.writeHead(404, { 'content-type': 'text/html' });
      return res.end('<title>Not found</title>');
    }
    return handler(req, res);
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const photo = await sharp({
    create: {
      width: 3000,
      height: 2000,
      channels: 3,
      background: '#000',
      noise: { type: 'gaussian', mean: 128, sigma: 60 },
    },
  })
    .jpeg({ quality: 90 })
    .toBuffer();
  const image =
    (body: Buffer | string, type = 'image/jpeg'): Handler =>
    (req, res) => {
      res.writeHead(200, { 'content-type': type });
      res.end(body);
    };
  routes['/photo.jpg'] = image(photo);
  routes['/broken.jpg'] = image('not an image');
  routes['/vector.svg'] = image(
    '<svg xmlns="http://www.w3.org/2000/svg" width="9" height="9"/>',
    'image/svg+xml'
  );
  // 10000 x 10000, a few hundred KB compressed
  routes['/bomb.png'] = image(
    await sharp({
      create: { width: 10000, height: 10000, channels: 3, background: '#fff' },
    })
      .png()
      .toBuffer(),
    'image/png'
  );
  routes['/huge.jpg'] = endless('image/jpeg', Buffer.alloc(65536));
  routes['/slow.jpg'] = drip('image/jpeg');

  routes['/full'] = page('/photo.jpg');
  for (const name of [
    'broken.jpg',
    'vector.svg',
    'bomb.png',
    'huge.jpg',
    'slow.jpg',
    'missing.jpg',
  ]) {
    routes[`/with-${name}`] = page(`/${name}`);
  }
  routes['/with-internal'] = page('http://10.0.0.5/secret.png');
  routes['/fallback'] = html(
    '<title>\n Plain &amp; simple </title><meta name="description" content="Meta description">'
  );
  routes['/empty'] = html('<p>nothing here</p>');
  routes['/json'] = (req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"title":"<title>no</title>"}');
  };
  routes['/slow'] = drip('text/html');
  routes['/huge'] = (req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.write('<title>Huge page</title>');
    endless('text/html', Buffer.alloc(65536, 'x'))(
      req,
      Object.assign(res, { writeHead: () => res })
    );
  };
  routes['/gzip'] = html(
    gzipSync(
      Buffer.concat([
        Buffer.from('<title>Zipped</title>'),
        Buffer.alloc(200_000_000, 'x'),
      ])
    ) as any,
    { 'content-encoding': 'gzip' }
  );
  routes['/sjis'] = html(
    Buffer.concat([
      Buffer.from('<meta charset="shift_jis"><title>'),
      Buffer.from([0x93, 0xfa, 0x96, 0x7b]),
      Buffer.from('</title>'),
    ]) as any
  );
  const redirect =
    (location: string): Handler =>
    (req, res) => {
      res.writeHead(302, { location });
      res.end();
    };
  routes['/redirect'] = redirect('/dir/page');
  routes['/dir/page'] = html(
    '<title>Moved</title><meta property="og:image" content="cover.png">'
  );
  routes['/to-metadata'] = redirect('http://169.254.169.254/latest');
  routes['/to-ipv6'] = redirect('http://[::1]/');
  routes['/to-file'] = redirect('file:///etc/passwd');
  routes['/loop'] = redirect('/loop');
});

afterAll(() => {
  server.closeAllConnections();
  server.close();
});

beforeEach(() => {
  mockAllowLocal = true;
  requests.length = 0;
  closed.length = 0;
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
});

afterEach(() => jest.restoreAllMocks());

// Real deadlines are 10s and 15s
const shortDeadlines = () => {
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  jest.spyOn(AbortSignal, 'timeout').mockImplementation(() => timeout(400));
};

describe('bluesky link card', () => {
  it('attaches a card with title, description and image', async () => {
    const { result, agent, record } = await finalize(`Read ${base}/full now`);
    expect(result.status).toBe('completed');
    expect(record.embed).toEqual({
      $type: 'app.bsky.embed.external',
      external: {
        uri: `${base}/full`,
        title: 'It\'s "A > B" & more ’',
        description: 'Some description',
        thumb: { ref: 'blob1' },
      },
    });
    expect(agent.blobs[0].encoding).toBe('image/jpeg');
    expect(agent.blobs[0].data.length).toBeLessThanOrEqual(1_000_000);
    const { format, width } = await sharp(agent.blobs[0].data).metadata();
    expect([format, width]).toEqual(['jpeg', 1200]);
  });

  it('falls back to <title> and the meta description', async () => {
    const { record } = await finalize(`${base}/fallback`);
    expect(record.embed.external).toEqual({
      uri: `${base}/fallback`,
      title: 'Plain & simple',
      description: 'Meta description',
    });
  });

  it.each([
    'broken.jpg',
    'vector.svg',
    'bomb.png',
    'huge.jpg',
    'slow.jpg',
    'missing.jpg',
    'internal',
  ])('publishes the card without a thumb: %s', async (name) => {
    shortDeadlines();
    const { result, agent, record } = await finalize(`${base}/with-${name}`);
    expect(result.status).toBe('completed');
    expect(record.embed.external.description).toBe('Some description');
    expect(record.embed.external.thumb).toBeUndefined();
    expect(agent.uploadBlob).not.toHaveBeenCalled();
  });

  it('publishes the card without a thumb when the upload fails', async () => {
    const agent = makeAgent();
    agent.uploadBlob.mockRejectedValue(new Error('blob store down'));
    const { result, record } = await finalize(`${base}/full`, [], agent);
    expect(result.status).toBe('completed');
    expect(record.embed.external.thumb).toBeUndefined();
  });

  it.each([
    'empty',
    'json',
    'slow',
    '404',
    'to-metadata',
    'to-ipv6',
    'to-file',
    'loop',
  ])('publishes without a card: %s', async (name) => {
    shortDeadlines();
    const { result, agent, record } = await finalize(`${base}/${name}`);
    // completed on the first try: no prepFailures, no re-arming
    expect(result.status).toBe('completed');
    expect(agent.post).toHaveBeenCalledTimes(1);
    expect(record.embed).toBeUndefined();
    expect(record.facets).toHaveLength(1);
  });

  it('publishes without a card when nothing listens', async () => {
    const { result, record } = await finalize('http://127.0.0.1:1/x');
    expect(result.status).toBe('completed');
    expect(record.embed).toBeUndefined();
  });

  it('does not fetch anything without a link', async () => {
    const { record } = await finalize('no link here');
    expect(record.embed).toBeUndefined();
    expect(requests).toEqual([]);
  });

  it('keeps the media when there is also a link', async () => {
    const { record } = await finalize(`${base}/full`, [
      { path: `${base}/photo.jpg`, alt: 'alt text' },
    ]);
    expect(record.embed.$type).toBe('app.bsky.embed.images');
    expect(record.embed.images[0].alt).toBe('alt text');
    expect(requests).toEqual(['/photo.jpg']);
  });

  it('attaches a card to a comment', async () => {
    const agent = makeAgent();
    const provider = new BlueskyProvider();
    jest.spyOn(provider as any, 'getAgent').mockResolvedValue(agent);
    await provider.comment(
      'did',
      'at://root',
      undefined,
      'token',
      [{ id: '1', message: `${base}/full`, settings: {}, media: [] }] as any,
      {} as any
    );
    const record = agent.post.mock.calls[0][0];
    expect(record.embed.external.thumb).toEqual({ ref: 'blob1' });
    expect(record.reply.parent.cid).toBe('parent');
  });
});

describe('bluesky link card page fetch', () => {
  it('blocks a local address without the test exception', async () => {
    mockAllowLocal = false;
    await expect(fetchLinkCardMeta(`${base}/full`)).rejects.toThrow(
      'Blocked IP'
    );
    await expect(
      fetchLinkCardMeta(base.replace('127.0.0.1', 'localhost'))
    ).rejects.toThrow('Blocked IP');
    expect(requests).toEqual([]);
  });

  it.each(['to-metadata', 'to-ipv6'])(
    'blocks a redirect to a private address: %s',
    async (name) => {
      await expect(fetchLinkCardMeta(`${base}/${name}`)).rejects.toThrow(
        'Blocked IP'
      );
      expect(requests).toEqual([`/${name}`]);
    }
  );

  it.each(['huge', 'gzip'])(
    'reads only the start of the page: %s',
    async (name) => {
      const meta = await fetchLinkCardMeta(`${base}/${name}`);
      expect(meta!.title).toBe(name === 'huge' ? 'Huge page' : 'Zipped');
    }
  );

  it('closes the connection of a page it stops reading', async () => {
    await fetchLinkCardMeta(`${base}/huge`);
    await expect(fetchLinkCardMeta(`${base}/slow`, 200)).rejects.toThrow();
    await new Promise((done) => setTimeout(done, 100));
    expect(closed).toEqual(['/huge', '/slow']);
  });

  it('resolves a relative image against the redirected page', async () => {
    const meta = await fetchLinkCardMeta(`${base}/redirect`);
    expect(meta).toMatchObject({
      title: 'Moved',
      image: `${base}/dir/cover.png`,
    });
  });

  it('decodes the charset of the page', async () => {
    expect((await fetchLinkCardMeta(`${base}/sjis`))!.title).toBe('日本');
  });
});

describe('parseLinkCardMeta', () => {
  it('ignores tags in comments and scripts', () => {
    const meta = parseLinkCardMeta(
      `<!-- <meta property="og:title" content="old"> -->
       <script>var a = '<meta property="og:title" content="js">';</script>
       <META content=New property=og:title>`,
      'https://example.com'
    );
    expect(meta.title).toBe('New');
  });

  it('does not cut an emoji in half', () => {
    const { title } = parseLinkCardMeta(
      `<title>${'a'.repeat(299)}😀😀</title>`,
      'https://example.com'
    );
    expect(title).toBe('a'.repeat(299) + '😀');
  });

  it.each([
    ['<meta '],
    ['<meta a="'],
    ["<meta a='"],
    ['<title>'],
    ['<!--'],
    ['<script '],
    ['<meta property="og:x" content="y">'],
    ['<meta a b c d e f g h '],
    ['<title><b><p>'],
    ['<div>'],
    ['&#x27;&amp'],
    ['<'],
  ])('stays fast on hostile markup: %s', (chunk) => {
    const started = Date.now();
    parseLinkCardMeta(
      chunk.repeat(Math.ceil(1_000_000 / chunk.length)),
      'https://example.com'
    );
    expect(Date.now() - started).toBeLessThan(1500);
  });
});

describe('bluesky short links', () => {
  const long = 'https://example.com/a/very/long/path/to/an/article?with=query';
  const short = 'example.com/a/very/long/...';

  it.each([
    [`👨‍👩‍👧‍👦 日本語 ${long}, and (${long}) 🎉 ${long}!`, 3],
    [`${long}.`, 1],
    [`example.com(${long}`, 1],
    [`HTTPS://EXAMPLE.com/a/very/long/path/to/an/article`, 0],
    [`example.com/a/very/long/path/to/an/article ${long}`, 2],
    [`@user.bsky.social ${long}\n${long} #tag`, 4],
    [`https://example.com/wiki/A_(very_long_disambiguation)`, 1],
    [`https://example.com/`, 1],
    [`${'🎉'.repeat(50)}${long}`, 0],
  ])('counts what is published: %s', async (text, facets) => {
    const detected = new RichText({ text });
    await detected.detectFacets(makeAgent() as any);
    const rt = shortenLinks(detected);
    expect(rt.facets || []).toHaveLength(facets);
    expect(blueskyLength(text)).toBe(
      Math.max(graphemeLength(rt.text), Math.ceil(rt.unicodeText.length / 10))
    );
    expect(graphemeLength(rt.text)).toBe(rt.graphemeLength);
    for (const [shown, uri] of linkText(rt)) {
      if (uri === long && !shown.startsWith('example.com(')) {
        expect(shown).toBe(short);
      }
    }
  });

  it('counts text over 3000 bytes as too long', () => {
    expect(blueskyLength('👨‍👩‍👧‍👦'.repeat(200))).toBeGreaterThan(300);
    expect(blueskyLength('a'.repeat(300))).toBe(300);
    expect(blueskyLength('日'.repeat(300))).toBe(300);
    expect(blueskyLength('')).toBe(0);
  });

  it('cuts the preview where the count reaches the limit', () => {
    const fits = `${'a'.repeat(270)} ${long}`;
    expect(blueskySliceEnd(fits, 300)).toBe(fits.length);
    expect(blueskySliceEnd('a'.repeat(400), 300)).toBe(300);
  });
});
