import {
  IsBoolean,
  IsIn,
  IsString,
  MaxLength,
  Validate,
  ValidatorConstraint,
  ValidatorConstraintInterface,
} from 'class-validator';
import {
  MAX_URLS,
  normaliseBlossomUrl,
  normaliseRelayUrl,
} from '@gitroom/nestjs-libraries/integrations/social/nostr/nostr.settings';

const entries = (value: unknown) =>
  typeof value === 'string' ? value.split(/[\s,]+/).filter(Boolean) : [];

// Every entry must be a valid, allowed URL and there are at most MAX_URLS
// (the publishing code silently drops bad entries, the settings form does not)
@ValidatorConstraint({ name: 'isRelayList', async: false })
class IsRelayList implements ValidatorConstraintInterface {
  validate(value: unknown) {
    const list = entries(value);
    return list.length <= MAX_URLS && list.every((u) => !!normaliseRelayUrl(u));
  }
  defaultMessage() {
    return `Relays must be wss:// URLs (ws:// only when the server allows it), at most ${MAX_URLS}`;
  }
}

@ValidatorConstraint({ name: 'isBlossomList', async: false })
class IsBlossomList implements ValidatorConstraintInterface {
  validate(value: unknown) {
    const list = entries(value);
    return (
      list.length <= MAX_URLS && list.every((u) => !!normaliseBlossomUrl(u))
    );
  }
  defaultMessage() {
    return `Blossom servers must be https:// URLs, at most ${MAX_URLS}`;
  }
}

const LIST_MODES = ['own', 'load', 'both'];

// The per-channel Nostr settings (stored in the channel's additionalSettings)
export class NostrChannelSettingsDto {
  @IsIn(LIST_MODES)
  relayMode: string;

  @IsString()
  @MaxLength(2000)
  @Validate(IsRelayList)
  relays: string;

  @IsBoolean()
  publishRelayList: boolean;

  @IsBoolean()
  replaceRelayList: boolean;

  @IsIn(LIST_MODES)
  blossomMode: string;

  @IsString()
  @MaxLength(2000)
  @Validate(IsBlossomList)
  blossomServers: string;

  @IsIn(['postiz', 'blossom', 'both'])
  mediaMode: string;

  @IsBoolean()
  mirror: boolean;

  @IsBoolean()
  publishBlossomList: boolean;

  @IsBoolean()
  replaceBlossomList: boolean;
}
