import { createHash } from "node:crypto";
export async function request(url, fetcher = fetch) {
  const response = await fetcher(url, {
    signal: AbortSignal.timeout(60000),
    headers: { "User-Agent": "mcp-ffmpeg-runtime", Accept: "application/json" },
  });
  if (!response.ok)
    throw new Error(`Download metadata failed (${response.status}): ${url}`);
  return response;
}
export function checksum(text, name) {
  const line = text.split(/\r?\n/).find((l) => l.trim().endsWith(name));
  const hash = /^[a-f0-9]{64}/i.exec(line?.trim() || "")?.[0];
  if (!hash) throw new Error(`Missing SHA-256 for ${name}.`);
  return hash.toLowerCase();
}
export async function discover(target, channel, fetcher = fetch) {
  const [platform, arch] = target.split("-");
  if (platform === "darwin") {
    const base = "https://ffmpeg.martin-riedl.de";
    const response = await request(
      `${base}/redirect/latest/macos/${arch === "x64" ? "amd64" : arch}/${channel}/ffmpeg.zip`,
      fetcher,
    );
    await response.body?.cancel();
    const url = response.url;
    if (
      !/^https:\/\/ffmpeg\.martin-riedl\.de\/download\/macos\/(amd64|arm64)\/[^/]+\/ffmpeg\.zip$/.test(
        url,
      )
    )
      throw new Error("Unexpected macOS build redirect.");
    const archives = [];
    for (const tool of ["ffmpeg", "ffprobe"]) {
      const source = url.replace(/ffmpeg\.zip$/, tool + ".zip");
      const text = await (await request(source + ".sha256", fetcher)).text();
      archives.push({
        url: source,
        name: tool + ".zip",
        sha256: checksum(text, tool + ".zip"),
      });
    }
    return build({
      provider: "martin-riedl",
      target,
      channel,
      build: url.split("/").at(-2),
      archives,
    });
  }
  const repo = "BtbN/FFmpeg-Builds";
  const release = await (
    await request(
      `https://api.github.com/repos/${repo}/releases/latest`,
      fetcher,
    )
  ).json();
  const machine =
    (platform === "win32" ? "win" : "linux") +
    (arch === "x64" ? "64" : "arm64");
  const extension = platform === "win32" ? "zip" : "tar.xz";
  const candidates = release.assets.filter((a) =>
    new RegExp(
      `^ffmpeg-n[0-9.]+-latest-${machine}-gpl-[0-9.]+\\.${extension.replace(".", "\\.")}$`,
    ).test(a.name),
  );
  candidates.sort((a, b) =>
    a.name
      .match(/^ffmpeg-n([\d.]+)/)[1]
      .localeCompare(b.name.match(/^ffmpeg-n([\d.]+)/)[1], undefined, {
        numeric: true,
      }),
  );
  const asset =
    channel === "snapshot"
      ? release.assets.find(
          (a) => a.name === `ffmpeg-master-latest-${machine}-gpl.${extension}`,
        )
      : candidates.at(-1);
  const sums = release.assets.find((a) => a.name === "checksums.sha256");
  if (!asset || !sums) throw new Error(`No ${channel} build for ${target}.`);
  const sha256 = checksum(
    await (await request(sums.browser_download_url, fetcher)).text(),
    asset.name,
  );
  return build({
    provider: "BtbN",
    target,
    channel,
    build: asset.updated_at,
    archives: [{ url: asset.browser_download_url, name: asset.name, sha256 }],
  });
}
function build(data) {
  return {
    ...data,
    id: createHash("sha256")
      .update(JSON.stringify(data))
      .digest("hex")
      .slice(0, 24),
  };
}
