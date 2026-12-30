import { forwardRef, type KeyboardEvent, type ReactNode } from "react";

import { cn } from "@v2/ui/cn";

import { LISTBOX_CLASS, OPTION_CLASS, OPTION_DESCRIPTION_CLASS } from "./menu-classes";

// Controlled menu list (ALY-73.15; D-07): a labelled listbox whose active option is owned by the caller
// (`activeIndex` / `onActiveChange`). Roving keyboard navigation when the list itself has the focus (arrows wrap,
// Home, End, Enter); when the editor keeps the focus (slash menu) the owner drives the index and points
// `aria-activedescendant` at `<optionIdPrefix><item.id>`. A press never takes the focus.

export interface MenuListItem {
  id: string;
  label: string;
  description?: string;
  icon?: ReactNode;
}

export interface MenuListProps {
  id: string;
  /** Accessible name of the listbox. */
  label: string;
  items: readonly MenuListItem[];
  activeIndex: number;
  onActiveChange: (index: number) => void;
  onSelect: (item: MenuListItem) => void;
  /** Text of the single disabled option shown when `items` is empty. */
  emptyLabel: string;
  /** Prefix of every option id (`<prefix><item.id>`). */
  optionIdPrefix: string;
  className?: string;
  /** `data-*` hooks of the listbox element (e.g. `data-kb-slash-menu`). */
  data?: Readonly<Record<`data-${string}`, string>>;
}

export const MenuList = forwardRef<HTMLDivElement, MenuListProps>(function MenuList(
  { id, label, items, activeIndex, onActiveChange, onSelect, emptyLabel, optionIdPrefix, className, data },
  ref,
) {
  const count = items.length;
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (count === 0 || event.nativeEvent.isComposing) return;
    switch (event.key) {
      case "ArrowDown":
        onActiveChange((activeIndex + 1) % count);
        break;
      case "ArrowUp":
        onActiveChange((activeIndex + count - 1) % count);
        break;
      case "Home":
        onActiveChange(0);
        break;
      case "End":
        onActiveChange(count - 1);
        break;
      case "Enter": {
        const item = items[Math.min(activeIndex, count - 1)];
        if (item) onSelect(item);
        break;
      }
      default:
        return;
    }
    event.preventDefault();
  };

  return (
    <div
      ref={ref}
      id={id}
      role="listbox"
      aria-label={label}
      tabIndex={-1}
      {...data}
      onKeyDown={onKeyDown}
      className={cn(LISTBOX_CLASS, className)}
    >
      {count === 0 ? (
        <div role="option" aria-selected="false" aria-disabled="true" className={OPTION_CLASS}>
          {emptyLabel}
        </div>
      ) : (
        items.map((item, index) => (
          <div
            key={item.id}
            id={`${optionIdPrefix}${item.id}`}
            role="option"
            aria-selected={index === activeIndex}
            data-slash-item={item.id}
            // Keeps the editor's focus and selection while the pointer is on the menu.
            onMouseDown={(event) => event.preventDefault()}
            onMouseEnter={() => index !== activeIndex && onActiveChange(index)}
            onClick={() => onSelect(item)}
            className={OPTION_CLASS}
          >
            <span data-slash-label="" className="flex items-center gap-ay-8 font-semibold">
              {item.icon}
              {item.label}
            </span>
            {item.description ? <span className={OPTION_DESCRIPTION_CLASS}>{item.description}</span> : null}
          </div>
        ))
      )}
    </div>
  );
});
