// Gated alpha access config (ALY-243). Without a ConfigService values are read from process.env (same names).
import { Injectable, OnModuleInit, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { LoggerService } from '../../common/logging/logger.service.js';
import { readDeploymentMode } from '../../config/deployment.js';
import { PrismaService } from '../../database/prisma.service.js';
import { isLegacyEnabled, isOwnMailEnabled } from '../auth-bridge/auth-bridge.config.js';
import { readChallengeSettings } from '../challenge/challenge.service.js';

export const DEFAULT_WAVE_CAP = 50;

function read(config: Pick<ConfigService, 'get'> | undefined, name: string): unknown {
  return config ? config.get<unknown>(name) : process.env[name];
}

/**
 * ALPHA_WAVE_CAP seed (BR-04). Unset or blank -> 50 without a warning; an integer >= 0 (0 included) -> that value;
 * anything else (non-numeric, decimal, negative, NaN) -> 50 with warn = true.
 */
export function parseWaveCapSeed(raw: unknown): { value: number; warn: boolean } {
  if (raw === undefined || raw === null) return { value: DEFAULT_WAVE_CAP, warn: false };
  const text = String(raw).trim();
  if (text === '') return { value: DEFAULT_WAVE_CAP, warn: false };
  if (/^\d+$/.test(text)) {
    const n = Number(text);
    if (Number.isSafeInteger(n) && n <= 2147483647) return { value: n, warn: false };
  }
  return { value: DEFAULT_WAVE_CAP, warn: true };
}

export function readWaveCapSeed(config?: Pick<ConfigService, 'get'>): { value: number; warn: boolean } {
  return parseWaveCapSeed(read(config, "ALPHA_WAVE_CAP"));
}

/** DISCORD_INVITE_URL (BR-12): only a valid https URL is accepted; empty or invalid -> undefined (the slot is omitted). */
export function getDiscordInviteUrl(config?: Pick<ConfigService, 'get'>): string | undefined {
  const raw = read(config, "DISCORD_INVITE_URL");
  if (raw === undefined || raw === null) return undefined;
  const text = String(raw).trim();
  if (text === '') return undefined;
  try {
    const url = new URL(text);
    return url.protocol === 'https:' && url.hostname !== '' ? text : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Seeds the singleton alpha_settings row from ALPHA_WAVE_CAP at boot (AC-13, D-101). ON CONFLICT DO NOTHING keeps
 * the table value authoritative afterwards. A seeding failure (for example the table is missing before the
 * migration ran) is logged as an error and never crashes boot.
 */
@Injectable()
export class AlphaSettingsSeeder implements OnModuleInit {
  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly config?: ConfigService,
  ) {}

  async onModuleInit(): Promise<void> {
    const { value, warn } = readWaveCapSeed(this.config);
    if (warn) {
      LoggerService.logWarn('ALPHA_WAVE_CAP is invalid; seeding alpha_settings.wave_cap with the default', { service: 'AlphaSettingsSeeder', data: { default: DEFAULT_WAVE_CAP } });
    }
    try {
      await this.prisma.$executeRaw`INSERT INTO alpha_settings (singleton, wave_cap) VALUES (true, ${value}) ON CONFLICT (singleton) DO NOTHING`;
    } catch (error) {
      LoggerService.logError('Failed to seed alpha_settings', { service: 'AlphaSettingsSeeder', error: { message: error instanceof Error ? error.message : String(error) } });
    }
  }
}

export const SIGNUP_SETTINGS = 'SIGNUP_SETTINGS';

/** New accounts in 24 hours. */
export interface SignupLimits {
  /** For one IPv4 address or IPv6 /64. */
  address: number;
  /** For one IPv6 /48. */
  network: number;
  /** For one mail domain that is not a large free provider. */
  domain: number;
  total: number;
}

export interface SignupSettings {
  open: boolean;
  /** Null on a self-hosted server, which has no limits, and while sign-up is closed. */
  limits: SignupLimits | null;
}

/**
 * SIGNUP_OPEN: only "true" opens sign-up; everything else is closed. In the cloud an open sign-up needs the human check, our own
 * mail, no legacy provider tokens and every limit; otherwise the server does not start.
 */
export function readSignupSettings(env: NodeJS.ProcessEnv = process.env): SignupSettings {
  const config = { get: (name: string) => env[name] } as Pick<ConfigService, 'get'>;
  const open = String(read(config, "SIGNUP_OPEN") ?? '').trim().toLowerCase() === 'true';
  if (!open || readDeploymentMode() === 'self_hosted') return { open, limits: null };
  if (!readChallengeSettings(env)) throw new Error('SIGNUP_OPEN needs CHALLENGE_PAGE_URL and TURNSTILE_SECRET_KEY.');
  if (!isOwnMailEnabled(config)) throw new Error('SIGNUP_OPEN needs AUTH_OWN_MAIL_ENABLED to be on.');
  if (isLegacyEnabled(config)) throw new Error('SIGNUP_OPEN needs AUTH_LEGACY_SUPABASE_TOKENS_ENABLED to be off.');
  return {
    open,
    limits: {
      address: signupLimit(config, "SIGNUP_DAILY_MAX_PER_ADDRESS"),
      network: signupLimit(config, "SIGNUP_DAILY_MAX_PER_NETWORK"),
      domain: signupLimit(config, "SIGNUP_DAILY_MAX_PER_DOMAIN"),
      total: signupLimit(config, "SIGNUP_DAILY_MAX_TOTAL"),
    },
  };
}

function signupLimit(config: Pick<ConfigService, 'get'>, name: string): number {
  const text = String(read(config, name) ?? '').trim();
  if (!/^\d{1,9}$/.test(text)) throw new Error(`SIGNUP_OPEN needs ${name}, an integer >= 0.`);
  return Number(text);
}
