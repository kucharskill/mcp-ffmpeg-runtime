import semver from "semver";
import { createReadStream, createWriteStream } from "node:fs";
import {
  mkdir,
  writeFile,
  readFile,
  lstat,
  chmod,
  rename,
  rm,
  readdir,
} from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { join, basename, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { Transform, Readable } from "node:stream";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import yauzl from "yauzl";
import { lock } from "./cache-lock.js";
import { settings, variant } from "./settings.js";
import { discover, buildVersion } from "./catalog.js";
const execute = promisify(execFile);
const hashFile = async (file) => {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
};
export async function download(archive, file, fetcher = fetch, signal) {
  const response = await fetcher(archive.url, {
    signal: AbortSignal.any([AbortSignal.timeout(600000), ...(signal ? [signal] : [])]),
  });
  if (!response.ok || !response.body)
    throw new Error(`Binary download failed (${response.status}).`);
  let size = 0;
  const hash = createHash("sha256");
  await pipeline(
    Readable.fromWeb(response.body),
    new Transform({
      transform(chunk, _, done) {
        size += chunk.length;
        if (size > 1024 ** 3) return done(new Error("Archive exceeds 1 GiB."));
        hash.update(chunk);
        done(null, chunk);
      },
    }),
    createWriteStream(file, { flags: "wx", mode: 0o600 }),
    { signal },
  );
  if (hash.digest("hex") !== archive.sha256)
    throw new Error("Downloaded archive SHA-256 mismatch.");
}
function safeName(name) {
  if (
    name.includes("\\") ||
    name.startsWith("/") ||
    name.split("/").some((part) => part === "..") ||
    /^[a-z]:/i.test(name)
  )
    throw new Error("Unsafe archive entry.");
  return name;
}
export async function extract(archive, directory, target, signal) {
  signal?.throwIfAborted();
  const names = ["ffmpeg", "ffprobe"].map(
    (n) => n + (target.startsWith("win32") ? ".exe" : ""),
  );
  if (archive.endsWith(".zip")) {
    await new Promise((done, reject) =>
      yauzl.open(archive, { lazyEntries: true }, (error, zip) => {
        if (error) return reject(error);
        let stopped = false;
        const fail = (e) => {
          if (!stopped) {
            stopped = true;
            zip.close();
            reject(e);
          }
        };
        zip.on("error", fail);
        zip.on("end", done);
        zip.on("entry", (entry) => {
          try {
            safeName(entry.fileName);
            if (!names.includes(basename(entry.fileName))) {
              zip.readEntry();
              return;
            }
            if (
              ((entry.externalFileAttributes >>> 16) & 0xf000) === 0xa000 ||
              entry.uncompressedSize > 1024 ** 3
            )
              throw new Error("Invalid binary archive entry.");
            zip.openReadStream(entry, (err, stream) => {
              if (err) return fail(err);
              pipeline(
                stream,
                createWriteStream(join(directory, basename(entry.fileName)), {
                  flags: "wx",
                  mode: 0o700,
                }),
              ).then(() => zip.readEntry(), fail);
            });
          } catch (e) {
            fail(e);
          }
        });
        zip.readEntry();
      }),
    );
  } else {
    const { stdout } = await execute("tar", ["-tf", archive], {
      maxBuffer: 4 * 1024 ** 2,
      windowsHide: true,
      signal,
    });
    const entries = stdout
      .trim()
      .split(/\r?\n/)
      .map(safeName)
      .filter((n) => names.includes(basename(n)));
    if (entries.length !== 2)
      throw new Error("Archive must contain exactly two runtime binaries.");
    const unpack = join(directory, "unpack");
    await mkdir(unpack);
    await execute(
      "tar",
      [
        "-xf",
        archive,
        "-C",
        unpack,
        "--no-same-owner",
        "--no-same-permissions",
        "--",
        ...entries,
      ],
      { windowsHide: true, signal },
    );
    for (const entry of entries) {
      const file = join(unpack, entry);
      if (!(await lstat(file)).isFile())
        throw new Error("Runtime archive contains a non-file binary.");
      await rename(file, join(directory, basename(entry)));
    }
    await rm(unpack, { recursive: true, force: true });
  }
}
async function valid(directory, expected) {
  try {
    const manifest = JSON.parse(
      await readFile(join(directory, "manifest.json"), "utf8"),
    );
    if (
      manifest.schema !== 1 ||
      manifest.id !== expected.id ||
      manifest.target !== expected.target
    )
      return null;
    for (const tool of ["ffmpeg", "ffprobe"]) {
      const file = join(
        directory,
        tool + (expected.target.startsWith("win32") ? ".exe" : ""),
      );
      const stat = await lstat(file);
      if (
        !stat.isFile() ||
        stat.size !== manifest.files[tool].size ||
        (await hashFile(file)) !== manifest.files[tool].sha256
      )
        return null;
    }
    return {
      ...manifest,
      ffmpegPath: join(
        directory,
        "ffmpeg" + (expected.target.startsWith("win32") ? ".exe" : ""),
      ),
      ffprobePath: join(
        directory,
        "ffprobe" + (expected.target.startsWith("win32") ? ".exe" : ""),
      ),
    };
  } catch {
    return null;
  }
}
const updateIntervalMs = 24 * 60 * 60 * 1000;
function matchesDescriptor(descriptor, target, channel) {
  return (
    descriptor &&
    /^[a-f0-9]{24}$/.test(descriptor.id) &&
    descriptor.target === target &&
    descriptor.channel === channel
  );
}
async function savePointer(pointer, descriptor) {
  const temporary = pointer + "." + randomUUID();
  try {
    await writeFile(temporary, JSON.stringify(descriptor));
    await rename(temporary, pointer);
  } finally {
    await rm(temporary, { force: true });
  }
}
function cachedResult(cached, descriptor) {
  return {
    ...cached,
    checkedAt: descriptor.checkedAt ?? null,
    lastCheckAt: descriptor.lastCheckAt ?? null,
    ...(descriptor.updateCheckError && {
      updateCheckError: descriptor.updateCheckError,
    }),
    cacheHit: true,
  };
}
export async function ensureRuntime(options = {}, dependencies = {}) {
  const config = settings(options),
    target = dependencies.target || variant();
  const now = dependencies.now || Date.now;
  options.signal?.throwIfAborted();
  const root = resolve(config.cacheDir, target);
  await mkdir(root, { recursive: true, mode: 0o700 });
  const release = await lock(root, options.signal);
  try {
    const preference = config.preferredRuntime;
    const selector = ["latest", "cached", "local"].includes(preference)
      ? "latest"
      : preference;
    const matchesPreference = (descriptor) =>
      selector === "latest" ||
      descriptor.id === selector ||
      (semver.validRange(selector) &&
        buildVersion(descriptor) &&
        semver.satisfies(buildVersion(descriptor), selector));
    const pointer = join(
      root,
      (selector === "latest"
        ? config.channel
        : createHash("sha256").update(selector).digest("hex").slice(0, 16) +
          "-" +
          config.channel) + ".json",
    );
    let previous;
    try {
      previous = JSON.parse(await readFile(pointer, "utf8"));
    } catch {
      /* Missing or damaged pointer requires an online lookup. */
    }
    let previousCached =
      matchesDescriptor(previous, target, config.channel) &&
      matchesPreference(previous)
        ? await valid(join(root, previous.id), previous)
        : null;
    const hadPointer = !!previousCached;
    if (!previousCached && (preference === "cached" || selector !== "latest")) {
      const entries = await readdir(root, { withFileTypes: true });
      const candidates = [];
      for (const entry of entries) {
        if (!entry.isDirectory() || !/^[a-f0-9]{24}$/.test(entry.name))
          continue;
        try {
          const candidate = JSON.parse(
            await readFile(join(root, entry.name, "manifest.json"), "utf8"),
          );
          if (
            matchesDescriptor(candidate, target, config.channel) &&
            matchesPreference(candidate)
          )
            candidates.push(candidate);
        } catch {}
      }
      candidates.sort(
        (a, b) =>
          (selector !== "latest" && buildVersion(a) && buildVersion(b)
            ? semver.rcompare(buildVersion(a), buildVersion(b))
            : 0) || (b.installedAt || "").localeCompare(a.installedAt || ""),
      );
      for (const candidate of candidates) {
        const hit = await valid(join(root, candidate.id), candidate);
        if (hit) {
          previous = candidate;
          previousCached = hit;
          break;
        }
      }
    }
    if (previousCached && (preference === "cached" || previous.id === selector))
      return cachedResult(previousCached, previous);
    if (config.offline) {
      if (!previous) throw new Error("No cached runtime is available offline.");
      if (!previousCached)
        throw new Error("Cached runtime is missing or damaged; rerun online.");
      return cachedResult(previousCached, previous);
    }
    const checked = Date.parse(previous?.lastCheckAt ?? previous?.checkedAt);
    const age = now() - checked;
    if (previousCached && hadPointer && age >= 0 && age < updateIntervalMs)
      return cachedResult(previousCached, previous);
    try {
      const discovered = await (dependencies.discover || discover)(
        target,
        config.channel,
        dependencies.fetcher,
        selector,
        { cacheDir: config.cacheDir, signal: options.signal },
      );
      if (
        !matchesDescriptor(discovered, target, config.channel) ||
        !matchesPreference(discovered)
      )
        throw new Error("Invalid provider build descriptor.");
      const checkedAt = new Date(now()).toISOString();
      const descriptor = { ...discovered, checkedAt, lastCheckAt: checkedAt };
      const directory = join(root, descriptor.id);
      const cached =
        previousCached && previous.id === descriptor.id
          ? previousCached
          : await valid(directory, descriptor);
      if (cached) {
        await savePointer(pointer, descriptor);
        return cachedResult(cached, descriptor);
      }
      const stage = join(root, ".download-" + randomUUID());
      await mkdir(stage, { mode: 0o700 });
      try {
        for (const [index, archive] of descriptor.archives.entries()) {
          const file = join(
            stage,
            `archive-${index}.` +
              (archive.name.endsWith(".zip") ? "zip" : "tar.xz"),
          );
          await download(archive, file, dependencies.fetcher, options.signal);
          await extract(file, stage, target, options.signal);
          await rm(file);
        }
        options.signal?.throwIfAborted();
        const files = {};
        for (const tool of ["ffmpeg", "ffprobe"]) {
          const file = join(
            stage,
            tool + (target.startsWith("win32") ? ".exe" : ""),
          );
          await chmod(file, 0o700);
          files[tool] = {
            size: (await lstat(file)).size,
            sha256: await hashFile(file),
          };
        }
        const manifest = {
          schema: 1,
          ...descriptor,
          installedAt: new Date(now()).toISOString(),
          files,
        };
        await writeFile(
          join(stage, "manifest.json"),
          JSON.stringify(manifest, null, 2),
        );
        await rm(directory, { recursive: true, force: true });
        await rename(stage, directory);
        await savePointer(pointer, descriptor);
        return { ...(await valid(directory, descriptor)), cacheHit: false };
      } finally {
        await rm(stage, { recursive: true, force: true });
      }
    } catch (error) {
      options.signal?.throwIfAborted();
      if (!previousCached) throw error;
      const fallback = {
        ...previous,
        lastCheckAt: new Date(now()).toISOString(),
        updateCheckError: error.message,
      };
      await savePointer(pointer, fallback);
      return cachedResult(previousCached, fallback);
    }
  } finally {
    await release();
  }
}
