import { createContext } from "react";

import type { ConfirmFn } from "./useConfirm";

/** Internal: provided by ConfirmProvider, read by useConfirm. Not part of the public surface. */
export const ConfirmContext = createContext<ConfirmFn | null>(null);
