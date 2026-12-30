import { useMemo } from "react";

import { useMemories } from "@/hooks/use-memories";

import { useMemoriesV2 } from "../contracts";
import { MemoriesList } from "../MemoriesList";

// The graph's List view: MemoriesList (the Browse list) over the memories the filters leave.
// GraphNodeV2 is a slim projection (no tags, no updatedAt, importance as a score), so the list reads the library
// through useMemories and keeps the memories whose id is in the filtered graph nodes. Mounted only in List view.

export function GraphListView({ ids, mobile, selectedId }: { ids: ReadonlySet<string>; mobile: boolean; selectedId: string | null }) {
  const { openMemory, openCreate, requestDelete } = useMemoriesV2();
  const { data, isLoading, error, refetch } = useMemories({});
  const memories = useMemo(() => (data ?? []).filter((memory) => ids.has(memory.id)), [data, ids]);
  return (
    <MemoriesList
      memories={memories}
      isLoading={isLoading}
      error={error}
      mobile={mobile}
      selectedId={selectedId}
      onRetry={() => void refetch()}
      onOpen={openMemory}
      onDelete={requestDelete}
      onCreate={openCreate}
    />
  );
}
