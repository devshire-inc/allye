import { useState } from "react";

import { Button, Pill } from "@v2/ui";

import { MethodBadge } from "../viewer/MethodBadge";
import type { SpecPreview } from "./spec-preview";

const PREVIEW_LIMIT = 8;

function Stat({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-col gap-ay-4">
      <span className="font-mono text-ay-xs text-ay-m">{label}</span>
      {children}
    </div>
  );
}

/** Step 2 (v1 preview step): what the document holds, before anything is sent. */
export function PreviewStep({ preview }: { preview: SpecPreview }) {
  const [all, setAll] = useState(false);
  const endpoints = all ? preview.endpoints : preview.endpoints.slice(0, PREVIEW_LIMIT);
  return (
    <div className="flex flex-col gap-ay-14">
      <p className="m-ay-0 rounded-ay-12 border border-ay-green bg-ay-bg p-ay-12 text-ay-md text-ay-green">Valid {preview.openapiVersion} specification</p>
      <div className="grid grid-cols-2 gap-ay-14">
        <Stat label="Title">
          <span className="font-mono text-ay-base font-bold tracking-tight text-ay-t">{preview.title}</span>
        </Stat>
        <Stat label="Version">
          <span className="font-mono text-ay-base font-semibold text-ay-t">{preview.version}</span>
        </Stat>
        <Stat label="Endpoints">
          <span className="text-ay-base font-semibold text-ay-t">{preview.endpointsCount}</span>
        </Stat>
        <Stat label="Schemas">
          <span className="text-ay-base font-semibold text-ay-t">{preview.schemasCount}</span>
        </Stat>
      </div>
      {preview.tags.length > 0 ? (
        <Stat label="Tags">
          <div className="flex flex-wrap gap-ay-4">
            {preview.tags.map((tag) => (
              <Pill key={tag} size="sm">
                {tag}
              </Pill>
            ))}
          </div>
        </Stat>
      ) : null}
      {preview.servers.length > 0 ? (
        <Stat label="Servers">
          <div className="flex flex-col gap-ay-4">
            {preview.servers.map((server) => (
              <span key={`${server.url}-${server.description ?? ""}`} className="text-ay-sm text-ay-m">
                <span className="font-mono">{server.url}</span>
                {server.description ? ` (${server.description})` : null}
              </span>
            ))}
          </div>
        </Stat>
      ) : null}
      {endpoints.length > 0 ? (
        <Stat label="Endpoints Preview">
          <ul className="m-ay-0 flex list-none flex-col divide-y divide-ay-b rounded-ay-12 border border-ay-b p-ay-0">
            {endpoints.map((endpoint) => (
              <li key={`${endpoint.method} ${endpoint.path}`} className="flex items-center gap-ay-8 p-ay-8 text-ay-sm">
                <MethodBadge method={endpoint.method} />
                <span className="font-mono text-ay-m">{endpoint.path}</span>
                {endpoint.summary ? <span className="ml-auto truncate text-ay-m">{endpoint.summary}</span> : null}
                {endpoint.deprecated ? <Pill size="sm">deprecated</Pill> : null}
              </li>
            ))}
          </ul>
          {preview.endpoints.length > PREVIEW_LIMIT && !all ? (
            <Button variant="ghost" size="sm" className="self-start" onClick={() => setAll(true)}>
              Show all {preview.endpoints.length} endpoints
            </Button>
          ) : null}
        </Stat>
      ) : null}
    </div>
  );
}
