// v2 root marker (ALY-70.10, D-06). Importing this module ships root.css (`html.ay-v2`: 16px root,
// the base of the ay rem scales) with the code that sets the class; v1 never sets it and keeps 14px.
import "./root.css";

/** Class on <html> while v2 is active; owned by `acquireV2Root` / `useV2Root` in @v2/switch. */
export const V2_ROOT_CLASS = "ay-v2";
