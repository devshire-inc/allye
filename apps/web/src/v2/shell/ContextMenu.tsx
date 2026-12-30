import { Fragment, useEffect, type ReactNode } from "react";
import * as Menu from "@radix-ui/react-context-menu";
import { isDesktop } from "@/lib/desktop";
import { PixelIcon } from "@v2/assets";
import type { GlyphName } from "@v2/assets";
import { useContextMenuActions } from "./hooks/use-context-menu-actions";
import type { ContextMenuAction, ContextMenuIcon } from "./hooks/use-context-menu-actions";

// ContextMenu (ALY-71.10, AC-10, BR-09): the app context menu with today's v1 items (data from
// useContextMenuActions), a Theme submenu with checked state. On Electron the native webview menu is
// blocked everywhere, like v1 AppLayout. Radix is used directly because v2/ui has no submenu primitive
// and RowMenu always adds a button; surface classes mirror RowMenu (menu surface, item, separator).

const SURFACE =
  "z-50 flex min-w-ay-52 flex-col gap-ay-2 rounded-ay-12 border border-ay-b2 bg-ay-r p-ay-6 text-ay-md text-ay-t shadow-ay-menu animate-ay-pop focus:outline-none";
const ITEM =
  "flex min-h-ay-32 cursor-pointer select-none items-center gap-ay-8 rounded-ay-8 px-ay-10 text-ay-md text-ay-t outline-none data-[highlighted]:bg-ay-p";
const SEPARATOR = "my-ay-2 h-ay-0 border-t border-ay-b";

const GLYPH: Record<ContextMenuIcon, GlyphName> = {
  back: "arrowleft",
  forward: "arrowright",
  reload: "refresh",
  dashboard: "home",
  link: "link",
  external: "externallink",
  light: "sun",
  dark: "moon",
  system: "monitor",
};

function Entry({ action }: { action: ContextMenuAction }) {
  const icon = <PixelIcon name={GLYPH[action.icon]} />;
  if (action.children) {
    return (
      <Menu.Sub>
        <Menu.SubTrigger className={ITEM}>
          {icon}
          <span className="flex-1 text-left">{action.label}</span>
          <PixelIcon name="arrowright" />
        </Menu.SubTrigger>
        <Menu.Portal>
          <Menu.SubContent className={SURFACE} sideOffset={4}>
            {action.children.map((c) => (
              <Entry key={c.id} action={c} />
            ))}
          </Menu.SubContent>
        </Menu.Portal>
      </Menu.Sub>
    );
  }
  if (action.checked !== undefined) {
    return (
      <Menu.CheckboxItem checked={action.checked} className={ITEM} onSelect={action.onSelect}>
        {icon}
        <span className="flex-1 text-left">{action.label}</span>
        <Menu.ItemIndicator>
          <PixelIcon name="check" />
        </Menu.ItemIndicator>
      </Menu.CheckboxItem>
    );
  }
  return (
    <Menu.Item className={ITEM} onSelect={action.onSelect}>
      {icon}
      <span className="flex-1 text-left">{action.label}</span>
    </Menu.Item>
  );
}

export interface ContextMenuProps {
  children?: ReactNode;
}

export function ContextMenu({ children }: ContextMenuProps) {
  const actions = useContextMenuActions();

  useEffect(() => {
    if (!isDesktop()) return;
    const block = (e: MouseEvent) => e.preventDefault();
    document.addEventListener("contextmenu", block);
    return () => document.removeEventListener("contextmenu", block);
  }, []);

  return (
    <Menu.Root>
      <Menu.Trigger asChild>
        <div className="contents">{children}</div>
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Content className={SURFACE}>
          {actions.map((a) => (
            <Fragment key={a.id}>
              {a.separatorBefore ? <Menu.Separator className={SEPARATOR} /> : null}
              <Entry action={a} />
            </Fragment>
          ))}
        </Menu.Content>
      </Menu.Portal>
    </Menu.Root>
  );
}
