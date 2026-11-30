import { execFileSync } from "node:child_process";
import { readdir } from "node:fs/promises";
for (const file of [
  "cli.js",
  "mcp.js",
  ...(await readdir("modules")).map((n) => "modules/" + n),
  ...(await readdir("scripts"))
    .filter((n) => n.endsWith(".mjs"))
    .map((n) => "scripts/" + n),
])
  execFileSync(process.execPath, ["--check", file], { stdio: "inherit" });
execFileSync(
  process.execPath,
  [
    "--test",
    ...(await readdir("tests"))
      .filter((n) => n.endsWith(".test.mjs"))
      .map((n) => "tests/" + n),
  ],
  { stdio: "inherit" },
);
