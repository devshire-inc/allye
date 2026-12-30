import { Link } from "react-router-dom";
import { useIsMobile } from "@/hooks/use-mobile";
import { PixelIcon } from "@v2/assets";
import { Button, EmptyState, MonoTitle } from "@v2/ui";

const ICON = 40;

// Phones have no sidebar (ALY-178.3, BR-04, D-02): the copy points to the bottom tabs and Home instead.
const DESKTOP_COPY = "There is no page at this address. Use the sidebar or go back to the dashboard.";
const PHONE_COPY = "There is no page at this address. Use the tabs below or go back to Home.";

/**
 * Unknown route inside the v2 shell (ALY-121.3, BR-03): no props and no location read, so the unknown
 * path is never echoed (unlike v1, which printed it and logged it).
 */
export default function NotFound() {
  const mobile = useIsMobile();
  return (
    <div className="h-full p-ay-24">
      <EmptyState
        icon={<PixelIcon name="help" size={ICON} />}
        title={
          <MonoTitle as="h1" size="2xl" cursor>
            Page not found
          </MonoTitle>
        }
        description={mobile ? PHONE_COPY : DESKTOP_COPY}
        action={
          <Button variant="primary" size="sm" asChild>
            <Link to="/">{mobile ? "Go to Home" : "Go to dashboard"}</Link>
          </Button>
        }
        className="h-full"
      />
    </div>
  );
}
