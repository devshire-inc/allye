import { useQuery, useQueryClient } from "@tanstack/react-query";
import { isAxiosError } from "axios";
import { useRef, type ReactNode } from "react";

import { runWithReauthRetry } from "@v2/ui";

import { usePasskeysEnabled } from "@/hooks/use-passkey-support";
import { listPasskeys, openPasskeyRegistration, registerPasskey, removePasskey, renamePasskey, type Passkey } from "@/lib/api/passkeys";
import { isElectron } from "@/lib/desktop";
import { canUsePasskeys, makePasskey, prepareNewPasskey, type PasskeyRegistrationRequest } from "@/lib/passkeys";
import { queryKeys } from "@/lib/query-keys";
import type { ReauthAction } from "@/lib/reauth-return";
import { readApiErrorCode } from "@/lib/team-header-rejected";

import { useReauth } from "./use-reauth";

export const MAX_PASSKEYS = 10;
export const MAX_PASSKEY_NAME = 60;
/** A request lives 5 minutes on the server; an older one is opened again. */
const REQUEST_MS = 4 * 60_000;

/** The passkey was removed meanwhile, on another device or in another tab. */
function isGone(error: unknown): boolean {
  if (!isAxiosError<{ error?: unknown } | null>(error)) return false;
  const data = error.response?.data;
  return (readApiErrorCode(data?.error) ?? readApiErrorCode(data)) === "PASSKEY_NOT_FOUND";
}

export interface Passkeys {
  /** The server has passkeys, and this is not the desktop app. */
  available: boolean;
  /** This browser can make one. */
  canAdd: boolean;
  passkeys: Passkey[];
  isLoading: boolean;
  error: unknown;
  refetch: () => void;
  /** Opens the registration, after the confirmation that the API asks for. */
  open: () => Promise<void>;
  /** Asks the device for a passkey and stores it. */
  add: (name: string) => Promise<void>;
  rename: (id: string, name: string) => Promise<void>;
  remove: (id: string) => Promise<void>;
  /** The re-authentication prompt: render it once next to the card. */
  dialog: ReactNode;
}

/**
 * The own passkeys of the person. Each change goes through a confirmation at most 5 minutes old: the API asks for it, and the change is
 * then sent once more. Requests and proofs are never in a cache. `action`: what a sign-in with a provider comes back to.
 */
export function usePasskeys(action: ReauthAction): Passkeys {
  const available = usePasskeysEnabled(!isElectron());
  const queryClient = useQueryClient();
  const query = useQuery({ queryKey: queryKeys.auth.passkeys(), queryFn: listPasskeys, enabled: available });
  const { requestReauth, dialog } = useReauth({ tab: "security", action });
  const opened = useRef<{ request: PasskeyRegistrationRequest; at: number } | null>(null);

  const confirmed = <T,>(send: () => Promise<T>) => runWithReauthRetry(send, requestReauth);
  const reload = () => queryClient.invalidateQueries({ queryKey: queryKeys.auth.passkeys() });

  const open = async () => {
    opened.current = null;
    const request = await confirmed(() => prepareNewPasskey(openPasskeyRegistration));
    opened.current = { request, at: Date.now() };
  };

  const add = async (name: string) => {
    if (!opened.current || Math.abs(Date.now() - opened.current.at) > REQUEST_MS) await open();
    const held = opened.current;
    if (!held) return;
    // A device that refused used nothing: the same request serves the next try
    const proof = await makePasskey(held.request);
    opened.current = null;
    await confirmed(() => registerPasskey(name, proof));
    await reload();
  };

  /** Changes one of the list. The list is also old when that one is gone. */
  const change = async (send: () => Promise<unknown>) => {
    try {
      await confirmed(send);
    } catch (error) {
      if (isGone(error)) await reload();
      throw error;
    }
    await reload();
  };

  const rename = (id: string, name: string) => change(() => renamePasskey(id, name));
  const remove = (id: string) => change(() => removePasskey(id));

  return {
    available,
    canAdd: canUsePasskeys(),
    passkeys: query.data ?? [],
    isLoading: query.isLoading,
    error: query.error,
    refetch: () => void query.refetch(),
    open,
    add,
    rename,
    remove,
    dialog,
  };
}
