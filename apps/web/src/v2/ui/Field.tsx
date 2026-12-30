import { cloneElement, isValidElement, useId, type ReactElement, type ReactNode } from "react";

import { cn } from "./cn";
import { Input } from "./Input";
import { Select } from "./Select";
import { Textarea } from "./Textarea";

const TEXT_CONTROLS: ReadonlyArray<unknown> = [Input, Textarea, Select];

// Field (ALY-76.11): label + control + hint / error. The control gets `id`, `aria-describedby` (hint and
// error ids) and, with an error, `aria-invalid`. Children: one element (props injected, unless it sets them)
// or a render function receiving those props, for controls that are not a direct child.
export interface FieldControlProps {
  id: string;
  "aria-describedby"?: string;
  "aria-invalid"?: true;
}

export interface FieldProps {
  label: string;
  /** Id of the control; generated when omitted. */
  htmlFor?: string;
  /** Error text: shown in red under the control and announced (role="alert"). */
  error?: string;
  hint?: string;
  className?: string;
  children: ReactElement | ((props: FieldControlProps) => ReactNode);
}

export function Field({ label, htmlFor, error, hint, className, children }: FieldProps) {
  const generated = useId();
  const element = typeof children === "function" || !isValidElement<Partial<FieldControlProps>>(children) ? undefined : children;
  // Effective id: explicit htmlFor, else the child's own id, else a generated one.
  const id = htmlFor ?? element?.props.id ?? generated;
  const hintId = hint ? `${id}-hint` : undefined;
  const errorId = error ? `${id}-error` : undefined;
  const describedBy = [errorId, hintId].filter(Boolean).join(" ") || undefined;
  const controlProps: FieldControlProps = {
    id,
    "aria-describedby": describedBy,
    "aria-invalid": error ? true : undefined,
  };
  let control: ReactNode;
  if (typeof children === "function") control = children(controlProps);
  else if (element) {
    const own = element.props as Partial<FieldControlProps> & { invalid?: boolean };
    control = cloneElement(element as ReactElement<Record<string, unknown>>, {
      id,
      "aria-describedby": [own["aria-describedby"], describedBy].filter(Boolean).join(" ") || undefined,
      // The text controls derive aria-invalid and the red border from `invalid`; others take aria-invalid.
      ...(error
        ? TEXT_CONTROLS.includes(element.type)
          ? own.invalid === undefined
            ? { invalid: true }
            : {}
          : { "aria-invalid": true as const }
        : {}),
    });
  } else control = children;
  return (
    <div className={cn("flex flex-col gap-ay-6", className)}>
      <label htmlFor={id} className="font-mono text-ay-sm font-semibold text-ay-t2">
        {label}
      </label>
      {control}
      {error ? (
        <p id={errorId} role="alert" className="text-ay-sm text-ay-red">
          {error}
        </p>
      ) : null}
      {hint ? (
        <p id={hintId} className="text-ay-sm text-ay-m">
          {hint}
        </p>
      ) : null}
    </div>
  );
}
