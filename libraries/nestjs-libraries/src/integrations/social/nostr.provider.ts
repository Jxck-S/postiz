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
import { NostrChannelSettingsDto } from '@gitroom/nestjs-libraries/dtos/posts/providers-settings/nostr.dto';
import { UploadFactory } from '@gitroom/nestjs-libraries/upload/upload.factory';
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
  clearNostrCache,
  loadProfile,
  loadRelayList,
  loadServerList,
  mapLimit,
  publishEvent,
  RelayResult,
} from '@gitroom/nestjs-libraries/integrations/social/nostr/nostr.relay';
import {
  sha256Hex,
  uploadWithFallback,
} from '@gitroom/nestjs-libraries/integrations/social/nostr/nostr.blossom';

type Network = {
  writeRelays: string[];
  readRelays: string[];
  blossomServers: string[];
};

type PreparedPost = {
  content: string;
  tags: string[][];
  // Postiz files that now live on Blossom and may be removed after publishing
  deletable: string[];
};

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

  // Relays and Blossom servers this channel uses, per its settings. Lookups of
  // the account's lists only run for the modes that need them, and a failed
  // lookup falls back to the own list / server default instead of failing.
  private async resolveNetwork(
    pubkey: string,
    settings: NostrChannelSettings
  ): Promise<Network> {
    const ownRelays = parseUrlList(settings.relays, normaliseRelayUrl);
    const ownServers = parseUrlList(settings.blossomServers, normaliseBlossomUrl);

    let loadedWrite: string[] = [];
    let loadedRead: string[] = [];
    if (settings.relayMode !== 'own') {
      try {
        const { entries } = await loadRelayList(pubkey);
        loadedWrite = relayUrls(entries, 'write');
        loadedRead = relayUrls(entries, 'read');
      } catch {
        // nothing loaded
      }
    }

    const fallback = defaultRelays();
    const writeRelays = resolveList(
      settings.relayMode,
      loadedWrite,
      ownRelays,
      fallback
    );
    const readRelays = resolveList(
      settings.relayMode,
      loadedRead,
      ownRelays,
      fallback
    );

    let loadedServers: string[] = [];
    if (settings.mediaMode !== 'postiz' && settings.blossomMode !== 'own') {
      try {
        loadedServers = (
          await loadServerList(pubkey, [
            ...new Set([...writeRelays, ...bootstrapRelays()]),
          ].slice(0, MAX_URLS))
        ).servers;
      } catch {
        // nothing loaded
      }
    }

    return {
      writeRelays,
      readRelays,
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
    // bootstrap/default ones. Never fails the connection.
    let user: Record<string, any> = {};
    try {
      let own: string[] = [];
      try {
        own = relayUrls((await loadRelayList(pubkey)).entries, 'read');
      } catch {
        own = [];
      }
      const relays = [
        ...new Set([...own, ...defaultRelays(), ...bootstrapRelays()]),
      ].slice(0, MAX_URLS * 2);
      user = await loadProfile(pubkey, relays);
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
  // the channel's media mode; whatever cannot be uploaded keeps its Postiz URL,
  // because publishing the note matters more than where the file lives.
  private async prepare(
    post: PostDetails,
    settings: NostrChannelSettings,
    network: Network,
    secretKey: Uint8Array
  ): Promise<PreparedPost> {
    const useBlossom =
      settings.mediaMode !== 'postiz' && network.blossomServers.length > 0;
    const urls: string[] = [];
    const tags: string[][] = [];
    const deletable: string[] = [];

    for (const media of post.media || []) {
      const mimeType = this.mimeOf(media.path, media.type);
      const info: ImetaInfo = {
        url: media.path,
        mime: mimeType,
        alt: media.alt,
      };

      if (useBlossom) {
        try {
          const bytes = await this.readOrFetch(media.path);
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
          if (media.type === 'image') {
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
            info.fallback = [media.path];
          } else {
            deletable.push(media.path);
          }
        } catch {
          // keep the Postiz URL for this file
        }
      }

      urls.push(info.url);
      tags.push(buildImetaTag(info));
    }

    const message = post.message;
    return {
      content: urls.length ? `${message}\n\n${urls.join('\n\n')}` : message,
      tags,
      deletable,
    };
  }

  // Opt-in: publishes the channel's own relay list (kind 10002) / Blossom
  // server list (kind 10063), merged into what the account already published
  // unless the channel asks to replace it. Skipped when it would not change
  // anything. A failure here never fails the post.
  private async publishLists(
    pubkey: string,
    secretKey: Uint8Array,
    settings: NostrChannelSettings,
    network: Network
  ) {
    const targets = [
      ...new Set([...network.writeRelays, ...bootstrapRelays()]),
    ].slice(0, MAX_URLS);

    try {
      const own = parseUrlList(settings.relays, normaliseRelayUrl);
      if (settings.publishRelayList && own.length) {
        const { entries } = await loadRelayList(pubkey);
        const merge = mergeRelayList(entries, own, settings.replaceRelayList);
        if (merge.changed) {
          await publishEvent(
            targets,
            finalizeEvent(
              {
                kind: 10002,
                created_at: Math.floor(Date.now() / 1000),
                tags: merge.tags,
                content: '',
              },
              secretKey
            ),
            { secretKey }
          );
          clearNostrCache();
        }
      }
    } catch {
      // best effort
    }

    try {
      const own = parseUrlList(settings.blossomServers, normaliseBlossomUrl);
      if (settings.publishBlossomList && own.length) {
        const { servers } = await loadServerList(pubkey, targets);
        const merge = mergeServerList(servers, own, settings.replaceBlossomList);
        if (merge.changed) {
          await publishEvent(
            targets,
            finalizeEvent(
              {
                kind: 10063,
                created_at: Math.floor(Date.now() / 1000),
                tags: merge.tags,
                content: '',
              },
              secretKey
            ),
            { secretKey }
          );
          clearNostrCache();
        }
      }
    } catch {
      // best effort
    }
  }

  // "Blossom only": the Postiz copy goes away only once the file is on Blossom
  // AND the note is published. Best effort, never fails a published post.
  private async deletePostizCopies(paths: string[]) {
    if (!paths.length) {
      return;
    }
    try {
      const storage = UploadFactory.createStorage();
      await mapLimit(paths, 3, async (path) => {
        if (!storage.isStoredUrl(path)) {
          return;
        }
        try {
          await storage.removeFile(path);
        } catch {
          // already gone or not removable
        }
      });
    } catch {
      // storage not available
    }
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

    await this.publishLists(pubkey, secretKey, settings, network);
    if (settings.mediaMode === 'blossom') {
      await this.deletePostizCopies(prepared.deletable);
    }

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
