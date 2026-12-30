import { ValidationArguments, ValidationOptions, registerDecorator } from "class-validator";

/**
 * Length of a string in Unicode code points (ALY-36 AC-23). `@MaxLength`
 * counts UTF-16 units, so an astral character (an emoji) would count as two.
 * The string iterator yields one item per code point and one per lone
 * surrogate, so `[...value].length` is the count the caps are defined in.
 */
export function countCodePoints(value: string): number {
  let count = 0;
  for (const _ of value) {
    count += 1;
  }
  return count;
}

export interface CodePointLengthOptions {
  /** Inclusive minimum, in code points. */
  min?: number;
  /** Inclusive maximum, in code points. */
  max: number;
}

function describe(opts: CodePointLengthOptions): string {
  return opts.min !== undefined
    ? `between ${opts.min} and ${opts.max}`
    : `at most ${opts.max}`;
}

/**
 * The value must be a string whose length in code points is within
 * [min, max]. A non-string fails here too (the message still names the field);
 * pair it with `@IsString()` for the type message. Use `{ each: true }` for
 * arrays of strings.
 */
export function CodePointLength(
  opts: CodePointLengthOptions,
  validationOptions?: ValidationOptions,
) {
  return (target: object, propertyName: string | symbol) => {
    registerDecorator({
      name: "codePointLength",
      target: target.constructor,
      propertyName: String(propertyName),
      options: validationOptions,
      constraints: [opts.min ?? 0, opts.max],
      validator: {
        validate(value: unknown) {
          if (typeof value !== "string") return false;
          const length = countCodePoints(value);
          return length >= (opts.min ?? 0) && length <= opts.max;
        },
        defaultMessage(args: ValidationArguments) {
          return `${args.property} must be ${describe(opts)} characters (Unicode code points)`;
        },
      },
    });
  };
}

/** Convenience for the common case: at most `max` code points. */
export function MaxCodePoints(max: number, validationOptions?: ValidationOptions) {
  return CodePointLength({ max }, validationOptions);
}

/**
 * PostgreSQL text cannot hold U+0000: the INSERT/UPDATE fails with a 500
 * after an embedding may already have been paid for (ALY-36.11 hand-off).
 * Reject it at the DTO, naming the field. Other control characters are valid.
 */
export function NoNulCharacter(validationOptions?: ValidationOptions) {
  return (target: object, propertyName: string | symbol) => {
    registerDecorator({
      name: "noNulCharacter",
      target: target.constructor,
      propertyName: String(propertyName),
      options: validationOptions,
      validator: {
        validate(value: unknown) {
          return typeof value === "string" && !value.includes("\u0000");
        },
        defaultMessage(args: ValidationArguments) {
          return `${args.property} must not contain the NUL character (U+0000)`;
        },
      },
    });
  };
}
