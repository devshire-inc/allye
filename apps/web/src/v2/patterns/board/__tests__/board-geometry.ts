// Fake board layout for the Board drag tests (jsdom has no layout). Columns sit side by side, cards are
// stacked in DOM order inside their column (each card is CARD_HEIGHT tall unless its body carries a
// `data-card-height` attribute), and the drag overlay sits where its (dimmed) source card is.
// With `viewport`, virtualized lists work too: each card list is `viewport` tall, a virtual item sits at
// its translateY minus the list's scrollTop, items (virtual or in flow) measure their card's height, and
// scrollTo scrolls.

export const COLUMN_WIDTH = 280;
export const COLUMN_GAP = 20;
export const COLUMN_HEIGHT = 800;
export const BOARD_LEFT = 10;
export const LIST_TOP = 40;
export const CARD_INSET = 8;
export const CARD_HEIGHT = 80;
export const CARD_GAP = 8;

export const columnLeft = (index: number) => BOARD_LEFT + index * (COLUMN_WIDTH + COLUMN_GAP);
/** Top of card `index` in a column of CARD_HEIGHT cards. */
export const cardTop = (index: number) => LIST_TOP + index * (CARD_HEIGHT + CARD_GAP);

const heightOf = (card: Element) => Number(card.querySelector("[data-card-height]")?.getAttribute("data-card-height")) || CARD_HEIGHT;

function fakeRect(this: Element): DOMRect {
  const element = this.closest('[data-state="overlay"]')
    ? (document.querySelector('[data-part="card"][data-state="dragging"]') ?? this)
    : this;
  const column = element.closest('[data-part="column"]');
  if (!column) return new DOMRect(0, 0, 0, 0);
  const left = columnLeft([...document.querySelectorAll('[data-part="column"]')].indexOf(column));
  if (element === column) return new DOMRect(left, 0, COLUMN_WIDTH, COLUMN_HEIGHT);
  const card = element.closest('[data-part="card"]');
  if (!card) return new DOMRect(left, 0, 0, 0);
  const item = card.closest("li[data-index]");
  if (item instanceof HTMLElement) {
    // Virtualized: the item's own offset (translateY), scrolled.
    const start = Number(/translateY\((-?[\d.]+)px\)/.exec(item.style.transform)?.[1] ?? 0);
    const scroller = item.closest('[data-part="cards"]');
    return new DOMRect(left + CARD_INSET, LIST_TOP + start - (scroller?.scrollTop ?? 0), COLUMN_WIDTH - 2 * CARD_INSET, heightOf(card));
  }
  const cards = [...column.querySelectorAll('[data-part="card"]')];
  const top = cards.slice(0, cards.indexOf(card)).reduce((sum, above) => sum + heightOf(above) + CARD_GAP, LIST_TOP);
  return new DOMRect(left + CARD_INSET, top, COLUMN_WIDTH - 2 * CARD_INSET, heightOf(card));
}

/** Installs the fake layout; returns the restore function (call it in afterEach). */
export function installBoardGeometry({ viewport }: { viewport?: number } = {}): () => void {
  const original = Element.prototype.getBoundingClientRect;
  const sizes = ["offsetHeight", "clientHeight", "scrollHeight"].map(
    (key) => [key, Object.getOwnPropertyDescriptor(HTMLElement.prototype, key)] as const,
  );
  const scrollTo = Object.getOwnPropertyDescriptor(Element.prototype, "scrollTo");
  Element.prototype.getBoundingClientRect = fakeRect;
  if (viewport !== undefined) {
    Object.defineProperty(HTMLElement.prototype, "offsetHeight", {
      configurable: true,
      get(this: HTMLElement) {
        if (this.matches('[data-part="cards"]')) return viewport;
        if (this.matches('[data-part="cards"] > ul > li')) {
          const card = this.querySelector('[data-part="card"]');
          return card ? heightOf(card) : 0;
        }
        return 0;
      },
    });
    Object.defineProperty(HTMLElement.prototype, "clientHeight", {
      configurable: true,
      get(this: HTMLElement) {
        return this.matches('[data-part="cards"]') ? viewport : 0;
      },
    });
    // A virtualized list's content is its inner list, sized by the virtualizer (style height).
    Object.defineProperty(HTMLElement.prototype, "scrollHeight", {
      configurable: true,
      get(this: HTMLElement) {
        if (!this.matches('[data-part="cards"]')) return 0;
        const inner = this.firstElementChild;
        return inner instanceof HTMLElement ? Number.parseFloat(inner.style.height) || viewport : viewport;
      },
    });
    Object.defineProperty(Element.prototype, "scrollTo", {
      configurable: true,
      writable: true,
      value(this: Element, options: ScrollToOptions) {
        this.scrollTop = options.top ?? this.scrollTop;
        // A browser fires scroll asynchronously (never inside React's commit).
        setTimeout(() => this.dispatchEvent(new Event("scroll")), 0);
      },
    });
  }
  return () => {
    Element.prototype.getBoundingClientRect = original;
    for (const [key, descriptor] of sizes) {
      if (descriptor) Object.defineProperty(HTMLElement.prototype, key, descriptor);
      else delete (HTMLElement.prototype as unknown as Record<string, unknown>)[key];
    }
    if (scrollTo) Object.defineProperty(Element.prototype, "scrollTo", scrollTo);
    else delete (Element.prototype as { scrollTo?: unknown }).scrollTo;
  };
}
