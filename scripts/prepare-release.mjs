import { execFileSync } from "node:child_process";
import { mkdir, readFile, readdir, appendFile } from "node:fs/promises";
import { createHash } from "node:crypto";
const pkg = JSON.parse(await readFile("package.json", "utf8"));
await mkdir(".tmp/releases", { recursive: true });
const output = JSON.parse(
  execFileSync(
    process.execPath,
    [
      process.env.npm_execpath,
      "pack",
      "--json",
      "--ignore-scripts",
      "--pack-destination",
      ".tmp/releases",
    ],
    { encoding: "utf8" },
  ),
);
const packed = Array.isArray(output) ? output[0] : output[pkg.name];
const expected = [
  "cli.js",
  "mcp.js",
  "package.json",
  "LICENSE",
  "README.md",
  ...[
    "modules/cli-process.js",
    "modules/cli-protocol.js",
    "modules/discovery-cache.js",
    "modules/index.js",
    "modules/native.js",
    "modules/catalog.js",
    "modules/runtime.js",
    "modules/settings.js",
    "modules/tools.js",
  ],
].sort();
const actual = packed.files.map((f) => f.path).sort();
if (JSON.stringify(actual) !== JSON.stringify(expected))
  throw new Error("Unexpected archive contents.");
const archive = ".tmp/releases/" + packed.filename;
const integrity =
  "sha512-" +
  createHash("sha512")
    .update(await readFile(archive))
    .digest("base64");
if (integrity !== packed.integrity)
  throw new Error("Archive integrity mismatch.");
if (process.env.GITHUB_OUTPUT)
  await appendFile(process.env.GITHUB_OUTPUT, `archive=${archive}\n`);
console.log(JSON.stringify({ archive, integrity, files: actual }, null, 2));
