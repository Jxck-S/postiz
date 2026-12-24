// Bluesky counts the text it displays against its 300-grapheme limit, and the
// official app displays a link shortened to its host and the start of its path
// while the link facet keeps the full URL. These mirror toShortUrl in
// bluesky-social/social-app and the link detection in @atproto/api, so a post
// is counted the way the provider publishes it.

export const blueskyShortUrl = (url: string): string => {
  try {
    const urlp = new URL(url);
    if (urlp.protocol !== 'http:' && urlp.protocol !== 'https:') {
      return url;
    }
    const path =
      (urlp.pathname === '/' ? '' : urlp.pathname) + urlp.search + urlp.hash;
    if (path.length > 15) {
      return urlp.host + path.slice(0, 13) + '...';
    }
    return urlp.host + path;
  } catch (e) {
    return url;
  }
};

// URL_REGEX of @atproto/api. It also matches bare domains, which are linked but
// never shortened: they have to be consumed here too, or a URL right after one
// (example.com(https://...) would be counted as a link of its own.
const LINK_REGEX =
  /(^|\s|\()((https?:\/\/\S+)|([a-z][a-z0-9]*(\.[a-z0-9]+)+\S*))/gim;

// The link as @atproto/api's detectFacets cuts it: trailing punctuation and an
// unbalanced closing parenthesis are not part of it.
const trimLink = (link: string): string => {
  let url = link;
  if (/[.,;:!?]$/.test(url)) {
    url = url.slice(0, -1);
  }
  if (/[)]$/.test(url) && !url.includes('(')) {
    url = url.slice(0, -1);
  }
  return url;
};

export const blueskyDisplayText = (text: string): string =>
  text.replace(LINK_REGEX, (match, lead: string, link: string) => {
    // detectFacets only takes a lowercase scheme
    if (!link.startsWith('http')) {
      return match;
    }
    const url = trimLink(link);
    return lead + blueskyShortUrl(url) + link.slice(url.length);
  });

export const graphemeLength = (text: string): number => {
  if (typeof Intl !== 'undefined' && (Intl as any).Segmenter) {
    const segmenter = new (Intl as any).Segmenter(undefined, {
      granularity: 'grapheme',
    });
    let count = 0;
    for (const _ of segmenter.segment(text)) {
      count++;
    }
    return count;
  }
  return Array.from(text).length;
};

// A post is limited to 300 graphemes and also to 3000 bytes, which text full of
// multi-codepoint emoji reaches first, so every 10 bytes count as at least one.
export const blueskyLength = (text: string): number => {
  const display = blueskyDisplayText(text);
  return Math.max(
    graphemeLength(display),
    Math.ceil(new TextEncoder().encode(display).length / 10)
  );
};

// Where to cut the text so that the part before it fits in `max`.
export const blueskySliceEnd = (text: string, max: number): number => {
  if (blueskyLength(text) <= max) {
    return text.length;
  }
  let low = 0;
  let high = text.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (blueskyLength(text.slice(0, middle)) <= max) {
      low = middle;
    } else {
      high = middle - 1;
    }
  }
  return low;
};
