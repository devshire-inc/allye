// Dashed box behind the tasks of one spec (ALY-72.8, TG-01; P-Tasks lane: 1px b2 dashed, radius 14 -> 16, mono label).
export function SpecGroupBox({ specKey, count }: { specKey: string; count: number }) {
  return (
    <div
      data-testid={`graph-group-${specKey}`}
      className="pointer-events-none size-full rounded-ay-16 border border-dashed border-ay-b2"
    >
      <span className="block px-ay-10 py-ay-6 font-mono text-ay-2xs text-ay-m">
        {specKey} · {count}
      </span>
    </div>
  );
}
