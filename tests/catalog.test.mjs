import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import {
  getBuilds,
  selectBuild,
  discover,
  checksum,
} from "../modules/catalog.js";
import { settings } from "../modules/settings.js";
const temp = async () => {
  await mkdir(".tmp", { recursive: true });
  return mkdtemp(resolve(".tmp", "catalog-test-"));
};
const tag = "autobuild-2026-11-30-12-45";
const file = (version) =>
  `ffmpeg-n${version}-7-gabcdef1234-win64-gpl-${version.split(".").slice(0, 2).join(".")}.zip`;
const anchor = (version, build = tag) =>
  `<a href="https://github.com/FFmpeg-Builds/FFmpeg-Builds/releases/download/${build}/${file(version)}">binary</a>`;
const fixtureFetch = async (url) =>
  url.endsWith("checksums.sha256")
    ? new Response(
        ["9.0.2", "9.1.1", "10.0"]
          .map((v) => "a".repeat(64) + "  " + file(v))
          .join("\n"),
      )
    : new Response(anchor("9.0.2") + anchor("9.1.1") + anchor("10.0"));
test("npm version ranges select the highest available compatible release and retain exact build selection", () => {
  const builds = ["9.0.2", "9.1.0", "9.1.1", "10.0.0"].map((version, i) => ({
    version,
    build: "build-" + i,
    id: String(i).repeat(24),
  }));
  for (const [range, version] of [
    ["9", "9.1.1"],
    ["9.1", "9.1.1"],
    ["9.1.0", "9.1.0"],
    ["^9.0.2", "9.1.1"],
    ["~9.0.0", "9.0.2"],
    ["latest", "10.0.0"],
  ])
    assert.equal(selectBuild(builds, range).version, version);
  assert.equal(selectBuild(builds, "1".repeat(24)).version, "9.1.0");
  assert.throws(() => selectBuild(builds, "8.0.0"), /No available/);
  assert.equal(
    settings({ preferredRuntime: ">=9 <10" }).preferredRuntime,
    ">=9 <10",
  );
  assert.throws(() => settings({ preferredRuntime: "garbage" }));
  assert.throws(() => settings({ preferLocal: true }), /removed/);
});
test("one catalog parses paginated GitHub releases and resolves selected checksums", async () => {
  const dir = await temp();
  let pages = 0,
    sums = 0;
  const fetcher = async (url) => {
    if (url.endsWith("checksums.sha256")) {
      sums++;
      return fixtureFetch(url);
    }
    pages++;
    return new Response(
      url.endsWith("page=1")
        ? anchor("9.0.2") +
            '<a href="/FFmpeg-Builds/FFmpeg-Builds/releases?page=2">next</a>'
        : anchor("9.1.1") + anchor("10.0"),
    );
  };
  try {
    const builds = await getBuilds(
      { target: "win32-x64", cacheDir: dir },
      { fetcher },
    );
    assert.equal(builds.length, 3);
    assert.equal(pages, 2);
    const selected = await discover("win32-x64", "release", fetcher, "9.1", {
      cacheDir: dir,
    });
    assert.equal(selected.version, "9.1.1");
    assert.equal(selected.archives[0].sha256, "a".repeat(64));
    assert.equal(sums, 1);
    assert.equal(pages, 2);
    assert.throws(() => checksum("", "missing"), /Missing/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
test("catalog checks share daily cache and back off for a day after failure; offline returns saved catalog", async () => {
  const dir = await temp();
  let time = Date.parse("2026-01-01T00:00:00Z"),
    calls = 0,
    fail = false;
  const deps = {
    now: () => time,
    fetcher: async (url) => {
      calls++;
      if (fail) throw Error("403 fixture");
      return fixtureFetch(url);
    },
  };
  const options = { cacheDir: dir, target: "win32-x64" };
  try {
    const [a, b] = await Promise.all([
      getBuilds(options, deps),
      getBuilds(options, deps),
    ]);
    assert.equal(a.length, b.length);
    assert.equal(calls, 1);
    time += 86400000;
    fail = true;
    await assert.rejects(getBuilds(options, deps), /403/);
    assert.equal(calls, 2);
    await assert.rejects(getBuilds(options, deps), /403/);
    assert.equal(calls, 2);
    assert.equal(
      (await getBuilds({ ...options, offline: true }, deps)).length,
      3,
    );
    assert.equal(calls, 2);
    time += 86400000;
    fail = false;
    await getBuilds(options, deps);
    assert.equal(calls, 3);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
test("macOS catalog exposes historical versions and both tools from one verified build", async () => {
  const dir = await temp();
  const fetcher = async (url) =>
    url.endsWith(".sha256")
      ? new Response(
          "b".repeat(64) +
            "  " +
            (url.includes("ffprobe") ? "ffprobe" : "ffmpeg") +
            ".zip",
        )
      : new Response(
          '<a href="/info/detail/macos/arm64/1795207104_9.1">9.1</a><a href="/info/detail/macos/arm64/1789931890_9.0.2">9.0.2</a>',
        );
  try {
    const build = await discover("darwin-arm64", "release", fetcher, "9.0.2", {
      cacheDir: dir,
    });
    assert.equal(build.version, "9.0.2");
    assert.equal(build.archives.length, 2);
    assert.ok(
      build.archives.every(
        (a) =>
          a.url.includes("1789931890_9.0.2") && a.sha256 === "b".repeat(64),
      ),
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
