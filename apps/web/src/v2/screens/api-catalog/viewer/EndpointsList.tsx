import { useId, useMemo, useState } from "react";

import { PixelIcon } from "@v2/assets";
import { Pill } from "@v2/ui";

import type { TApiEndpoint } from "@/types/api-catalog";

import { ICON_XS } from "../icon-sizes";
import { MethodBadge } from "./MethodBadge";
import { OperationDetail } from "./OperationDetail";
import { operationDetail } from "./schema-utils";

interface EndpointsListProps {
  endpoints: readonly TApiEndpoint[];
  /** The OpenAPI document: with it each endpoint expands to its parameters, body and responses. */
  spec?: unknown;
  /** Group by the first tag in collapsible sections (default). */
  groupByTag?: boolean;
}

const FOCUS = "focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ay-a";

function EndpointBody({ spec, endpoint }: { spec: unknown; endpoint: TApiEndpoint }) {
  const detail = useMemo(() => operationDetail(spec, endpoint.path, endpoint.method), [spec, endpoint.path, endpoint.method]);
  return <OperationDetail detail={detail} />;
}

function EndpointRow({ endpoint, spec }: { endpoint: TApiEndpoint; spec?: unknown }) {
  const [open, setOpen] = useState(false);
  const panel = useId();
  const header = (
    <>
      <MethodBadge method={endpoint.method} />
      <span className="min-w-0 flex-1 break-all font-mono text-ay-sm text-ay-t2">{endpoint.path}</span>
      {endpoint.deprecated ? (
        <Pill size="sm" tone="warn">
          deprecated
        </Pill>
      ) : null}
      {endpoint.summary ? <span className="basis-full break-words text-ay-xs text-ay-m">{endpoint.summary}</span> : null}
    </>
  );
  const row = "flex w-full flex-wrap items-center gap-x-ay-12 gap-y-ay-4 px-ay-12 py-ay-10 text-left";
  return (
    <li className={`border-t border-ay-b first:border-t-0 ${endpoint.deprecated ? "opacity-60" : ""}`}>
      {spec === undefined ? (
        <div className={row}>{header}</div>
      ) : (
        <>
          <button
            type="button"
            aria-expanded={open}
            aria-controls={panel}
            aria-label={`${endpoint.method.toUpperCase()} ${endpoint.path}`}
            onClick={() => setOpen((v) => !v)}
            className={`${row} hover:bg-ay-r ${FOCUS}`}
          >
            {header}
          </button>
          <div id={panel} hidden={!open}>
            {open ? <EndpointBody spec={spec} endpoint={endpoint} /> : null}
          </div>
        </>
      )}
    </li>
  );
}

const LIST = "m-ay-0 list-none overflow-hidden rounded-ay-12 border border-ay-b bg-ay-p p-ay-0";

/** Endpoints of a spec (v1 `EndpointsList`): grouped by tag with counts, or one flat list; each one expands. */
export function EndpointsList({ endpoints, spec, groupByTag = true }: EndpointsListProps) {
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const groups = useMemo(() => {
    const map = new Map<string, TApiEndpoint[]>();
    for (const endpoint of endpoints) {
      const tag = endpoint.tags[0] || "Other";
      map.set(tag, [...(map.get(tag) ?? []), endpoint]);
    }
    return [...map.entries()];
  }, [endpoints]);

  if (!groupByTag) {
    return (
      <ul className={LIST}>
        {endpoints.map((endpoint) => (
          <EndpointRow key={`${endpoint.method} ${endpoint.path}`} endpoint={endpoint} spec={spec} />
        ))}
      </ul>
    );
  }

  const toggle = (tag: string) =>
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (!next.delete(tag)) next.add(tag);
      return next;
    });

  return (
    <div className="flex flex-col gap-ay-8">
      {groups.map(([tag, list]) => {
        const open = !collapsed.has(tag);
        return (
          <section key={tag} className="flex flex-col gap-ay-6">
            <button
              type="button"
              aria-expanded={open}
              onClick={() => toggle(tag)}
              className={`flex items-center gap-ay-8 rounded-ay-8 px-ay-8 py-ay-6 text-left text-ay-md font-semibold capitalize text-ay-t hover:bg-ay-r ${FOCUS}`}
            >
              <PixelIcon name={open ? "chevrondown" : "chevronright"} size={ICON_XS} />
              <span>{tag}</span>
              <span className="rounded-ay-pill border border-ay-b bg-ay-p px-ay-8 font-mono text-ay-2xs text-ay-t2">{list.length}</span>
            </button>
            {open ? (
              <ul className={LIST}>
                {list.map((endpoint) => (
                  <EndpointRow key={`${endpoint.method} ${endpoint.path}`} endpoint={endpoint} spec={spec} />
                ))}
              </ul>
            ) : null}
          </section>
        );
      })}
    </div>
  );
}
