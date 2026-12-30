import { Transform } from "class-transformer";

/** Query-string boolean: "true"/"1" → true, "false"/"0" → false; leaves other values for validation. */
export const ToBoolean = () =>
  Transform(({ value }) => {
    if (value === true || value === "true" || value === "1") return true;
    if (value === false || value === "false" || value === "0") return false;
    return value;
  });

/** Comma-separated query value → trimmed non-empty strings. */
export const ToCsvArray = () =>
  Transform(({ value }) => {
    if (value === undefined || value === null || value === "") return undefined;
    const parts = Array.isArray(value) ? value : String(value).split(",");
    return parts.map((v) => String(v).trim()).filter(Boolean);
  });

/** Trim and uppercase a string value. */
export const ToUpperTrim = () =>
  Transform(({ value }) => (typeof value === "string" ? value.trim().toUpperCase() : value));

/** Trim a string value. */
export const Trim = () => Transform(({ value }) => (typeof value === "string" ? value.trim() : value));
