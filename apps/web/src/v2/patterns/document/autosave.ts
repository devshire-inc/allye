import { useCallback, useEffect, useRef, useState } from "react";

// Autosave engine of the editing patterns (ALY-134.2 and .3; BR-01, BR-03, BR-04, BR-06, BR-08, AC-01, AC-03,
// AC-04, AC-05, AC-08, AC-09, AC-10, D-02, D-07). Presentational contract (D-03 of ALY-70): the screen injects
// the save call, the failure classification, the "same text" check, the device mirror and the session epoch;
// this module imports no service, hook, context or lib module.
//
// Timing: save 1.5 s after the last change, at most 10 s after the first unsaved change while typing, one call
// in flight (a later edit queues, the latest value wins), flush on Cmd/Ctrl+S, blur, unmount and pagehide.
// Opening a document never emits a change: the baseline is the value at mount (pass `enabled: false` until the
// document is loaded) and an unchanged value (`isSame`, trimmed by the caller) never calls save.
// Entities: the session is bound to `entityKey`. When it changes (or on unmount) with a dirty value, the
// OLD session's captured `save` is called once with its latest value and is never aborted; a late response
// never touches the new entity's state. `enabled` turning false or `epoch` (user + team) changing KILLS the
// session: queue dropped, request aborted, timers and listeners stopped, no mirror write, nothing sent.
// Failures (AC-03): offline retries on `online` and the next change; access (401/403) and deleted are
// terminal; invalid (422) is not retryable; rate-limit and other errors back off exponentially up to 60 s with
// a Retry action; a conflict pauses autosave (BR-05). A mirror write that returns false is "not kept" and the
// field stays dirty. The base always comes from the save response (AC-09). Nothing here logs: `onEvent`
// carries the state, HTTP status and error code only (BR-06), never the value.

export const AUTOSAVE_IDLE_MS = 1500;
export const AUTOSAVE_MAX_WAIT_MS = 10_000;
const BACKOFF_BASE_MS = 2000;
const BACKOFF_MAX_MS = 60_000;

export type SaveState =
  | "idle"
  | "dirty"
  | "saving"
  | "saved"
  | "offline"
  | "failed"
  | "conflict"
  | "not-kept"
  | "lost-access"
  | "deleted"
  | "read-only";

export type FailureKind = "offline" | "access" | "deleted" | "invalid" | "rate-limit" | "conflict" | "failed";

export interface SaveFailure {
  kind: FailureKind;
  status?: number;
  code?: string;
  /** For `rate-limit`: the server's Retry-After, in ms. */
  retryAfterMs?: number;
}

export interface SaveResult {
  /** The new base (for example `updated_at` or a revision) from the response; never an optimistic value. */
  base?: string | null;
}

/** A copy stored on the device, as the mirror returns it. */
export interface StoredDraftLike {
  text: string;
  base: string | null;
  savedAt: number;
  tabId: string;
  seq: number;
}

export type DraftMirrorEventLike = { type: "remote"; draft: StoredDraftLike } | { type: "invalidated" };

/** Structural device mirror (the store lives in `@/lib/local-drafts`; patterns never import it). */
export interface DraftMirrorLike {
  /** Synchronous; false = not kept on this device. */
  write: (text: string, base: string | null) => boolean;
  clear: (savedText?: string) => boolean;
  registerFlush?: (flush: () => Promise<void> | void) => () => void;
  subscribe?: (listener: (event: DraftMirrorEventLike) => void) => () => void;
}

export interface AutosaveEvent {
  state: SaveState;
  status?: number;
  code?: string;
}

export interface RemoteSnapshot {
  value: string;
  base: string | null;
}

export interface AutosaveOptions {
  /** The current text of the field. */
  value: string;
  /** False while loading, read-only or without permission: nothing is saved, mirrored or flushed. */
  enabled: boolean;
  /** Identity of the session (user + team); a new value kills the session. */
  epoch: unknown;
  /** Identity of the entity and field; a new value flushes the old one with its own `save`. */
  entityKey: string;
  /** The save call, bound by the caller to the entity it was created for. `base` is the current base. */
  save: (value: string, signal: AbortSignal, base: string | null) => Promise<SaveResult | void>;
  classify: (error: unknown) => SaveFailure;
  /** True when two texts are the same document (the caller trims or normalizes). */
  isSame: (a: string, b: string) => boolean;
  isComposing?: () => boolean;
  mirror?: DraftMirrorLike;
  /** The base the loaded document was read at. */
  base?: string | null;
  /**
   * After a network error, a later conflict is first checked against a fresh read: when it equals our value
   * the save already landed (equal -> saved).
   */
  reconcile?: (signal: AbortSignal) => Promise<RemoteSnapshot>;
  onEvent?: (event: AutosaveEvent) => void;
  idleMs?: number;
  maxWaitMs?: number;
}

export interface AutosaveSnapshot {
  state: SaveState;
  dirty: boolean;
  /** A Retry action makes sense (failed with backoff, or offline). */
  retryable: boolean;
  savedAt: number | null;
  failure: SaveFailure | null;
  /** A NEWER copy written by another tab (never applied to the editor by the engine). */
  remote: StoredDraftLike | null;
}

export interface AutosaveApi extends AutosaveSnapshot {
  /** Saves now (blur, Cmd/Ctrl+S, leave): resolves when nothing is left to send or a save failed. */
  flush: () => Promise<void>;
  /** Retries after a failure or offline, without waiting for the backoff. */
  retry: () => void;
  /** Conflict: resend our text on top of `base` (the fresh remote base). */
  keepMine: (base: string | null) => void;
  /** Conflict (or an external refresh): the document is now `value` at `base`; the screen re-seeds the editor. */
  takeTheirs: (value: string, base: string | null) => void;
  /** After a restore of a stored copy: its own (older) base is kept, never rebased silently. */
  setBase: (base: string | null) => void;
  dismissRemote: () => void;
  /** Handler for the editor's blur. */
  onBlur: () => void;
}

const INITIAL: AutosaveSnapshot = { state: "idle", dirty: false, retryable: false, savedAt: null, failure: null, remote: null };
const READ_ONLY: AutosaveSnapshot = { ...INITIAL, state: "read-only" };

type SessionOptions = Omit<AutosaveOptions, "enabled" | "epoch">;

function backoffMs(attempts: number): number {
  return Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** Math.max(0, attempts - 1));
}

/** One entity's autosave session (plain class: the hook only wires React to it). */
class AutosaveSession {
  private opts: SessionOptions;
  private snap: AutosaveSnapshot = INITIAL;
  private latest: string;
  private baseline: string;
  private base: string | null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private firstDirtyAt: number | null = null;
  private inflight: Promise<boolean> | null = null;
  private abort: AbortController | null = null;
  private queued = false;
  private attempts = 0;
  private sawNetworkError = false;
  private killed = false;
  private detached = false;
  /** Bumped when the document is replaced (takeTheirs): a response of an older request is ignored. */
  private generation = 0;
  private cleanups: (() => void)[] = [];

  constructor(
    opts: SessionOptions,
    private readonly publish: (snapshot: AutosaveSnapshot) => void,
  ) {
    this.opts = opts;
    this.latest = opts.value;
    this.baseline = opts.value;
    this.base = opts.base ?? null;
    const { mirror } = opts;
    const unregister = mirror?.registerFlush?.(() => this.flush());
    if (unregister) this.cleanups.push(unregister);
    const unsubscribe = mirror?.subscribe?.((event) => {
      if (event.type === "invalidated") this.kill();
      else if (!this.killed) this.patch({ remote: event.draft });
    });
    if (unsubscribe) this.cleanups.push(unsubscribe);
  }

  sync(opts: SessionOptions): void {
    if (!this.killed && !this.detached) this.opts = opts;
  }

  get snapshot(): AutosaveSnapshot {
    return this.snap;
  }

  private get idleMs(): number {
    return this.opts.idleMs ?? AUTOSAVE_IDLE_MS;
  }

  private get maxWaitMs(): number {
    return this.opts.maxWaitMs ?? AUTOSAVE_MAX_WAIT_MS;
  }

  private isDirty(): boolean {
    return !this.opts.isSame(this.latest, this.baseline);
  }

  /** Terminal or paused: no timer may start a save until the person decides. */
  private get paused(): boolean {
    const { state } = this.snap;
    return state === "lost-access" || state === "deleted" || state === "conflict";
  }

  private patch(next: Partial<AutosaveSnapshot>): void {
    const merged = { ...this.snap, ...next };
    const changed = (Object.keys(merged) as (keyof AutosaveSnapshot)[]).some((key) => merged[key] !== this.snap[key]);
    if (!changed) return;
    const stateChanged = merged.state !== this.snap.state;
    this.snap = merged;
    if (this.detached || this.killed) return;
    if (stateChanged) this.opts.onEvent?.({ state: merged.state, status: merged.failure?.status, code: merged.failure?.code });
    this.publish(merged);
  }

  private clearTimers(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.idleTimer = null;
    this.retryTimer = null;
  }

  /** The editor value changed (a local edit, or the screen re-seeded it). */
  setValue(value: string): void {
    if (this.killed || this.detached) return;
    this.latest = value;
    if (!this.isDirty()) {
      if (!this.retryTimer) this.clearTimers();
      this.firstDirtyAt = null;
      // Back to the saved text: the intermediate copy on the device must not be offered later.
      this.opts.mirror?.clear(value);
      if (!this.inflight && !this.paused) this.patch({ state: "idle", dirty: false, retryable: false, failure: null });
      else this.patch({ dirty: false });
      return;
    }
    const kept = this.opts.mirror ? this.opts.mirror.write(value, this.base) : true;
    this.firstDirtyAt ??= Date.now();
    if (this.paused || this.retryTimer) {
      // Paused, or waiting out a backoff: the retry timer owns the next attempt (no request per keystroke).
      this.patch({ dirty: true, ...(kept ? {} : { state: "not-kept" as SaveState }) });
      return;
    }
    // A new edit ends a non-retryable failure and any wait for the network.
    const state: SaveState = this.inflight ? this.snap.state : kept ? "dirty" : "not-kept";
    this.patch({ dirty: true, state, retryable: false, failure: this.snap.state === "saving" ? this.snap.failure : null });
    this.schedule();
  }

  /** Writes the current text to the mirror again (pagehide / visibilitychange, D-04). */
  mirrorNow(): void {
    if (this.killed || this.detached || !this.isDirty()) return;
    const kept = this.opts.mirror ? this.opts.mirror.write(this.latest, this.base) : true;
    if (!kept) this.patch({ state: "not-kept" });
  }

  private schedule(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    if (this.paused || this.killed || this.detached) return;
    const sinceFirst = Date.now() - (this.firstDirtyAt ?? Date.now());
    const wait = Math.max(0, Math.min(this.idleMs, this.maxWaitMs - sinceFirst));
    this.idleTimer = setTimeout(() => this.fire(), wait);
  }

  private fire(): void {
    this.idleTimer = null;
    if (this.killed || this.detached || this.paused || !this.isDirty()) return;
    // IME composition: never save in the middle of it, look again later.
    if (this.opts.isComposing?.()) {
      this.idleTimer = setTimeout(() => this.fire(), this.idleMs);
      return;
    }
    if (this.inflight) {
      this.queued = true;
      return;
    }
    void this.run();
  }

  /** One save of the latest value. Resolves true when it succeeded. */
  private run(): Promise<boolean> {
    if (this.inflight) return this.inflight;
    const promise = this.send().finally(() => {
      this.inflight = null;
      this.abort = null;
    });
    this.inflight = promise;
    return promise;
  }

  private async send(): Promise<boolean> {
    const value = this.latest;
    if (!this.isDirty()) return true;
    this.clearTimers();
    const controller = new AbortController();
    this.abort = controller;
    this.queued = false;
    const generation = this.generation;
    this.patch({ state: "saving", retryable: false, failure: null });
    try {
      const result = await this.opts.save(value, controller.signal, this.base);
      if (generation !== this.generation) return false;
      return this.succeeded(value, result ? result.base : undefined);
    } catch (error) {
      if (this.killed || generation !== this.generation) return false;
      return this.failed(value, error, controller);
    }
  }

  private succeeded(value: string, base: string | null | undefined): boolean {
    if (this.killed) return false;
    this.baseline = value;
    if (base !== undefined) this.base = base;
    this.attempts = 0;
    this.sawNetworkError = false;
    const dirty = this.isDirty();
    // The mirror holds the newest typed text already; it goes only when nothing newer was typed.
    if (!dirty) {
      this.firstDirtyAt = null;
      this.opts.mirror?.clear(value);
      this.patch({ state: "saved", dirty: false, retryable: false, failure: null, savedAt: Date.now() });
      return true;
    }
    this.firstDirtyAt = Date.now();
    // The mirror keeps the newest text, now on top of the base this response returned.
    const kept = this.opts.mirror ? this.opts.mirror.write(this.latest, this.base) : true;
    this.patch({ state: kept ? "dirty" : "not-kept", dirty: true, retryable: false, failure: null, savedAt: Date.now() });
    if (this.queued && !this.detached) {
      // Runs once this request has fully settled (its in-flight slot is released then).
      void (this.inflight ?? Promise.resolve()).then(() => {
        if (!this.killed && !this.detached && this.isDirty()) void this.run();
      });
    } else this.schedule();
    return true;
  }

  private async failed(value: string, error: unknown, controller: AbortController): Promise<boolean> {
    const failure = this.opts.classify(error);
    const dirty = this.isDirty();
    // The max-wait window restarts: a long outage must not turn every keystroke into a request.
    this.firstDirtyAt = Date.now();
    switch (failure.kind) {
      case "offline":
        this.sawNetworkError = true;
        this.patch({ state: "offline", dirty, retryable: true, failure });
        this.listenOnline();
        return false;
      case "access":
        this.clearTimers();
        this.patch({ state: "lost-access", dirty, retryable: false, failure });
        return false;
      case "deleted":
        this.clearTimers();
        this.patch({ state: "deleted", dirty, retryable: false, failure });
        return false;
      case "invalid":
        this.patch({ state: "failed", dirty, retryable: false, failure });
        return false;
      case "conflict":
        return this.conflicted(value, failure, controller);
      case "rate-limit":
      case "failed":
      default:
        this.attempts += 1;
        this.patch({ state: "failed", dirty, retryable: true, failure });
        this.retryTimer = setTimeout(() => {
          this.retryTimer = null;
          if (!this.killed && !this.detached && !this.paused && this.isDirty()) void this.run();
        }, Math.max(backoffMs(this.attempts), failure.kind === "rate-limit" ? (failure.retryAfterMs ?? 0) : 0));
        return false;
    }
  }

  private async conflicted(value: string, failure: SaveFailure, controller: AbortController): Promise<boolean> {
    // After a network error our earlier request may have landed: compare with a fresh read before calling
    // a later 409 a conflict (equal -> saved).
    if (this.sawNetworkError && this.opts.reconcile) {
      try {
        const remote = await this.opts.reconcile(controller.signal);
        if (this.killed) return false;
        if (this.opts.isSame(remote.value, value)) return this.succeeded(value, remote.base);
      } catch {
        if (this.killed) return false;
      }
    }
    this.clearTimers();
    this.patch({ state: "conflict", dirty: this.isDirty(), retryable: false, failure });
    return false;
  }

  private listenOnline(): void {
    if (typeof window === "undefined" || this.cleanups.includes(this.offOnline)) return;
    const onOnline = () => {
      if (this.snap.state === "offline" && !this.killed && !this.detached) void this.run();
    };
    window.addEventListener("online", onOnline);
    this.offOnline = () => window.removeEventListener("online", onOnline);
    this.cleanups.push(this.offOnline);
  }

  private offOnline: () => void = () => undefined;

  /** Saves what is dirty now and resolves when nothing is left to send, or a save failed. */
  async flush(options: { soft?: boolean } = {}): Promise<void> {
    if (this.killed) return;
    // A blur (soft) never skips a backoff or a composition in progress; Cmd/Ctrl+S, pagehide, leave and
    // flushAll are explicit and send now.
    if (options.soft && (this.retryTimer || this.opts.isComposing?.())) return;
    this.clearTimers();
    for (let round = 0; round < 6; round += 1) {
      if (this.killed || this.paused || !this.isDirty()) return;
      if (this.snap.state === "failed" && !this.snap.retryable) return;
      const ok = this.inflight ? await this.inflight : await this.run();
      if (!ok) return;
    }
  }

  retry(): void {
    if (this.killed || this.detached || this.paused || !this.snap.retryable || !this.isDirty()) return;
    this.clearTimers();
    void this.run();
  }

  keepMine(base: string | null): void {
    if (this.killed || this.detached || this.snap.state !== "conflict") return;
    this.base = base;
    this.sawNetworkError = false;
    this.patch({ state: "dirty", retryable: false, failure: null });
    void this.run();
  }

  takeTheirs(value: string, base: string | null): void {
    if (this.killed || this.detached) return;
    this.clearTimers();
    this.generation += 1;
    this.abort?.abort();
    this.queued = false;
    this.baseline = value;
    this.latest = value;
    this.base = base;
    this.firstDirtyAt = null;
    this.attempts = 0;
    this.sawNetworkError = false;
    this.opts.mirror?.clear(value);
    this.patch({ state: "idle", dirty: false, retryable: false, failure: null });
  }

  setBase(base: string | null): void {
    this.base = base;
  }

  dismissRemote(): void {
    this.patch({ remote: null });
  }

  /** Unmount or entity change: stop reporting, keep the in-flight request, send the dirty value once. */
  detach(): void {
    if (this.killed || this.detached) return;
    this.detached = true;
    this.clearTimers();
    const pending = this.inflight;
    const resting = this.paused || (this.snap.state === "failed" && !this.snap.retryable);
    if (pending || (this.isDirty() && !resting)) {
      void (async () => {
        // The request in flight may carry an older text than the final one (the person reverted or kept
        // typing): once it settled, send what is still dirty.
        const ok = pending ? await pending : true;
        if (ok && !this.paused && this.isDirty()) await this.run();
      })();
    }
    // Listeners go at once; the flush above is not tied to them.
    for (const cleanup of this.cleanups.splice(0)) cleanup();
  }

  /** Epoch change, enabled false, logout: drop everything, send nothing, write nothing. */
  kill(): void {
    if (this.killed) return;
    this.killed = true;
    this.clearTimers();
    this.queued = false;
    this.abort?.abort();
    for (const cleanup of this.cleanups.splice(0)) cleanup();
  }
}

export function useAutosave(options: AutosaveOptions): AutosaveApi {
  const optionsRef = useRef(options);
  optionsRef.current = options;
  const sessionRef = useRef<AutosaveSession | null>(null);
  const [snapshot, setSnapshot] = useState<AutosaveSnapshot>(options.enabled ? INITIAL : READ_ONLY);
  const { enabled, epoch, entityKey } = options;

  // The session lives for one (enabled, epoch, entity). Its cleanup decides between a final flush (unmount,
  // another entity) and a kill (disabled, another epoch).
  useEffect(() => {
    if (!enabled) {
      setSnapshot(READ_ONLY);
      return;
    }
    const session = new AutosaveSession(optionsRef.current, (next) => {
      if (sessionRef.current === session) setSnapshot(next);
    });
    sessionRef.current = session;
    setSnapshot(session.snapshot);
    return () => {
      const next = optionsRef.current;
      if (sessionRef.current === session) sessionRef.current = null;
      if (next.enabled && Object.is(next.epoch, epoch)) session.detach();
      else session.kill();
    };
  }, [enabled, epoch, entityKey]);

  // Keep the live session on the newest closures of ITS entity (never reached by another entity's render).
  useEffect(() => {
    sessionRef.current?.sync(options);
  });

  useEffect(() => {
    sessionRef.current?.setValue(options.value);
  }, [options.value, enabled, epoch, entityKey]);

  useEffect(() => {
    if (!enabled) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.altKey || event.key.toLowerCase() !== "s") return;
      const session = sessionRef.current;
      if (!session || !session.snapshot.dirty) return;
      event.preventDefault();
      void session.flush();
    };
    const onPageHide = () => {
      sessionRef.current?.mirrorNow();
      void sessionRef.current?.flush();
    };
    const onVisibility = () => {
      if (document.visibilityState === "hidden") sessionRef.current?.mirrorNow();
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("pagehide", onPageHide);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("pagehide", onPageHide);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [enabled, epoch, entityKey]);

  const flush = useCallback(() => sessionRef.current?.flush() ?? Promise.resolve(), []);
  const retry = useCallback(() => sessionRef.current?.retry(), []);
  const keepMine = useCallback((base: string | null) => sessionRef.current?.keepMine(base), []);
  const takeTheirs = useCallback((value: string, base: string | null) => sessionRef.current?.takeTheirs(value, base), []);
  const setBase = useCallback((base: string | null) => sessionRef.current?.setBase(base), []);
  const dismissRemote = useCallback(() => sessionRef.current?.dismissRemote(), []);
  const onBlur = useCallback(() => void sessionRef.current?.flush({ soft: true }), []);

  return { ...(enabled ? snapshot : READ_ONLY), flush, retry, keepMine, takeTheirs, setBase, dismissRemote, onBlur };
}
