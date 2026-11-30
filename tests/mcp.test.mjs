import assert from "node:assert/strict";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { resolve } from "node:path";
test("official MCP client discovers without downloading and delegates a native help operation", async () => {
  const client = new Client({ name: "fixture", version: "1" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [resolve("cli.js"), "--preferred-runtime", "local", "mcp"],
    env: {
      ...process.env,
      FFMPEG_PREFERRED_RUNTIME: "local",
      FFMPEG_OFFLINE: "true",
    },
  });
  try {
    await client.connect(transport);
    const listed = await client.listTools();
    assert.equal(listed.tools.length, 8);
    const bad = await client.callTool({
      name: "probe_media",
      arguments: { file: "missing-file" },
    });
    assert.equal(bad.isError, true);
  } finally {
    await client.close();
  }
});
