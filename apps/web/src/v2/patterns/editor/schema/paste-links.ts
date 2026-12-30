import { Extension } from "@tiptap/react";
import { Fragment, Slice, type Node as ProseNode } from "@tiptap/pm/model";
import { Plugin, PluginKey } from "@tiptap/pm/state";

import { isAllowedKbLinkTarget } from "@/components/kb/editor/sanitize";

import { isSafeLinkHref } from "../menus/link-command";

// Pasted links pass the shared link validator (ALY-136.6; AC-09, BR-07). The stock link policy of the base preset keeps
// STORED content readable (ALY-143: relative links, `//host`), so the paste entry point is where the stricter shared
// rule applies: a pasted link mark whose href `isSafeLinkHref` refuses (and that is not a same-origin path) is dropped and its text stays. Stored content
// opened through `value` is untouched.

// A same-origin path (`/a/b`, `./x`, `../x`; also `/%5Chost`, the parse-time normalization of `/\host`, which a browser
// never reads as another host) stays, as the stock paste policy of ALY-143 keeps it. `//host`, `/\host`, `%2f%2fhost`
// and everything else the validator refuses do not.
const SAME_ORIGIN_PATH = /^(?:\/(?![/\\])|\.{1,2}\/)/;
// A web address with an encoded character (`/a%20b`) is refused by the command (it never offers one) but is a valid D-08 target.
// Whitespace, controls and invisible characters (browsers drop tab, LF and CR from a URL, so `/<TAB>/host` is `//host`):
// a path that carries any of them is not kept (same set as the command's own check).
// eslint-disable-next-line no-control-regex
const RE_INVISIBLE = /[\s\u0000-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/;
const keepsLink = (href: string) =>
  isSafeLinkHref(href) || isAllowedKbLinkTarget(href) || (SAME_ORIGIN_PATH.test(href) && !RE_INVISIBLE.test(href));

function stripUnsafeLinks(fragment: Fragment): Fragment {
  const nodes: ProseNode[] = [];
  fragment.forEach((node) => {
    const marks = node.marks.filter((mark) => mark.type.name !== "link" || keepsLink(String(mark.attrs.href ?? "")));
    if (node.isText) {
      nodes.push(node.mark(marks));
      return;
    }
    nodes.push(node.type.create(node.attrs, stripUnsafeLinks(node.content), marks));
  });
  return Fragment.fromArray(nodes);
}

/** Drops the link marks of pasted content whose href the shared validator refuses. */
export const PasteLinkValidation = Extension.create({
  name: "editorPasteLinkValidation",
  addProseMirrorPlugins() {
    return [
      new Plugin({
        key: new PluginKey("editorPasteLinkValidation"),
        props: {
          transformPasted: (slice) => new Slice(stripUnsafeLinks(slice.content), slice.openStart, slice.openEnd),
        },
      }),
    ];
  },
});
