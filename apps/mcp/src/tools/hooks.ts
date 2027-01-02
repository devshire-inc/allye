import { z } from 'zod';
import { isObject } from '../api/client.ts';
import { AllyeApiError, isReadOnly } from '../api/errors.ts';
import type { Tool } from '../server.ts';
import { defineTool } from './action-tool.ts';

const CLIENT_KINDS = ['claude-code', 'codex', 'opencode'] as const;
type ClientKind = (typeof CLIENT_KINDS)[number];

const nextStep = (where: string): string => `Next: run the finish step of your plugin's pairing command (${where}) with this code.`;
/** The texts of one kind never name the command of another. */
const NEXT_STEPS: Readonly<Record<ClientKind, string>> = {
  'claude-code': nextStep('`/allye:hooks` in Claude Code'),
  codex: nextStep('in Codex'),
  opencode: nextStep('in OpenCode'),
};

/** A fixed text: the 429 of the rate limiter carries no code and no useful message. */
const rateLimited = (command: string): string =>
  `Too many pairing attempts. Wait a few minutes and try again by running the plugin's pairing command${command} again.`;
const RATE_LIMITS: Readonly<Record<ClientKind, string>> = {
  'claude-code': rateLimited(' (`/allye:hooks pair`)'),
  codex: rateLimited(''),
  opencode: rateLimited(''),
};

function refusal({ status, code, apiMessage }: AllyeApiError, kind: ClientKind): string {
  if (status === 429) return RATE_LIMITS[kind];
  const detail = apiMessage || 'The pairing was refused.';
  if (status === 403 && code === 'HOOK_PAIRING_MCP_ONLY') {
    return `${detail} Next: connect the Allye MCP over OAuth (HTTP); a PAT-based STDIO connection cannot pair hooks.`;
  }
  if (status === 400) return `${detail} Next: run the plugin's pairing command again and pass its output unchanged.`;
  return `Could not start the pairing: ${detail}`;
}

/** Starts the pairing of the hooks of a plugin. The plugin alone can finish it, so no credential passes here. */
export const hooks: Tool = defineTool({
  name: 'hooks',
  description:
    'Start the pairing of Allye hooks. Action: `hooks_pair_start` (takes `challenge`, `device_name` and `client_kind` ' +
    "as printed by the plugin's pairing command and returns a pairing code, its expiry, your account email, your " +
    'organization and the device name). The pairing code is not a credential: it is single-use and short-lived, and ' +
    'only the plugin can redeem it with a verifier that never passes through this MCP. Call this tool only when the ' +
    'user asked to pair Allye hooks. It serves Claude Code, Codex and OpenCode; the Allye plugin in that tool must ' +
    'offer the pairing (`/allye:hooks pair` in Claude Code).',
  unknownFields: 'explain',
  fields: {
    action: z.literal('hooks_pair_start'),
    challenge: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .describe("The challenge printed by the plugin's pairing command: 64 lowercase hex characters. Pass it unchanged."),
    device_name: z
      .string()
      .regex(/^[A-Za-z0-9 ._-]{1,64}$/)
      .describe(
        "The device name printed by the plugin's pairing command: 1 to 64 characters from letters, digits, space, " +
          '`.`, `_` and `-`.',
      ),
    client_kind: z
      .enum(CLIENT_KINDS)
      .default('claude-code')
      .describe(
        "`claude-code`, `codex` or `opencode`. Pass the kind printed by the plugin's pairing command, unchanged; use " +
          '`claude-code` only when none is printed for Claude Code.',
      ),
  },
  run: async ({ challenge, device_name, client_kind }, { api }) => {
    let answer: unknown;
    try {
      const body = { challenge, deviceName: device_name, clientKind: client_kind };
      answer = await api.call('POST /api/hook-pairings', { body });
    } catch (error) {
      if (!(error instanceof AllyeApiError) || isReadOnly(error)) throw error;
      throw new Error(refusal(error, client_kind));
    }
    // Only these five fields of the answer are ever shown.
    const shown = (key: string): string => String((isObject(answer) ? answer[key] : undefined) ?? '?');
    return (
      'Pairing started.\n\n' +
      `- Pairing code: ${shown('pairingCode')} (not a credential)\n` +
      `- Expires at: ${shown('expiresAt')}\n` +
      `- Account: ${shown('email')}\n` +
      `- Organization: ${shown('tenantName')}\n` +
      `- Device: ${shown('deviceName')}\n\n` +
      NEXT_STEPS[client_kind]
    );
  },
});
