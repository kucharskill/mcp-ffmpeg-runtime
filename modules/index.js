import which from "which";
import { isNativeExecutable } from "./native.js";
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { stat } from "node:fs/promises";
import { settings } from "./settings.js";
import { ensureRuntime } from "./runtime.js";
export { ensureRuntime } from "./runtime.js";
export { settings } from "./settings.js";
const execute = promisify(execFile);
export async function resolveBinary(tool, options = {}, dependencies = {}) {
  if (!["ffmpeg", "ffprobe"].includes(tool))
    throw new Error("Expected ffmpeg or ffprobe.");
  const config = settings(options);
  options.signal?.throwIfAborted();
  if (config.preferredRuntime === "local") {
    const found = await (dependencies.which || which)(tool, {
      nothrow: true,
      all: true,
      ...(process.platform === "win32" && { pathExt: ".EXE;.COM" }),
    });
    for (const command of Array.isArray(found) ? found : found ? [found] : []) {
      if (
        await (dependencies.isNativeExecutable || isNativeExecutable)(command)
      )
        return { command, source: "local" };
    }
  }
  const runtime = await (dependencies.ensureRuntime || ensureRuntime)({ ...config, signal: options.signal });
  return { command: runtime[tool + "Path"], source: "cache", runtime };
}
export async function run(tool, args, options = {}) {
  if (
    !Array.isArray(args) ||
    !args.every((a) => typeof a === "string" && !a.includes("\0"))
  )
    throw new Error("Arguments must be an array of strings without NUL.");
  const { signal, timeoutSeconds = 3600, ...runtimeOptions } = options;
  const resolved = await resolveBinary(tool, { ...runtimeOptions, signal });
  try {
    const result = await execute(resolved.command, args, {
      signal,
      timeout: timeoutSeconds * 1000,
      maxBuffer: 16 * 1024 ** 2,
      windowsHide: true,
      shell: false,
    });
    return { ...result, exitCode: 0, source: resolved.source };
  } catch (error) {
    throw Object.assign(new Error(error.message), {
      exitCode: typeof error.code === "number" ? error.code : 1,
      stdout: error.stdout || "",
      stderr: error.stderr || "",
    });
  }
}
export const runFfmpeg = (args, options) => run("ffmpeg", args, options);
export const runFfprobe = (args, options) => run("ffprobe", args, options);
export async function probeMedia(file, options) {
  if (!(await stat(file)).isFile())
    throw new Error("Expected a local media file.");
  const { stdout } = await runFfprobe(
    ["-v", "error", "-show_format", "-show_streams", "-of", "json", file],
    options,
  );
  return JSON.parse(stdout);
}
export async function passthrough(tool, args, options = {}) {
  const { command } = await resolveBinary(tool, options);
  return new Promise((done, reject) => {
    const child = spawn(command, args, {
      stdio: "inherit",
      shell: false,
      windowsHide: true,
    });
    const handlers = new Map();
    for (const name of ["SIGINT", "SIGTERM"]) {
      const handler = () => child.kill(name);
      handlers.set(name, handler);
      process.on(name, handler);
    }
    const cleanup = () => {
      for (const [name, handler] of handlers) process.off(name, handler);
    };
    child.once("error", (error) => {
      cleanup();
      reject(error);
    });
    child.once("close", (code, signal) => {
      cleanup();
      if (signal) {
        done(signal === "SIGINT" ? 130 : 143);
      } else done(code ?? 1);
    });
  });
}

export { getBuilds } from "./catalog.js";
