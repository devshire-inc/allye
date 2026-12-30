import { useMemo, useState } from "react";

import { PixelIcon } from "@v2/assets";

import { ICON_XS } from "../icon-sizes";
import { SchemaTree } from "./SchemaTree";
import { namedSchema, schemaNames } from "./schema-utils";

function Schema({ spec, name }: { spec: unknown; name: string }) {
  const [open, setOpen] = useState(false);
  const node = useMemo(() => (open ? namedSchema(spec, name) : null), [open, spec, name]);
  return (
    <li className="flex flex-col border-t border-ay-b first:border-t-0">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center gap-ay-8 px-ay-12 py-ay-10 text-left font-mono text-ay-sm text-ay-t hover:bg-ay-r focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ay-a"
      >
        <PixelIcon name={open ? "chevrondown" : "chevronright"} size={ICON_XS} />
        <span className="break-all">{name}</span>
      </button>
      {node ? (
        <div className="border-t border-ay-b bg-ay-bg p-ay-12">
          <SchemaTree node={node} />
        </div>
      ) : null}
    </li>
  );
}

/** The document's named schemas (`components.schemas` / `definitions`), each expandable. */
export function SchemasSection({ spec }: { spec: unknown }) {
  const names = useMemo(() => schemaNames(spec), [spec]);
  if (names.length === 0) return null;
  return (
    <section aria-label="Schemas" className="flex flex-col gap-ay-8">
      <h3 className="m-ay-0 font-mono text-ay-xl font-bold text-ay-t">
        <span className="text-ay-b2">## </span>schemas
        <span className="ml-ay-8 text-ay-sm font-medium text-ay-m">{names.length}</span>
      </h3>
      <ul className="m-ay-0 list-none overflow-hidden rounded-ay-12 border border-ay-b bg-ay-p p-ay-0">
        {names.map((name) => (
          <Schema key={name} spec={spec} name={name} />
        ))}
      </ul>
    </section>
  );
}
