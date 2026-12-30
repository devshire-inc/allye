/**
 * Worker thread entry of the isolated content guard (see
 * content-guard.isolated.ts). Runs the synchronous guard on one message at a
 * time; the main thread owns the hard wall-clock timeout and terminates this
 * thread when it is exceeded. Messages carry only the text and a deadline.
 */
import { parentPort } from "worker_threads";
import { validateContent } from "./content-guard.js";
import { extractAttachmentIds } from "./attachment-refs.js";
import { extractLinks } from "./link-extract.js";
import { MarkdownComplexityError, parseMarkdown } from "./markdown.js";

interface JobMessage {
  id: number;
  op?: "validate" | "blocks" | "links" | "attachments";
  text: unknown;
  maxCpuMs: number;
}

if (parentPort) {
  const port = parentPort;
  port.on("message", (message: JobMessage) => {
    if (message.op === "blocks") {
      // offsets only: the text never leaves this thread
      try {
        const blocks = parseMarkdown(message.text as string, { maxCpuMs: message.maxCpuMs, clock: "wall" });
        port.postMessage({ id: message.id, blocks: blocks.map((b) => ({ type: b.type, start: b.start, end: b.end })) });
      } catch (error) {
        const rule = error instanceof MarkdownComplexityError ? error.rule : "limit.content_complexity";
        port.postMessage({ id: message.id, result: { rule } });
      }
      return;
    }
    if (message.op === "links") {
      // link targets only (short ids and spec keys): the text never leaves this thread
      try {
        const links = extractLinks(message.text as string, { maxCpuMs: message.maxCpuMs, clock: "wall" });
        port.postMessage({ id: message.id, links });
      } catch (error) {
        const rule = error instanceof MarkdownComplexityError ? error.rule : "limit.content_complexity";
        port.postMessage({ id: message.id, result: { rule } });
      }
      return;
    }
    if (message.op === "attachments") {
      // attachment ids only: the text never leaves this thread
      try {
        const attachmentIds = extractAttachmentIds(message.text as string, { maxCpuMs: message.maxCpuMs, clock: "wall" });
        port.postMessage({ id: message.id, attachmentIds });
      } catch (error) {
        const rule = error instanceof MarkdownComplexityError ? error.rule : "limit.content_complexity";
        port.postMessage({ id: message.id, result: { rule } });
      }
      return;
    }
    const result = validateContent(message.text as string, { maxCpuMs: message.maxCpuMs, clock: "wall" });
    port.postMessage({ id: message.id, result });
  });
}
