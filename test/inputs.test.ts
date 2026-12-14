import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { resolveTaskInput, toSdkInput } from "../src/inputs.js";
import { generateText } from "../src/api.js";

test("caller can combine inline text, multiple prompt files, stdin, and images in order", () => {
  const root = mkdtempSync(join(tmpdir(), "codex-task-input-test-"));
  const requirements = join(root, "requirements.md");
  const constraints = join(root, "constraints.md");
  const image = join(root, "meal.png");
  try {
    writeFileSync(requirements, "Use at least 30 g protein.\n");
    writeFileSync(constraints, "Keep the meal below 650 kcal.\n");
    writeFileSync(image, "png");

    const result = resolveTaskInput({
      prompt: "Create a fitness meal plan.",
      promptFiles: [requirements, constraints],
      stdin: "Prefer ingredients available in summer.",
      imagePaths: [image],
    });

    assert.equal(
      result.text,
      [
        "Create a fitness meal plan.",
        `--- BEGIN PROMPT FILE: ${resolve(requirements)} ---\nUse at least 30 g protein.\n--- END PROMPT FILE ---`,
        `--- BEGIN PROMPT FILE: ${resolve(constraints)} ---\nKeep the meal below 650 kcal.\n--- END PROMPT FILE ---`,
        "--- BEGIN STDIN ---\nPrefer ingredients available in summer.\n--- END STDIN ---",
      ].join("\n\n"),
    );
    assert.deepEqual(result.imagePaths, [resolve(image)]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("every task kind rejects missing or unsupported image inputs before execution", () => {
  const root = mkdtempSync(join(tmpdir(), "codex-task-input-test-"));
  try {
    assert.throws(
      () => resolveTaskInput({ prompt: "Analyze the meal.", imagePaths: [join(root, "missing.png")] }),
      /does not exist/,
    );
    const unsupported = join(root, "meal.txt");
    writeFileSync(unsupported, "not an image");
    assert.throws(
      () => resolveTaskInput({ prompt: "Analyze the meal.", imagePaths: [unsupported] }),
      /unsupported image type/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("resolved multimodal input maps to Codex SDK text and local_image entries", () => {
  assert.deepEqual(toSdkInput({ text: "Analyze the meal.", imagePaths: ["/tmp/meal.png"] }), [
    { type: "text", text: "Analyze the meal." },
    { type: "local_image", path: "/tmp/meal.png" },
  ]);
});

test("audio inputs resolve WAV and MP3 paths in caller order and mix with images", (t) => {
  const root = mkdtempSync(join(tmpdir(), "codex-task-audio-input-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const audioPaths = [join(root, "z.WAV"), join(root, "a.mp3")];
  const imagePaths = [join(root, "screen.png")];
  for (const path of [...audioPaths, ...imagePaths]) writeFileSync(path, "fixture");
  assert.deepEqual(resolveTaskInput({ prompt: "Transcribe", audioPaths, imagePaths }), {
    text: "Transcribe", audioPaths, imagePaths,
  });
});

test("audio validation reports missing, unsupported, empty, and non-file inputs as usage errors", (t) => {
  const root = mkdtempSync(join(tmpdir(), "codex-task-audio-invalid-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, "clip.m4a"), "fixture");
  writeFileSync(join(root, "empty.wav"), "");
  mkdirSync(join(root, "directory.mp3"));
  for (const [file, message] of [
    ["missing.wav", /input audio does not exist/],
    ["clip.m4a", /use \.wav or \.mp3.*ffmpeg/],
    ["empty.wav", /must not be empty/],
    ["directory.mp3", /must be a regular file/],
  ] as const) {
    assert.throws(() => resolveTaskInput({ prompt: "Listen", audioPaths: [join(root, file)] }), {
      code: "USAGE_ERROR", message,
    });
  }
});

test("audio validates 20 MiB per file and 50 MiB across audio and images", (t) => {
  const root = mkdtempSync(join(tmpdir(), "codex-task-audio-limits-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const mib = 1024 * 1024;
  const wav = join(root, "a.wav");
  const mp3 = join(root, "b.mp3");
  const png = join(root, "c.png");
  for (const [path, size] of [[wav, 20], [mp3, 20], [png, 10]] as const) {
    writeFileSync(path, "");
    truncateSync(path, size * mib);
  }
  const input = { prompt: "Listen", audioPaths: [wav, mp3], imagePaths: [png] };
  assert.deepEqual(resolveTaskInput(input).audioPaths, [wav, mp3]);
  truncateSync(png, 10 * mib + 1);
  assert.throws(() => resolveTaskInput(input), { code: "USAGE_ERROR", message: /50 MiB total limit/ });
  assert.throws(() => resolveTaskInput({ ...input, imagePaths: [], audioPaths: [wav, mp3, wav] }), /50 MiB total limit/);
  truncateSync(wav, 20 * mib + 1);
  assert.throws(() => resolveTaskInput(input), { code: "USAGE_ERROR", message: /audio exceeds 20 MiB/ });
});

test("generateText rejects audio on SDK before validating files or starting the backend", async () => {
  const result = await generateText({ prompt: "Listen", backend: "sdk", audioPaths: ["missing-fixture.wav"] });
  assert.equal(result.status, "failed");
  assert.equal(result.backend, "sdk");
  assert.equal(result.error.code, "USAGE_ERROR");
  assert.match(result.error.message, /require a Direct text request/);
});
