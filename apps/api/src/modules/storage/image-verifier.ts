import { imageSize } from 'image-size';

/** ALY-40 AC-04/AC-10: pure verification of stored image bytes (jpeg, png, webp, gif only). */
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_IMAGE_SIDE = 16384;
export const MAX_IMAGE_PIXELS = 100_000_000;

export type DetectedImage = { mime: 'image/jpeg' | 'image/png' | 'image/webp' | 'image/gif'; ext: 'jpg' | 'png' | 'webp' | 'gif' };

export type ImageRejection = 'invalid_file_type' | 'invalid_dimensions';

export interface VerifiedImage extends DetectedImage {
  width: number;
  height: number;
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

const startsWith = (buf: Uint8Array, bytes: number[], offset = 0): boolean =>
  buf.length >= offset + bytes.length && bytes.every((b, i) => buf[offset + i] === b);

/** Magic-byte sniffing for exactly the four allowed types; anything else is null. */
export function detectImageType(buf: Uint8Array): DetectedImage | null {
  if (startsWith(buf, [0xff, 0xd8, 0xff])) return { mime: 'image/jpeg', ext: 'jpg' };
  if (startsWith(buf, PNG_SIGNATURE)) return { mime: 'image/png', ext: 'png' };
  if (startsWith(buf, [0x47, 0x49, 0x46, 0x38, 0x37, 0x61]) || startsWith(buf, [0x47, 0x49, 0x46, 0x38, 0x39, 0x61])) {
    return { mime: 'image/gif', ext: 'gif' };
  }
  if (startsWith(buf, [0x52, 0x49, 0x46, 0x46]) && startsWith(buf, [0x57, 0x45, 0x42, 0x50], 8)) {
    return { mime: 'image/webp', ext: 'webp' };
  }
  return null;
}

/** Detected type plus header-derived, bounded dimensions; returns the rejection reason otherwise. */
export function verifyImage(buf: Uint8Array): VerifiedImage | { rejected: ImageRejection } {
  const detected = detectImageType(buf);
  if (!detected) return { rejected: 'invalid_file_type' };
  let width: number | undefined;
  let height: number | undefined;
  try {
    ({ width, height } = imageSize(buf));
  } catch {
    return { rejected: 'invalid_file_type' };
  }
  if (
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    (width as number) < 1 ||
    (height as number) < 1 ||
    (width as number) > MAX_IMAGE_SIDE ||
    (height as number) > MAX_IMAGE_SIDE ||
    (width as number) * (height as number) > MAX_IMAGE_PIXELS
  ) {
    return { rejected: 'invalid_dimensions' };
  }
  return { ...detected, width: width as number, height: height as number };
}
