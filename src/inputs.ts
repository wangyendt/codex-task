import { readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import type { Input } from "@openai/codex-sdk";
import { usageError } from "./errors.js";
import { inspectInputImages } from "./images.js";
import { audioMimeType, MAX_MEDIA_FILE_BYTES, MAX_TOTAL_MEDIA_BYTES } from "./media.js";

export interface TaskInputSources {
  prompt?: string | undefined;
  promptFiles?: string[] | undefined;
  stdin?: string | undefined;
  imagePaths?: string[] | undefined;
  audioPaths?: string[] | undefined;
}

export interface ResolvedTaskInput {
  text: string;
  imagePaths: string[];
  audioPaths: string[];
}

function audioSize(path: string): number {
  const stat = statSync(path, { throwIfNoEntry: false });
  if (!stat) throw usageError(`input audio does not exist: ${path}`);
  if (!stat.isFile()) throw usageError(`input audio must be a regular file: ${path}`);
  audioMimeType(path);
  if (stat.size === 0) throw usageError(`input audio must not be empty: ${path}`);
  if (stat.size > MAX_MEDIA_FILE_BYTES) throw usageError(`input audio exceeds 20 MiB: ${path}`);
  return stat.size;
}

function promptFilePart(path: string): string {
  const absolute = resolve(path);
  let content: string;
  try {
    content = readFileSync(absolute, "utf8");
  } catch (error) {
    throw usageError(`could not read prompt file ${path}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!content.trim()) throw usageError(`prompt file must not be empty: ${path}`);
  return `--- BEGIN PROMPT FILE: ${absolute} ---\n${content.trimEnd()}\n--- END PROMPT FILE ---`;
}

export function resolveTaskInput(sources: TaskInputSources): ResolvedTaskInput {
  const parts: string[] = [];
  if (sources.prompt?.trim()) parts.push(sources.prompt.trim());
  for (const path of sources.promptFiles ?? []) parts.push(promptFilePart(path));
  if (sources.stdin?.trim()) {
    parts.push(`--- BEGIN STDIN ---\n${sources.stdin.trim()}\n--- END STDIN ---`);
  }
  if (parts.length === 0) throw usageError("provide a prompt argument, --prompt-file, or non-empty stdin");
  const images = inspectInputImages(sources.imagePaths);
  const audioPaths = (sources.audioPaths ?? []).map((path) => resolve(path));
  let totalMediaBytes = images.totalBytes;
  for (const path of audioPaths) {
    totalMediaBytes += audioSize(path);
    if (totalMediaBytes > MAX_TOTAL_MEDIA_BYTES) throw usageError("input media exceed the 50 MiB total limit (images and audio combined)");
  }
  return {
    text: parts.join("\n\n"),
    imagePaths: images.paths,
    audioPaths,
  };
}

export function toSdkInput(input: Pick<ResolvedTaskInput, "text" | "imagePaths">): Input {
  return [
    { type: "text", text: input.text },
    ...input.imagePaths.map((path) => ({ type: "local_image" as const, path })),
  ];
}
