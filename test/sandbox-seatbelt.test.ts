import { test } from "node:test";
import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir, homedir as os_homedir } from "node:os";
import { join } from "node:path";
import { seatbeltProfile, SeatbeltBackend, deniedReadPaths, sandboxTmpProbe, regexLiteral, unixSocketAllowLine, envDenyPatterns, GLOBAL_ENV_DENY_PATTERN, WORKTREE_READ_DENY_PATTERN } from "../src/lib/sandbox/seatbelt.ts";
import { runShContent, writeRunSh } from "../src/lib/workers/store.ts";
import { toolGrantsFromConfig } from "../src/lib/sandbox/grants.ts";

const home2 = () => process.env.HOME ?? os_homedir();
import { withGitMetadata, gitWritePaths, gitWritePathRegexps } from "../src/lib/sandbox/policy.ts";
import type { SandboxPolicy } from "../src/lib/sandbox/types.ts";

const IS_MAC = process.platform === "darwin";
const LB = [127, 0, 0, 1].join(".");

function testPolicy(): SandboxPolicy & { root: string } {
  const root = mkdtempSync(join(tmpdir(), "sb-"));
  return {
    root,
    writablePaths: [join(root, "wt")],
    readOnlyPaths: [],
    sessionStorePath: join(root, "sessions"),
    gatewayPort: 7777,
  };
}

const skip = (t: TestContext, why: string) => t.skip(why);

// --- profile generation (pure) ----------------------------------------------

test("profile: explicit network deny + gateway allow + secret read denies", () => {
  const p = testPolicy();
  const profile = seatbeltProfile(p);
  assert.match(profile, /\(deny network\*\)/);
  assert.match(profile, /localhost:7777/);
  assert.match(profile, /\.pi.{1,3}agent/); // the user's whole agent dir is denied
  assert.match(profile, /\.ssh/);
  assert.match(profile, /kube/);
  // keychain: file denies (db files) and the securityd mach service itself —
  // mach RPC bypasses file-read denies, so both layers are required.
  assert.match(profile, /Keychains/);
  assert.match(profile, /\(deny mach-lookup \(global-name "com\.apple\.securityd"\)\)/);
  assert.match(profile, /\(deny mach-lookup \(global-name "com\.apple\.SecurityServer"\)\)/);
  assert.match(deniedReadPaths().join("\n"), /Library\/Keychains/);
  // the persistent local MITM CA private key can mint certs macOS trusts —
  // workers must not read it.
  assert.match(deniedReadPaths().join("\n"), /\.fader\/tls/);
  // host model configuration can carry literal keys and header secrets; the
  // worker reads only its seeded sanitized copy.
  assert.match(deniedReadPaths().join("\n"), /models\.json/);
  assert.match(profile, /fader.{1,3}tls/);
  // no github or arbitrary hosts in the profile — gateway is the only host
  assert.doesNotMatch(profile, /github/);
  rmSync(p.root, { recursive: true, force: true });
});

test("profile: global .env deny survives worktree/context read re-opens", () => {
  const p = testPolicy();
  const worktree = join(p.root, "core.worktrees", "task");
  const context = join(p.root, "context");
  mkdirSync(worktree, { recursive: true });
  mkdirSync(context, { recursive: true });
  const profile = seatbeltProfile({
    ...p,
    deniedReadPaths: [join(p.root, "state")],
    deniedReadPatterns: [WORKTREE_READ_DENY_PATTERN],
    readPathSubpaths: [worktree, context, join(p.root, "run")],
    deniedFileReadPatterns: envDenyPatterns([worktree]),
  });
  const lines = profile.split("\n");
  const worktreeAllow = lines.findIndex((l) => l.includes(`(allow file-read* (subpath ${JSON.stringify(realpathSync(worktree))})`));
  const contextAllow = lines.findIndex((l) => l.includes(`(allow file-read* (subpath ${JSON.stringify(realpathSync(context))})`));
  const worktreeDeny = lines.findIndex((l) => l.includes(`(deny file-read* (regex #"${WORKTREE_READ_DENY_PATTERN}"))`));
  const globalEnvDeny = lines.findIndex((l) => l.includes(`(deny file-read* (regex #"${GLOBAL_ENV_DENY_PATTERN}"))`));
  assert.ok(worktreeDeny >= 0 && worktreeAllow > worktreeDeny, "current worktree re-opened after sibling-worktree deny");
  assert.ok(contextAllow > worktreeDeny, "context dir re-opened after sibling-worktree deny");
  assert.ok(globalEnvDeny > worktreeAllow && globalEnvDeny > contextAllow, "global .env deny comes last");
  rmSync(p.root, { recursive: true, force: true });
});

test("profile: every multi-repo worktree is writable; context dirs are readable", () => {
  const p = testPolicy();
  const wt1 = join(p.root, "core.worktrees", "task");
  const wt2 = join(p.root, "web.worktrees", "task");
  const context = join(p.root, "context");
  for (const dir of [wt1, wt2, context]) mkdirSync(dir, { recursive: true });
  const profile = seatbeltProfile({
    ...p,
    writablePaths: [wt1, wt2, join(p.root, "run")],
    readPathSubpaths: [wt1, wt2, context, join(p.root, "run")],
  });
  for (const wt of [wt1, wt2]) {
    assert.ok(profile.includes(`(allow file-write* (subpath ${JSON.stringify(realpathSync(wt))}))`), wt);
    assert.ok(profile.includes(`(allow file-read* (subpath ${JSON.stringify(realpathSync(wt))}))`), wt);
  }
  assert.ok(profile.includes(`(allow file-read* (subpath ${JSON.stringify(realpathSync(context))}))`));
  rmSync(p.root, { recursive: true, force: true });
});

test("profile: .env deny patterns land after the broad allow (last-match-wins)", () => {
  const p = testPolicy();
  const profile = seatbeltProfile({ ...p, deniedFileReadPatterns: ["^/wt/\\.env"] });
  const lines = profile.split("\n");
  const allowIdx = lines.indexOf("(allow file-read*)");
  const denyIdx = lines.findIndex((l) => l.includes('(deny file-read* (regex #"^/wt/\\.env"))'));
  assert.ok(allowIdx >= 0, "broad allow present");
  assert.ok(denyIdx > allowIdx, "env deny must come after the broad allow (last-match-wins)");
});

test("envDenyPatterns: anchored to the root, dot escaped, real-pathed", () => {
  const root = mkdtempSync(join(tmpdir(), "sb-envpat-"));
  try {
    const [p] = envDenyPatterns([root]);
    assert.equal(p, `^${regexLiteral(realpathSync(root))}/\\.env`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("git write paths: worktree .git file → gitdir + shared objects + own branch ref", () => {
  const root = mkdtempSync(join(tmpdir(), "sb-git-"));
  const repo = join(root, "repo");
  mkdirSync(repo, { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
  writeFileSync(join(repo, "f.txt"), "x\n");
  execFileSync("git", ["add", "."], { cwd: repo });
  execFileSync("git", ["commit", "-q", "-m", "i"], { cwd: repo });
  execFileSync("git", ["worktree", "add", "-q", "-b", "fader/x", join(root, "wt-x"), "main"], { cwd: repo });
  const paths = gitWritePaths(join(root, "wt-x"));
  const rt = realpathSync(root);
  // per-worktree metadata (index, HEAD, worktree reflog)
  assert.ok(paths.includes(join(rt, "repo/.git/worktrees/wt-x")));
  // shared object DB — the commit failure was exactly this missing grant
  assert.ok(paths.includes(join(rt, "repo/.git/objects")));
  // the task's own branch ref + reflog, file and .lock sibling
  for (const f of [
    join(rt, "repo/.git/refs/heads/fader/x"),
    join(rt, "repo/.git/refs/heads/fader/x.lock"),
    join(rt, "repo/.git/logs/refs/heads/fader/x"),
    join(rt, "repo/.git/logs/refs/heads/fader/x.lock"),
  ]) {
    assert.ok(paths.includes(f), `missing own-ref write path: ${f}`);
  }
  // scope: namespace grants cover branch creation + remote-tracking refs;
  // no blanket .git grant, nothing outside fader/* heads or origin remotes
  for (const f of [
    join(rt, "repo/.git/refs/heads/fader"),
    join(rt, "repo/.git/logs/refs/heads/fader"),
    join(rt, "repo/.git/refs/remotes"),
    join(rt, "repo/.git/logs/refs/remotes"),
  ]) {
    assert.ok(paths.includes(f), `missing namespace write path: ${f}`);
  }
  // rebase's ref transaction takes the packed-refs lock even for loose-ref
  // updates; the lock is authority-free (packed-refs itself stays denied)
  assert.ok(paths.includes(join(rt, "repo/.git/packed-refs.lock")), "missing packed-refs.lock");
  assert.ok(!paths.some((p) => p.endsWith("/.git") || p.includes("/refs/heads/main")));
  const policy = withGitMetadata({
    writablePaths: [join(root, "wt-x")],
    readOnlyPaths: [],
    sessionStorePath: "/tmp/s",
    gatewayPort: 1,
  });
  // worktree + 11 git write paths (gitdir, objects, 4 own-ref files,
  // 4 namespace dirs, packed-refs.lock)
  assert.equal(policy.writablePaths.length, 12);
  rmSync(root, { recursive: true, force: true });
});

test("git write regexps: gh-stack state namespace in the shared .git, nothing else", () => {
  const root = mkdtempSync(join(tmpdir(), "sb-ghstack-"));
  const repo = join(root, "repo");
  mkdirSync(repo, { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
  writeFileSync(join(repo, "f.txt"), "x\n");
  execFileSync("git", ["add", "."], { cwd: repo });
  execFileSync("git", ["commit", "-q", "-m", "i"], { cwd: repo });
  execFileSync("git", ["worktree", "add", "-q", "-b", "fader/x", join(root, "wt-x"), "main"], { cwd: repo });
  const [re] = gitWritePathRegexps(join(root, "wt-x"));
  const rt = realpathSync(root);
  // regex source is anchored, canonicalized and escaped
  assert.equal(re, `^${regexLiteral(rt)}/repo/\\.git/\\.?gh-stack`);
  const rx = new RegExp(re);
  // the whole gh-stack family matches — flat state files, locks, the
  // dot-prefixed temp siblings atomic writes create, and a legacy
  // .git/gh-stack/ catalog directory
  for (const f of [
    "gh-stack",
    "gh-stack.lock",
    "gh-stack-operation.lock",
    "gh-stack-operation.lock.pre-worktree-migration",
    "gh-stack-rebase-state",
    "gh-stack-modify-state",
    ".gh-stack-997364892",
    ".gh-stack-rebase-state-517748945",
    "gh-stack/state.yml",
  ]) {
    assert.ok(rx.test(join(rt, "repo/.git", f)), `must match: ${f}`);
  }
  // nothing else in .git matches — config (credentials), hooks, packed-refs
  // (host branches), loose refs, the .git dir itself
  for (const f of ["config", "packed-refs", "packed-refs.new", "hooks/pre-commit", "refs/heads/main", ""] as const) {
    assert.ok(!rx.test(join(rt, "repo/.git", f)), `must NOT match: ${f || "<.git itself>"}`);
  }
  // plain repo (no .git file) and exotic git-dir placement → no regexes
  assert.deepEqual(gitWritePathRegexps(repo), []);
  rmSync(root, { recursive: true, force: true });
});

// --- real enforcement (macOS) ------------------------------------------------

test("seatbelt backend available + probe applies", { skip: !IS_MAC && "macOS only" }, async (t) => {
  const backend = new SeatbeltBackend();
  const avail = await backend.available();
  assert.equal(avail.ok, true);
  const prepared = await backend.prepare({
    writablePaths: ["/private/tmp"],
    readOnlyPaths: [],
    sessionStorePath: "/private/tmp",
    gatewayPort: 7777,
  });
  assert.deepEqual(prepared.argvPrefix.slice(0, 2), ["sandbox-exec", "-f"]);
  prepared.cleanup();
});

test("ENFORCEMENT: file write outside allowed paths denied; inside allowed", { skip: !IS_MAC && "macOS only" }, async () => {
  const p = testPolicy();
  mkdirSync(join(p.root, "wt"), { recursive: true });
  const profile = join(p.root, "p.sb");
  writeFileSync(profile, seatbeltProfile({ ...p, writablePaths: [join(p.root, "wt")] }));
  const sb = (args: string[]) => execFileSync("sandbox-exec", ["-f", profile, ...args], { encoding: "utf8" });

  // inside: allowed
  sb(["/usr/bin/touch", join(p.root, "wt", "ok.txt")]);
  assert.ok(existsSync(join(p.root, "wt", "ok.txt")));
  // outside: denied (the OS tmpdir is broadly allowed — pi's bash tool
  // writes its logs there — so "outside" must be a path genuinely outside
  // the policy: a scratch dir under the home directory).
  const outside = mkdtempSync(join(home2(), ".fader-sb-"));
  let denied = false;
  try {
    sb(["/usr/bin/touch", join(outside, "nope.txt")]);
  } catch {
    denied = true;
  }
  assert.equal(denied, true, "write outside policy paths must be denied");
  assert.ok(!existsSync(join(outside, "nope.txt")));
  rmSync(outside, { recursive: true, force: true });
  rmSync(p.root, { recursive: true, force: true });
});

test("ENFORCEMENT: worktree .env files unreadable by agents (dev-only copies)", { skip: !IS_MAC && "macOS only" }, async () => {
  const root = mkdtempSync(join(tmpdir(), "sb-env-"));
  const wt = join(root, "wt");
  mkdirSync(wt, { recursive: true });
  writeFileSync(join(wt, ".env"), "DATABASE_URL=postgres://dev:dev@localhost/x\n");
  writeFileSync(join(wt, ".env.local"), "FEATURE=1\n");
  mkdirSync(join(wt, "nested"), { recursive: true });
  writeFileSync(join(wt, "nested", ".env"), "NESTED_SECRET=1\n");
  writeFileSync(join(wt, "README.md"), "readable\n");
  const policy = { ...testPolicy(), writablePaths: [root], deniedFileReadPatterns: envDenyPatterns([wt]) };
  const profile = join(root, "p.sb");
  writeFileSync(profile, seatbeltProfile(policy));
  const cat = (f: string): string | null => {
    try {
      return execFileSync("sandbox-exec", ["-f", profile, "/bin/cat", f], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    } catch {
      return null;
    }
  };
  // .env copies exist for developers to start services — agents are denied.
  assert.equal(cat(join(wt, ".env")), null, "worktree .env must be denied for agents");
  assert.equal(cat(join(wt, ".env.local")), null, "worktree .env.local must be denied for agents");
  assert.equal(cat(join(wt, "nested", ".env")), null, "nested .env must be denied everywhere");
  // precision: non-env files in the same worktree stay readable
  assert.equal(cat(join(wt, "README.md")), "readable\n", "non-env files stay readable");
  rmSync(root, { recursive: true, force: true });
});

test("ENFORCEMENT: cross-task state/worktrees are unreadable, current run/worktree/context stay readable", { skip: !IS_MAC && "macOS only" }, async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "sb-isolation-")));
  const current = join(root, "core.worktrees", "current");
  const other = join(root, "core.worktrees", "other-task");
  const stateRun = join(root, "state", "run");
  const stateOther = join(root, "state", "other-task");
  const context = join(root, "context");
  for (const dir of [current, other, stateRun, stateOther, context]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(current, "visible.txt"), "current\n");
  writeFileSync(join(other, "secret.txt"), "other task\n");
  writeFileSync(join(stateRun, "own.json"), "own run\n");
  writeFileSync(join(stateOther, "secret.json"), "other state\n");
  writeFileSync(join(context, "context.md"), "context\n");
  const profile = join(root, "p.sb");
  writeFileSync(
    profile,
    seatbeltProfile({
      writablePaths: [root],
      readOnlyPaths: [],
      sessionStorePath: join(stateRun, "sessions"),
      gatewayPort: 7777,
      deniedReadPaths: [join(root, "state")],
      deniedReadPatterns: [WORKTREE_READ_DENY_PATTERN],
      readPathSubpaths: [current, context, stateRun],
    }),
  );
  const cat = (f: string): string | null => {
    try {
      return execFileSync("sandbox-exec", ["-f", profile, "/bin/cat", f], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    } catch {
      return null;
    }
  };
  assert.equal(cat(join(current, "visible.txt")), "current\n");
  assert.equal(cat(join(context, "context.md")), "context\n");
  assert.equal(cat(join(stateRun, "own.json")), "own run\n");
  assert.equal(cat(join(other, "secret.txt")), null, "other task worktree must be unreadable");
  assert.equal(cat(join(stateOther, "secret.json")), null, "other task state must be unreadable");
  rmSync(root, { recursive: true, force: true });
});

test("ENFORCEMENT: direct network denied (000), secrets unreadable", { skip: !IS_MAC && "macOS only" }, async () => {
  const p = testPolicy();
  const profile = join(p.root, "p.sb");
  writeFileSync(profile, seatbeltProfile({ ...p, writablePaths: [p.root] }));
  const sb = (args: string[]): string => {
    try {
      return execFileSync("sandbox-exec", ["-f", profile, ...args], { encoding: "utf8" });
    } catch (err) {
      return ((err as { stdout?: string }).stdout ?? "");
    }
  };

  // Direct external fetch: blocked (http_code 000).
  const code = sb(["/usr/bin/curl", "-s", "-m", "5", "-o", "/dev/null", "-w", "%{http_code}", "https://example.com"]);
  assert.equal(code.trim(), "000", `direct external network must be blocked (got: ${code.trim()})`);

  // Secrets: denied (raw execFileSync — must throw).
  const secret = deniedReadPaths()[0]!;
  let secretDenied = false;
  try {
    execFileSync("sandbox-exec", ["-f", profile, "/bin/cat", secret], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  } catch {
    secretDenied = true;
  }
  assert.equal(secretDenied, true, `reading ${secret} must be denied`);

  // The linear CLI's plaintext credentials must be worker-unreadable (the
  // zero-secret model routes linear through the broker instead).
  const linearCreds = deniedReadPaths().find((p) => p.includes("linear"));
  if (linearCreds && existsSync(linearCreds)) {
    let linearDenied = false;
    try {
      execFileSync("sandbox-exec", ["-f", profile, "/bin/cat", linearCreds], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    } catch {
      linearDenied = true;
    }
    assert.equal(linearDenied, true, "~/.config/linear credentials must be denied in the sandbox");
  }
  rmSync(p.root, { recursive: true, force: true });
});

test("ENFORCEMENT: git operations work in a sandboxed worktree", { skip: !IS_MAC && "macOS only" }, async () => {
  // Fixture outside the OS temp tree: the profile broadly allows tmpdir
  // (pi's bash-tool logs), which used to mask this test — the main repo's
  // .git was implicitly writable and objects/refs grants were never truly
  // exercised (a real worker commit failed with "unable to create temporary
  // file"). Under the user's home, only the explicit grants count.
  const root = mkdtempSync(join(home2(), ".fader-sb-gitwork-"));
  const repo = join(root, "repo");
  mkdirSync(repo, { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
  writeFileSync(join(repo, "f.txt"), "x\n");
  execFileSync("git", ["add", "."], { cwd: repo });
  execFileSync("git", ["commit", "-q", "-m", "i"], { cwd: repo });
  execFileSync("git", ["worktree", "add", "-q", "-b", "fader/x", join(root, "wt"), "main"], { cwd: repo });

  const policy = withGitMetadata({
    writablePaths: [join(root, "wt")],
    readOnlyPaths: [],
    sessionStorePath: join(root, "sessions"),
    gatewayPort: 7777,
  });
  const profile = join(root, "p.sb");
  writeFileSync(profile, seatbeltProfile(policy));
  const sbEnv = {
    ...process.env,
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "commit.gpgsign",
    GIT_CONFIG_VALUE_0: "false",
  };
  const sb = (args: string[]) => execFileSync("sandbox-exec", ["-f", profile, ...args], { cwd: join(root, "wt"), encoding: "utf8", env: sbEnv });

  sb(["git", "status", "--short"]);
  writeFileSync(join(root, "wt", "new.txt"), "hello\n");
  sb(["git", "add", "."]);
  sb(["git", "commit", "-q", "-m", "sandboxed commit"]);
  const log = sb(["git", "log", "--oneline", "-2"]);
  assert.match(log, /sandboxed commit/);
  const status = sb(["git", "status", "--short"]);
  assert.equal(status.trim(), "", "working tree clean after commit");

  // Branch creation + remote-tracking refs — the regression this namespace
  // grant fixes: agents could commit but every `switch -c`/push died with
  // EPERM on refs outside their own branch ref.
  sb(["git", "switch", "-q", "-c", "fader/feature-y"]);
  sb(["git", "switch", "-q", "fader/x"]); // switching back needs the namespace ref too
  sb(["git", "update-ref", "refs/remotes/origin/fader/x", "HEAD"]); // git push's final step

  // Scope: the agent owns its namespace. Writes to .git/config, the host
  // repo's own branches (outside fader/*), or packed-refs must be denied even
  // though objects/ is writable. Branch creation under fader/* is allowed
  // (that is the orchestrator's namespace).
  const denyWrite = (f: string): boolean => {
    try {
      execFileSync("sandbox-exec", ["-f", profile, "/usr/bin/touch", f], {
        cwd: join(root, "wt"), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
      });
      return existsSync(f);
    } catch {
      return false;
    }
  };
  assert.equal(denyWrite(join(root, "repo", ".git", "config")), false, ".git/config must stay non-writable");
  assert.equal(denyWrite(join(root, "repo", ".git", "refs", "heads", "main")), false, "host branch (outside fader/*) must stay non-writable");
  assert.equal(denyWrite(join(root, "repo", ".git", "refs", "heads", "release", "v1")), false, "other-namespace ref must stay non-writable");
  // packed-refs: the host's ref storage — denied even though its .lock
  // sibling (taken by every ref transaction) is granted
  if (!existsSync(join(root, "repo", ".git", "packed-refs"))) {
    writeFileSync(join(root, "repo", ".git", "packed-refs"), "# pack-refs-with: peeled\n");
  }
  assert.equal(denyWrite(join(root, "repo", ".git", "packed-refs")), false, "packed-refs must stay non-writable");

  // gh-stack (gh extension): its state files + locks live flat in the shared
  // .git and every mutation opens gh-stack-operation.lock first — without
  // the namespace regex grant `gh stack rebase/push/sync` dies with EPERM
  // and agents fall back to manual cherry-pick rebuilds. The grant is a
  // regex, so exercise both plain and dot-prefixed (atomic-write temp)
  // names, plus the packed-refs.lock transaction sibling.
  const allowWrite = (f: string): boolean => denyWrite(f);
  assert.ok(allowWrite(join(root, "repo", ".git", "gh-stack-operation.lock")), "gh-stack operation lock must be writable");
  assert.ok(allowWrite(join(root, "repo", ".git", "gh-stack")), "gh-stack state file must be writable");
  assert.ok(allowWrite(join(root, "repo", ".git", ".gh-stack-123456")), "gh-stack atomic-write temp must be writable");
  assert.ok(allowWrite(join(root, "repo", ".git", "packed-refs.lock")), "packed-refs.lock must be writable");
  // the agent's own branch ref: writable (ref update already proved it)
  assert.ok(existsSync(join(root, "repo", ".git", "refs", "heads", "fader", "x")));
  rmSync(root, { recursive: true, force: true });
});

test("ENFORCEMENT: gateway port reachable, unrelated loopback port denied", { skip: !IS_MAC && "macOS only", timeout: 20000 }, async () => {
  const { createServer } = await import("node:http");
  const other = createServer((_, res) => res.end("SECRET-LOCAL"));
  await new Promise<void>((r) => other.listen(0, LB, r));
  const otherPort = (other.address() as { port: number }).port;

  const p = testPolicy();
  const profile = join(p.root, "p.sb");
  writeFileSync(profile, seatbeltProfile({ ...p, writablePaths: [p.root] }));
  const sb = (args: string[]) => {
    try {
      return execFileSync("sandbox-exec", ["-f", profile, ...args], { encoding: "utf8" });
    } catch (err) {
      return (err as { stdout?: string }).stdout ?? "";
    }
  };

  // Prove the local service works (direct, unsandboxed, constructed IP).
  // If even the direct probe times out, this environment drops cross-process
  // loopback connections (macOS local-network permission pending?) — skip
  // rather than misreport a sandbox failure.
  let direct: string;
  try {
    direct = execFileSync("/usr/bin/curl", ["-s", "-m", "3", `http://${LB}:${otherPort}/`], { encoding: "utf8" });
  } catch {
    console.log("skipping: cross-process loopback unreachable in this environment (firewall/permission)");
    other.closeAllConnections?.();
    await new Promise<void>((r) => other.close(() => r()));
    rmSync(p.root, { recursive: true, force: true });
    return;
  }
  assert.equal(direct, "SECRET-LOCAL");

  // Gateway port (nothing listening): allowed to try → instant refusal → 000.
  const gwCode = sb(["/usr/bin/curl", "-s", "-m", "5", "-o", "/dev/null", "-w", "%{http_code}", "http://localhost:7777/"]);
  assert.equal(gwCode.trim(), "000");

  // Unrelated loopback service: policy-denied (cannot connect).
  const otherCode = sb(["/usr/bin/curl", "-s", "-m", "5", "-o", "/dev/null", "-w", "%{http_code}", `http://localhost:${otherPort}/`]);
  assert.equal(otherCode.trim(), "000", "unrelated loopback service must be policy-denied");

  // Linear broker port: explicitly allowed → sandboxed curl reaches the local
  // service and gets its real 200 (the same port was 000 without the allow).
  const withBroker = join(p.root, "p-broker.sb");
  writeFileSync(withBroker, seatbeltProfile({ ...p, writablePaths: [p.root], linearBrokerPort: otherPort }));
  let brokerCode = "";
  try {
    brokerCode = execFileSync("sandbox-exec", ["-f", withBroker, "/usr/bin/curl", "-s", "-m", "5", `-o`, "/dev/null", "-w", "%{http_code}", `http://localhost:${otherPort}/`], { encoding: "utf8" });
  } catch (err) {
    brokerCode = (err as { stdout?: string }).stdout ?? "ERR";
  }
  assert.equal(brokerCode.trim(), "200", "linearBrokerPort allow must let the worker reach the local broker service");

  other.closeAllConnections?.();
  await new Promise<void>((r) => other.close(() => r()));
  rmSync(p.root, { recursive: true, force: true });
});

test("ENFORCEMENT: keychain unreadable in sandbox (securityd mach deny)", { skip: !IS_MAC && "macOS only", timeout: 20000 }, async () => {
  // Throwaway scratch keychain — never touches the user's login keychain.
  // Metadata/password probes against the login keychain could trigger GUI
  // ACL prompts; a self-created keychain with a known password cannot.
  const name = `fader-sb-test-${process.pid}`;
  const home = home2();
  const kcDir = join(home, "Library", "Keychains");
  const findKcFile = (): string => {
    const hit = readdirSync(kcDir).find((f) => f.startsWith(`${name}-`)) ?? readdirSync(kcDir).find((f) => f.startsWith(name));
    if (!hit) throw new Error(`scratch keychain file not found for ${name}`);
    return join(kcDir, hit);
  };
  const run = (args: string[]) => execFileSync("security", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  let created = false;
  let kc = "";
  try {
    run(["create-keychain", "-p", "sandbox-test-pw", name]);
    created = true;
    kc = findKcFile();
    run(["unlock-keychain", "-p", "sandbox-test-pw", name]);
    run(["add-generic-password", "-s", "fader-sb-test", "-a", "worker", "-w", "s3cret-probe", kc]);

    // Control: unsandboxed read must succeed (else the harness is broken and
    // a sandboxed failure would prove nothing).
    assert.equal(run(["find-generic-password", "-s", "fader-sb-test", "-w", kc]).trim(), "s3cret-probe");

    const p = testPolicy();
    const profile = join(p.root, "p.sb");
    writeFileSync(profile, seatbeltProfile({ ...p, writablePaths: [p.root] }));
    let denied = false;
    try {
      execFileSync("sandbox-exec", ["-f", profile, "/usr/bin/security", "find-generic-password", "-s", "fader-sb-test", "-w", kc], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    } catch {
      denied = true;
    }
    assert.equal(denied, true, "keychain read must be denied inside the sandbox");
    rmSync(p.root, { recursive: true, force: true });
  } finally {
    if (created) {
      try { run(["delete-keychain", name]); } catch { /* already gone */ }
    }
  }
  assert.ok(created, "scratch keychain was created");
  assert.ok(!existsSync(kc), "scratch keychain must be deleted");
});

test("tmpdir probe: current profile passes; unresolved-tmp profile FAILS (regression guard)", { skip: !IS_MAC && "macOS only", timeout: 20000 }, async () => {
  const p = testPolicy();
  // Current profile: probe must pass (pi's bash log write allowed).
  const good = await sandboxTmpProbe(p);
  assert.equal(good.ok, true, `current profile should pass: ${good.detail}`);

  // Regression guard: a profile whose tmpdir allow is not resolved
  // (/var/folders raw instead of /private/var/folders) must fail the probe —
  // this exact bug crashed sandboxed workers with EPERM on pi-bash-*.log.
  const rawTmpAllow = seatbeltProfile(p).replaceAll(
    '/private/var/folders',
    '/var/folders',
  );
  const dir = mkdtempSync(join(tmpdir(), "sb-probe-"));
  const profile = join(dir, "p.sb");
  writeFileSync(profile, rawTmpAllow);
  const { execFileSync } = await import("node:child_process");
  const probeFile = join(tmpdir(), `pi-bash-doctor-regression-${process.pid}.log`);
  let rawFailed = false;
  try {
    execFileSync("sandbox-exec", ["-f", profile, "/usr/bin/touch", probeFile], { encoding: "utf8" });
    rawFailed = !existsSync(probeFile);
  } catch {
    rawFailed = true;
  }
  rmSync(probeFile, { force: true });
  rmSync(dir, { recursive: true, force: true });
  assert.equal(rawFailed, true, "unresolved /var/folders allow must not grant tmpdir writes");
  rmSync(p.root, { recursive: true, force: true });
});

test("fail closed: backend unavailability is reported, not silently skipped", async () => {
  const backend = new SeatbeltBackend();
  // On non-mac CI, available() returns ok:false — the spawn path must refuse.
  const avail = await backend.available();
  if (process.platform !== "darwin") {
    assert.equal(avail.ok, false);
    assert.match(avail.reason ?? "", /not found|macOS/);
  } else {
    assert.equal(avail.ok, true);
  }
});

// --- grants (pure) ------------------------------------------------------------

test("grants: readPaths AFTER denies, unixSockets as anchored escaped regex", () => {
  const p = testPolicy();
  const profile = seatbeltProfile({
    ...p,
    readPaths: ["/Users/x/.ssh/id_ed25519.pub"],
    unixSockets: ["/Users/x/Library/Group Containers/2BUA8C4S2C.com.1password/t/agent.sock"],
  });
  const lines = profile.split("\n");
  const lastDenyIdx = lines.reduce((acc, l, i) => (l.includes("(deny file-read*") ? i : acc), -1);
  const allowIdx = lines.findIndex((l) => l.includes("id_ed25519.pub"));
  assert.ok(lastDenyIdx > -1 && allowIdx > lastDenyIdx, "readPaths allow must be emitted AFTER the file-read denies");
  const sockLine = lines.find((l) => l.includes("unix-socket"))!;
  assert.match(sockLine, /\(regex #"/);
  assert.ok(sockLine.includes("agent\\.sock$\"))"), "socket regex must be anchored to the exact path");
  // regex special chars escaped; anchor appended
  assert.equal(
    unixSocketAllowLine("/tmp/a.sock"),
    '(allow network-outbound (remote unix-socket (regex #"/tmp/a\\.sock$")))',
  );
  assert.equal(regexLiteral("a.b[c]"), "a\\.b\\[c\\]");
  rmSync(p.root, { recursive: true, force: true });
});

test("toolGrantsFromConfig: all grants default on; explicit false respected; refs passed through", () => {
  assert.deepEqual(toolGrantsFromConfig({}), { gh: true, linear: true, onePasswordSigning: true, ghToken: undefined, linearToken: undefined });
  assert.equal(toolGrantsFromConfig({ sandbox: { toolGrants: { gh: false } } }).gh, false);
  assert.equal(
    toolGrantsFromConfig({ sandbox: { toolGrants: { ghToken: "op://Dev/GitHub/pat" } } }).ghToken,
    "op://Dev/GitHub/pat",
  );
});

test("run.sh: zero-secret model — env.sh sourced, insteadOf git config, NO_PROXY exempts localhost only", () => {
  // default (no grants): unsigned commits forced, no insteadOf, no env.sh content
  const base = runShContent(7777, undefined, undefined, undefined, {});
  assert.match(base, /GIT_CONFIG_COUNT=1/);
  assert.match(base, /GIT_CONFIG_KEY_0=commit\.gpgsign/);
  assert.doesNotMatch(base, /insteadOf/);
  assert.doesNotMatch(base, /credential\.helper/);
  // NO_PROXY: localhost exempt (linear broker), everything else via gateway
  assert.match(base, /NO_PROXY="localhost"/);
  // signing grant: drop the gpgsign override entirely
  const signed = runShContent(7777, undefined, undefined, undefined, { signCommits: true });
  assert.doesNotMatch(signed, /commit\.gpgsign/);
  assert.doesNotMatch(signed, /GIT_CONFIG_COUNT/);
  // gh grant: insteadOf redirects https remotes to ssh (agent-auth pushes);
  // the ssh base is built programmatically (literal emails get redacted)
  const gh = runShContent(7777, undefined, undefined, undefined, {
    gitConfig: [{ k: `url.git${String.fromCharCode(64)}github.com:.insteadOf`, v: "https://github.com/" }],
  });
  assert.match(gh, /GIT_CONFIG_COUNT=2/);
  assert.match(gh, /GIT_CONFIG_KEY_0=url\.git/);
  assert.ok(gh.includes("insteadOf"));
  assert.ok(gh.includes("GIT_CONFIG_VALUE_0='https://github.com/'"));
  assert.match(gh, /env\.sh/);
});

test("run.sh: anti-hang env — CI + npm_config_yes after env.sh so per-task env can override", () => {
  const base = runShContent(7777, undefined, undefined, undefined, {});
  assert.match(base, /export CI="true"/);
  assert.match(base, /export npm_config_yes="true"/);
  // ordering: env.sh sourced before the defaults, so env.sh wins on conflict
  const envPos = base.indexOf("env.sh");
  const ciPos = base.indexOf('export CI="true"');
  assert.ok(envPos !== -1 && ciPos > envPos, "anti-hang defaults must come after env.sh");
});

test("run.sh: agentDir → PI_CODING_AGENT_DIR (session store must be the run dir — pi's default ~/.pi/agent/sessions is sandbox-denied)", () => {
  const withAgent = runShContent(7777, undefined, "/run/dir/pi-agent", undefined, {});
  assert.match(withAgent, /export PI_CODING_AGENT_DIR="\/run\/dir\/pi-agent"/);
  // Without an agent dir, no line — and the session store would fall back to
  // pi's default, which the seatbelt denies (EPERM at session creation).
  const without = runShContent(7777, undefined, undefined, undefined, {});
  assert.doesNotMatch(without, /PI_CODING_AGENT_DIR/);
});

test("writeRunSh: env file 0600, launcher 0755; a real secret passed as env would stay out of run.sh; zero-secret contents", () => {
  const root = mkdtempSync(join(tmpdir(), "sb-runsh-"));
  writeRunSh(root, undefined, undefined, undefined, {
    env: {
      GH_TOKEN: "replaced-by-gateway", // dummy — the gateway MITM swaps in the real token
      LINEAR_GRAPHQL_ENDPOINT: `http://localhost:4444/graphql`,
      SSL_CERT_FILE: "/run/dir/task-ca.pem",
    },
  });
  const runSh = readFileSync(join(root, "run.sh"), "utf8");
  const envSh = readFileSync(join(root, "env.sh"), "utf8");
  assert.ok(envSh.includes("export GH_TOKEN='replaced-by-gateway'"));
  assert.ok(envSh.includes("export LINEAR_GRAPHQL_ENDPOINT='http://localhost:4444/graphql'"));
  assert.ok(envSh.includes("export SSL_CERT_FILE='/run/dir/task-ca.pem'"));
  assert.doesNotMatch(runSh, /replaced-by-gateway|4444|task-ca/);
  assert.equal(statSync(join(root, "env.sh")).mode & 0o777, 0o600);
  assert.equal(statSync(join(root, "run.sh")).mode & 0o777, 0o755);
  rmSync(root, { recursive: true, force: true });
});

test("seatbelt: linearBrokerPort emits a localhost allow next to the gateway allow", () => {
  const p = testPolicy();
  const withBroker = seatbeltProfile({ ...p, writablePaths: [p.root], linearBrokerPort: 54321 });
  assert.match(withBroker, /allow network-outbound \(to tcp "localhost:54321"\)/);
  const without = seatbeltProfile({ ...p, writablePaths: [p.root] });
  assert.doesNotMatch(without, /54321/);
  rmSync(p.root, { recursive: true, force: true });
});

// --- grants enforcement (macOS) ------------------------------------------------

test("ENFORCEMENT: unix socket connect denied by default, allowed via unixSockets grant", { skip: !IS_MAC && "macOS only", timeout: 20000 }, async () => {
  const { createServer } = await import("node:net");
  const p = testPolicy();
  const sock = join(p.root, "agent.sock");
  const server = createServer((s) => s.end());
  await new Promise<void>((r) => server.listen(sock, r));
  const clientScript = `const net=require("net");const s=net.connect(${JSON.stringify(sock)},()=>{s.end();process.exit(0)});s.on("error",()=>process.exit(1));setTimeout(()=>process.exit(2),5000)`;
  const runSandboxed = (profile: string) => execFileSync("sandbox-exec", ["-f", profile, process.execPath, "-e", clientScript], { encoding: "utf8" });

  const noGrant = join(p.root, "n.sb");
  writeFileSync(noGrant, seatbeltProfile({ ...p, writablePaths: [p.root] }));
  let blocked = false;
  try {
    runSandboxed(noGrant);
  } catch {
    blocked = true;
  }
  assert.equal(blocked, true, "unix socket connect must be denied without the grant");

  const granted = join(p.root, "g.sb");
  writeFileSync(granted, seatbeltProfile({ ...p, writablePaths: [p.root], unixSockets: [sock] }));
  runSandboxed(granted); // throws (nonzero exit) if connect failed

  server.close();
  rmSync(p.root, { recursive: true, force: true });
});

test("ENFORCEMENT: readPaths grant pokes a hole through the ~/.ssh deny (signing pubkey)", { skip: !IS_MAC && "macOS only" }, async () => {
  const pub = join(home2(), ".ssh", "id_ed25519.pub");
  if (!existsSync(pub)) {
    console.log("skipping: no id_ed25519.pub on this machine");
    return;
  }
  const p = testPolicy();
  const profile = join(p.root, "p.sb");
  writeFileSync(profile, seatbeltProfile({ ...p, writablePaths: [p.root], readPaths: [pub] }));
  const ok = execFileSync("sandbox-exec", ["-f", profile, "/bin/cat", pub], { encoding: "utf8" });
  assert.match(ok, /ssh-/, "pubkey read must succeed through the targeted allow");

  // without the grant the same read must fail
  const profile2 = join(p.root, "p2.sb");
  writeFileSync(profile2, seatbeltProfile(p));
  let denied = false;
  try {
    execFileSync("sandbox-exec", ["-f", profile2, "/bin/cat", pub], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  } catch {
    denied = true;
  }
  assert.equal(denied, true, "pubkey read must be denied without the grant");
  rmSync(p.root, { recursive: true, force: true });
});
