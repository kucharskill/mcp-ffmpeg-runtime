import { z } from "zod";
import envPaths from "env-paths";
export const settingsSchema = z.object({
  cacheDir: z.string().min(1),
  channel: z.enum(["release", "snapshot"]),
  offline: z.boolean(),
  preferLocal: z.boolean(),
});
export function settings(options = {}) {
  const offline = process.env.FFMPEG_OFFLINE;
  const local = process.env.FFMPEG_PREFER_LOCAL;
  if (local !== undefined && !["true", "false"].includes(local))
    throw new Error("FFMPEG_PREFER_LOCAL must be true or false.");
  if (offline !== undefined && !["true", "false"].includes(offline))
    throw new Error("FFMPEG_OFFLINE must be true or false.");
  return settingsSchema.parse({
    cacheDir: process.env.FFMPEG_CACHE_DIR || envPaths("ffmpeg-runtime").cache,
    channel: process.env.FFMPEG_CHANNEL || "release",
    offline: offline === "true",
    preferLocal: local === "true",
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
