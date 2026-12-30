import { createRequire } from "module";

// jsdom answers every getComputedStyle by matching its 120 default rules against the element, and again against each
// ancestor for `visibility`. Finding a button by role asks that for every element on the page, which was a third of the
// time of the screen tests. This gives the same answer, with the default rules remembered per kind of element.
//
// What the default rules look at (jsdom 20): the tag, seven attributes, :disabled, :focus, :active and a few container
// tags. A page's own rules and inline styles are read on every call, as jsdom does.

type Declaration = [name: string, value: string, priority: string];
interface Rule {
  selectorText?: string;
  style?: CSSStyleDeclaration;
  media?: ArrayLike<string>;
  cssRules?: ArrayLike<Rule>;
}

const ATTRIBUTES = ["type", "disabled", "list", "readonly", "dir", "open", "hidden"];
const CONTAINERS = new Set(["ARTICLE", "ASIDE", "NAV", "SECTION", "UL", "OL"]);

const matches = (element: Element, selector: string | undefined): boolean => {
  if (!selector) return false;
  try {
    return element.matches(selector);
  } catch {
    return false; // an unsupported selector matches nothing, as in jsdom
  }
};

const declarationsOf = (style: CSSStyleDeclaration): Declaration[] =>
  Array.from({ length: style.length }, (_, i) => [style[i], style.getPropertyValue(style[i]), style.getPropertyPriority(style[i])]);

/** The style rules that apply on a screen, in order. */
function flatten(rules: ArrayLike<Rule>): Rule[] {
  return Array.from(rules).flatMap((rule) => {
    if (!rule.media) return [rule];
    return Array.prototype.indexOf.call(rule.media, "screen") !== -1 ? Array.from(rule.cssRules ?? []) : [];
  });
}

function kindOf(element: Element): string {
  let kind = element.tagName;
  for (const name of ATTRIBUTES) {
    const value = element.getAttribute(name);
    if (value !== null) kind += `|${name}=${value}`;
  }
  if (element === element.ownerDocument.activeElement && element.matches(":focus")) kind += "|focus";
  if ("disabled" in element && element.matches(":disabled")) kind += "|off";
  const parent = element.parentElement;
  kind += `|${parent ? parent.tagName : element === element.ownerDocument.documentElement ? "root" : "detached"}`;
  for (let up = parent; up; up = up.parentElement) if (CONTAINERS.has(up.tagName)) kind += `>${up.tagName}`;
  return kind;
}

/** Replaces `window.getComputedStyle` and returns the original one. */
export function installFastComputedStyle(): typeof window.getComputedStyle {
  const require = createRequire(import.meta.url);
  const original = window.getComputedStyle.bind(window);
  let defaults: Rule[];
  try {
    const jsdom = createRequire(require.resolve("jsdom/package.json"));
    const { parse } = jsdom("cssom") as { parse: (css: string) => { cssRules: ArrayLike<Rule> } };
    defaults = flatten(parse(jsdom("./lib/jsdom/browser/default-stylesheet") as string).cssRules);
  } catch {
    return original; // another jsdom version: keep its own function
  }

  const remembered = new Map<string, Declaration[]>();
  const defaultsOf = (element: Element): Declaration[] => {
    const kind = kindOf(element);
    let found = remembered.get(kind);
    if (!found) {
      found = defaults.flatMap((rule) => (rule.style && matches(element, rule.selectorText) ? declarationsOf(rule.style) : []));
      remembered.set(kind, found);
    }
    return found;
  };

  window.getComputedStyle = (element: Element, pseudo?: string | null) => {
    if (pseudo || !(element instanceof HTMLElement || element instanceof SVGElement)) return original(element, pseudo);
    const own = Array.from(element.ownerDocument.styleSheets).flatMap((sheet) => flatten(sheet.cssRules as unknown as ArrayLike<Rule>));
    if (own.some((rule) => rule.style?.getPropertyValue("visibility"))) return original(element);

    const result = new (window as unknown as { CSSStyleDeclaration: new () => CSSStyleDeclaration }).CSSStyleDeclaration();
    const add = ([name, value, priority]: Declaration) => result.setProperty(name, value, priority);
    defaultsOf(element).forEach(add);
    for (const rule of own) if (rule.style && matches(element, rule.selectorText)) declarationsOf(rule.style).forEach(add);
    let visibility = "";
    for (let up: Element | null = element; up && !visibility; up = up.parentElement) visibility = (up as HTMLElement).style?.getPropertyValue("visibility") ?? "";
    result.setProperty("visibility", visibility || "visible");
    declarationsOf(element.style).forEach(add);
    return result;
  };
  return original;
}
