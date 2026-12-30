export type TMemoryImportance = "low" | "medium" | "high" | "critical";

export type TMemoryStatus = "active" | "archived";

export type TMemory = {
  id: string;
  title?: string;
  content: string;
  tags: string[];
  importance: TMemoryImportance;
  status: TMemoryStatus;
  accessCount: number;
  lastAccessed?: string;
  createdAt: string;
  updatedAt: string;
  // Reader fields (optional: absent on payloads that do not carry them)
  sector?: string;
  scope?: TMemoryScope;
  pinned?: boolean;
  priorityScore?: number;
  owned?: boolean;
  teamId?: string;
};

export type TMemoryScope = "personal" | "team";

export type TMemoryReaderParams = {
  query?: string;
  sectors?: string[];
  tags?: string[];
  importance?: TMemoryImportance;
  scope?: TMemoryScope;
  sort?: "updatedAt" | "createdAt" | "priority";
  order?: "asc" | "desc";
};

export type TMemoryPageParams = TMemoryReaderParams & {
  limit?: number;
  offset?: number;
  includeTeam?: boolean;
};

export type TMemoryPage = {
  rows: TMemory[];
  /** From X-Total-Count; undefined when the header is absent (count timeout). */
  total?: number;
};

export type TMemoryFilter = {
  content?: string;
  tags?: string[];
  importance?: TMemoryImportance[];
  status?: TMemoryStatus[];
  search?: string;
  similarityThreshold?: number;
  sort?: "updatedAt" | "createdAt" | "priority";
  orphans?: boolean;
  limit?: number;
  includeRelations?: boolean;
};

export type TMemoryAggregateStats = {
  total: number;
  active: number;
  archived: number;
  relationsTotal: number;
  avgRelationsPerMemory: number;
  orphans: number;
  topConnected: {
    id: string;
    title: string | null;
    relationCount: number;
  } | null;
};

export type TMemoryStats = {
  total: number;
  active: number;
  archived: number;
  highImportance: number;
  recentAccess: number;
  averageSimilarity: number;
  consolidationSuggestions: number;
  mostUsedTags: { tag: string; count: number }[];
  accessTrends: { date: string; count: number }[];
};

export type TMemoryData = {
  memories: TMemory[];
  stats: TMemoryStats;
  filters: TMemoryFilter;
  tags: string[];
  recentActivity: TMemoryActivity[];
};

export type TMemoryActivity = {
  id: string;
  type: "created" | "updated" | "accessed" | "archived";
  memoryId: string;
  memoryTitle: string;
  userId: string;
  userName: string;
  timestamp: string;
  changes?: {
    field: string;
    oldValue: string;
    newValue: string;
  }[];
};

// DTOs para API
export type TCreateMemoryDto = {
  title?: string;
  content: string;
  tags?: string[];
  importance?: TMemoryImportance;
  sector?: string;
};

export type TUpdateMemoryDto = {
  title?: string;
  content?: string;
  tags?: string[];
  importance?: TMemoryImportance;
  status?: TMemoryStatus;
  sector?: string;
};
