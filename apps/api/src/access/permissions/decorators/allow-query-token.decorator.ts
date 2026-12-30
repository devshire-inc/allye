import { SetMetadata } from "@nestjs/common";

export const ALLOW_QUERY_TOKEN = "allowQueryToken";

/** Lets AuthGuard read the `?token=` query fallback on this handler (EventSource cannot send headers). */
export const AllowQueryToken = () => SetMetadata(ALLOW_QUERY_TOKEN, true);
