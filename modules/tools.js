import { z } from "zod";
import { readFile } from "node:fs/promises";
import { runFfmpeg, runFfprobe, probeMedia, resolveBinary } from "./index.js";
const file = z.string().min(1),
  args = z.array(z.string()).max(10000);
const common = {
  timeoutSeconds: z
    .number()
    .positive()
    .max(86400)
    .optional()
    .describe("Execution timeout, default 3600 seconds."),
};
const output = {
  output: file.describe(
    "Output file path. Existing files are preserved unless overwrite=true.",
  ),
  overwrite: z.boolean().default(false),
};
const start = (value) => [
  "-nostdin",
  "-hide_banner",
  "-loglevel",
  "error",
  ...(value.overwrite ? ["-y"] : ["-n"]),
];
const transcode = async (input, extra, options) =>
  runFfmpeg(
    [...start(input), "-i", input.file, ...extra, input.output],
    options,
  );
export const tools = {
  runtime_info: {
    description:
      "Resolve FFmpeg and FFprobe and report executable paths and versions. Download latest available builds unless --preferred-runtime local or offline was configured at server launch.",
    schema: z.strictObject({}),
    execute: async (_, options) => {
      const result = {};
      for (const tool of ["ffmpeg", "ffprobe"]) {
        const resolved = await resolveBinary(tool, options);
        const value = await (tool === "ffmpeg" ? runFfmpeg : runFfprobe)(
          ["-version"],
          options,
        );
        result[tool] = {
          path: resolved.command,
          source: resolved.source,
          version: value.stdout.split(/\r?\n/)[0],
          ...(resolved.runtime && {
            build: resolved.runtime.build,
            buildId: resolved.runtime.id,
            releaseVersion: resolved.runtime.version ?? null,
            provider: resolved.runtime.provider,
          }),
        };
      }
      return result;
    },
  },
  ffmpeg: {
    description:
      'Run FFmpeg with a verbatim argument array, without a shell. Supports all native options, filters, codecs and help such as ["-h","encoder=libx264"]. May create or overwrite files or use network protocols according to arguments. stdout/stderr are captured, up to 16 MiB each; prefer output files for large or binary output.',
    schema: z.strictObject({ args, ...common }),
    execute: (input, options) =>
      runFfmpeg(["-nostdin", ...input.args], {
        ...options,
        timeoutSeconds: input.timeoutSeconds,
      }),
  },
  ffprobe: {
    description:
      'Run FFprobe with a verbatim native argument array. Use ["-v","error","-show_format","-show_streams","-of","json",file] for JSON metadata. Supports native help and all current options.',
    schema: z.strictObject({ args, ...common }),
    execute: (input, options) =>
      runFfprobe(input.args, {
        ...options,
        timeoutSeconds: input.timeoutSeconds,
      }),
  },
  probe_media: {
    description:
      "Inspect a local media file. Return FFprobe JSON with streams, codecs, duration and format.",
    schema: z.strictObject({ file, ...common }),
    execute: (input, options) =>
      probeMedia(input.file, {
        ...options,
        timeoutSeconds: input.timeoutSeconds,
      }),
  },
  extract_audio: {
    description:
      "Extract the first audio stream to the specified output. codec=copy preserves compressed audio without re-encoding; choose an output extension compatible with the source codec. Set codec=libmp3lame for MP3 encoding.",
    schema: z.strictObject({
      file,
      ...output,
      codec: z.string().min(1).default("copy"),
      ...common,
    }),
    execute: (input, options) =>
      transcode(input, ["-map", "0:a:0", "-vn", "-c:a", input.codec], {
        ...options,
        timeoutSeconds: input.timeoutSeconds,
      }),
  },
  convert_media: {
    description:
      "Convert local audio or video to the specified output, inferring the container from its extension. Optional codec names are native FFmpeg values. Use the ffmpeg tool for additional settings.",
    schema: z.strictObject({
      file,
      ...output,
      videoCodec: z.string().min(1).optional(),
      audioCodec: z.string().min(1).optional(),
      ...common,
    }),
    execute: (input, options) =>
      transcode(
        input,
        [
          ...(input.videoCodec ? ["-c:v", input.videoCodec] : []),
          ...(input.audioCodec ? ["-c:a", input.audioCodec] : []),
        ],
        { ...options, timeoutSeconds: input.timeoutSeconds },
      ),
  },
  trim_media: {
    description:
      "Extract a duration starting at startSeconds. Re-encoding uses container defaults for accurate seeking; streamCopy=true is faster but video boundaries may align to keyframes.",
    schema: z.strictObject({
      file,
      ...output,
      startSeconds: z.number().nonnegative(),
      durationSeconds: z.number().positive(),
      streamCopy: z.boolean().default(false),
      ...common,
    }),
    execute: (input, options) =>
      runFfmpeg(
        [
          ...start(input),
          "-ss",
          String(input.startSeconds),
          "-i",
          input.file,
          "-t",
          String(input.durationSeconds),
          ...(input.streamCopy ? ["-c", "copy"] : []),
          input.output,
        ],
        { ...options, timeoutSeconds: input.timeoutSeconds },
      ),
  },
  extract_frame: {
    description:
      "Save one frame from a local video at timeSeconds. Infer the image format from the output extension. Optional maxHeight limits resolution without upscaling.",
    schema: z.strictObject({
      file,
      ...output,
      timeSeconds: z.number().nonnegative(),
      maxHeight: z.number().int().positive().max(8192).optional(),
      ...common,
    }),
    execute: (input, options) =>
      runFfmpeg(
        [
          ...start(input),
          "-ss",
          String(input.timeSeconds),
          "-i",
          input.file,
          "-frames:v",
          "1",
          ...(input.maxHeight
            ? ["-vf", `scale=-2:min(ih\\,${input.maxHeight})`]
            : []),
          input.output,
        ],
        { ...options, timeoutSeconds: input.timeoutSeconds },
      ),
  },
};
export async function executeTool(name, arguments_) {
  if (!Object.hasOwn(tools, name)) throw new Error("Unknown tool: " + name);
  const tool = tools[name];
  const signal = AbortSignal.any([
    AbortSignal.timeout(86400000),
    shutdown.signal,
  ]);
  try {
    const value = await tool.execute(tool.schema.parse(arguments_ ?? {}), {
      signal,
    });
    return {
      content: [{ type: "text", text: JSON.stringify(value) }],
      structuredContent: value,
    };
  } catch (error) {
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: JSON.stringify({
            message: error.message,
            exitCode: error.exitCode,
            stdout: error.stdout,
            stderr: error.stderr,
          }),
        },
      ],
    };
  }
}
const shutdown = new AbortController();
process.once("SIGTERM", () => shutdown.abort());
export async function getToolManifest() {
  const { name, version } = JSON.parse(
    await readFile(new URL("../package.json", import.meta.url), "utf8"),
  );
  return {
    protocol: 1,
    serverInfo: {
      name,
      version,
      title: "FFmpeg Runtime",
      description:
        "Current FFmpeg and FFprobe with cached binaries, native arguments, and common media operations.",
    },
    tools: Object.entries(tools).map(([name, tool]) => ({
      name,
      description: tool.description,
      inputSchema: z.toJSONSchema(tool.schema, { target: "draft-7" }),
      annotations: {
        readOnlyHint: ["ffprobe", "probe_media"].includes(name),
        destructiveHint: !["ffprobe", "probe_media", "runtime_info"].includes(
          name,
        ),
      },
    })),
  };
}
