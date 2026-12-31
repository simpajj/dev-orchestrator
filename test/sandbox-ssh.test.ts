import { test } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { githubHostKeyEntries, writeSshConfig } from "../src/lib/sandbox/ssh.ts";

test("writeSshConfig: minimal per-run config — proxy via gateway, agent socket, pinned host keys", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fader-ssh-"));
  try {
    const keys = "github.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkWzko0q8L2URvjbJe9SEGFTcJLM+ymizCzHID\n";
    const ssh = await writeSshConfig(dir, 64094, "/Users/u/Library/Group Containers/x.com.1password/t/agent.sock", { keys });
    assert.ok(ssh, "config written when host keys pin");
    const cfg = readFileSync(ssh.config, "utf8");
    // github.com only — no other hosts, no host ~/.ssh reads
    assert.match(cfg, /^Host github\.com$/m);
    assert.match(cfg, /User git/);
    // ProxyCommand routes ssh through the gateway's CONNECT proxy: no direct
    // egress hole, every connection audited in the net-log.
    assert.match(cfg, /ProxyCommand nc -X connect -x localhost:64094 %h %p/);
    // IdentityAgent (quoted — Group Container paths contain spaces); no
    // SSH_AUTH_SOCK env, so no other worker process can talk to the agent.
    assert.match(cfg, /IdentityAgent "\/Users\/u\/Library\/Group Containers\/x\.com\.1password\/t\/agent\.sock"/);
    assert.match(cfg, /UserKnownHostsFile/);
    assert.match(cfg, /StrictHostKeyChecking yes/);
    assert.match(cfg, /BatchMode yes/);
    assert.ok(!cfg.includes("SSH_AUTH_SOCK"));
    // known_hosts: pinned keys, 0600 (public data, but consistent perms)
    assert.equal(readFileSync(ssh.knownHosts, "utf8"), keys);
    assert.equal((readFileSync(ssh.config, "utf8").match(/^Host /gm) ?? []).length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("writeSshConfig: fail closed — no pinned host keys, no config", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fader-ssh-"));
  try {
    // keys: "" simulates "pinning failed" (the launcher only calls with keys
    // from githubHostKeyEntries, which returns undefined → lookup). An empty
    // pin set must yield no config — ssh would fail closed on verification,
    // and an unpinned key must never be auto-accepted.
    const ssh = await writeSshConfig(dir, 7777, "/agent.sock", { keys: "" });
    assert.equal(ssh, undefined, "no config when host keys could not be pinned");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("githubHostKeyEntries: reads the host known_hosts (ground truth), skips comments", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fader-ssh-"));
  try {
    const kh = join(dir, "known_hosts");
    writeFileSync(
      kh,
      "# Host github.com found: line 1\n" +
        "github.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkWzko0q8L2URvjbJe9SEGFTcJLM+ymizCzHID\n" +
        "# Host github.com found: line 2\n" +
        "github.com ecdsa-sha2-nistp256 AAAAE2VjZHNhLXNoYTItbmlzdHAyNTY=\n",
    );
    const entries = await githubHostKeyEntries(kh);
    assert.ok(entries);
    const lines = entries!.split("\n").filter((l) => l.length > 0);
    assert.equal(lines.length, 2);
    assert.ok(lines.every((l) => l.startsWith("github.com ")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("githubHostKeyEntries: falls back to keyscan when the host has no entry", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fader-ssh-"));
  try {
    mkdirSync(join(dir, "empty"), { recursive: true });
    const entries = await githubHostKeyEntries(join(dir, "missing-known-hosts"));
    // Live network call (orchestrator-side, trusted context): github.com's
    // published keys. If the sandbox has no network, skip gracefully.
    if (entries === undefined) return;
    const lines = entries.split("\n").filter((l) => l.startsWith("github.com "));
    assert.ok(lines.length > 0, "keyscan produced github.com host keys");
    assert.ok(lines.some((l) => l.includes("ssh-ed25519")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
