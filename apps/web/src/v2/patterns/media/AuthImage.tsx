import { useCallback, useEffect, useRef, useState } from "react";

import { Button } from "@v2/ui";
import { cn } from "@v2/ui/cn";

// AuthImage (ALY-220.1; AC-07, NFR-02, BR-02): an image whose source is a signed URL asked from an injected
// resolver by attachment id (a pattern never imports the data layer, BR-01). States: loading (aria-busy),
// ready, failed (placeholder with a keyboard-operable retry that asks for a fresh URL). The signed URL lives
// in component state only and is never logged; `referrerpolicy=no-referrer` always.

/** What AuthImage needs from the resolver: a signed URL by attachment id (structurally `KbAttachmentResolver`). */
export interface AuthImageResolver {
  url: (id: string, options?: { fresh?: boolean }) => Promise<string>;
}

export interface AuthImageProps {
  /** Attachment id (the uuid of `/api/storage/<uuid>`). */
  attachmentId: string;
  resolver: AuthImageResolver;
  alt: string;
  className?: string;
  width?: number;
  height?: number;
}

type State = { status: "loading" } | { status: "ready"; url: string } | { status: "failed" };

export function AuthImage({ attachmentId, resolver, alt, className, width, height }: AuthImageProps) {
  const [state, setState] = useState<State>({ status: "loading" });
  const alive = useRef(true);
  const request = useRef(0);

  const load = useCallback(
    (fresh: boolean) => {
      const mine = ++request.current;
      setState({ status: "loading" });
      resolver.url(attachmentId, { fresh }).then(
        (url) => {
          if (alive.current && mine === request.current) setState({ status: "ready", url });
        },
        () => {
          if (alive.current && mine === request.current) setState({ status: "failed" });
        },
      );
    },
    [attachmentId, resolver],
  );

  useEffect(() => {
    alive.current = true;
    load(false);
    return () => {
      alive.current = false;
    };
  }, [load]);

  if (state.status === "ready") {
    return (
      <img
        src={state.url}
        alt={alt}
        width={width}
        height={height}
        loading="lazy"
        referrerPolicy="no-referrer"
        className={className}
        onError={() => setState({ status: "failed" })}
      />
    );
  }

  const failed = state.status === "failed";
  return (
    <span
      role="img"
      aria-label={alt}
      aria-busy={failed ? undefined : true}
      data-state={state.status}
      className={cn("flex items-center justify-center gap-ay-8 bg-ay-p text-ay-xs text-ay-m", className)}
    >
      {failed ? (
        <>
          <span>Could not load image</span>
          <Button size="sm" variant="ghost" onClick={() => load(true)} aria-label={`Retry loading ${alt}`}>
            Retry
          </Button>
        </>
      ) : (
        <span>Loading image</span>
      )}
    </span>
  );
}
