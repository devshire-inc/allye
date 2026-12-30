// Clipboard policy of the attachments extension (ALY-73.18; AC-09): v2-owned copy of `kbClipboardHtmlHasContent` of
// components/kb/editor/attachments.ts (that module also holds the v1 NodeViews and cannot be imported).

/**
 * True when pasted HTML carries real content (text, a table, a list...) and not just the wrapper of a copied
 * picture: a web image copied from a page comes as a lone `<img>` plus the image file.
 */
export function kbClipboardHtmlHasContent(html: string): boolean {
  if (html.trim() === "") return false;
  const doc = new window.DOMParser().parseFromString(html, "text/html");
  const body = doc.body;
  if (!body) return false;
  if ((body.textContent ?? "").trim() !== "") return true;
  const wrappers = new Set(["IMG", "A", "DIV", "SPAN", "P", "BR", "PICTURE", "SOURCE", "FIGURE", "META", "BODY", "HTML", "HEAD"]);
  return Array.from(body.querySelectorAll("*")).some((el) => !wrappers.has(el.tagName));
}
