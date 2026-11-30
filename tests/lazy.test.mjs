import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, writeFile, rm, stat } from "node:fs/promises";
import { resolve, join } from "node:path";
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

test("imports, CLI help and MCP discovery never resolve or download runtime binaries", async () => {
  await mkdir(".tmp", { recursive: true });
  const directory = await mkdtemp(resolve(".tmp", "lazy-start-"));
  const guard = join(directory, "guard.mjs");
  const violation = join(directory, "unexpected-runtime-operation");
  await writeFile(
    guard,
    `
    import {appendFileSync} from 'node:fs';
    import cp from 'node:child_process';
    import {syncBuiltinESMExports} from 'node:module';
    const fail=()=>{appendFileSync(${JSON.stringify(violation)},'unexpected operation\\n');throw Error('Runtime must stay lazy');};
    globalThis.fetch=fail;
    for(const name of ['spawn','execFile','execFileSync']){
      const original=cp[name];
      cp[name]=function(command,...args){if(/(?:^|[/\\\\])ff(?:mpeg|probe)(?:\\.exe)?$/i.test(command))return fail();return original.call(this,command,...args);};
    }
    syncBuiltinESMExports();
  `,
  );
  const environment = {
    ...process.env,
    NODE_OPTIONS:
      `${process.env.NODE_OPTIONS || ""} --import=${pathToFileURL(guard).href}`.trim(),
    FFMPEG_CACHE_DIR: join(directory, "runtime-cache"),
    FFMPEG_MCP_DISCOVERY_CACHE_TTL_MS: "0",
    FFMPEG_PREFERRED_RUNTIME: "latest",
    FFMPEG_OFFLINE: "false",
  };
  try {
    const url = pathToFileURL(resolve("modules/index.js")).href;
    const imported = execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `const api=await import(${JSON.stringify(url)}); console.log(typeof api.runFfmpeg);`,
      ],
      { env: environment, encoding: "utf8" },
    );
    assert.equal(imported.trim(), "function");
    for (const arg of ["--help", "--version", "--tool-manifest"]) {
      const output = execFileSync(process.execPath, ["cli.js", arg], {
        env: environment,
        encoding: "utf8",
      });
      assert.ok(output.length > 0);
    }
    const client = new Client({ name: "no-download-discovery", version: "1" });
    try {
      await client.connect(
        new StdioClientTransport({
          command: process.execPath,
          args: [resolve("cli.js"), "mcp"],
          env: environment,
        }),
      );
      assert.equal((await client.listTools()).tools.length, 8);
      assert.equal((await client.listTools()).tools.length, 8);
    } finally {
      await client.close();
    }
    await assert.rejects(stat(violation), { code: "ENOENT" });
    await assert.rejects(stat(environment.FFMPEG_CACHE_DIR), {
      code: "ENOENT",
    });
    // Native help is an operation: unlike wrapper help, it must resolve a binary.
    for (const tool of ["ffmpeg", "ffprobe"]) {
      assert.throws(
        () =>
          execFileSync(process.execPath, ["cli.js", tool, "-h"], {
            env: environment,
            encoding: "utf8",
            stdio: "pipe",
          }),
        (error) =>
          error.status === 1 && /Runtime must stay lazy/.test(error.stderr),
      );
    }
    assert.equal((await stat(violation)).isFile(), true);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
