import { PixelIcon } from "@v2/assets/icons/PixelIcon";
import { runGuarded } from "@v2/patterns/document/leave-registry";
import { notifyError, runWithSudoRetry } from "@v2/ui";
import { sudoRequired } from "@v2/ui/errors/to-user-error";
import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { useAuth } from "@/contexts/auth.context";
import { useSudo } from "@/contexts/sudo.context";
import type { Organization } from "@/types/auth";

// OrganizationSwitcher (ALY-331, AC-08, AC-09, AC-12): the organizations of the person, the current one marked, in the
// account menu and on the phone's More screen. Nothing with fewer than two. `switchOrganization` leaves the page once the
// API agreed; a refusal keeps the session and shows why. The rows follow TeamSwitcher.

const CHECK_ICON = 12;

const FOCUS =
  "focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ay-a";
const TILE =
  "flex h-ay-32 w-ay-32 shrink-0 items-center justify-center rounded-ay-8 bg-ay-as text-ay-sm font-bold text-ay-a";

export interface OrganizationSwitcherProps {
  /** `menu`: rows of the account menu. `screen`: a card of the More screen. */
  surface: "menu" | "screen";
}

export function OrganizationSwitcher({ surface }: OrganizationSwitcherProps) {
  const { organizations = [] } = useAuth();
  if (organizations.length < 2) return null;
  return <Organizations surface={surface} organizations={organizations} />;
}

function Organizations({ surface, organizations }: OrganizationSwitcherProps & { organizations: Organization[] }) {
  const { tenant, switchOrganization } = useAuth();
  const { requestSudo } = useSudo();
  const navigate = useNavigate();
  const [opening, setOpening] = useState<string | null>(null);
  const inMenu = surface === "menu";

  const open = async (id: string) => {
    setOpening(id);
    try {
      await runWithSudoRetry(() => switchOrganization(id), requestSudo);
    } catch (error) {
      // The person closed the code dialog: they know why nothing happened
      if (!sudoRequired(error)) notifyError(error, { operation: "switch-organization" }, { navigate });
    } finally {
      setOpening(null);
    }
  };

  return (
    <div className={`flex flex-col gap-ay-2 ${inMenu ? "mb-ay-4 border-b border-ay-b pb-ay-6" : "rounded-ay-16 border border-ay-b bg-ay-p p-ay-6"}`}>
      <span className="px-ay-10 pb-ay-4 pt-ay-4 font-mono text-ay-2xs tracking-widest text-ay-m">// SWITCH ORGANIZATION</span>
      <div role="group" aria-label="Organizations" aria-busy={opening !== null} className={`flex flex-col gap-ay-2 ${inMenu ? "max-h-ay-listbox-max overflow-y-auto" : ""}`}>
        {organizations.map(({ id, name }) => {
          const current = id === tenant?.id;
          const hint = current ? "current" : id === opening ? "opening…" : null;
          return (
            <button
              key={id}
              type="button"
              {...(inMenu ? { role: "menuitemradio", "aria-checked": current } : { "aria-pressed": current })}
              aria-label={name}
              aria-disabled={opening !== null || undefined}
              onClick={() => {
                if (!current && opening === null) void runGuarded(() => void open(id));
              }}
              className={`flex min-h-ay-nav-team w-full items-center gap-ay-10 rounded-ay-8 border px-ay-10 text-ay-md hover:bg-ay-p ${FOCUS} ${
                current ? "border-ay-b bg-ay-as" : "border-transparent"
              }`}
            >
              <span aria-hidden="true" className={TILE}>
                {name.trim().charAt(0).toUpperCase() || "?"}
              </span>
              <span className="flex min-w-0 flex-1 flex-col text-left">
                <span className="truncate text-ay-md font-semibold text-ay-t">{name}</span>
                {hint ? <span className="truncate font-mono text-ay-2xs text-ay-m">{hint}</span> : null}
              </span>
              {current ? (
                <span aria-hidden="true" className="text-ay-a">
                  <PixelIcon name="check" size={CHECK_ICON} />
                </span>
              ) : null}
            </button>
          );
        })}
      </div>
    </div>
  );
}
