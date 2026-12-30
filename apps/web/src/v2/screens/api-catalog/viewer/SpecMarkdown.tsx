import { Suspense } from "react";

import { LazyMarkdownViewer } from "@v2/patterns";
import { Skeleton } from "@v2/ui";

/**
 * Markdown of an OpenAPI description (ALY-76.13; v1 rendered these as markdown). Spec content is untrusted, so the
 * viewer runs under its STRICT policy (`kb={{}}`): no raw HTML as elements, no `javascript:` links, no remote
 * images. The viewer chunk loads on demand; a Skeleton shows meanwhile.
 */
export function SpecMarkdown({ content, className }: { content: string; className?: string }) {
  return (
    <Suspense fallback={<Skeleton />}>
      <LazyMarkdownViewer content={content} kb={{}} className={className} />
    </Suspense>
  );
}
