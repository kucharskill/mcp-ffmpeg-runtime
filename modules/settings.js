import { z } from "zod";
import envPaths from "env-paths";
import semver from "semver";
export const preferenceSchema = z
  .string()
  .trim()
  .min(1)
  .refine(
    (value) =>
      ["latest", "cached", "local"].includes(value) ||
      /^[a-f0-9]{24}$/.test(value) ||
      semver.validRange(value) !== null,
    "Use latest, cached, local, a build ID, or an npm semver range.",
  );
export const settingsSchema = z.object({
  cacheDir: z.string().min(1),
  channel: z.enum(["release", "snapshot"]),
  offline: z.boolean(),
  preferredRuntime: preferenceSchema,
});
export function settings(options = {}) {
  if (Object.hasOwn(options, "preferLocal"))
    throw new Error(
      'preferLocal was removed. Use preferredRuntime: "local" or omit it for latest.',
    );
  const offline = process.env.FFMPEG_OFFLINE;
  if (offline !== undefined && !["true", "false"].includes(offline))
    throw new Error("FFMPEG_OFFLINE must be true or false.");
  return settingsSchema.parse({
    cacheDir: process.env.FFMPEG_CACHE_DIR || envPaths("ffmpeg-runtime").cache,
    channel: process.env.FFMPEG_CHANNEL || "release",
    offline: offline === "true",
    preferredRuntime: process.env.FFMPEG_PREFERRED_RUNTIME || "latest",
    ...options,
  });
}
export function variant(
  platform = process.platform,
  arch = process.arch,
  musl = platform === "linux" &&
    !process.report.getReport().header.glibcVersionRuntime,
) {
  if (
    !["win32", "linux", "darwin"].includes(platform) ||
    !["x64", "arm64"].includes(arch) ||
    musl
  )
    throw new Error(
      `Unsupported FFmpeg platform: ${platform}-${arch}${musl ? "-musl" : ""}. Supported: Windows, macOS, and glibc Linux on x64/arm64.`,
    );
  return `${platform}-${arch}`;
}
