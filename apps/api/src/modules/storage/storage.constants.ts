/** Shared by the storage service and the cleanup job. */
export const BUCKET_NAME = 'uploads';

export const SAFE_PATH_SEGMENT = /^[A-Za-z0-9._-]+$/;

/** A single, non-empty path segment: no `.`/`..`, only `[A-Za-z0-9._-]`. */
export function isSafePathSegment(segment: string): boolean {
  return segment !== '.' && segment !== '..' && SAFE_PATH_SEGMENT.test(segment);
}
