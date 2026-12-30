// Route-level error boundary (the only class component allowed in v2, AC-17, BR-13). It wraps only the
// shell's Outlet, so navigation, header and dock stay usable while a screen is broken.
import { Component, type ErrorInfo, type ReactNode } from "react";
import { Logger } from "@/services/logger.service";
import { ChunkErrorState } from "@v2/switch/ChunkErrorState";
import { flushAndReload } from "@v2/switch/flush-reload";
import type { RouteId } from "@v2/switch/route-ids";
import { Button, ErrorState, type UserError } from "@v2/ui";

export interface RouteErrorBoundaryProps {
  /** Router-relative pathname: a change resets the boundary. */
  resetKey: string;
  routeId: RouteId;
  children?: ReactNode;
}

interface State {
  error: unknown;
  hasError: boolean;
  key: string;
}

// Generic copy only: never the thrown message or stack (it may carry data or paths).
const CRASH_ERROR: UserError = {
  title: "This screen ran into a problem",
  message: "Something went wrong while showing this screen. Retry or reload the app.",
  isUnexpected: false,
};

const CHUNK_PATTERN =
  /Loading chunk [\w-]+ failed|Loading CSS chunk|Failed to fetch dynamically imported module|error loading dynamically imported module|Importing a module script failed/i;

export function isChunkLoadError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return error.name === "ChunkLoadError" || CHUNK_PATTERN.test(error.message);
}

/** Desktop builds load from file://: keep those local paths out of logs. */
function stripFilePaths(text: string | undefined): string | undefined {
  return text?.replace(/file:\/\/\S*/gi, "file://[redacted]");
}

function sanitizeForLog(error: unknown): Error {
  const source = error instanceof Error ? error : new Error(String(error));
  const clean = new Error(stripFilePaths(source.message));
  clean.name = source.name;
  clean.stack = stripFilePaths(source.stack);
  return clean;
}

export class RouteErrorBoundary extends Component<RouteErrorBoundaryProps, State> {
  state: State = { error: null, hasError: false, key: this.props.resetKey };

  // Errors already logged: StrictMode and repeated componentDidCatch calls log once per crash.
  private logged = new WeakSet<object>();

  static getDerivedStateFromError(error: unknown): Partial<State> {
    return { error, hasError: true };
  }

  static getDerivedStateFromProps(props: RouteErrorBoundaryProps, state: State): Partial<State> | null {
    if (props.resetKey === state.key) return null;
    return { error: null, hasError: false, key: props.resetKey };
  }

  componentDidCatch(error: unknown, _info: ErrorInfo) {
    if (typeof error === "object" && error !== null) {
      if (this.logged.has(error)) return;
      this.logged.add(error);
    }
    Logger.error(`v2 route "${this.props.routeId}" crashed while rendering`, sanitizeForLog(error), {
      routeId: this.props.routeId,
    });
  }

  private retry = () => this.setState({ error: null, hasError: false });

  private reload = () => void flushAndReload();

  render() {
    if (!this.state.hasError) return this.props.children;
    if (isChunkLoadError(this.state.error)) return <ChunkErrorState />;
    return (
      <div className="flex h-full w-full flex-col items-center justify-center gap-ay-12 p-ay-24">
        <ErrorState error={CRASH_ERROR} onRetry={this.retry} />
        <div className="flex flex-wrap items-center justify-center gap-ay-8">
          <Button variant="secondary" size="sm" onClick={this.reload}>
            Reload
          </Button>
        </div>
      </div>
    );
  }
}
