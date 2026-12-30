import { EmptyState, Pill } from "@v2/ui";

import { EndpointsList } from "./EndpointsList";
import { SchemasSection } from "./SchemasSection";
import { SpecMarkdown } from "./SpecMarkdown";
import { endpointsOf, specInfo } from "./spec-utils";

/**
 * OpenAPI document of the viewed version (v1 `ApiViewer` embedded a third-party reference in an iframe).
 * v2 renders the document's own fields: title, version, OpenAPI version, description as strict markdown
 * (SpecMarkdown), servers, endpoints that expand to parameters, request body and
 * responses, and the named schemas. Descriptions go through the strict markdown viewer; the rest is rendered as text nodes.
 */
export function SpecViewer({ spec, version }: { spec: unknown; version: string | null }) {
  const info = specInfo(spec);
  const endpoints = endpointsOf(spec);
  if (!spec || (typeof spec === "object" && Object.keys(spec as object).length === 0)) {
    return <EmptyState title="No specification" description="This version has no OpenAPI document." />;
  }
  return (
    <article aria-label="OpenAPI specification" className="flex min-w-0 flex-col gap-ay-16">
      <div className="flex flex-wrap gap-ay-6">
        {version ? <Pill size="sm" className="font-mono">{`v${version}`}</Pill> : null}
        {info.openapi ? <Pill size="sm" className="font-mono">{`OpenAPI ${info.openapi}`}</Pill> : null}
      </div>
      {info.title ? <h2 className="m-ay-0 font-mono text-ay-4xl font-bold tracking-tight text-ay-t">{info.title}</h2> : null}
      {info.description ? <SpecMarkdown content={info.description} /> : null}
      {info.servers.length > 0 ? (
        <ul aria-label="Servers" className="m-ay-0 flex list-none flex-col gap-ay-4 p-ay-0 font-mono text-ay-sm text-ay-t2">
          {info.servers.map((url) => (
            <li key={url}>{url}</li>
          ))}
        </ul>
      ) : null}
      <h3 className="m-ay-0 font-mono text-ay-xl font-bold text-ay-t">
        <span className="text-ay-b2">## </span>endpoints
        <span className="ml-ay-8 text-ay-sm font-medium text-ay-m">{endpoints.length}</span>
      </h3>
      {endpoints.length === 0 ? <p className="m-ay-0 text-ay-md text-ay-m">No endpoints in this specification.</p> : <EndpointsList endpoints={endpoints} spec={spec} />}
      <SchemasSection spec={spec} />
    </article>
  );
}
