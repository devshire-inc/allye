import { forwardRef, useMemo, useState, type HTMLAttributes, type MouseEvent } from "react";

import { Button } from "./Button";
import { Card } from "./Card";
import { cn } from "./cn";
import { FOCUS_RING } from "./focus";
import {
  isSafeInAppPath,
  isUserError,
  pathToHref, sanitizeUserError,
  toUserError,
  type UserError,
  type UserErrorContext,
} from "./errors/to-user-error";

// UI copy ("Retry", "Request ID", "Copy request ID", "Copied", "Copy failed") is English per the epic's
// English-UI rule.
// ErrorState (ALY-69.11, AC-14, BR-08): the one failed-load / inline-failure surface. No prototype board
// exists for errors (D-07: token-derived, no-prototype): a Card with a red-bordered title in the
// EmptyState rhythm (mono bold title, muted detail). `section` fills a content area, `inline` sits above
// the actions of a Dialog/Sheet/Composer.

export interface ErrorStateProps extends Omit<HTMLAttributes<HTMLDivElement>, "title" | "role" | "dangerouslySetInnerHTML"> {
  /** A `UserError`, or a raw thrown value (converted once with `toUserError`). */
  error: UserError | unknown;
  variant?: "inline" | "section";
  onRetry?: () => void;
  /**
   * Set to `false` to hide Retry although `onRetry` is set (a missing entity: retrying a 404 cannot help).
   * Default `true`: Retry shows for every status, 401 and 403 included (they can be transient). Only a
   * caller opts out; ErrorState never decides from the status.
   */
  retryable?: boolean;
  /** Ctx for a raw error (log context, link building). */
  context?: UserErrorContext;
  /** Router navigation for links and the action; without it they are plain anchors. */
  onNavigate?: (path: string) => void;
}

function writeFallback(text: string): boolean {
  const area = document.createElement("textarea");
  area.value = text;
  area.setAttribute("readonly", "");
  area.className = "sr-only";
  document.body.appendChild(area);
  area.select();
  let ok = false;
  try {
    ok = document.execCommand("copy");
  } catch {
    ok = false;
  }
  area.remove();
  return ok;
}

export const ErrorState = forwardRef<HTMLDivElement, ErrorStateProps>(function ErrorState(
  { error, variant = "section", onRetry, retryable = true, context, onNavigate, className, ...props },
  ref,
) {
  const { operation, projectKey, entityKey, specKey } = context ?? {};
  // toUserError logs at most once per error object identity, so StrictMode double renders and
  // re-renders with the same error log once. A fresh error object on every render logs on each render:
  // pass a stable error (state / query error), not `new Error()` inline.
  const user = useMemo<UserError | null>(
    () =>
      isUserError(error)
        ? sanitizeUserError(error)
        : toUserError(error, { operation, projectKey, entityKey, specKey }),
    [error, operation, projectKey, entityKey, specKey],
  );
  const [copied, setCopied] = useState<"idle" | "done" | "failed">("idle");

  if (!user) return null;

  const copy = async (id: string) => {
    let ok = false;
    try {
      await navigator.clipboard.writeText(id);
      ok = true;
    } catch {
      ok = writeFallback(id);
    }
    setCopied(ok ? "done" : "failed");
  };

  const navigateOnClick = (path: string) => (event: MouseEvent<HTMLAnchorElement>) => {
    if (!onNavigate || !isSafeInAppPath(path)) return;
    event.preventDefault();
    onNavigate(path);
  };

  const link = (item: { label: string; path: string }) => (
    <a
      key={`${item.path}:${item.label}`}
      href={pathToHref(item.path)}
      onClick={navigateOnClick(item.path)}
      className={cn("rounded-ay-8 text-ay-md text-ay-a underline", FOCUS_RING)}
    >
      {item.label}
    </a>
  );
  const showRetry = Boolean(onRetry) && retryable;
  const fields = Object.entries(user.fields ?? {});
  const section = variant === "section";

  return (
    <Card
      ref={ref}
      {...props}
      role="alert"
      data-variant={variant}
      padding={section ? "24" : "12"}
      className={cn("border-ay-red", section && "items-center text-center", className)}
    >
      <span className="font-mono text-ay-lg font-bold text-ay-t">{user.title}</span>
      {user.message ? <p className="text-ay-md text-ay-m">{user.message}</p> : null}
      {fields.length > 0 ? (
        <ul className="flex flex-col gap-ay-4 text-ay-md text-ay-m">
          {fields.map(([name, message]) => (
            <li key={name}>
              <span className="font-mono text-ay-t2">{name}</span>: {message}
            </li>
          ))}
        </ul>
      ) : null}
      {user.links?.length ? (
        <ul className="flex flex-col gap-ay-4">
          {user.links.map((item) => (
            <li key={`${item.path}:${item.label}`}>{link(item)}</li>
          ))}
        </ul>
      ) : null}
      {user.action || showRetry ? (
        <div className={cn("flex flex-wrap items-center gap-ay-8", section && "justify-center")}>
          {user.action ? (
            <Button variant="secondary" size="sm" asChild>
              <a
                href={pathToHref(user.action.path)}
                onClick={navigateOnClick(user.action.path)}
              >
                {user.action.label}
              </a>
            </Button>
          ) : null}
          {showRetry ? (
            <Button variant="primary" size="sm" onClick={onRetry}>
              Retry
            </Button>
          ) : null}
        </div>
      ) : null}
      {user.isUnexpected && user.requestId ? (
        <div className="flex flex-wrap items-center gap-ay-8 text-ay-sm text-ay-m">
          <span>
            Request ID: <span className="font-mono">{user.requestId}</span>
          </span>
          <Button variant="ghost" size="sm" onClick={() => void copy(user.requestId as string)}>
            Copy request ID
          </Button>
          <span role="status" aria-live="polite">
            {copied === "done" ? "Copied" : copied === "failed" ? "Copy failed" : ""}
          </span>
        </div>
      ) : null}
    </Card>
  );
});
