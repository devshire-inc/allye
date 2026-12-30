// Legend of the task graph (ALY-72.8, TG-05; P-Tasks legend card, top right, hidden below md where the viewport
// owns the corners). Copy as v1 TaskDependencyGraph.tsx:139-153.
const ROW = "flex items-center gap-ay-8";

export function GraphLegend() {
  return (
    <ul
      aria-label="Graph legend"
      className="pointer-events-none absolute right-ay-12 top-ay-12 z-10 hidden max-w-ay-nav-pop flex-col gap-ay-6 rounded-ay-12 border border-ay-b bg-ay-r px-ay-14 py-ay-12 text-ay-sm text-ay-t2 md:flex"
    >
      <li className="font-mono text-ay-xs text-ay-m">{"// LEGEND"}</li>
      <li>
        <strong className="text-ay-t">A → B</strong> A must be finished before B can start
      </li>
      <li className={ROW}>
        <span aria-hidden className="w-ay-24 border-t-2 border-dashed border-ay-a" />
        dependency still pending
      </li>
      <li className={ROW}>
        <span aria-hidden className="w-ay-24 border-t-2 border-ay-m" />
        dependency done
      </li>
      <li className={ROW}>
        <span aria-hidden className="h-ay-10 w-ay-14 rounded-ay-4 border-2 border-ay-red" />
        task is blocked
      </li>
      <li className={ROW}>
        <span aria-hidden className="h-ay-10 w-ay-14 rounded-ay-4 border border-dashed border-ay-b2" />
        tasks of one spec
      </li>
      <li className={ROW}>
        <span aria-hidden className="h-ay-12 w-ay-4 rounded-ay-4 bg-ay-cyan" />
        left bar = task status
      </li>
    </ul>
  );
}
