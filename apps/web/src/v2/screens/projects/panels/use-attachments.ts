import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { queryKeys } from "@/lib/query-keys";
import { notifyError, toast } from "@v2/ui";

// Attachments list and delete for the panels. Same query keys, cache and semantics as v1's
// hooks/use-attachments, with one difference: the storage service is loaded on first use. It pulls the
// heavy storage module, which a screen that only lists comments must not need at import time (every spec,
// task and epic screen test would otherwise have to mock it). Failures of the list stay empty (ALY-84).

const storage = async () => (await import("@/services/storage.service")).storageService;

/** Uploads a pasted or dropped image of a comment under the thread's spec, epic or task and returns its URL. */
export async function uploadCommentImage(file: File, entityType: string, entityId: string): Promise<string> {
  const { url } = await (await storage()).uploadImage(file, entityType, entityId);
  return url;
}

export function useAttachmentList(entityType: string, entityId: string) {
  return useQuery({
    queryKey: queryKeys.attachments.list(entityType, entityId),
    queryFn: async () => (await storage()).listAttachments(entityType, entityId),
    enabled: !!entityType && !!entityId,
  });
}

export function useRemoveAttachment() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ id }: { id: string; entityType: string; entityId: string }) => (await storage()).deleteAttachment(id),
    onSuccess: (_data, variables) => {
      queryClient.invalidateQueries({ queryKey: queryKeys.attachments.list(variables.entityType, variables.entityId) });
      toast.success("Attachment deleted");
    },
    onError: (error) => {
      notifyError(error, { operation: "attachment.delete" });
    },
  });
}
