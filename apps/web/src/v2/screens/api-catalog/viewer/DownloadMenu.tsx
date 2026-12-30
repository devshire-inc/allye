import { useState } from "react";

import { PixelIcon } from "@v2/assets";
import {
  Button,
  Popover,
  PopoverClose,
  PopoverContent,
  PopoverTrigger,
  Sheet,
  SheetClose,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@v2/ui";

import { ICON_SM } from "../icon-sizes";
import { downloadText, toYaml } from "./spec-utils";

interface DownloadMenuProps {
  spec: unknown;
  filename: string;
  mobile: boolean;
}

const ITEM =
  "flex h-ay-40 w-full items-center rounded-ay-8 px-ay-12 text-left text-ay-base text-ay-t hover:bg-ay-r focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ay-a coarse:h-ay-52";

/** Download of the viewed OpenAPI document as JSON or YAML: a popover on desktop, a sheet on mobile. */
export function DownloadMenu({ spec, filename, mobile }: DownloadMenuProps) {
  const [open, setOpen] = useState(false);
  const disabled = !spec;
  const asJson = () => downloadText(`${filename}.json`, JSON.stringify(spec, null, 2), "application/json");
  const asYaml = () => downloadText(`${filename}.yaml`, toYaml(spec), "application/yaml");
  const items = (Close: typeof PopoverClose | typeof SheetClose) => (
    <>
      <Close asChild>
        <button type="button" className={ITEM} onClick={asJson}>
          Download JSON
        </button>
      </Close>
      <Close asChild>
        <button type="button" className={ITEM} onClick={asYaml}>
          Download YAML
        </button>
      </Close>
    </>
  );
  const trigger = (
    <Button
      variant={mobile ? "primary" : "secondary"}
      size="sm"
      disabled={disabled}
      leadingIcon={<PixelIcon name="download" size={ICON_SM} />}
      onClick={mobile ? () => setOpen(true) : undefined}
    >
      Download
    </Button>
  );
  if (mobile) {
    return (
      <>
        {trigger}
        <Sheet open={open} onOpenChange={setOpen}>
          <SheetContent>
            <SheetHeader>
              <SheetTitle>Download</SheetTitle>
              <SheetDescription>Save the OpenAPI document of this version.</SheetDescription>
            </SheetHeader>
            <div className="flex flex-col gap-ay-4">{items(SheetClose)}</div>
          </SheetContent>
        </Sheet>
      </>
    );
  }
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>{trigger}</PopoverTrigger>
      <PopoverContent align="end">
        <div className="flex flex-col gap-ay-2">{items(PopoverClose)}</div>
      </PopoverContent>
    </Popover>
  );
}
