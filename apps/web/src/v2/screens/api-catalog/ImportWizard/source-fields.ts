import type { AuthType } from "./spec-preview";

export type SourceType = "upload" | "url" | "paste";

export interface SourceFields {
  type: SourceType;
  file: File | null;
  fileContent: string | null;
  url: string;
  pasted: string;
  authType: AuthType;
  token: string;
  username: string;
  password: string;
  headerName: string;
  headerValue: string;
}

export const INITIAL_SOURCE: SourceFields = {
  type: "upload",
  file: null,
  fileContent: null,
  url: "",
  pasted: "",
  authType: "none",
  token: "",
  username: "",
  password: "",
  headerName: "X-API-Key",
  headerValue: "",
};
