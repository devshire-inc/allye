import { Navigate } from "react-router-dom";

// `/my-work` and a restored `myWork` route id land on Home's Me view (ALY-185 AC-01). A fixed target, so no
// stale query or hash of the old URL survives.
export default function MyWorkRedirect() {
  return <Navigate to="/?view=me" replace />;
}
