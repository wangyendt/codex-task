import { extname } from "node:path";
import { usageError } from "./errors.js";

export const MAX_MEDIA_FILE_BYTES = 20 * 1024 * 1024;
export const MAX_TOTAL_MEDIA_BYTES = 50 * 1024 * 1024;
export const AUDIO_REQUIRES_DIRECT_TEXT = "Audio attachments require a Direct text request (codex-task text --audio).";

const AUDIO_FORMATS = [
  { extension: ".wav", mimeType: "audio/wav" },
  { extension: ".mp3", mimeType: "audio/mpeg" },
] as const;

export function audioMimeType(path: string): string {
  const extension = extname(path).toLowerCase();
  const format = AUDIO_FORMATS.find((candidate) => candidate.extension === extension);
  if (!format) {
    throw usageError(`unsupported audio type for ${path}; use .wav or .mp3 (e.g. ffmpeg -i input.m4a -c:a pcm_s16le output.wav)`);
  }
  return format.mimeType;
}

export function audioExtension(mimeType: string): string | undefined {
  return AUDIO_FORMATS.find((format) => format.mimeType === mimeType)?.extension;
}
