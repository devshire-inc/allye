import { PixelIcon } from "@v2/assets";
import { cva, type VariantProps } from "class-variance-authority";
import { forwardRef, type SelectHTMLAttributes } from "react";

import { cn } from "./cn";
import { FOCUS_WITHIN_RING } from "./focus";

const ICON_SIZE = 12 as const;

// Select (ALY-76.11): a styled native <select>, so keyboard, typeahead and the mobile picker come for free
// (the same choice as the home TodoDetailSheet). Heights follow Input: sm 32, md 40; coarse pointers 52.
const wrapper = cva(["relative flex w-full items-center border bg-ay-bg text-ay-t", FOCUS_WITHIN_RING], {
  variants: {
    size: {
      sm: "h-ay-32 coarse:h-ay-52 text-ay-sm rounded-ay-8",
      md: "h-ay-40 coarse:h-ay-52 text-ay-base rounded-ay-12",
    },
    invalid: { true: "border-ay-red", false: "border-ay-bc" },
    disabled: { true: "opacity-50", false: "" },
  },
  defaultVariants: { size: "md", invalid: false, disabled: false },
});

export interface SelectOption {
  value: string;
  label: string;
  disabled?: boolean;
}

export interface SelectProps
  extends Omit<
      SelectHTMLAttributes<HTMLSelectElement>,
      "size" | "value" | "onChange" | "children" | "dangerouslySetInnerHTML"
    >,
    Pick<VariantProps<typeof wrapper>, "size"> {
  value: string;
  onValueChange: (value: string) => void;
  options: readonly SelectOption[];
  /** Shown (disabled) while `value` is "" */
  placeholder?: string;
  /** Error state: sets aria-invalid and the red border. */
  invalid?: boolean;
  /** Classes for the outer wrapper; the ref and every other prop go to the <select>. */
  wrapperClassName?: string;
}

/** Provide an accessible name (`aria-label`, `aria-labelledby` or `<label htmlFor>` + `id`). */
export const Select = forwardRef<HTMLSelectElement, SelectProps>(function Select(
  { value, onValueChange, options, placeholder, size, invalid = false, disabled, wrapperClassName, className, ...props },
  ref,
) {
  return (
    <div className={cn(wrapper({ size, invalid, disabled: !!disabled }), wrapperClassName)}>
      <select
        ref={ref}
        {...props}
        value={value}
        disabled={disabled}
        aria-invalid={invalid || props["aria-invalid"] || undefined}
        onChange={(event) => onValueChange(event.target.value)}
        className={cn(
          "h-full w-full min-w-ay-0 cursor-pointer appearance-none truncate bg-transparent pl-ay-14 pr-ay-32 text-inherit outline-none disabled:cursor-not-allowed",
          className,
        )}
      >
        {placeholder !== undefined ? (
          <option value="" disabled>
            {placeholder}
          </option>
        ) : null}
        {options.map((option) => (
          <option key={option.value} value={option.value} disabled={option.disabled}>
            {option.label}
          </option>
        ))}
      </select>
      <span aria-hidden="true" className="pointer-events-none absolute right-ay-10 flex text-ay-t2">
        <PixelIcon name="chevrondown" size={ICON_SIZE} />
      </span>
    </div>
  );
});
