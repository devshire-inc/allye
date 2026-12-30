import { useEffect, useState } from "react";
import { Navigate, useLocation, useNavigate, useParams } from "react-router-dom";

import { resolveLegacyWorkItem } from "@/lib/projects/legacy-work-item";
import { PixelIcon } from "@v2/assets";
import { EmptyState, toast } from "@v2/ui";

// The single `legacyRedirects` route id serves five legacy routes (ALY-72.12, BR-06): it switches on the
// pathname with v1's results (App.tsx:134-138, pages/LegacyWorkItemRedirect.tsx).
//   /work-items            -> /my-work
//   /work-items/:key/*     -> the spec, epic or task the key was migrated to (else /my-work with a toast)
//   /boards/*, /sprints/*, /analytics/* -> /projects

const OPENING_ICON = 16 as const;

function LegacyWorkItem({ itemKey }: { itemKey: string }) {
  const navigate = useNavigate();
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    resolveLegacyWorkItem(itemKey)
      .then((path) => {
        if (cancelled) return;
        if (path) {
          navigate(path, { replace: true });
          return;
        }
        toast.error(`Work item ${itemKey} has no matching spec, epic or task in your projects. Showing My Work instead.`);
        setFailed(true);
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        console.error("Legacy work item lookup failed", { key: itemKey, error });
        toast.error(`Could not open work item ${itemKey}: its project could not be loaded. Showing My Work instead.`);
        setFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [itemKey, navigate]);

  if (failed) return <Navigate to="/my-work" replace />;
  return (
    <EmptyState
      icon={<PixelIcon name="loader" size={OPENING_ICON} />}
      title={`Opening ${itemKey}…`}
      description="Work items moved to Projects."
      className="h-full"
    />
  );
}

export function LegacyRedirects() {
  const { pathname } = useLocation();
  const { key } = useParams<{ key: string }>();
  const path = pathname.toLowerCase().replace(/\/+$/, "");
  if (path === "/work-items") return <Navigate to="/my-work" replace />;
  if (path.startsWith("/work-items/")) return <LegacyWorkItem itemKey={key ?? ""} />;
  return <Navigate to="/projects" replace />;
}

export default LegacyRedirects;
