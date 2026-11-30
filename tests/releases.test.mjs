import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import { resolve, join } from "node:path";
import { nextVersion, pendingSources, assignedRelease, releaseAll } from "../scripts/automatic-release.mjs";

test("release increments are explicit and allocated beyond every existing stable tag", () => {
  const versions = ["0.1.12", "0.1.9", "0.1.13", "invalid", "1.0.0-next.1"];
  assert.equal(nextVersion(versions), "0.1.14");
  assert.equal(nextVersion(versions, "minor"), "0.2.0");
  assert.equal(nextVersion(versions, "major"), "1.0.0");
  assert.throws(() => nextVersion(versions, "skip"));
  assert.throws(() => nextVersion([]));
});

test("the automatic publisher resumes one failed version then releases every queued commit", { timeout: 30000 }, async () => {
  await mkdir(".tmp", { recursive: true });
  const directory = await mkdtemp(resolve(".tmp", "release-flow-"));
  const repo = join(directory, "repo"), remote = join(directory, "remote.git");
  const git = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const previousEnv = { ...process.env }, previousFetch = globalThis.fetch;
  try {
    await mkdir(repo); git("init", "-b", "main"); git("init", "--bare", remote);
    git("config", "user.name", "Release Test"); git("config", "user.email", "test@example.invalid");
    git("config", "commit.gpgsign", "false"); git("config", "core.hooksPath", join(directory, "no-hooks"));
    await writeFile(join(repo, "package.json"), JSON.stringify({ name: "fixture", version: "0.1.12" }));
    await writeFile(join(repo, "package-lock.json"), JSON.stringify({ version: "0.1.12", packages: { "": { version: "0.1.12" } } }));
    git("add", "."); git("commit", "-m", "Baseline"); const base = git("rev-parse", "HEAD");
    await writeFile(join(repo, "README.md"), "Documentation\n"); git("add", "."); git("commit", "-m", "Document usage"); const first = git("rev-parse", "HEAD");
    await writeFile(join(repo, "outside-package.txt"), "Maintenance\n"); git("add", "."); git("commit", "-m", "Maintain data"); const second = git("rev-parse", "HEAD");
    git("remote", "add", "origin", remote); git("push", "-u", "origin", "main");
    const fakeNpm = join(directory, "npm.cjs"), attempts = join(directory, "attempts.jsonl"), failed = join(directory, "failed");
    await writeFile(fakeNpm, `const fs=require('node:fs');const args=process.argv.slice(2);const pkg=JSON.parse(fs.readFileSync('package.json'));
      if(args[0]==='version'){pkg.version=args[1];fs.writeFileSync('package.json',JSON.stringify(pkg));const lock=JSON.parse(fs.readFileSync('package-lock.json'));lock.version=args[1];lock.packages[''].version=args[1];fs.writeFileSync('package-lock.json',JSON.stringify(lock));}
      if(args[1]==='release:publish'){fs.appendFileSync(${JSON.stringify(attempts)},JSON.stringify({version:pkg.version})+'\\n');if(!fs.existsSync(${JSON.stringify(failed)})){fs.writeFileSync(${JSON.stringify(failed)},'');process.exit(9);}}
    `);
    const releases = new Map();
    globalThis.fetch = async (url, init) => {
      if (init.method === "POST") { const body = JSON.parse(init.body); releases.set(body.tag_name, body); return Response.json(body); }
      const tag = new URL(url).pathname.split("/").at(-1);
      return releases.has(tag) ? Response.json(releases.get(tag)) : Response.json({}, { status: 404 });
    };
    Object.assign(process.env, { GITHUB_ACTIONS: "true", GITHUB_TOKEN: "fixture-token", GITHUB_REPOSITORY: "fixture/repo", npm_execpath: fakeNpm });
    await assert.rejects(releaseAll(repo, { base }));
    const assigned = assignedRelease(repo, first);
    assert.equal(assigned.version, "0.1.13"); assert.equal(assignedRelease(repo, second), null);
    await releaseAll(repo, { base });
    assert.deepEqual(assignedRelease(repo, first), assigned);
    assert.equal(assignedRelease(repo, second).version, "0.1.14");
    assert.equal(git("rev-parse", "origin/main"), second);
    assert.deepEqual((await readFile(attempts, "utf8")).trim().split("\n").map(JSON.parse).map((entry) => entry.version), ["0.1.13", "0.1.13", "0.1.14"]);
    assert.deepEqual([...releases.keys()], ["v0.1.13", "v0.1.14"]);
    await releaseAll(repo, { base });
    assert.equal((await readFile(attempts, "utf8")).trim().split("\n").length, 3);
  } finally {
    globalThis.fetch = previousFetch;
    for (const name of Object.keys(process.env)) if (!(name in previousEnv)) delete process.env[name];
    Object.assign(process.env, previousEnv);
    await rm(directory, { recursive: true, force: true });
  }
});

test("a multi-commit push includes documentation and retry reuses the durable source assignment", async () => {
  await mkdir(".tmp", { recursive: true });
  const directory = await mkdtemp(resolve(".tmp", "release-"));
  const git = (...args) => execFileSync("git", args, { cwd: directory, encoding: "utf8" }).trim();
  try {
    git("init", "-b", "main"); git("config", "user.name", "Release Test"); git("config", "user.email", "test@example.invalid");
    await writeFile(join(directory, "package.json"), JSON.stringify({ name: "fixture", version: "0.1.12" }));
    git("add", "."); git("commit", "-m", "Baseline"); const base = git("rev-parse", "HEAD");
    await writeFile(join(directory, "README.md"), "Documentation change\n");
    git("add", "."); git("commit", "-m", "Update documentation"); const first = git("rev-parse", "HEAD");
    await writeFile(join(directory, "outside-package.txt"), "Outside package allowlist\n");
    git("add", "."); git("commit", "-m", "Update maintenance data"); const second = git("rev-parse", "HEAD");
    assert.deepEqual(pendingSources(directory, base, "main"), [first, second]);
    assert.equal(assignedRelease(directory, first), null);
    git("checkout", "--detach", first);
    await writeFile(join(directory, "package.json"), JSON.stringify({ name: "fixture", version: "0.1.13" }));
    git("add", "."); git("commit", "-m", "Release v0.1.13"); const release = git("rev-parse", "HEAD");
    git("tag", "v0.1.13"); git("tag", `release-source-${first}`);
    assert.deepEqual(assignedRelease(directory, first), { commit: release, version: "0.1.13" });
    assert.equal(assignedRelease(directory, first).version, "0.1.13");
    assert.equal(nextVersion(["0.1.12", assignedRelease(directory, first).version]), "0.1.14");
    assert.deepEqual(pendingSources(directory, base, "main"), [first, second]);
    git("tag", "-d", "v0.1.13"); git("tag", "v0.1.13", second);
    assert.throws(() => assignedRelease(directory, first), /does not match/);
    if (process.env.GITHUB_ACTIONS !== "true") await assert.rejects(releaseAll(directory), /GitHub Actions/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
