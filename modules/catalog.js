import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile, rename, rm } from "node:fs/promises";
import { resolve, join } from "node:path";
import { lock } from "./cache-lock.js";
import semver from "semver";
import { settings } from "./settings.js";
const day = 86400000;
const github = "https://github.com/FFmpeg-Builds/FFmpeg-Builds";
const mac = "https://ffmpeg.martin-riedl.de";
export async function request(url, fetcher = fetch, signal) {
  const response = await fetcher(url, {
    signal: AbortSignal.any([AbortSignal.timeout(60000), ...(signal ? [signal] : [])]),
    headers: { "User-Agent": "mcp-ffmpeg-runtime" },
  });
  if (!response.ok)
    throw new Error(`Download metadata failed (${response.status}): ${url}`);
  return response;
}
export function checksum(text, name) {
  const line = text.split(/\r?\n/).find((l) => l.trim().endsWith(name));
  const value = /^[a-f0-9]{64}/i.exec(line?.trim() || "")?.[0];
  if (!value) throw new Error(`Missing SHA-256 for ${name}.`);
  return value.toLowerCase();
}
export function buildVersion(build) {
  if (semver.valid(build.version)) return build.version;
  const text =
    build.versionLabel ||
    build.archives?.map((a) => a.name).join(" ") ||
    build.build ||
    "";
  const match = /(?:^|[_-])n?(\d+\.\d+(?:\.\d+)?)(?=[_-]|$)/.exec(text);
  return match ? semver.coerce(match[1])?.version : null;
}
function record(data) {
  return {
    ...data,
    id: createHash("sha256")
      .update(JSON.stringify(data))
      .digest("hex")
      .slice(0, 24),
  };
}
function links(html) {
  return [
    ...new Set(
      [...html.matchAll(/href="([^"]+)"/g)].map((m) =>
        m[1].replaceAll("&amp;", "&"),
      ),
    ),
  ];
}
async function githubBuilds(target, channel, fetcher, signal) {
  const [platform, arch] = target.split("-");
  const machine =
    (platform === "win32" ? "win" : "linux") +
    (arch === "x64" ? "64" : "arm64");
  const extension = platform === "win32" ? "zip" : "tar.xz";
  const pattern = new RegExp(
    `^ffmpeg-(.+)-${machine}-gpl(?:-[0-9.]+)?\\.${extension.replace(".", "\\.")}$`,
  );
  const builds = new Map();
  let page = 1;
  while (true) {
    if (page > 100)
      throw new Error("Provider catalog exceeds pagination limit.");
    const html = await (
      await request(`${github}/releases?page=${page}`, fetcher, signal)
    ).text();
    for (const href of links(html)) {
      const url = new URL(href, github);
      if (
        url.origin !== "https://github.com" ||
        !/^\/(?:BtbN|FFmpeg-Builds)\/FFmpeg-Builds\/releases\/download\//.test(
          url.pathname,
        )
      )
        continue;
      const parts = url.pathname.split("/"),
        tag = parts.at(-2),
        name = parts.at(-1),
        match = pattern.exec(name);
      if (!tag.startsWith("autobuild-") || !match) continue;
      const versionLabel = /^n(\d+\.\d+(?:\.\d+)?)(?:-\d+-g[a-f0-9]+)?$/.exec(
        match[1],
      )?.[1];
      if (
        (channel === "release" && !versionLabel) ||
        (channel === "snapshot" && !/^N-\d+-g[a-f0-9]+$/.test(match[1]))
      )
        continue;
      const data = record({
        provider: "BtbN",
        target,
        channel,
        version: versionLabel ? semver.coerce(versionLabel).version : null,
        versionLabel: versionLabel || match[1],
        build: tag,
        archives: [
          {
            url: url.href,
            name,
            checksumUrl: new URL("checksums.sha256", url).href,
          },
        ],
      });
      builds.set(data.id, data);
    }
    if (!new RegExp(`href="[^\"]*releases\\?page=${page + 1}"`).test(html))
      break;
    page++;
  }
  return [...builds.values()];
}
async function macBuilds(target, channel, fetcher, signal) {
  const arch = target.endsWith("-x64") ? "amd64" : "arm64";
  const html = await (
    await request(`${mac}/info/history/macos/${arch}/${channel}`, fetcher, signal)
  ).text();
  const builds = [];
  for (const href of links(html)) {
    const url = new URL(href, mac);
    if (url.origin !== mac) continue;
    const match = new RegExp(`^/info/detail/macos/${arch}/([^/]+)$`).exec(
      url.pathname,
    );
    if (!match) continue;
    const build = decodeURIComponent(match[1]),
      versionLabel = build.slice(build.indexOf("_") + 1);
    const version =
      channel === "release" && /^\d+\.\d+(?:\.\d+)?$/.test(versionLabel)
        ? semver.coerce(versionLabel)?.version
        : null;
    if (channel === "release" && !version) continue;
    const archives = ["ffmpeg", "ffprobe"].map((tool) => ({
      url: `${mac}/download/macos/${arch}/${encodeURIComponent(build)}/${tool}.zip`,
      name: tool + ".zip",
      checksumUrl: `${mac}/download/macos/${arch}/${encodeURIComponent(build)}/${tool}.zip.sha256`,
    }));
    builds.push(
      record({
        provider: "martin-riedl",
        target,
        channel,
        version,
        versionLabel,
        build,
        archives,
      }),
    );
  }
  return builds;
}
export async function getBuilds(options = {}, dependencies = {}) {
  const config = settings(options),
    target =
      options.target ||
      `${options.platform || process.platform}-${options.arch || process.arch}`;
  if (!/^(?:win32|darwin|linux)-(?:x64|arm64)$/.test(target))
    throw new Error("Catalog requires a supported platform target.");
  const root = resolve(config.cacheDir, "catalog");
  options.signal?.throwIfAborted();
  await mkdir(root, { recursive: true, mode: 0o700 });
  const pointer = join(root, `${target}-${config.channel}.json`),
    now = dependencies.now || Date.now;
  const unlock = await lock(root, options.signal);
  try {
    let previous;
    try {
      previous = JSON.parse(await readFile(pointer, "utf8"));
    } catch {}
    if (
      previous?.schema !== 1 ||
      previous.target !== target ||
      previous.channel !== config.channel ||
      !Array.isArray(previous.builds)
    )
      previous = null;
    const age = now() - Date.parse(previous?.lastCheckAt);
    if (previous && (config.offline || (age >= 0 && age < day))) {
      if (!config.offline && previous.error) throw new Error(previous.error);
      return previous.builds;
    }
    if (config.offline)
      throw new Error("No cached build catalog is available offline.");
    const save = async (value) => {
      const file = pointer + "." + randomUUID();
      try {
        await writeFile(file, JSON.stringify(value));
        await rename(file, pointer);
      } finally {
        await rm(file, { force: true });
      }
    };
    try {
      const builds = await (
        target.startsWith("darwin") ? macBuilds : githubBuilds
      )(target, config.channel, dependencies.fetcher, options.signal);
      if (!builds.length)
        throw new Error(
          "Provider catalog contains no builds for " + target + ".",
        );
      await save({
        schema: 1,
        target,
        channel: config.channel,
        lastCheckAt: new Date(now()).toISOString(),
        builds,
      });
      return builds;
    } catch (error) {
      options.signal?.throwIfAborted();
      if (!previous) throw error;
      await save({
        ...previous,
        lastCheckAt: new Date(now()).toISOString(),
        error: error.message,
      });
      throw error;
    }
  } finally {
    await unlock();
  }
}
export function selectBuild(builds, selector = "latest") {
  const candidates = builds.filter(
    (build) =>
      selector === "latest" ||
      (/^[a-f0-9]{24}$/.test(selector) && build.id === selector) ||
      (semver.validRange(selector) &&
        buildVersion(build) &&
        semver.satisfies(buildVersion(build), selector)),
  );
  candidates.sort((a, b) => {
    const av = buildVersion(a),
      bv = buildVersion(b);
    return (
      (av && bv ? semver.rcompare(av, bv) : 0) ||
      b.build.localeCompare(a.build, undefined, { numeric: true })
    );
  });
  if (!candidates.length)
    throw new Error(`No available FFmpeg build matches ${selector}.`);
  return candidates[0];
}
export async function discover(
  target,
  channel,
  fetcher = fetch,
  selector = "latest",
  options = {},
) {
  const builds = await getBuilds({ ...options, target, channel }, { fetcher });
  const selected = selectBuild(builds, selector);
  const archives = [];
  const sums = new Map();
  for (const archive of selected.archives) {
    if (!sums.has(archive.checksumUrl))
      sums.set(
        archive.checksumUrl,
        await (await request(archive.checksumUrl, fetcher, options.signal)).text(),
      );
    archives.push({
      ...archive,
      sha256: checksum(sums.get(archive.checksumUrl), archive.name),
    });
  }
  return { ...selected, archives };
}
