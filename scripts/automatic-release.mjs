import { execFileSync } from "node:child_process";
import { readFile, mkdir } from "node:fs/promises";
import { resolve, join } from "node:path";
import { pathToFileURL } from "node:url";

// Every source commit on the release branch receives an assigned release.
export const baseline = null;
const git = (cwd, ...args) =>
  execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
export function nextVersion(versions, bump = "patch") {
  if (!["patch", "minor", "major"].includes(bump))
    throw new Error("Invalid release increment.");
  const tuples = versions
    .filter((value) => /^\d+\.\d+\.\d+$/.test(value))
    .map((value) => value.split(".").map(Number));
  if (!tuples.length) throw new Error("No stable version baseline.");
  const [major, minor, patch] = tuples.sort(
    (a, b) => b[0] - a[0] || b[1] - a[1] || b[2] - a[2],
  )[0];
  return bump === "major"
    ? `${major + 1}.0.0`
    : bump === "minor"
      ? `${major}.${minor + 1}.0`
      : `${major}.${minor}.${patch + 1}`;
}

export function pendingSources(cwd, base = baseline, head = "origin/main") {
  if (base) git(cwd, "merge-base", "--is-ancestor", base, head);
  return git(
    cwd,
    "rev-list",
    "--reverse",
    "--topo-order",
    base ? `${base}..${head}` : head,
  )
    .split("\n")
    .filter(Boolean);
}

export function assignedRelease(cwd, source) {
  const marker = `release-source-${source}`;
  const exists = execFileSync("git", ["tag", "--list", marker], {
    cwd,
    encoding: "utf8",
  }).trim();
  if (!exists) return null;
  const commit = git(cwd, "rev-parse", `${marker}^{commit}`);
  if (git(cwd, "rev-parse", `${commit}^`) !== source)
    throw new Error("Release marker has a different source.");
  const version = JSON.parse(
    git(cwd, "show", `${commit}:package.json`),
  ).version;
  if (git(cwd, "rev-parse", `v${version}^{commit}`) !== commit)
    throw new Error("Version tag does not match the assigned release.");
  return { commit, version };
}

async function api(path, init = {}) {
  const response = await fetch(
    `https://api.github.com/repos/${process.env.GITHUB_REPOSITORY}${path}`,
    {
      ...init,
      headers: {
        Authorization: `Bearer ${process.env.GITHUB_TOKEN}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        ...init.headers,
      },
    },
  );
  if (response.status === 404 && !init.method) return null;
  if (!response.ok)
    throw new Error(`GitHub ${response.status} for release operation.`);
  return response.json();
}

export async function releaseAll(
  cwd = process.cwd(),
  { base = baseline } = {},
) {
  if (
    process.env.GITHUB_ACTIONS !== "true" ||
    !process.env.GITHUB_TOKEN ||
    !process.env.npm_execpath
  )
    throw new Error(
      "Automatic releases must run in GitHub Actions with npm available.",
    );
  git(
    cwd,
    "fetch",
    "origin",
    "refs/heads/main:refs/remotes/origin/main",
    "--tags",
  );
  git(cwd, "config", "user.name", "github-actions[bot]");
  git(
    cwd,
    "config",
    "user.email",
    "41898282+github-actions[bot]@users.noreply.github.com",
  );
  await mkdir(join(cwd, ".tmp", "automatic-releases"), { recursive: true });
  for (const source of pendingSources(cwd, base)) {
    let assigned = assignedRelease(cwd, source);
    if (assigned && (await api(`/releases/tags/v${assigned.version}`)))
      continue;
    const directory = resolve(cwd, ".tmp", "automatic-releases", source);
    git(
      cwd,
      "worktree",
      "add",
      "--detach",
      directory,
      assigned?.commit ?? source,
    );
    try {
      if (!assigned) {
        const pkg = JSON.parse(
          await readFile(join(directory, "package.json"), "utf8"),
        );
        const message = git(cwd, "log", "-1", "--format=%B", source);
        const instructions = [
          ...message.matchAll(/^Release-Bump:\s*(\S+)\s*$/gm),
        ];
        if (instructions.length > 1)
          throw new Error(
            "Use one Release-Bump instruction per source commit.",
          );
        const tags = git(cwd, "tag", "--list", "v*")
          .split("\n")
          .map((tag) => tag.slice(1));
        const version = nextVersion(
          [...tags, pkg.version],
          instructions[0]?.[1] ?? "patch",
        );
        execFileSync(
          process.execPath,
          [
            process.env.npm_execpath,
            "version",
            version,
            "--no-git-tag-version",
            "--ignore-scripts",
          ],
          { cwd: directory, stdio: "inherit" },
        );
        git(directory, "add", "package.json", "package-lock.json");
        git(
          directory,
          "-c",
          "core.hooksPath=/dev/null",
          "commit",
          "-m",
          `Release v${version} from ${source}`,
        );
        const commit = git(directory, "rev-parse", "HEAD");
        git(cwd, "tag", `v${version}`, commit);
        git(cwd, "tag", `release-source-${source}`, commit);
        git(
          cwd,
          "push",
          "--atomic",
          "origin",
          `refs/tags/v${version}`,
          `refs/tags/release-source-${source}`,
        );
        assigned = { commit, version };
      }
      execFileSync(process.execPath, [process.env.npm_execpath, "ci"], {
        cwd: directory,
        stdio: "inherit",
      });
      execFileSync(
        process.execPath,
        [process.env.npm_execpath, "run", "release:prepare"],
        { cwd: directory, stdio: "inherit" },
      );
      const pkg = JSON.parse(
        await readFile(join(directory, "package.json"), "utf8"),
      );
      execFileSync(
        process.execPath,
        [process.env.npm_execpath, "run", "release:publish"],
        {
          cwd: directory,
          stdio: "inherit",
          env: {
            ...process.env,
            RELEASE_TAG: `v${assigned.version}`,
            RELEASE_PRERELEASE: "false",
            PACKAGE_ARCHIVE: join(
              ".tmp",
              "releases",
              `${pkg.name}-${assigned.version}.tgz`,
            ),
          },
        },
      );
      await api("/releases", {
        method: "POST",
        body: JSON.stringify({
          tag_name: `v${assigned.version}`,
          name: `v${assigned.version}`,
          body: `Source commit: ${source}\n\n${git(cwd, "log", "-1", "--format=%s", source)}`,
          draft: false,
          prerelease: false,
        }),
      });
      console.log(`Released ${source} as ${assigned.version}.`);
    } finally {
      git(cwd, "worktree", "remove", "--force", directory);
    }
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  await releaseAll();
}
