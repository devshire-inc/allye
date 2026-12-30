import { useState } from "react";

import { PixelIcon } from "@v2/assets";
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  ErrorState,
  runWithSudoRetry,
} from "@v2/ui";

import { useSudo } from "@/contexts/sudo.context";
import { useImportFromFile } from "@/hooks/use-api-catalog";
import type { TImportResult } from "@/types/api-catalog.types";

import { ICON, ICON_XL } from "../icon-sizes";
import { PreviewStep } from "./PreviewStep";
import { INITIAL_SOURCE, type SourceFields } from "./source-fields";
import { SourceStep } from "./SourceStep";
import {
  buildAuthHeaders,
  buildImportForm,
  MESSAGES,
  previewFromContent,
  type SpecPreview,
} from "./spec-preview";

export interface ImportedApi {
  slug: string;
  title: string;
  version: string;
}

export interface ImportWizardProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onImported?: (api: ImportedApi) => void;
}

type Step = "source" | "preview" | "importing" | "success" | "error";

const DESCRIPTION: Record<Step, string> = {
  source: "Upload, paste, or provide a URL to your OpenAPI specification.",
  preview: "Review the specification before importing.",
  importing: "Importing your API specification...",
  success: "Your API has been imported successfully!",
  error: "Something went wrong during import.",
};

/**
 * Import wizard (v1 `ImportWizard`): source (upload, URL or paste) -> preview -> import -> result. The spec is read
 * client-side for the preview; the request is the same FormData upload v1 sends, through `runWithSudoRetry`.
 * The server's message for a rejected import shows in the error step. The state lives in the dialog body, so
 * closing the dialog resets the wizard.
 */
export function ImportWizard({ open, onOpenChange, onImported }: ImportWizardProps) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {open ? <WizardDialog onClose={() => onOpenChange(false)} onImported={onImported} /> : null}
    </Dialog>
  );
}

function WizardDialog({ onClose, onImported }: { onClose: () => void; onImported?: (api: ImportedApi) => void }) {
  const { requestSudo } = useSudo();
  const importFile = useImportFromFile();
  const [step, setStep] = useState<Step>("source");
  const [source, setSource] = useState<SourceFields>(INITIAL_SOURCE);
  const [content, setContent] = useState<string | null>(null);
  const [preview, setPreview] = useState<SpecPreview | null>(null);
  const [errors, setErrors] = useState<string[]>([]);
  const [validating, setValidating] = useState(false);
  const [result, setResult] = useState<TImportResult | null>(null);
  const [importError, setImportError] = useState<unknown>(null);

  const patch = (change: Partial<SourceFields>) => setSource((prev) => ({ ...prev, ...change }));
  const reset = () => {
    setStep("source");
    setSource(INITIAL_SOURCE);
    setContent(null);
    setPreview(null);
    setErrors([]);
    setResult(null);
    setImportError(null);
  };

  const canValidate =
    source.type === "upload" ? source.fileContent !== null : source.type === "url" ? source.url.trim() !== "" : source.pasted.trim() !== "";

  const fetchUrl = async (): Promise<string | null> => {
    if (!source.url.trim()) {
      setErrors([MESSAGES.needUrl]);
      return null;
    }
    try {
      const headers = buildAuthHeaders(source.authType, source);
      const response = await fetch(source.url.trim(), { headers: Object.keys(headers).length > 0 ? headers : undefined });
      if (!response.ok) throw new Error(`Failed to fetch: ${response.status} ${response.statusText}`);
      return await response.text();
    } catch (error) {
      const message = error instanceof Error ? error.message : "Failed to fetch URL";
      const blocked = message.includes("Failed to fetch") || message.includes("NetworkError") || message.includes("CORS");
      // A non-OK status keeps its own text ("Failed to fetch: 404 Not Found"); a network or CORS failure gets the hint.
      setErrors(blocked && !/^Failed to fetch: \d/.test(message) ? [...MESSAGES.cors] : [message]);
      return null;
    }
  };

  const validate = async () => {
    setValidating(true);
    setErrors([]);
    try {
      let text: string | null = source.type === "upload" ? source.fileContent : source.type === "paste" ? source.pasted : null;
      if (source.type === "url") {
        text = await fetchUrl();
        if (text === null) return;
      }
      if (!text || !text.trim()) {
        setErrors([source.type === "upload" ? MESSAGES.needFile : MESSAGES.needPaste]);
        return;
      }
      const outcome = previewFromContent(text);
      if ("errors" in outcome) {
        setErrors(outcome.errors);
        return;
      }
      setContent(text);
      setPreview(outcome.preview);
      setStep("preview");
    } catch (error) {
      setErrors([error instanceof Error ? error.message : "Failed to validate the specification"]);
    } finally {
      setValidating(false);
    }
  };

  const runImport = async () => {
    setStep("importing");
    setImportError(null);
    try {
      const form =
        source.type === "upload" && source.file
          ? buildImportForm({ type: "upload", file: source.file })
          : source.type === "url" && content
            ? buildImportForm({ type: "url", url: source.url, content })
            : source.type === "paste" && source.pasted
              ? buildImportForm({ type: "paste", content: source.pasted })
              : null;
      if (!form) throw new Error("No content to import");
      setResult(await runWithSudoRetry(() => importFile.mutateAsync(form), requestSudo));
      setStep("success");
    } catch (error) {
      setImportError(error);
      setStep("error");
    }
  };

  const finish = () => {
    if (result) onImported?.({ slug: result.slug, title: result.title, version: result.version });
    onClose();
  };

  const step1 = step === "source";
  return (
    <DialogContent size="lg" className="max-h-full overflow-y-auto">
      <DialogHeader>
        <DialogTitle className="flex items-center gap-ay-8 font-mono text-ay-md font-normal tracking-normal text-ay-a">
          <span aria-hidden="true">{"> "}</span>
          <PixelIcon name="api" size={ICON} />
          Import API Specification
        </DialogTitle>
        <DialogDescription className="font-mono text-ay-xs text-ay-m">{DESCRIPTION[step]}</DialogDescription>
      </DialogHeader>

      {step1 ? (
        <>
          <SourceStep source={source} onChange={patch} errors={errors} onFileError={(message) => setErrors([message])} />
          <DialogFooter>
            <Button variant="secondary" onClick={onClose}>
              Cancel
            </Button>
            <Button loading={validating} disabled={!canValidate} onClick={() => void validate()} leadingIcon={<PixelIcon name="arrowright" size={ICON} />}>
              {validating ? "Validating..." : "Validate & Preview"}
            </Button>
          </DialogFooter>
        </>
      ) : null}

      {step === "preview" && preview ? (
        <>
          <PreviewStep preview={preview} />
          <DialogFooter>
            <Button variant="secondary" onClick={() => setStep("source")}>
              Back
            </Button>
            <Button onClick={() => void runImport()}>Import API</Button>
          </DialogFooter>
        </>
      ) : null}

      {step === "importing" ? (
        <div role="status" className="flex flex-col items-center gap-ay-10 py-ay-24 text-center">
          <PixelIcon name="loader" size={ICON_XL} />
          <p className="m-ay-0 text-ay-md font-semibold text-ay-t">Importing your API...</p>
          <p className="m-ay-0 text-ay-sm text-ay-m">Validating, parsing endpoints, and generating embeddings</p>
        </div>
      ) : null}

      {step === "success" && result ? (
        <>
          <div className="flex flex-col items-center gap-ay-6 py-ay-16 text-center">
            <span className="text-ay-green">
              <PixelIcon name="check" size={ICON_XL} />
            </span>
            <h3 className="m-ay-0 text-ay-lg font-bold text-ay-t">API Imported Successfully!</h3>
            <p className="m-ay-0 text-ay-md text-ay-m">
              {result.title} v{result.version}
              {result.endpointsCount > 0 ? ` • ${result.endpointsCount} endpoints` : ""}
            </p>
          </div>
          <DialogFooter>
            <Button variant="secondary" leadingIcon={<PixelIcon name="refresh" size={ICON} />} onClick={reset}>
              Import Another
            </Button>
            <Button onClick={finish}>View Documentation</Button>
          </DialogFooter>
        </>
      ) : null}

      {step === "error" ? (
        <>
          <ErrorState error={importError} variant="inline" context={{ operation: "api-catalog.import" }} />
          <DialogFooter>
            <Button
              variant="secondary"
              onClick={() => {
                setImportError(null);
                setStep("preview");
              }}
            >
              Try Again
            </Button>
            <Button variant="secondary" onClick={onClose}>
              Close
            </Button>
          </DialogFooter>
        </>
      ) : null}
    </DialogContent>
  );
}
