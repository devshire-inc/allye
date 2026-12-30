/**
 * Per-stream delivery coalescer (ALY-202.5, [BR-07], [D-04]).
 * `live.run.updated` is coalesced per run id and `live.subagent.updated` per run and
 * subagent id (ALY-212 BR-04), `live.tool` per run and subagent (ALY-216 D-01, slot
 * `tool:<runId>:<subagentId|->`): leading edge at once, then the latest state at the
 * trailing edge, at most one per window. `live.run.ended` cancels the run's pending run
 * and tool slots; a run that goes `idle` cancels its pending tool slots (ALY-257 AC-07: no activity outlives the
 * tool). `live.spec.progress` is coalesced per spec and task (D-31). When `allowTexts` is given, a trailing flush
 * that carries texts asks it first and strips the texts when it says no or throws (D-23, fail closed).
 * Every other event is delivered immediately, unmerged and in order. State is in memory, one per stream.
 */

export const COALESCE_WINDOW_MS = 1000;

export type LiveDeliver = (event: string, data: Record<string, unknown>) => void;

export interface LiveCoalescerOptions {
  /** ALY-257 D-23: whether the stream owner's texts may still go out (the Detailed Live setting). */
  allowTexts?: () => boolean | Promise<boolean>;
}

type Data = Record<string, unknown>;

function isObject(value: unknown): value is Data {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** True when the payload carries a crew-step text or a tool activity phrase. */
export function carriesTexts(event: string, data: Data): boolean {
  if (event === "live.tool") return typeof data.activity === "string" || (Array.isArray(data.phrases) && data.phrases.length > 0);
  // ALY-262 AC-08: the session label, its source and the working directory basename are texts of the run.
  if (event === "live.run.updated") {
    return (
      typeof data.label === "string" ||
      typeof data.labelSource === "string" ||
      typeof data.cwdBase === "string" ||
      (Array.isArray(data.activity) && data.activity.length > 0)
    );
  }
  // ALY-268.7 AC-13/AC-24, BR-03: the permission phrase, the question texts, the request hash and the decision nonce go only to an allowed stream.
  if (event === "request") return typeof data.phrase === "string" || Array.isArray(data.questions) || typeof data.nonce === "string" || typeof data.hash === "string";
  const inner = event === "live.subagent.updated" ? data.subagent : event === "live.event" ? data.event : undefined;
  return (
    isObject(inner) &&
    (typeof inner.desc === "string" ||
      typeof inner.summary === "string" ||
      (event === "live.subagent.updated" &&
        (Array.isArray(inner.activity) || (typeof inner.activityCount === "number" && inner.activityCount > 0) || (Array.isArray(inner.activityVerbs) && inner.activityVerbs.length > 0))))
  );
}

/** The same payload with every text removed (structured fields and keys stay, BR-02). Pure. */
export function stripTexts(event: string, data: Data): Data {
  if (event === "live.tool") return { ...data, activity: null, phrases: [] };
  if (event === "request") {
    const { phrase: _phrase, questions: _questions, hash: _hash, nonce: _nonce, ...rest } = data;
    // BR-03: a request without its texts is never answerable.
    return { ...rest, answerable: false };
  }
  if (event === "live.run.updated") return carriesTexts(event, data) ? { ...data, label: null, labelSource: null, cwdBase: null, activity: null } : data;
  if (event === "live.subagent.updated" && isObject(data.subagent)) {
    return { ...data, subagent: { ...data.subagent, desc: null, summary: null, activity: null, activityCount: 0, activityVerbs: [] } };
  }
  if (event === "live.event" && isObject(data.event)) {
    const { desc: _desc, summary: _summary, ...rest } = data.event;
    return { ...data, event: rest };
  }
  return data;
}

interface Slot {
  event: string;
  timer: NodeJS.Timeout;
  pending: Record<string, unknown> | null;
}

/** The slot key of a coalesced event, or null when the event is delivered as is. */
function slotKey(event: string, data: Record<string, unknown>): string | null {
  if (event === "live.run.updated") return typeof data.id === "string" ? `run:${data.id}` : null;
  if (event === "live.subagent.updated") {
    const subagent = data.subagent as Record<string, unknown> | null | undefined;
    const subagentId = typeof subagent === "object" && subagent !== null ? subagent.id : undefined;
    return typeof data.runId === "string" && typeof subagentId === "string" ? `subagent:${data.runId}:${subagentId}` : null;
  }
  if (event === "live.tool") {
    if (typeof data.runId !== "string") return null;
    if (data.subagentId === null) return `${toolPrefix(data.runId)}-`;
    return typeof data.subagentId === "string" ? `${toolPrefix(data.runId)}${data.subagentId}` : null;
  }
  if (event === "live.spec.progress") {
    return typeof data.specKey === "string" && typeof data.taskKey === "string" ? `progress:${data.specKey}:${data.taskKey}` : null;
  }
  return null;
}

/** Most phrases one merged `live.tool` payload carries (the stored cap). */
const MAX_TOOL_PHRASES = 50;

/**
 * ALY-262 AC-05, D-02: a newer `live.tool` replaces the label and the latest phrase, but the phrases of the one it
 * replaces still go out, in order and bounded to the newest 50 (the coalescer never drops an accepted phrase to the latest only).
 */
function mergeToolPhrases(pending: Data | null, next: Data): Data {
  const before = pending && Array.isArray(pending.phrases) ? pending.phrases : [];
  const after = Array.isArray(next.phrases) ? next.phrases : [];
  if (before.length === 0) return next;
  return { ...next, phrases: [...before, ...after].slice(-MAX_TOOL_PHRASES) };
}

/** Trailing colon: the slots of run `r1` never match those of run `r10`. */
function toolPrefix(runId: string): string {
  return `tool:${runId}:`;
}

export class LiveCoalescer {
  private readonly slots = new Map<string, Slot>();
  private disposed = false;
  private coalesced = 0;
  private pending = 0;
  private tail: Promise<void> = Promise.resolve();

  constructor(
    private readonly deliver: LiveDeliver,
    private readonly options: LiveCoalescerOptions = {},
  ) {}

  /** Number of run, subagent or tool updates merged away or cancelled (never delivered). */
  get coalescedCount(): number {
    return this.coalesced;
  }

  push(event: string, data: Record<string, unknown>): void {
    if (this.disposed) return;
    if (event === "live.run.ended") {
      // Decision: an ended run drops its pending trailing update so no stale updated follows the ended.
      const id = data.id;
      if (typeof id === "string") {
        this.cancel(`run:${id}`);
        const prefix = toolPrefix(id);
        for (const key of [...this.slots.keys()]) if (key.startsWith(prefix)) this.cancel(key);
      }
      this.flush(event, data);
      return;
    }
    if (event === "live.run.updated" && data.state === "idle" && typeof data.id === "string") {
      const prefix = toolPrefix(data.id);
      for (const key of [...this.slots.keys()]) if (key.startsWith(prefix)) this.cancel(key);
    }
    const key = slotKey(event, data);
    if (key === null) {
      this.flush(event, data);
      return;
    }
    const slot = this.slots.get(key);
    if (slot) {
      if (slot.pending) this.coalesced++;
      slot.pending = event === "live.tool" ? mergeToolPhrases(slot.pending, data) : data;
      return;
    }
    this.flush(event, data);
    this.open(key, event);
  }

  dispose(): void {
    this.disposed = true;
    for (const slot of this.slots.values()) clearTimeout(slot.timer);
    this.slots.clear();
  }

  /** A failing delivery (e.g. a closed stream) is swallowed: no payload is logged and window state stays consistent. */
  private safeDeliver(event: string, data: Record<string, unknown>): void {
    try {
      this.deliver(event, data);
    } catch {
      // intentionally ignored
    }
  }

  /**
   * Every delivery path (immediate, leading and trailing edge): a payload with texts is re-checked against
   * `allowTexts` right before it leaves and loses its texts when it says no or throws (D-23, fail closed). While one
   * such check is pending, later deliveries queue behind it so the order of the stream is kept.
   */
  private flush(event: string, data: Data): void {
    const allow = this.options.allowTexts;
    if (!allow || (this.pending === 0 && !carriesTexts(event, data))) {
      this.safeDeliver(event, data);
      return;
    }
    this.pending++;
    this.tail = this.tail
      .then(async () => {
        let ok = true;
        if (carriesTexts(event, data)) ok = await Promise.resolve().then(allow).then((v) => v === true, () => false);
        if (!this.disposed) this.safeDeliver(event, ok ? data : stripTexts(event, data));
      })
      .catch(() => undefined)
      .finally(() => {
        this.pending--;
      });
  }

  private open(key: string, event: string): void {
    const slot: Slot = {
      event,
      pending: null,
      timer: setTimeout(() => this.onWindowEnd(key), COALESCE_WINDOW_MS),
    };
    slot.timer.unref?.();
    this.slots.set(key, slot);
  }

  private onWindowEnd(key: string): void {
    const slot = this.slots.get(key);
    if (!slot) return;
    this.slots.delete(key);
    if (!slot.pending) return;
    this.flush(slot.event, slot.pending);
    this.open(key, slot.event);
  }

  private cancel(key: string): void {
    const slot = this.slots.get(key);
    if (!slot) return;
    clearTimeout(slot.timer);
    if (slot.pending) this.coalesced++;
    this.slots.delete(key);
  }
}
