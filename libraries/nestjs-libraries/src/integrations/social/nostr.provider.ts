import {
  AuthTokenDetails,
  PostDetails,
  PostResponse,
  SocialProvider,
} from '@gitroom/nestjs-libraries/integrations/social/social.integrations.interface';
import { makeSecureId } from '@gitroom/nestjs-libraries/services/make.secure.id';
import dayjs from 'dayjs';
import mime from 'mime';
import sharp from 'sharp';
import { SocialAbstract } from '@gitroom/nestjs-libraries/integrations/social.abstract';
import { finalizeEvent, getPublicKey, nip19 } from 'nostr-tools';
import { AuthService } from '@gitroom/helpers/auth/auth.service';
import { Integration } from '@prisma/client';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { NostrChannelSettingsDto } from '@gitroom/nestjs-libraries/integrations/social/nostr/nostr.settings.dto';
import {
  bootstrapRelays,
  buildImetaTag,
  buildThreadTags,
  defaultBlossomServers,
  defaultRelays,
  ImetaInfo,
  MAX_URLS,
  mentionTags,
  mergeRelayList,
  mergeServerList,
  nostrDefaultAdditionalSettings,
  NostrChannelSettings,
  normaliseBlossomUrl,
  normaliseRelayUrl,
  parseNostrSettings,
  parseSecretKey,
  parseUrlList,
  releaseUrl,
  relayUrls,
  resolveList,
  SETTING,
} from '@gitroom/nestjs-libraries/integrations/social/nostr/nostr.settings';
import {
  loadProfile,
  loadRelayList,
  loadServerList,
  publishEvent,
  RelayResult,
  rememberPublishedList,
} from '@gitroom/nestjs-libraries/integrations/social/nostr/nostr.relay';
import {
  sha256Hex,
  uploadWithFallback,
} from '@gitroom/nestjs-libraries/integrations/social/nostr/nostr.blossom';

type Network = {
  writeRelays: string[];
  blossomServers: string[];
};

type PreparedPost = {
  content: string;
  tags: string[][];
};

type SettingsList = NonNullable<AuthTokenDetails['additionalSettings']>;

export class NostrProvider extends SocialAbstract implements SocialProvider {
  override maxConcurrentJob = 5;
  identifier = 'nostr';
  name = 'Nostr';
  isBetweenSteps = false;
  scopes = [] as string[];
  editor = 'normal' as const;
  toolTip =
    'Provide your Nostr private key as a 64-character hex string or an nsec1… key. It is stored encrypted with this channel.';

  maxLength() {
    return 100000;
  }

  async customFields() {
    return [
      {
        key: 'password',
        label: 'Nostr private key (nsec1… or 64-character hex)',
        hint: 'An nsec1… key or its 64-character hex form; stored encrypted with this channel',
        validation: `/^\\s*(nsec1[02-9ac-hj-np-z]{58}|[0-9a-fA-F]{64})\\s*$/`,
        type: 'password' as const,
      },
    ];
  }

  // Per-channel settings shown in the channel's settings modal. Channels that
  // were connected before get these defaults too (stored values win).
  defaultAdditionalSettings() {
    return nostrDefaultAdditionalSettings();
  }

  async validateAdditionalSettings(settings: any[]) {
    const current = parseNostrSettings(settings);
    const raw = (title: string, fallback: any) => {
      const found = Array.isArray(settings)
        ? settings.find((item) => item?.title === title)
        : undefined;
      return found && found.value !== undefined ? found.value : fallback;
    };
    const instance = plainToInstance(
      NostrChannelSettingsDto,
      {
        relayMode: raw(SETTING.relayMode, current.relayMode),
        relays: raw(SETTING.relays, ''),
        publishRelayList: raw(SETTING.publishRelayList, false),
        replaceRelayList: raw(SETTING.replaceRelayList, false),
        blossomMode: raw(SETTING.blossomMode, current.blossomMode),
        blossomServers: raw(SETTING.blossomServers, ''),
        mediaMode: raw(SETTING.mediaMode, current.mediaMode),
        mirror: raw(SETTING.mirror, false),
        publishBlossomList: raw(SETTING.publishBlossomList, false),
        replaceBlossomList: raw(SETTING.replaceBlossomList, false),
      },
      { enableImplicitConversion: false }
    );
    const errors = await validate(instance as object);
    const first = errors[0];
    return first
      ? Object.values(first.constraints || {})[0] || `Invalid ${first.property}`
      : undefined;
  }

  // NIP-27: the composer inserts `nostr:<bech32>` for a picked mention
  mentionFormat(idOrHandle: string, name: string) {
    const value = (idOrHandle || '').trim();
    if (/^[0-9a-f]{64}$/i.test(value)) {
      return `nostr:${nip19.npubEncode(value.toLowerCase())}`;
    }
    if (/^n(?:pub|profile)1[02-9ac-hj-np-z]+$/i.test(value)) {
      return `nostr:${value.toLowerCase()}`;
    }
    return value;
  }

  async refreshToken(refresh_token: string): Promise<AuthTokenDetails> {
    return {
      refreshToken: '',
      expiresIn: 0,
      accessToken: '',
      id: '',
      name: '',
      picture: '',
      username: '',
    };
  }

  async generateAuthUrl() {
    const state = makeSecureId(17);
    return {
      url: state,
      codeVerifier: makeSecureId(10),
      state,
    };
  }

  private secretKey(password: string) {
    const parsed = parseSecretKey(password);
    if ('error' in parsed) {
      throw new Error(parsed.error);
    }
    return Uint8Array.from(Buffer.from(parsed.hex, 'hex'));
  }

  // Relays and Blossom servers this channel uses, per its settings. The
  // account's lists are looked up again once the cached copy is a few minutes
  // old, so edits made in other Nostr clients are picked up. A lookup no relay
  // answers falls back to the last list seen, then to the own list / server
  // default, and never fails the post.
  private async resolveNetwork(
    pubkey: string,
    settings: NostrChannelSettings
  ): Promise<Network> {
    const ownRelays = parseUrlList(settings.relays, normaliseRelayUrl);
    const ownServers = parseUrlList(settings.blossomServers, normaliseBlossomUrl);

    let loadedWrite: string[] = [];
    if (settings.relayMode !== 'own') {
      try {
        loadedWrite = relayUrls((await loadRelayList(pubkey)).entries, 'write');
      } catch {
        // nothing loaded
      }
    }

    const writeRelays = resolveList(
      settings.relayMode,
      loadedWrite,
      ownRelays,
      defaultRelays()
    );

    let loadedServers: string[] = [];
    if (settings.mediaMode !== 'postiz' && settings.blossomMode !== 'own') {
      try {
        loadedServers = (await loadServerList(pubkey, writeRelays)).servers;
      } catch {
        // nothing loaded
      }
    }

    return {
      writeRelays,
      blossomServers: resolveList(
        settings.blossomMode,
        loadedServers,
        ownServers,
        defaultBlossomServers()
      ),
    };
  }

  async authenticate(params: {
    code: string;
    codeVerifier: string;
    refresh?: string;
  }) {
    let body: { password?: string };
    try {
      body = JSON.parse(Buffer.from(params.code, 'base64').toString());
    } catch {
      return 'Could not read the connection details. Close this window and try connecting again.';
    }

    const parsed = parseSecretKey(body?.password || '');
    if ('error' in parsed) {
      return parsed.error;
    }

    const pubkey = getPublicKey(this.secretKey(parsed.hex));

    // The profile is looked up on the account's own relays as well as the
    // bootstrap/default ones. Never fails the connection
    // (its NIP-65 write relays are where its own events live).
    let user: Record<string, any> = {};
    try {
      let outbox: string[] = [];
      try {
        outbox = relayUrls((await loadRelayList(pubkey)).entries, 'write');
      } catch {
        outbox = [];
      }
      user = await loadProfile(
        pubkey,
        [...new Set([...outbox, ...defaultRelays()])].slice(0, MAX_URLS)
      );
    } catch {
      user = {};
    }

    return {
      id: pubkey,
      name: user.display_name || user.displayName || user.name || 'No Name',
      // The canonical hex form is stored, so an nsec connection signs exactly
      // like a hex one and channels connected before keep working.
      accessToken: AuthService.signJWT({ password: parsed.hex }),
      refreshToken: '',
      expiresIn: dayjs().add(200, 'year').unix() - dayjs().unix(),
      picture: user?.picture || '',
      username: user.name || 'nousername',
    };
  }

  private mimeOf(path: string, type: 'image' | 'video') {
    return (
      mime.getType(path.split(/[?#]/)[0]) ||
      (type === 'video' ? 'video/mp4' : 'application/octet-stream')
    );
  }

  // Builds the note text and the NIP-92 imeta tags. Media goes to Blossom per
  // the channel's media mode:
  // - "both": the note links the Blossom copy with the Postiz URL as a NIP-92
  //   fallback; a file that cannot be uploaded keeps its Postiz URL.
  // - "blossom": the note links only the Blossom copy. When a file cannot be
  //   uploaded anywhere the post fails with the reason, instead of quietly
  //   linking this server after the user chose not to.
  // The Postiz copy is never deleted: the same file is often attached to the
  // other channels of the post or reused from the media library.
  private async prepare(
    post: PostDetails,
    settings: NostrChannelSettings,
    network: Network,
    secretKey: Uint8Array
  ): Promise<PreparedPost> {
    const media = post.media || [];
    if (settings.mediaMode === 'blossom' && media.length && !network.blossomServers.length) {
      throw new Error(
        'This Nostr channel stores media on Blossom only, but it has no Blossom server: add one in the channel settings, publish a Blossom server list (kind 10063), or set BLOSSOM_SERVERS.'
      );
    }
    const useBlossom =
      settings.mediaMode !== 'postiz' && network.blossomServers.length > 0;
    const urls: string[] = [];
    const tags: string[][] = [];

    for (const item of media) {
      const mimeType = this.mimeOf(item.path, item.type);
      const info: ImetaInfo = {
        url: item.path,
        mime: mimeType,
        alt: item.alt,
      };

      if (useBlossom) {
        try {
          const bytes = await this.readOrFetch(item.path);
          const uploaded = await uploadWithFallback(
            network.blossomServers,
            bytes,
            mimeType,
            secretKey,
            settings.mirror
          );
          info.url = uploaded.url;
          info.sha256 = sha256Hex(bytes);
          info.size = bytes.length;
          if (item.type === 'image') {
            try {
              const { width, height } = await sharp(bytes).metadata();
              if (width && height) {
                info.dim = `${width}x${height}`;
              }
            } catch {
              // no dimensions
            }
          }
          if (settings.mediaMode === 'both') {
            info.fallback = [item.path];
          }
        } catch (err: any) {
          if (settings.mediaMode === 'blossom') {
            throw new Error(
              `Could not store media on Blossom: ${err?.message || 'upload failed'}`
            );
          }
          // "both": keep the Postiz URL for this file
        }
      }

      urls.push(info.url);
      tags.push(buildImetaTag(info));
    }

    const message = post.message;
    return {
      content: urls.length ? `${message}\n\n${urls.join('\n\n')}` : message,
      tags,
    };
  }

  // Runs when the channel's settings are saved. Publishing the account's
  // relay list (kind 10002) or Blossom server list (kind 10063) is a one-time
  // action: it happens here, right away, and the toggle is switched off again
  // in the saved settings. It never runs on a post, so lists edited later in
  // other Nostr clients are not overwritten.
  //
  // Merging needs the current list. When no relay answered the lookup the
  // list is not published at all (an empty "current" list would wipe the
  // account's real one); the save then fails with the reason so the user can
  // retry.
  async applyAdditionalSettings(
    integration: Integration,
    settings: SettingsList
  ): Promise<SettingsList> {
    const parsed = parseNostrSettings(settings);
    if (!parsed.publishRelayList && !parsed.publishBlossomList) {
      return settings;
    }

    const { password } = AuthService.verifyJWT(integration.token) as any;
    const secretKey = this.secretKey(password);
    const pubkey = getPublicKey(secretKey);
    const ownRelays = parseUrlList(parsed.relays, normaliseRelayUrl);
    const ownServers = parseUrlList(parsed.blossomServers, normaliseBlossomUrl);

    if (parsed.publishRelayList && !ownRelays.length) {
      throw new Error('Add at least one relay before publishing the relay list.');
    }
    if (parsed.publishBlossomList && !ownServers.length) {
      throw new Error(
        'Add at least one Blossom server before publishing the server list.'
      );
    }

    const current = await loadRelayList(pubkey, undefined, { force: true });
    const targets = [
      ...new Set([
        ...relayUrls(current.entries, 'write'),
        ...ownRelays,
        ...bootstrapRelays(),
      ]),
    ].slice(0, MAX_URLS * 2);

    const publishList = async (kind: number, tags: string[][]) => {
      const event = finalizeEvent(
        {
          kind,
          created_at: Math.floor(Date.now() / 1000),
          tags,
          content: '',
        },
        secretKey
      );
      await publishEvent(targets, event, { secretKey });
      rememberPublishedList(event);
    };

    if (parsed.publishRelayList) {
      if (!parsed.replaceRelayList && !current.answered) {
        throw new Error(
          'Could not load the current relay list from any relay, so it was not published (merging into an unknown list could remove relays). Try again later.'
        );
      }
      const merge = mergeRelayList(
        current.entries,
        ownRelays,
        parsed.replaceRelayList
      );
      if (merge.changed) {
        await publishList(10002, merge.tags);
      }
    }

    if (parsed.publishBlossomList) {
      const servers = await loadServerList(pubkey, targets, { force: true });
      if (!parsed.replaceBlossomList && !servers.answered) {
        throw new Error(
          'Could not load the current Blossom server list from any relay, so it was not published (merging into an unknown list could remove servers). Try again later.'
        );
      }
      const merge = mergeServerList(
        servers.servers,
        ownServers,
        parsed.replaceBlossomList
      );
      if (merge.changed) {
        await publishList(10063, merge.tags);
      }
    }

    // one-time actions: switched off again once done
    const reset = new Set<string>([
      SETTING.publishRelayList,
      SETTING.replaceRelayList,
      SETTING.publishBlossomList,
      SETTING.replaceBlossomList,
    ]);
    return settings.map((setting) =>
      reset.has(setting?.title) ? { ...setting, value: false } : setting
    );
  }

  private async publishNote(
    pubkey: string,
    accessToken: string,
    post: PostDetails,
    integration: Integration | undefined,
    thread?: { rootId: string; parentId?: string }
  ): Promise<PostResponse[]> {
    const { password } = AuthService.verifyJWT(accessToken) as any;
    const secretKey = this.secretKey(password);
    const settings = parseNostrSettings(integration?.additionalSettings);
    const network = await this.resolveNetwork(pubkey, settings);
    const prepared = await this.prepare(post, settings, network, secretKey);

    const tags = [
      ...(thread
        ? buildThreadTags({
            ...thread,
            authorPubkey: pubkey,
            relayHint: network.writeRelays[0],
          })
        : []),
      ...mentionTags(post.message),
      ...prepared.tags,
    ];

    const event = finalizeEvent(
      {
        kind: 1,
        content: prepared.content,
        tags,
        created_at: Math.floor(Date.now() / 1000),
      },
      secretKey
    );

    // Throws when no relay answered OK=true
    const results: RelayResult[] = await publishEvent(
      network.writeRelays,
      event,
      { secretKey }
    );

    return [
      {
        id: post.id,
        postId: event.id,
        releaseURL: releaseUrl({
          id: event.id,
          author: pubkey,
          relays: results.filter((r) => r.ok).map((r) => r.relay),
        }),
        status: 'completed',
      },
    ];
  }

  async post(
    id: string,
    accessToken: string,
    postDetails: PostDetails[],
    integration: Integration
  ): Promise<PostResponse[]> {
    return this.publishNote(id, accessToken, postDetails[0], integration);
  }

  async comment(
    id: string,
    postId: string,
    lastCommentId: string | undefined,
    accessToken: string,
    postDetails: PostDetails[],
    integration: Integration
  ): Promise<PostResponse[]> {
    return this.publishNote(id, accessToken, postDetails[0], integration, {
      rootId: postId,
      parentId: lastCommentId,
    });
  }
}
