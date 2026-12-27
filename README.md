# FFmpeg Runtime

Run FFmpeg and FFprobe to inspect media, convert audio and video, and extract
audio or screenshots without installing the programs globally.

```sh
npx -y --prefer-online mcp-ffmpeg-runtime@latest ffmpeg -version
```

If needed, the command downloads a compatible build, then prints a version line
beginning with `ffmpeg version`.

Requires Node.js 22.18+ and npm. Windows, macOS, and glibc Linux are supported on
x64 and arm64. Linux archive extraction also requires `tar` with XZ support.
Musl Linux and other architectures currently require a compatible local binary
with `--preferred-runtime local`.

## Native CLI

```sh
npx -y --prefer-online mcp-ffmpeg-runtime@latest ffmpeg -i input.mp4 output.webm
npx -y --prefer-online mcp-ffmpeg-runtime@latest ffprobe -v error -show_streams -of json input.mp4
```

Everything after `ffmpeg` or `ffprobe` is passed as a native argument array without
a shell. Standard input, standard output, standard error, and exit status belong
to the underlying program. For native help use `ffmpeg -h` or `ffprobe -h`.

Wrapper options go before the program name:

```sh
npx -y --prefer-online mcp-ffmpeg-runtime@latest --preferred-runtime local ffmpeg -version
npx -y --prefer-online mcp-ffmpeg-runtime@latest --offline ffprobe -version
npx -y --prefer-online mcp-ffmpeg-runtime@latest runtime info
```

`--preferred-runtime local` uses `which` to find the required program in PATH. Only native
PE, ELF, or Mach-O executables are accepted. Shell scripts, `.cmd`, `.bat`, `.sh`,
and extensionless scripts are skipped, preventing recursion through wrapper
scripts. If no native match exists, the normal download/cache path is used.
Other preferences ignore system programs.

| Preference       | Behavior                                                                         |
| ---------------- | -------------------------------------------------------------------------------- |
| `latest`         | Default: newest published build, checked at most daily                           |
| `cached`         | Use a validated cached build without checking; use latest when none exists       |
| `local`          | Prefer a native executable in PATH; use latest when none exists                  |
| npm semver range | Highest available matching release, e.g. `9`, `9.1`, `9.1.1`, `^9.1.1`, `~9.1.1` |
| Build ID         | Use that specific build; never substitute an unrelated build                     |

Version preferences have independent cache pointers and can coexist. Failed
updates may use an existing matching build, but never a version outside the
requested range. If no compatible published or cached build exists, the operation
fails. `--offline` remains a strict no-network option; `cached` may download on a miss.

```sh
npx -y --prefer-online mcp-ffmpeg-runtime@latest --preferred-runtime "9.1" ffmpeg -version
```

## MCP

```json
{
  "mcpServers": {
    "ffmpeg-runtime": {
      "command": "npx",
      "args": [
        "-y",
        "--prefer-online",
        "mcp-ffmpeg-runtime@latest",
        "--preferred-runtime",
        "local",
        "mcp"
      ]
    }
  }
}
```

> [!TIP]
> To reduce duplicate and orphaned MCP processes and avoid filling the AI model’s context with unused tool definitions in applications such as Codex and Claude Code, we recommend using [MCP Hub Launcher](https://github.com/kucharskill/MCPHubLauncher) on Windows x64.
>
> It combines lightweight, on-demand tool discovery with [MCPHub](https://github.com/samanhappy/mcphub) for centralized server management, shared connections, on-demand startup, and automatic shutdown of idle stdio servers.

When you start the server with `npx -y --prefer-online` and an `@latest` package reference, npm checks for the latest version. A running server keeps its current version until you restart it.

CLI and MCP use the same tool definitions and functions from the installed package.
The MCP server executes tools directly; package updates are checked at launch by
external npx. It also works without a proxy.

Omit the preference to use `latest`. Preference is configured
once at server launch; individual tools do not expose it. The CLI and JavaScript
API share the same executable resolver.

| Tool            | Purpose                                                       |
| --------------- | ------------------------------------------------------------- |
| `runtime_info`  | Executable paths, sources, build identifiers, and versions    |
| `ffmpeg`        | Any native FFmpeg argument array, including codec/filter help |
| `ffprobe`       | Any native FFprobe argument array                             |
| `probe_media`   | Local file metadata as structured JSON                        |
| `extract_audio` | First audio stream; copy by default, or select an encoder     |
| `convert_media` | Output container and optional audio/video codecs              |
| `trim_media`    | Start and duration, with optional stream copying              |
| `extract_frame` | One screenshot, optionally limiting its height                |

Common operations require explicit output paths and preserve existing files unless
`overwrite` is true. Native `ffmpeg` arguments retain their normal overwrite and
network behavior. Stream-copy trimming may align to video keyframes. Copying audio
requires an output container compatible with the source codec.

Generic MCP tools capture textual stdout/stderr, with a 16 MiB limit per stream.
Write binary or large output to files. Their default execution timeout is 3600
seconds and can be overridden with `timeoutSeconds`. Use the native CLI for pipes
or interactive execution. Discovery never downloads or starts FFmpeg.

## JavaScript

```js
import { resolveBinary, runFfmpeg, probeMedia } from "mcp-ffmpeg-runtime";

const options = { preferredRuntime: "local" };
const { command } = await resolveBinary("ffmpeg", options);
const metadata = await probeMedia("/recordings/input.mp4", options);
await runFfmpeg(
  ["-nostdin", "-i", "/recordings/input.mp4", "/output/audio.mp3"],
  options,
);
```

`runFfprobe`, `ensureRuntime`, `getBuilds`, and `settings` are also exported.
`getBuilds({ platform, arch, channel })` returns a normalized catalog with release
versions, immutable build IDs, archive URLs and checksum references. Selection
resolves the selected archives to SHA-256 values before any download. Runtime options are
`cacheDir`, `channel`, `offline`, and `preferredRuntime`. Execution accepts `signal` and
`timeoutSeconds`. Nonzero execution throws an error with `exitCode`, `stdout`, and
`stderr`. `ensureRuntime` explicitly installs or validates a downloaded pair;
use `resolveBinary` to apply the local preference for a particular program.

## Builds and updates

The first media operation downloads FFmpeg and FFprobe unless a selected local
or cached runtime is available. Package installation, wrapper help, and MCP
discovery do not download binaries. Downloaded builds are verified against the
provider's SHA-256 checksums.

The default `release` channel uses numbered builds from
[FFmpeg-Builds](https://github.com/BtbN/FFmpeg-Builds) on Windows/Linux and
[Martin Riedl](https://ffmpeg.martin-riedl.de/) on macOS. Use
`--channel snapshot` for development builds. Both programs come from the same
build; provider releases may lag upstream FFmpeg.

With a valid cached runtime, update checks happen at most once every 24 hours
across processes. If a check or download fails, an existing verified build remains
usable and the next attempt waits 24 hours. Missing or damaged binaries trigger
a new lookup. Use `--offline` to require an existing valid cache without network
access for runtime binaries. npx may still contact npm; use an already installed
package for a fully offline run. `cached` and `local` preferences may download on
a miss.

Version selection follows npm semver ranges. A label such as `9.1` is normalized
to `9.1.0`; provider builds can include later commits on that release branch.
Use a build ID for a specific provider build. Available history varies by provider.

The runtime cache is separate from npm's package cache. Its default location is:

- Windows: `%LOCALAPPDATA%/ffmpeg-runtime-nodejs/Cache`
- macOS: `~/Library/Caches/ffmpeg-runtime-nodejs`
- Linux: `$XDG_CACHE_HOME/ffmpeg-runtime-nodejs` or `~/.cache/ffmpeg-runtime-nodejs`

Override it with `--cache-dir PATH` or `FFMPEG_CACHE_DIR`. Binary updates take effect
when the runtime is next resolved, without requiring a new wrapper release.

| Environment variable       | Default        | CLI equivalent                |
| -------------------------- | -------------- | ----------------------------- |
| `FFMPEG_PREFERRED_RUNTIME` | `latest`       | `--preferred-runtime VALUE`   |
| `FFMPEG_CACHE_DIR`         | Platform cache | `--cache-dir PATH`            |
| `FFMPEG_CHANNEL`           | `release`      | `--channel release\|snapshot` |
| `FFMPEG_OFFLINE`           | `false`        | `--offline`                   |

`FFMPEG_OFFLINE` accepts `true` or `false`. JavaScript options override environment
settings; CLI wrapper flags override the corresponding environment values.

## License

This wrapper is MIT licensed. Downloaded FFmpeg/FFprobe builds have their own
licenses, including GPL components. They are fetched from the providers and are
not included in this npm package. Consult the corresponding provider's build
information, source, and license terms when distributing binaries or outputs.
This project is independent of FFmpeg and the build providers.
