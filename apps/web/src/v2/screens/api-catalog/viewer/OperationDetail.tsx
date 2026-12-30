import { Pill } from "@v2/ui";

import { SchemaTree } from "./SchemaTree";
import { SpecMarkdown } from "./SpecMarkdown";
import type { BodyRow, OperationDetail as Detail } from "./schema-utils";

const H = "m-ay-0 font-mono text-ay-sm font-bold text-ay-t";
const TH = "px-ay-8 py-ay-6 text-left font-mono text-ay-2xs font-normal uppercase text-ay-m";
const TD = "border-t border-ay-b px-ay-8 py-ay-6 align-top text-ay-sm text-ay-t2 break-words";

function Bodies({ bodies }: { bodies: BodyRow[] }) {
  if (bodies.length === 0) return null;
  return (
    <div className="flex flex-col gap-ay-8">
      {bodies.map((body) => (
        <div key={body.contentType} className="flex flex-col gap-ay-6">
          <Pill size="sm" className="self-start font-mono">
            {body.contentType}
          </Pill>
          {body.schema ? <SchemaTree node={body.schema} /> : null}
        </div>
      ))}
    </div>
  );
}

/** Description, parameters, request body and responses of one operation. */
export function OperationDetail({ detail }: { detail: Detail }) {
  const { parameters, requestBody, responses } = detail;
  const empty = !detail.description && !detail.operationId && parameters.length === 0 && !requestBody && responses.length === 0;
  return (
    <div className="flex flex-col gap-ay-16 border-t border-ay-b bg-ay-bg p-ay-12">
      {empty ? <p className="m-ay-0 text-ay-sm text-ay-m">No further details in the specification.</p> : null}
      {detail.operationId ? <span className="font-mono text-ay-xs text-ay-m">{`operationId: ${detail.operationId}`}</span> : null}
      {detail.description ? <SpecMarkdown content={detail.description} /> : null}
      {parameters.length > 0 ? (
        <section aria-label="Parameters" className="flex flex-col gap-ay-6">
          <h4 className={H}>Parameters</h4>
          <div className="overflow-x-auto">
            <table className="w-full border-collapse">
              <thead>
                <tr>
                  <th className={TH}>Name</th>
                  <th className={TH}>In</th>
                  <th className={TH}>Required</th>
                  <th className={TH}>Type</th>
                  <th className={TH}>Description</th>
                </tr>
              </thead>
              <tbody>
                {parameters.map((p) => (
                  <tr key={`${p.in}:${p.name}`}>
                    <td className={`${TD} font-mono text-ay-t`}>{p.name}</td>
                    <td className={`${TD} font-mono`}>{p.in}</td>
                    <td className={TD}>{p.required ? "yes" : "no"}</td>
                    <td className={`${TD} font-mono`}>{p.type}</td>
                    <td className={TD}>{p.description ? <SpecMarkdown content={p.description} /> : null}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      ) : null}
      {requestBody ? (
        <section aria-label="Request body" className="flex flex-col gap-ay-6">
          <h4 className={H}>
            Request body
            {requestBody.required ? <span className="ml-ay-8 font-mono text-ay-2xs font-normal text-ay-red">required</span> : null}
          </h4>
          {requestBody.description ? <SpecMarkdown content={requestBody.description} /> : null}
          <Bodies bodies={requestBody.bodies} />
        </section>
      ) : null}
      {responses.length > 0 ? (
        <section aria-label="Responses" className="flex flex-col gap-ay-8">
          <h4 className={H}>Responses</h4>
          {responses.map((response) => (
            <div key={response.status} className="flex flex-col gap-ay-6">
              <span className="flex flex-wrap items-baseline gap-ay-8">
                <span className="font-mono text-ay-sm font-bold text-ay-t">{response.status}</span>
                {response.description ? <span className="min-w-0 text-ay-sm text-ay-t2 break-words"><SpecMarkdown content={response.description} /></span> : null}
              </span>
              <Bodies bodies={response.bodies} />
            </div>
          ))}
        </section>
      ) : null}
    </div>
  );
}
