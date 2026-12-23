import { AppBskyRichtextFacet, RichText, UnicodeString } from '@atproto/api';
import sharp from 'sharp';
import { parseFragment } from 'parse5';
import { blueskyShortUrl } from '@gitroom/helpers/utils/bluesky.short.url';
import { getSsrfSafeAxios } from '@gitroom/nestjs-libraries/dtos/webhooks/ssrf.safe.dispatcher';

// Bluesky never unfurls a link by itself: the client builds the card
// (app.bsky.embed.external) from the page's metadata, and shows the link text
// shortened while the facet keeps the full URL. The official app does both;
// these do the same for posts published through Postiz.

// These bound what a page or image can cost. Together with the resize timeout
// below, a card holds a post for about half a minute at the very worst.
const PAGE_MAX_BYTES = 1_000_000;
const PAGE_TIMEOUT_MS = 10_000;
const TAG_MAX_LENGTH = 8192;
const TAGS_MAX = 300;
const IMAGE_MAX_BYTES = 10_000_000;
const IMAGE_MAX_PIXELS = 50_000_000;
const IMAGE_FORMATS = ['jpeg', 'png', 'webp', 'gif', 'heif'];
const THUMB_MAX_SIDE = 1200;
// maxSize of the thumb blob in the app.bsky.embed.external lexicon
const THUMB_MAX_BYTES = 1_000_000;
export const LINK_CARD_THUMB_TIMEOUT_MS = 15_000;
const TITLE_MAX = 300;
const DESCRIPTION_MAX = 1000;

const linkUri = (facet: AppBskyRichtextFacet.Main): string | undefined =>
  (
    facet.features.find((f) => f.$type === 'app.bsky.richtext.facet#link') as
      | AppBskyRichtextFacet.Link
      | undefined
  )?.uri;

// The URI of the first link in the text, after detectFacets.
export const firstLinkUri = (rt: RichText): string | undefined => {
  const links = (rt.facets || [])
    .filter((f) => linkUri(f))
    .sort((a, b) => a.index.byteStart - b.index.byteStart);
  return links.length ? linkUri(links[0]) : undefined;
};

// Port of shortenLinks in bluesky-social/social-app: replace each link's text
// with its short form and keep the facet pointing at the full URL. Run it after
// detectFacets.
export const shortenLinks = (rt: RichText): RichText => {
  if (!rt.facets?.length) {
    return rt;
  }
  rt = rt.clone();
  // insert/delete renumber the facets, so walk them by position from the end
  const links = rt
    .facets!.filter((f) => linkUri(f))
    .sort((a, b) => b.index.byteStart - a.index.byteStart);
  for (const facet of links) {
    const { byteStart, byteEnd } = facet.index;
    const url = rt.unicodeText.slice(byteStart, byteEnd);
    const shortened = new UnicodeString(blueskyShortUrl(url));
    if (shortened.utf16 === url) {
      continue;
    }
    rt.insert(byteStart, shortened.utf16);
    facet.index.byteStart = byteStart;
    facet.index.byteEnd = byteStart + shortened.length;
    rt.delete(byteStart + shortened.length, byteEnd + shortened.length);
  }
  return rt;
};

export type LinkCardMeta = {
  title: string;
  description: string;
  image: string;
};

const clean = (text: string | undefined, max: number): string =>
  // by code point, so an emoji is never cut in half
  Array.from((text || '').replace(/\s+/g, ' ').trim())
    .slice(0, max)
    .join('');

const SKIPPED_BLOCKS: Record<string, RegExp> = {
  '<!--': /-->/g,
  '<script': /<\/script/gi,
  '<style': /<\/style/gi,
};

// The page's <meta> and <title> elements. The page is untrusted, and a full
// parse can take quadratic time on deeply nested or malformed markup, so the
// tags are found with a single forward scan and only a short slice from each
// one, up to TAGS_MAX of them, is given to the HTML parser.
const headElements = (html: string): any[] => {
  const elements: any[] = [];
  const scan = /<!--|<(?:script|style|meta|title)(?=[\s/>])/gi;
  let match: RegExpExecArray | null;
  while (elements.length < TAGS_MAX && (match = scan.exec(html))) {
    const blockEnd = SKIPPED_BLOCKS[match[0].toLowerCase()];
    if (blockEnd) {
      blockEnd.lastIndex = scan.lastIndex;
      if (!blockEnd.exec(html)) {
        break;
      }
      scan.lastIndex = blockEnd.lastIndex;
      continue;
    }
    const fragment = parseFragment(
      html.slice(match.index, match.index + TAG_MAX_LENGTH)
    ) as any;
    elements.push(fragment.childNodes[0]);
  }
  return elements;
};

// Open Graph and Twitter card metadata, with <title> and the plain description
// as fallbacks. Nothing in the page is run.
export const parseLinkCardMeta = (
  html: string,
  pageUrl: string
): LinkCardMeta => {
  const meta: Record<string, string> = {};
  let titleTag = '';
  for (const element of headElements(html)) {
    if (element?.nodeName === 'title') {
      titleTag = titleTag || element.childNodes[0]?.value || '';
      continue;
    }
    const attrs: Record<string, string> = {};
    for (const { name, value } of element?.attrs || []) {
      attrs[name] = value;
    }
    const key = (attrs.property || attrs.name || '').toLowerCase();
    if (key && attrs.content && !meta[key]) {
      meta[key] = attrs.content;
    }
  }

  let image = '';
  const rawImage =
    meta['og:image'] || meta['og:image:url'] || meta['twitter:image'] || '';
  if (rawImage) {
    try {
      const resolved = new URL(rawImage.trim(), pageUrl);
      if (resolved.protocol === 'https:' || resolved.protocol === 'http:') {
        image = resolved.toString();
      }
    } catch (e) {
      image = '';
    }
  }

  return {
    title: clean(
      meta['og:title'] || meta['twitter:title'] || titleTag,
      TITLE_MAX
    ),
    description: clean(
      meta['og:description'] ||
        meta['twitter:description'] ||
        meta['description'],
      DESCRIPTION_MAX
    ),
    image,
  };
};

const decodePage = (page: Buffer, contentType: string): string => {
  const charset = /charset=["']?([\w-]+)/i.exec(
    contentType + page.toString('latin1', 0, 1024)
  )?.[1];
  try {
    return new TextDecoder(charset || 'utf-8').decode(page);
  } catch (e) {
    return page.toString('utf8');
  }
};

// The page's card metadata, or undefined when it can't be read or has none.
// The metadata is at the top of the page, so only its first PAGE_MAX_BYTES are
// downloaded. axios' own `timeout` only covers an idle socket: the signal is
// what stops a server that keeps sending a byte at a time.
export const fetchLinkCardMeta = async (
  url: string,
  timeout = PAGE_TIMEOUT_MS
): Promise<LinkCardMeta | undefined> => {
  const response = await getSsrfSafeAxios().get(url, {
    responseType: 'stream',
    signal: AbortSignal.timeout(timeout),
    maxRedirects: 4,
    // any status resolves, so the body of an error page is closed below too
    validateStatus: () => true,
    headers: {
      Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5',
      'User-Agent': 'Mozilla/5.0 (compatible; Postiz link preview)',
    },
  });

  try {
    const type = String(response.headers?.['content-type'] || '');
    if (response.status !== 200 || !/html/i.test(type)) {
      return undefined;
    }

    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of response.data) {
      chunks.push(chunk);
      size += chunk.length;
      if (size >= PAGE_MAX_BYTES) {
        break;
      }
    }

    const page = Buffer.concat(chunks).subarray(0, PAGE_MAX_BYTES);
    const finalUrl = response.request?.res?.responseUrl || url;
    const meta = parseLinkCardMeta(decodePage(page, type), finalUrl);
    return meta.title || meta.description ? meta : undefined;
  } finally {
    response.data.destroy();
  }
};

// The page's image as a JPEG that fits Bluesky's thumb limit. Separate from
// the provider's reduceImageBySize, which handles the user's own media: this
// one is picked by whoever runs the linked page.
export const fetchLinkCardThumb = async (
  url: string,
  signal: AbortSignal
): Promise<Buffer> => {
  const { data } = await getSsrfSafeAxios().get(url, {
    responseType: 'arraybuffer',
    signal,
    maxContentLength: IMAGE_MAX_BYTES,
    maxRedirects: 4,
  });

  const options = { limitInputPixels: IMAGE_MAX_PIXELS };
  const { format } = await sharp(data, options).metadata();
  if (!IMAGE_FORMATS.includes(format!)) {
    throw new Error(`Unsupported link card image: ${format}`);
  }

  const image = sharp(data, options)
    .rotate()
    .resize({
      width: THUMB_MAX_SIDE,
      height: THUMB_MAX_SIDE,
      fit: 'inside',
      withoutEnlargement: true,
    })
    .flatten({ background: '#ffffff' })
    .timeout({ seconds: 10 });
  for (const quality of [85, 60, 30]) {
    signal.throwIfAborted();
    const thumb = await image.clone().jpeg({ quality }).toBuffer();
    if (thumb.length <= THUMB_MAX_BYTES) {
      return thumb;
    }
  }
  throw new Error('Link card image is too large');
};
