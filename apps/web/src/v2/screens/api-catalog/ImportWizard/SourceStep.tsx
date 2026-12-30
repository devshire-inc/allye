import { useRef, useState, type DragEvent, type KeyboardEvent } from "react";

import { PixelIcon } from "@v2/assets";
import { Button, Field, IconButton, Input, Select, Tabs, TabsContent, TabsList, TabsTrigger, Textarea } from "@v2/ui";

import { ICON, ICON_LG, ICON_SM, ICON_XL } from "../icon-sizes";
import type { SourceFields, SourceType } from "./source-fields";
import { formatFileSize, type AuthType } from "./spec-preview";

const AUTH_OPTIONS = [
  { value: "none", label: "None" },
  { value: "bearer", label: "Bearer Token" },
  { value: "basic", label: "Basic Auth" },
  { value: "apiKey", label: "API Key" },
  { value: "custom", label: "Custom Header" },
];

interface SourceStepProps {
  source: SourceFields;
  onChange: (patch: Partial<SourceFields>) => void;
  /** Validation messages, shown above the actions. */
  errors: string[];
  onFileError: (message: string) => void;
}

/** Step 1 (v1 source step): Upload (drop zone), URL (with authentication) and Paste tabs. */
export function SourceStep({ source, onChange, errors, onFileError }: SourceStepProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const [authOpen, setAuthOpen] = useState(source.authType !== "none");

  const pick = (file: File) => {
    onChange({ file, fileContent: null });
    const reader = new FileReader();
    reader.onload = () => onChange({ fileContent: typeof reader.result === "string" ? reader.result : "" });
    reader.onerror = () => onFileError("Failed to read file");
    reader.readAsText(file);
  };
  const remove = () => {
    onChange({ file: null, fileContent: null });
    if (inputRef.current) inputRef.current.value = "";
  };
  const drop = (event: DragEvent) => {
    event.preventDefault();
    setDragging(false);
    const file = event.dataTransfer.files[0];
    if (file) pick(file);
  };
  const browse = () => inputRef.current?.click();
  const onZoneKey = (event: KeyboardEvent) => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      browse();
    }
  };

  const headerFields = (valueLabel: string) => (
    <div className="grid grid-cols-2 gap-ay-8">
      <Field label="Header name">
        <Input value={source.headerName} onChange={(e) => onChange({ headerName: e.target.value })} />
      </Field>
      <Field label={valueLabel}>
        <Input type="password" autoComplete="off" value={source.headerValue} onChange={(e) => onChange({ headerValue: e.target.value })} />
      </Field>
    </div>
  );

  return (
    <div className="flex flex-col gap-ay-14">
      <Tabs value={source.type} onValueChange={(value) => onChange({ type: value as SourceType })} className="flex flex-col gap-ay-14">
        <TabsList variant="pill" className="w-full">
          <TabsTrigger value="upload" className="flex-1">
            <PixelIcon name="upload" size={ICON_SM} />
            Upload
          </TabsTrigger>
          <TabsTrigger value="url" className="flex-1">
            <PixelIcon name="link" size={ICON_SM} />
            URL
          </TabsTrigger>
          <TabsTrigger value="paste" className="flex-1">
            <PixelIcon name="text" size={ICON_SM} />
            Paste
          </TabsTrigger>
        </TabsList>

        <TabsContent value="upload" className="flex flex-col gap-ay-12">
          <input
            ref={inputRef}
            type="file"
            accept=".json,.yaml,.yml"
            aria-label="OpenAPI file"
            className="hidden"
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (file) pick(file);
            }}
          />
          {source.file ? (
            <div className="flex items-center gap-ay-12 rounded-ay-12 border border-ay-b2 bg-ay-bg p-ay-14">
              <span className="text-ay-a">
                <PixelIcon name="api" size={ICON_LG} />
              </span>
              <div className="flex min-w-0 flex-1 flex-col">
                <span className="truncate text-ay-md font-semibold text-ay-t">{source.file.name}</span>
                <span className="text-ay-sm text-ay-m">{formatFileSize(source.file.size)}</span>
              </div>
              <IconButton label="Remove file" icon={<PixelIcon name="close" size={ICON} />} onClick={remove} />
            </div>
          ) : (
            <div
              role="button"
              tabIndex={0}
              aria-label="Drop your OpenAPI file here"
              onKeyDown={onZoneKey}
              onClick={browse}
              onDragOver={(e) => {
                e.preventDefault();
                setDragging(true);
              }}
              onDragLeave={(e) => {
                e.preventDefault();
                setDragging(false);
              }}
              onDrop={drop}
              className={`flex cursor-pointer flex-col items-center gap-ay-6 rounded-ay-12 border-2 border-dashed p-ay-24 text-center transition-colors ${
                dragging ? "border-ay-a bg-ay-as" : "border-ay-b2 hover:border-ay-a"
              }`}
            >
              <span className="text-ay-m">
                <PixelIcon name="upload" size={ICON_XL} />
              </span>
              <p className="m-ay-0 text-ay-md font-semibold text-ay-t">Drop your OpenAPI file here</p>
              <p className="m-ay-0 text-ay-sm text-ay-m">Supports JSON and YAML (max 10MB)</p>
              <Button
                variant="secondary"
                size="sm"
                onClick={(e) => {
                  e.stopPropagation();
                  browse();
                }}
              >
                Browse Files
              </Button>
            </div>
          )}
        </TabsContent>

        <TabsContent value="url" className="flex flex-col gap-ay-12">
          <Field label="Specification URL">
            <Input placeholder="https://api.example.com/openapi.json" value={source.url} onChange={(e) => onChange({ url: e.target.value })} />
          </Field>
          <div className="flex flex-col gap-ay-10">
            <Button
              variant="ghost"
              size="sm"
              className="self-start"
              aria-expanded={authOpen}
              leadingIcon={<PixelIcon name={authOpen ? "chevronup" : "chevrondown"} size={ICON_SM} />}
              onClick={() => setAuthOpen((open) => !open)}
            >
              Authentication
            </Button>
            {authOpen ? (
              <div className="flex flex-col gap-ay-10">
                <Select
                  aria-label="Authentication type"
                  wrapperClassName="rounded-ay-pill"
                  className="rounded-ay-pill"
                  value={source.authType}
                  onValueChange={(value) => onChange({ authType: value as AuthType })}
                  options={AUTH_OPTIONS}
                />
                {source.authType === "bearer" ? (
                  <Field label="Token">
                    <Input type="password" autoComplete="off" placeholder="Enter token..." value={source.token} onChange={(e) => onChange({ token: e.target.value })} />
                  </Field>
                ) : null}
                {source.authType === "basic" ? (
                  <div className="grid grid-cols-2 gap-ay-8">
                    <Field label="Username">
                      <Input autoComplete="off" value={source.username} onChange={(e) => onChange({ username: e.target.value })} />
                    </Field>
                    <Field label="Password">
                      <Input type="password" autoComplete="off" value={source.password} onChange={(e) => onChange({ password: e.target.value })} />
                    </Field>
                  </div>
                ) : null}
                {source.authType === "apiKey" ? headerFields("API Key") : null}
                {source.authType === "custom" ? headerFields("Header value") : null}
                <p className="m-ay-0 text-ay-xs text-ay-m">Credentials are only used for fetching and are not stored.</p>
              </div>
            ) : null}
          </div>
        </TabsContent>

        <TabsContent value="paste" className="flex flex-col gap-ay-12">
          <Field label="OpenAPI Specification">
            <Textarea
              rows={10}
              className="font-mono text-ay-sm"
              placeholder='{"openapi": "3.0.0", ...}'
              value={source.pasted}
              onChange={(e) => onChange({ pasted: e.target.value })}
            />
          </Field>
        </TabsContent>
      </Tabs>

      {errors.length > 0 ? (
        <div role="alert" className="flex flex-col gap-ay-4 rounded-ay-12 border border-ay-red bg-ay-bg p-ay-12 text-ay-md text-ay-red">
          {errors.map((error) => (
            <p key={error} className="m-ay-0">
              {error}
            </p>
          ))}
        </div>
      ) : null}
    </div>
  );
}
