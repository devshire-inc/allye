import { forwardRef, useEffect, useId, useRef, useState, type HTMLAttributes } from "react";

import { Button, Input } from "@v2/ui";
import { cn } from "@v2/ui/cn";
import { FOCUS_RING } from "@v2/ui/focus";

import type { TodoDetailSpec, TodoDetailSpecUnavailable } from "./TodoDetailPanel";

// SpecLinkField (ALY-149.11, AC-11, BR-06, D-06). Presentational. No spec: a key input (normalised to upper
// case, light client shape check only) with Link. Ok spec: key, title and status as a link (only when
// `hrefForSpec` is given; the host MUST encode the key) plus Unlink. Unavailable spec: exactly "Spec unavailable"
// and Unlink, built from the state alone so no key, title or link can leak whatever the object carries. A failed
// link keeps the typed key; the API message (identical for an unknown and an unreadable key) is shown by the
// caller under the field. Spec text is React text only.

export const SPEC_KEY_PATTERN = /^[A-Z][A-Z0-9]{1,9}-\d{1,6}$/;
const SHAPE_MESSAGE = "Enter a spec key like ALY-57";

export interface SpecLinkFieldProps extends Omit<HTMLAttributes<HTMLDivElement>, "children"> {
  spec: TodoDetailSpec | TodoDetailSpecUnavailable | null;
  /** Link target of an ok spec (encoded by the host); without it the ok spec is plain text. */
  hrefForSpec?: (spec: TodoDetailSpec) => string;
  /** The normalised key. Resolve on success, reject on failure (the typed key is kept). */
  onLink: (specKey: string) => void | Promise<unknown>;
  onUnlink: () => void | Promise<unknown>;
  disabled?: boolean;
}

export const SpecLinkField = forwardRef<HTMLDivElement, SpecLinkFieldProps>(function SpecLinkField(
  { spec, hrefForSpec, onLink, onUnlink, disabled = false, className, ...rest },
  ref,
) {
  const [draft, setDraft] = useState("");
  const [message, setMessage] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);
  const focusInput = useRef(false);
  const alive = useRef(true);
  const messageId = useId();
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const run = (work: () => void | Promise<unknown>, onOk?: () => void, onFail?: () => void) => {
    if (lock.current || disabled) return;
    lock.current = true;
    setBusy(true);
    void Promise.resolve(work()).then(
      () => {
        lock.current = false;
        if (alive.current) {
          setBusy(false);
          onOk?.();
        }
      },
      () => {
        lock.current = false;
        onFail?.();
        if (alive.current) setBusy(false);
      },
    );
  };

  const submit = () => {
    const key = draft.trim().toUpperCase();
    if (!key) return;
    if (!SPEC_KEY_PATTERN.test(key)) {
      setMessage(SHAPE_MESSAGE);
      return;
    }
    setMessage(undefined);
    setDraft(key);
    run(() => onLink(key), () => setDraft(""));
  };
  const off = busy || disabled;
  const unlink = (
    // Unlinking removes this button: focus moves to the key input that replaces it (once it mounts).
    <Button
      variant="ghost"
      size="sm"
      disabled={disabled}
      loading={busy}
      onClick={() => {
        focusInput.current = true;
        run(onUnlink, undefined, () => (focusInput.current = false));
      }}
    >
      Unlink
    </Button>
  );

  let body;
  if (spec?.state === "unavailable") {
    body = (
      <>
        <span className="text-ay-md text-ay-m">Spec unavailable</span>
        {unlink}
      </>
    );
  } else if (spec?.state === "ok") {
    const content = (
      <>
        <span className="font-mono">{spec.key}</span>
        <span className="truncate">{spec.title}</span>
        <span className="text-ay-m">{spec.status}</span>
      </>
    );
    body = (
      <>
        {hrefForSpec ? (
          <a
            href={hrefForSpec(spec)}
            className={cn("inline-flex min-w-0 items-center gap-ay-8 rounded-ay-8 text-ay-md text-ay-a", FOCUS_RING)}
          >
            {content}
          </a>
        ) : (
          <span className="inline-flex min-w-0 items-center gap-ay-8 text-ay-md">{content}</span>
        )}
        {unlink}
      </>
    );
  } else {
    body = (
      <>
        <Input
          size="sm"
          aria-label="Spec key"
          aria-describedby={message ? messageId : undefined}
          invalid={!!message}
          placeholder="ALY-57"
          maxLength={20}
          autoCapitalize="characters"
          autoComplete="off"
          spellCheck={false}
          readOnly={off}
          ref={(el) => {
            if (el && focusInput.current) {
              focusInput.current = false;
              el.focus();
            }
          }}
          value={draft}
          wrapperClassName="flex-1"
          onChange={(e) => {
            setDraft(e.target.value.toUpperCase());
            setMessage(undefined);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.nativeEvent.isComposing) {
              e.preventDefault();
              submit();
            }
          }}
        />
        <Button variant="secondary" size="sm" disabled={disabled || !draft.trim()} loading={busy} onClick={submit}>
          Link
        </Button>
      </>
    );
  }
  return (
    <div ref={ref} {...rest} aria-busy={busy || undefined} className={cn("flex min-w-0 flex-col gap-ay-4", className)}>
      <div className="flex min-w-0 items-center gap-ay-8">{body}</div>
      {message ? (
        <p id={messageId} role="alert" className="m-ay-0 text-ay-sm text-ay-red">
          {message}
        </p>
      ) : null}
    </div>
  );
});
