import assert from "node:assert/strict";
import { test } from "node:test";
import {
  mkdir,
  mkdtemp,
  readFile,
  writeFile,
  rm,
  chmod,
} from "node:fs/promises";
import { resolve, join } from "node:path";
import { pathToFileURL } from "node:url";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { zipSync, strToU8 } from "fflate";
import { ensureRuntime } from "../modules/runtime.js";
import { resolveBinary } from "../modules/index.js";
import { discover, checksum } from "../modules/catalog.js";
import { variant } from "../modules/settings.js";
import { lock } from "../modules/cache-lock.js";
const temp = async () => {
  await mkdir(".tmp", { recursive: true });
  return mkdtemp(resolve(".tmp", "test-"));
};
const data = zipSync({
  "build/bin/ffmpeg.exe": strToU8("fixture ffmpeg"),
  "build/bin/ffprobe.exe": strToU8("fixture ffprobe"),
});
const descriptor = {
  provider: "fixture",
  target: "win32-x64",
  channel: "release",
  id: "a".repeat(24),
  build: "fixture",
  archives: [
    {
      name: "runtime.zip",
      url: "https://fixture/archive",
      sha256: createHash("sha256").update(data).digest("hex"),
    },
  ],
};
const mock = () => ({
  target: "win32-x64",
  discover: async () => descriptor,
  fetcher: async () => new Response(data),
});

test("cancellation interrupts cache lock waits and downloads, releasing locks without recording a failed update", async () => {
  const dir = await temp();
  try {
    const release = await lock(dir);
    const controller = new AbortController();
    const waiting = assert.rejects(lock(dir, controller.signal), /abort/i);
    controller.abort();
    await waiting;
    await release();
    const downloading = new AbortController();
    await assert.rejects(ensureRuntime({ cacheDir: dir, signal: downloading.signal }, {
      ...mock(),
      fetcher: async (_url, {signal}) => new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), {once:true});
        downloading.abort();
      }),
    }), /abort/i);
    await assert.rejects(readFile(join(dir,"win32-x64","release.json")), {code:"ENOENT"});
    assert.equal((await ensureRuntime({cacheDir:dir}, mock())).id,descriptor.id);
  } finally { await rm(dir,{recursive:true,force:true}); }
});
test("cache downloads once under concurrency, verifies hashes, reuses offline and repairs corruption", async () => {
  const dir = await temp();
  let downloads = 0;
  const deps = {
    ...mock(),
    fetcher: async () => {
      downloads++;
      return new Response(data);
    },
  };
  try {
    const results = await Promise.all([
      ensureRuntime({ cacheDir: dir }, deps),
      ensureRuntime({ cacheDir: dir }, deps),
    ]);
    assert.equal(downloads, 1);
    assert.equal(results.filter((r) => r.cacheHit).length, 1);
    assert.equal(
      (await ensureRuntime({ cacheDir: dir, offline: true }, deps)).id,
      descriptor.id,
    );
    await writeFile(results[0].ffmpegPath, "damaged");
    await assert.rejects(
      ensureRuntime({ cacheDir: dir, offline: true }, deps),
      /damaged/,
    );
    await ensureRuntime({ cacheDir: dir }, deps);
    assert.equal(downloads, 2);
    const wrong = {
      ...descriptor,
      id: "b".repeat(24),
      archives: [{ ...descriptor.archives[0], sha256: "0".repeat(64) }],
    };
    await assert.rejects(
      ensureRuntime(
        { cacheDir: join(dir, "missing-cache") },
        { ...deps, discover: async () => wrong },
      ),
      /SHA-256/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
test("preferredRuntime local selects only the requested program; default ignores PATH; missing local falls back", async () => {
  let lookups = 0,
    downloads = 0;
  const deps = {
    isNativeExecutable: async () => true,
    which: async (tool) => {
      lookups++;
      return tool === "ffmpeg" ? "/local/ffmpeg" : null;
    },
    ensureRuntime: async () => {
      downloads++;
      return { ffmpegPath: "/cache/ffmpeg", ffprobePath: "/cache/ffprobe" };
    },
  };
  assert.equal(
    (await resolveBinary("ffmpeg", { preferredRuntime: "local" }, deps))
      .command,
    "/local/ffmpeg",
  );
  assert.equal(downloads, 0);
  assert.equal(
    (await resolveBinary("ffprobe", { preferredRuntime: "local" }, deps))
      .command,
    "/cache/ffprobe",
  );
  assert.equal(
    (await resolveBinary("ffmpeg", { preferredRuntime: "latest" }, deps))
      .command,
    "/cache/ffmpeg",
  );
  assert.equal(lookups, 2);
});
test("CLI forwards native arguments, stdout, stderr and exit status; worker rejects unknown options", async () => {
  const dir = await temp();
  try {
    const preload = join(dir, "mock.mjs");
    await writeFile(
      preload,
      `import cp from 'node:child_process';import {syncBuiltinESMExports} from 'node:module';import {EventEmitter} from 'node:events';cp.spawn=(command,args,options)=>{if(options.stdio!=='inherit'||options.shell!==false)throw Error('not transparent');process.stdout.write(JSON.stringify(args));process.stderr.write('native stderr');const child=new EventEmitter();child.kill=()=>{};queueMicrotask(()=>child.emit('close',7,null));return child;};syncBuiltinESMExports();`,
    );
    const env = { ...process.env, FFMPEG_PREFERRED_RUNTIME: "local" };
    const original = process.env.PATH;
    const { default: which } = await import("which");
    const node = await which("node");
    // A small native binary is sufficient because spawn is intercepted after PATH resolution.
    const { copyFile } = await import("node:fs/promises");
    const binary = join(
      dir,
      process.platform === "win32" ? "ffmpeg.exe" : "ffmpeg",
    );
    await copyFile(node, binary);
    await chmod(binary, 0o700);
    env.PATH = dir;
    const args = [
      "-i",
      "a b & literal.mp4",
      "-filter_complex",
      "scale=32:32",
      "--prefer-local",
      "-h",
    ];
    const run = spawnSync(
      process.execPath,
      [
        "--import",
        pathToFileURL(preload).href,
        "cli.js",
        "--preferred-runtime",
        "local",
        "ffmpeg",
        ...args,
      ],
      { env, encoding: "utf8" },
    );
    assert.equal(run.status, 7, run.stderr);
    assert.deepEqual(JSON.parse(run.stdout), args);
    assert.equal(run.stderr, "native stderr");
    const manifest = JSON.parse(
      execFileSync(process.execPath, ["cli.js", "--tool-manifest"], {
        encoding: "utf8",
      }),
    );
    assert.equal(manifest.tools.length, 8);
    for (const tool of manifest.tools) {
      assert.equal(tool.inputSchema.properties.preferLocal, undefined);
      assert.equal(tool.inputSchema.properties.preferredRuntime, undefined);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("native lookup rejects shell wrappers, including extensionless scripts, then checks the next match", async () => {
  const dir = await temp();
  const { copyFile } = await import("node:fs/promises");
  const native = join(
    dir,
    process.platform === "win32" ? "native.exe" : "native",
  );
  const script = join(dir, "ffmpeg");
  try {
    await copyFile(process.execPath, native);
    await writeFile(
      script,
      '#!/bin/sh\nnpx mcp-ffmpeg-runtime --prefer-local ffmpeg "$@"\n',
    );
    await chmod(script, 0o700);
    const deps = {
      which: async () => [script, native],
      ensureRuntime: async () => {
        throw Error("must not download");
      },
    };
    assert.equal(
      (await resolveBinary("ffmpeg", { preferredRuntime: "local" }, deps))
        .command,
      native,
    );
    const { isNativeExecutable } = await import("../modules/native.js");
    assert.equal(await isNativeExecutable(script), false);
    for (const suffix of ["cmd", "bat", "sh", "ps1", "js"]) {
      const file = join(dir, "ffmpeg." + suffix);
      await copyFile(native, file);
      assert.equal(await isNativeExecutable(file), false);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("update checks are shared for 24 hours, survive processes and fall back safely on provider errors", async () => {
  const dir = await temp();
  const day = 86400000;
  let time = Date.parse("2026-01-01T00:00:00Z"),
    checks = 0,
    downloads = 0,
    unavailable = false;
  const deps = {
    ...mock(),
    now: () => time,
    discover: async () => {
      checks++;
      if (unavailable) throw new Error("Download metadata failed (403)");
      return descriptor;
    },
    fetcher: async () => {
      downloads++;
      return new Response(data);
    },
  };
  try {
    const first = await ensureRuntime({ cacheDir: dir }, deps);
    assert.equal(checks, 1);
    assert.equal(downloads, 1);
    const initial = first.lastCheckAt;
    time += day - 1;
    const script = `import{ensureRuntime}from ${JSON.stringify(pathToFileURL(resolve("modules/runtime.js")).href)};const result=await ensureRuntime({cacheDir:${JSON.stringify(dir)}},{target:'win32-x64',now:()=>${time},discover:()=>{throw Error('must not contact provider');}});console.log(JSON.stringify(result));`;
    const second = JSON.parse(
      execFileSync(process.execPath, ["--input-type=module"], {
        input: script,
        encoding: "utf8",
      }),
    );
    assert.equal(second.cacheHit, true);
    assert.equal(second.lastCheckAt, initial);
    time++;
    await Promise.all([
      ensureRuntime({ cacheDir: dir }, deps),
      ensureRuntime({ cacheDir: dir }, deps),
    ]);
    assert.equal(checks, 2);
    assert.equal(downloads, 1);
    time += day;
    unavailable = true;
    const fallback = await ensureRuntime({ cacheDir: dir }, deps);
    assert.equal(fallback.id, descriptor.id);
    assert.match(fallback.updateCheckError, /403/);
    assert.equal(checks, 3);
    assert.equal(fallback.checkedAt, new Date(time - day).toISOString());
    time += 1000;
    const hit = await ensureRuntime({ cacheDir: dir }, deps);
    assert.equal(checks, 3);
    assert.equal(hit.lastCheckAt, fallback.lastCheckAt);
    await ensureRuntime({ cacheDir: dir, offline: true }, deps);
    assert.equal(checks, 3);
    await rm(hit.ffprobePath);
    await assert.rejects(ensureRuntime({ cacheDir: dir }, deps), /403/);
    assert.equal(checks, 4);
    unavailable = false;
    await ensureRuntime({ cacheDir: dir }, deps);
    assert.equal(downloads, 2);
    const pointer = join(dir, "win32-x64", "release.json");
    const legacy = { ...descriptor };
    await writeFile(pointer, JSON.stringify(legacy));
    await ensureRuntime({ cacheDir: dir }, deps);
    assert.equal(checks, 6);
    assert.equal(downloads, 2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a failed new-build download keeps the verified previous build and retries only after a day", async () => {
  const dir = await temp();
  let time = Date.parse("2026-02-01T00:00:00Z");
  try {
    const deps = { ...mock(), now: () => time };
    const first = await ensureRuntime({ cacheDir: dir }, deps);
    time += 86400000;
    const next = { ...descriptor, id: "c".repeat(24) };
    const fallback = await ensureRuntime(
      { cacheDir: dir },
      {
        ...deps,
        discover: async () => next,
        fetcher: async () => {
          throw Error("download unavailable");
        },
      },
    );
    assert.equal(fallback.id, first.id);
    assert.match(fallback.updateCheckError, /download unavailable/);
    const hit = await ensureRuntime(
      { cacheDir: dir },
      {
        ...deps,
        discover: async () => {
          throw Error("must not retry yet");
        },
      },
    );
    assert.equal(hit.id, first.id);
    time += 86400000;
    const installed = await ensureRuntime(
      { cacheDir: dir },
      { ...deps, discover: async () => next },
    );
    assert.equal(installed.id, next.id);
    assert.equal(installed.cacheHit, false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("cached preference avoids lookup, falls back on a miss, and version selection keeps independent caches", async () => {
  const dir = await temp();
  let calls = 0,
    time = Date.parse("2026-03-01T00:00:00Z");
  const builds = [
    { ...descriptor, version: "9.0.2", id: "d".repeat(24) },
    { ...descriptor, version: "9.1.1", id: "e".repeat(24) },
  ];
  const deps = {
    ...mock(),
    now: () => time,
    discover: async (_target, _channel, _fetch, selector) => {
      calls++;
      return selector === "9.0.2" ? builds[0] : builds[1];
    },
  };
  try {
    const first = await ensureRuntime(
      { cacheDir: dir, preferredRuntime: "cached" },
      deps,
    );
    assert.equal(calls, 1);
    assert.equal(first.version, "9.1.1");
    time += 86400000;
    await ensureRuntime(
      { cacheDir: dir, preferredRuntime: "cached" },
      {
        ...deps,
        discover: () => {
          throw Error("must not check");
        },
      },
    );
    assert.equal(calls, 1);
    const older = await ensureRuntime(
      { cacheDir: dir, preferredRuntime: "9.0.2" },
      deps,
    );
    assert.equal(older.version, "9.0.2");
    const newer = await ensureRuntime(
      { cacheDir: dir, preferredRuntime: "9" },
      deps,
    );
    assert.equal(newer.version, "9.1.1");
    await assert.rejects(
      ensureRuntime({ cacheDir: dir, preferredRuntime: "8" }, deps),
      /Invalid provider/,
    );
    const pinned = await ensureRuntime(
      { cacheDir: dir, preferredRuntime: older.id },
      {
        ...deps,
        discover: () => {
          throw Error("pin must use cache");
        },
      },
    );
    assert.equal(pinned.id, older.id);
    const offline = await ensureRuntime(
      { cacheDir: dir, preferredRuntime: "9.0.2", offline: true },
      deps,
    );
    assert.equal(offline.version, "9.0.2");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
