#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { settings, passthrough } from "./modules/index.js";
const argv = process.argv.slice(2);
const shutdown = new AbortController();
const stop = () => shutdown.abort();
process.once("SIGINT", stop);
process.once("SIGTERM", stop);
try {
  while (
    argv[0]?.startsWith("--") &&
    !["--help", "--version", "--tool-manifest", "--execute-tool"].includes(
      argv[0],
    )
  ) {
    const flag = argv.shift();
    if (flag === "--preferred-runtime") {
      const value = argv.shift();
      if (!value) throw new Error("Missing preferred runtime.");
      process.env.FFMPEG_PREFERRED_RUNTIME = value;
    } else if (flag === "--offline") process.env.FFMPEG_OFFLINE = "true";
    else if (flag === "--cache-dir" || flag === "--channel") {
      const value = argv.shift();
      if (!value) throw new Error("Missing value for " + flag);
      process.env[
        flag === "--cache-dir" ? "FFMPEG_CACHE_DIR" : "FFMPEG_CHANNEL"
      ] = value;
    } else throw new Error("Unknown wrapper option: " + flag);
  }
  settings();
  const command = argv.shift();
  if (command === "ffmpeg" || command === "ffprobe")
    process.exitCode = await passthrough(command, argv);
  else if (command === "--tool-manifest") {
    const { getToolManifest } = await import("./modules/tools.js");
    console.log(JSON.stringify(await getToolManifest()));
  } else if (command === "--execute-tool") {
    const { serveExecution } = await import("./modules/cli-protocol.js");
    await serveExecution({ signal: shutdown.signal });
  } else if (command === "--version")
    console.log(
      JSON.parse(
        await readFile(new URL("./package.json", import.meta.url), "utf8"),
      ).version,
    );
  else if (command === "runtime" && argv[0] === "info") {
    const { executeTool } = await import("./modules/tools.js");
    const result = await executeTool("runtime_info", {}, { signal: shutdown.signal });
    console.log(JSON.stringify(result.structuredContent ?? result));
    if (result.isError) process.exitCode = 1;
  } else if (command === "--help")
    console.log(`Usage: mcp-ffmpeg-runtime [wrapper options] <command> [native arguments...]

Commands:
  ffmpeg [...]       Forward every remaining argument, stdio and exit code to FFmpeg
  ffprobe [...]      Forward every remaining argument, stdio and exit code to FFprobe
  runtime info       Show resolved binaries and versions
  mcp                Start the MCP server over stdio (also the default)

Wrapper options (before the command):
  --preferred-runtime VALUE  latest (default), cached, local, npm semver range, or build ID
  --offline          Use existing cache without checking or downloading builds
  --cache-dir PATH   Override the platform cache directory
  --channel CHANNEL  release (default) or snapshot
  --version          Print package version
  --help             Show wrapper help; use ffmpeg -h or ffprobe -h for native help

Environment: FFMPEG_PREFERRED_RUNTIME, FFMPEG_OFFLINE (true/false), FFMPEG_CACHE_DIR, FFMPEG_CHANNEL.
Only preferred runtime local searches PATH. CLI native arguments are never parsed by the wrapper.`);
  else if (!command || command === "mcp") {
    if (argv.length) throw new Error("Unexpected MCP arguments.");
    await import("./mcp.js");
  } else throw new Error("Unknown command. Run --help.");
} catch (error) {
  console.error(error.message);
  process.exitCode = error.exitCode ?? 1;
} finally {
  process.off("SIGINT", stop);
  process.off("SIGTERM", stop);
}
