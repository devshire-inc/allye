import { PixelIcon } from "@v2/assets";
import { AuthImage } from "@v2/patterns";
import { IconButton, Skeleton, toast, useConfirm } from "@v2/ui";

import { openKbAttachment } from "@/lib/kb-attachments";
import { getManagedImageResolver, parseManagedImageRef } from "@/lib/storage-images";

import { ICON_XS } from "../group/icon-sizes";
import { useAttachmentList, useRemoveAttachment } from "./use-attachments";

// Attachments panel (SC-31; reused by the task and epic screens): thumbnails with the file name, open in a
// new tab, delete after a confirm. Nothing renders when there are none (as v1). A failed list is [] (ALY-84).
// Deleting toasts its own success and failure once, from useRemoveAttachment. Managed images (`/api/storage/<id>`,
// ALY-220) render through AuthImage (bearer-signed URL as src) and open by resolving a fresh URL; a legacy public
// URL still renders and links as before until the cutover rewrites it.

export interface AttachmentsPanelProps {
  entityType: string;
  entityId: string;
  /** Called after an attachment is deleted, with its id and storagePath, so the parent can drop `/api/storage/<id>` (and a legacy URL ending in the storagePath) from content (`removeManagedImageRefs`). */
  onImageRemoved?: (id: string, storagePath?: string) => void;
}

export function AttachmentsPanel({ entityType, entityId, onImageRemoved }: AttachmentsPanelProps) {
  const { data: attachments, isLoading } = useAttachmentList(entityType, entityId);
  const deleteAttachment = useRemoveAttachment();
  const confirm = useConfirm();
  const resolver = getManagedImageResolver();

  if (isLoading) {
    return (
      <div role="status" aria-label="Loading attachments">
        <Skeleton />
      </div>
    );
  }
  if (!attachments?.length) return null;

  const open = (id: string) =>
    openKbAttachment(resolver, id, { onFileError: () => void toast.error("Could not open the image") });

  const remove = async (id: string, filename: string, storagePath?: string) => {
    const ok = await confirm({
      title: "Delete attachment?",
      description: `This permanently deletes ${filename}. If the image is used in the description or a comment, it will no longer display.`,
      confirmLabel: "Delete",
      tone: "danger",
    });
    if (!ok) return;
    deleteAttachment.mutate({ id, entityType, entityId });
    onImageRemoved?.(id, storagePath);
  };

  return (
    <section aria-label="Attachments" className="flex flex-col gap-ay-8">
      <p className="m-ay-0 flex items-center gap-ay-6 font-mono text-ay-xs uppercase text-ay-m">
        <PixelIcon name="attach" size={ICON_XS} />
        {`Attachments (${attachments.length})`}
      </p>
      <ul className="m-ay-0 grid list-none grid-cols-2 gap-ay-8 p-ay-0">
        {attachments.map((attachment) => (
          <li key={attachment.id} className="flex flex-col overflow-hidden rounded-ay-8 border border-ay-b bg-ay-p">
            {parseManagedImageRef(attachment.url) === attachment.id ? (
              // Not a button: the failed state of AuthImage has its own Retry. The keyboard path to open is the file name button below.
              <div
                className="cursor-pointer"
                onClick={(event) => {
                  if ((event.target as HTMLElement).closest("button")) return;
                  void open(attachment.id);
                }}
              >
                <AuthImage
                  attachmentId={attachment.id}
                  resolver={resolver}
                  alt={attachment.filename}
                  width={attachment.width}
                  height={attachment.height}
                  className="block h-ay-52 w-full object-cover"
                />
              </div>
            ) : (
              <a href={attachment.url} target="_blank" rel="noopener noreferrer" aria-label={`Open ${attachment.filename}`}>
                <img src={attachment.url} alt={attachment.filename} loading="lazy" className="block h-ay-52 w-full object-cover" />
              </a>
            )}
            <div className="flex items-center gap-ay-4 px-ay-6 py-ay-4">
              {parseManagedImageRef(attachment.url) === attachment.id ? (
              <button
                type="button"
                aria-label={`Open ${attachment.filename}`}
                className="min-w-ay-0 flex-1 cursor-pointer truncate p-ay-0 text-left text-ay-xs text-ay-m"
                onClick={() => void open(attachment.id)}
              >
                {attachment.filename}
              </button>
            ) : (
              <span className="min-w-ay-0 flex-1 truncate text-ay-xs text-ay-m">{attachment.filename}</span>
            )}
              <IconButton
                size="sm"
                label={`Delete ${attachment.filename}`}
                icon={<PixelIcon name="trash" size={ICON_XS} />}
                onClick={() => void remove(attachment.id, attachment.filename, attachment.storagePath)}
              />
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}
