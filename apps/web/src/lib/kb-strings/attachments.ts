/**
 * KB `attachments` copy (ALY-44.5): upload placeholder, client-side rejections, API rejections by
 * code / rule / limit (the server text is never shown) and the lazily resolved image / file states.
 */
export const attachmentsStrings = {
  upload: {
    // `{name}` is the file name, always inserted as text.
    uploading: 'Uploading {name}',
    progressLabel: 'Upload progress',
    cancel: 'Cancel upload',
    pickImage: 'Choose an image to upload',
    pickFile: 'Choose a file to upload',
  },
  // Checked in the browser before anything is sent.
  rejected: {
    type: 'This file type is not allowed. Use PNG, JPEG, WebP or GIF images, or PDF, plain text or CSV files.',
    imageSize: 'Images can be at most 10 MB.',
    fileSize: 'Files can be at most 25 MB.',
    empty: 'This file is empty.',
  },
  // The API refused the upload: chosen by `details.limit`, then `details.rule`, then status / code.
  errors: {
    tooLarge: 'This file is too large.',
    typeNotAllowed: 'This file type is not allowed.',
    storageFull: 'Your organization has no attachment storage left.',
    personalFull: 'Your personal attachment storage is full.',
    perPage: 'This page already has the maximum number of attachments.',
    tooManyUploads: 'Too many uploads at once. Wait a moment and try again.',
    markup: 'This file contains markup that is not allowed.',
    textEncoding: 'Text files must use UTF-8 encoding.',
    imageUnreadable: 'This image could not be read.',
    dimensions: 'This image is too large in pixels.',
    expired: 'The upload took too long. Try again.',
    network: 'The upload failed. Check your connection and try again.',
    forbidden: 'You do not have permission to attach files to this page.',
    notFound: 'This page is no longer available.',
    generic: 'The file could not be uploaded. Try again.',
  },
  image: {
    loading: 'Loading image',
    failed: 'Could not load the image.',
    retry: 'Retry',
  },
  file: {
    open: 'Open attachment',
    openFailed: 'Could not open the attachment.',
  },
  // Fallbacks of the alt text / link label when a file name has nothing printable left.
  defaultImageAlt: 'image',
  defaultFileLabel: 'attachment',
} as const
