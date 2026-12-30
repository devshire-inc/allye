// Epic and spec creation for the Composer (ALY-72.11, AC-16, BR-08). `useCreateEpic` and `useCreateSpec`
// toast their failure (notifyProjectsError), and the Composer shows the same failure inline: two surfaces
// for one failure. These two keep the hooks' success behavior (invalidation, primed detail, success toast)
// and leave the error to the Composer. `useCreateProject` and `useCreateTask` already leave it to the
// caller and are used as they are.
import { useMutation, useQueryClient } from "@tanstack/react-query";

import { invalidateAfterSpecChange, invalidateProjectsCascade, primeDetail } from "@/lib/projects/invalidation";
import { queryKeys } from "@/lib/query-keys";
import { epicService } from "@/services/epic.service";
import { specService } from "@/services/spec.service";
import type { CreateEpicDto, CreateSpecDto } from "@/types/projects.types";
import { toast } from "@v2/ui";

export function useCreateEpicQuiet() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (dto: CreateEpicDto) => epicService.create(dto),
    onSuccess: (epic) => {
      invalidateProjectsCascade(queryClient);
      toast.success(`Epic ${epic?.key ?? ""} created`);
    },
  });
}

export function useCreateSpecQuiet() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (dto: CreateSpecDto) => specService.create(dto),
    onSuccess: (spec) => {
      primeDetail(queryClient, queryKeys.specs.detail, spec);
      invalidateAfterSpecChange(queryClient);
      toast.success(`Spec ${spec?.key ?? ""} created`);
    },
  });
}
