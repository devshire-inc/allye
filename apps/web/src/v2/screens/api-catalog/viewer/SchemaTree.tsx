import type { SchemaNode } from "./schema-utils";
import { SpecMarkdown } from "./SpecMarkdown";
import { typeLabel } from "./schema-utils";

const BADGE = "font-mono text-ay-xs text-ay-t2";

function Meta({ node }: { node: SchemaNode }) {
  return (
    <>
      <span className={BADGE}>{`${typeLabel(node)}${node.format ? ` (${node.format})` : ""}`}</span>
      {node.enum && node.enum.length > 0 ? <span className="font-mono text-ay-xs text-ay-m">{`enum: ${node.enum.join(" | ")}`}</span> : null}
      {node.description ? <span className="min-w-0 basis-full text-ay-xs text-ay-m break-words"><SpecMarkdown content={node.description} /></span> : null}
    </>
  );
}

function Children({ node }: { node: SchemaNode }) {
  const fields = node.properties ?? [];
  const item = node.items && (node.items.circular || node.items.properties || node.items.variants || node.items.items) ? node.items : null;
  if (fields.length === 0 && !node.variants && !item) return null;
  return (
    <ul className="m-ay-0 ml-ay-6 flex list-none flex-col gap-ay-6 border-l border-ay-b p-ay-0 pl-ay-12">
      {fields.map((field) => (
        <li key={field.name} className="flex flex-col gap-ay-4">
          <span className="flex flex-wrap items-baseline gap-x-ay-8 gap-y-ay-2">
            <span className="break-all font-mono text-ay-sm font-semibold text-ay-t">{field.name}</span>
            {field.required ? <span className="font-mono text-ay-2xs text-ay-red">required</span> : null}
            <Meta node={field.node} />
          </span>
          <Children node={field.node} />
        </li>
      ))}
      {item ? (
        <li className="flex flex-col gap-ay-4">
          <span className="flex flex-wrap items-baseline gap-x-ay-8">
            <span className="font-mono text-ay-xs text-ay-m">items</span>
            <Meta node={item} />
          </span>
          <Children node={item} />
        </li>
      ) : null}
      {node.variants ? (
        <li className="flex flex-col gap-ay-4">
          <span className="font-mono text-ay-xs text-ay-m">{node.variants.kind}</span>
          <ul className="m-ay-0 flex list-none flex-col gap-ay-6 p-ay-0">
            {node.variants.nodes.map((variant, i) => (
              <li key={i} className="flex flex-col gap-ay-4">
                <span className="flex flex-wrap items-baseline gap-x-ay-8">
                  <Meta node={variant} />
                </span>
                <Children node={variant} />
              </li>
            ))}
          </ul>
        </li>
      ) : null}
    </ul>
  );
}

/** Compact tree of a schema: type, required, enum and description per property. Descriptions are strict markdown; the rest is text. */
export function SchemaTree({ node }: { node: SchemaNode }) {
  return (
    <div className="flex flex-col gap-ay-6">
      <span className="flex flex-wrap items-baseline gap-x-ay-8 gap-y-ay-2">
        <Meta node={node} />
      </span>
      <Children node={node} />
    </div>
  );
}
