import { registerDecorator, ValidationOptions } from 'class-validator';
import { isCalendarDate } from '../todo-dates.js';

/** A real calendar date `YYYY-MM-DD` (no time, no timezone); 2026-02-30 is rejected. */
export function IsCalendarDate(validationOptions?: ValidationOptions) {
  return (object: object, propertyName: string) => {
    registerDecorator({
      name: 'isCalendarDate',
      target: object.constructor,
      propertyName,
      options: {
        message: `${propertyName} must be a calendar date in YYYY-MM-DD format`,
        ...validationOptions,
      },
      validator: {
        validate: (value: unknown) => isCalendarDate(value),
      },
    });
  };
}
