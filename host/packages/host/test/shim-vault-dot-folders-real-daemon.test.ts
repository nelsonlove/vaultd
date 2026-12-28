import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { Mirror } from "../src/mirror/mirror";
import { defaultHostConfig, systemClock } from "../src/config";
import { assembleShim } from "../src/testing/assemble";
import { TFile } from "../src/shim/files";
import type { HostConfig } from "../src/config";
import type { MirrorChangeBatch } from "../src/mirror/types";
import type { Vault } from "../src/shim/vault";
import type { Supervisor } from "../src/supervisor";
import { BINARY, BINARY_EXISTS, cleanupRealDaemons, scratchRoot, startedOn, waitFor } from "./real-daemon";

/**
 * The `Vault` shim's path lookups never reach a hidden folder, against the
 * **real** `vaultd`.
 *
 * `docs/protocol.md` says the tree index "excludes every hidden directory by
 * design — a hidden file such as `.gitignore` is an ordinary tree row". The
 * shim's `getAbstractFileByPath`, `getFileByPath` and `getFolderByPath` answer
 * from a file index built out of that tree, so a plugin that resolves a
 * caller's path with them cannot reach `.obsidian/`, the host's own config
 * folder, `.trash/` or any other dot folder: those paths are `null`. A plugin
 * that serves a caller's path through `getAbstractFileByPath` relies on this to
 * keep plugin settings files out of reach, and nothing asserted it end to end.
 *
 * The rule is asserted twice: for files present when the host starts, and for
 * files that arrive on disk while it runs, which is the case a live vault has.
 */

const NOTE = "Notes/A.md";
const DOT_FILE_IN_FOLDER = "Notes/.gitignore";
const DOT_FILE_AT_ROOT = ".rootfile";

/** Files under a hidden folder, present at start. */
const HIDDEN_FILES = [
  ".obsidian/plugins/x/data.json",
  ".obsidian-headless/plugins/x/data.json",
  ".hidden/B.md",
  ".trash/C.md",
];

/** The hidden folders themselves, and one nested folder inside one. */
const HIDDEN_FOLDERS = [".obsidian", ".obsidian-headless", ".hidden", ".trash", ".obsidian/plugins"];

/** Files written under a hidden folder while the host runs. */
const HIDDEN_FILES_LATER = [".obsidian/plugins/x/new.json", ".hidden/New.md"];

function vaultFor(files: Record<string, string>): HostConfig {
  const root = scratchRoot("vaultd-dot-folders-real-");
  const vault = join(root, "vault");
  mkdirSync(vault, { recursive: true });
  for (const [path, source] of Object.entries(files)) {
    const full = join(vault, path);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, source, "utf8");
  }
  const index = join(root, "index.db");
  return {
    ...defaultHostConfig(vault),
    // This case owns its daemon. See the note in `real-daemon.ts` on why a
    // test never runs under `auto`.
    engine: "spawn" as const,
    vaultdBinary: BINARY,
    vaultdArgs: ["--vault", vault, "--index", index],
    indexPath: index,
    restartBackoffMs: [50, 50],
  };
}

interface Host {
  vault: Vault;
  mirror: Mirror;
  supervisor: Supervisor;
  batches: MirrorChangeBatch[];
}

/** A shim over a real engine, with every batch replayed into the file index. */
async function hostOn(config: HostConfig): Promise<Host> {
  const supervisor = await startedOn(config);
  const mirror = await Mirror.open(() => supervisor.client(), config);
  const assembly = assembleShim({
    config,
    client: () => supervisor.client(),
    mirror,
    clock: systemClock(),
  });
  const vault = assembly.app.vault;
  const batches: MirrorChangeBatch[] = [];
  mirror.onBatch((batch) => {
    batches.push(batch);
    vault.applyBatch(batch);
  });
  return { vault, mirror, supervisor, batches };
}

function expectUnreachable(vault: Vault, path: string): void {
  expect(vault.getAbstractFileByPath(path), `getAbstractFileByPath(${path})`).toBeNull();
  expect(vault.getFileByPath(path), `getFileByPath(${path})`).toBeNull();
}

function expectNotListed(vault: Vault, paths: string[]): void {
  const listed = new Set([
    ...vault.getFiles().map((file) => file.path),
    ...vault.getMarkdownFiles().map((file) => file.path),
    ...vault.getAllLoadedFiles().map((file) => file.path),
  ]);
  for (const path of paths) expect(listed.has(path), `${path} is listed`).toBe(false);
  // No listed path lies under a hidden folder at all.
  const underHidden = [...listed].filter((path) => /(^|\/)\.[^/]+\//.test(path));
  expect(underHidden).toEqual([]);
}

afterEach(cleanupRealDaemons);

describe.skipIf(!BINARY_EXISTS)("path lookups under hidden folders, against a real vaultd", () => {
  it("answers null for hidden folders and their files, and resolves dot files in the tree", async () => {
    const config = vaultFor({
      [NOTE]: "# A\n",
      ...Object.fromEntries(HIDDEN_FILES.map((path) => [path, "{}\n"])),
      [DOT_FILE_IN_FOLDER]: "*.tmp\n",
      [DOT_FILE_AT_ROOT]: "example\n",
    });
    // The host's own config folder is one of the hidden folders seeded above.
    expect(config.configDirName).toBe(".obsidian-headless");
    const { vault } = await hostOn(config);

    // The control: a normal note resolves.
    expect(vault.getAbstractFileByPath(NOTE)).toBeInstanceOf(TFile);
    expect(vault.getFileByPath(NOTE)?.path).toBe(NOTE);

    for (const path of HIDDEN_FILES) expectUnreachable(vault, path);
    for (const path of HIDDEN_FOLDERS) {
      expectUnreachable(vault, path);
      expect(vault.getFolderByPath(path), `getFolderByPath(${path})`).toBeNull();
    }

    // A dot FILE outside a hidden folder is an ordinary tree row.
    for (const path of [DOT_FILE_IN_FOLDER, DOT_FILE_AT_ROOT]) {
      expect(vault.getAbstractFileByPath(path), `getAbstractFileByPath(${path})`).toBeInstanceOf(TFile);
      expect(vault.getFileByPath(path)?.path, `getFileByPath(${path})`).toBe(path);
    }

    expectNotListed(vault, [...HIDDEN_FILES, ...HIDDEN_FOLDERS]);
  }, 60_000);

  it("still answers null for files that arrive under hidden folders while the host runs", async () => {
    const config = vaultFor({
      [NOTE]: "# A\n",
      ...Object.fromEntries(HIDDEN_FILES.map((path) => [path, "{}\n"])),
    });
    const host = await hostOn(config);
    await host.supervisor.subscribe((event) => {
      void host.mirror.applyEvent(event).catch(() => undefined);
    });

    // Another process writes under the hidden folders, then writes a normal
    // note, so a batch that names the note proves the host has applied the
    // changes the daemon saw around it.
    for (const path of HIDDEN_FILES_LATER) {
      const full = join(config.vaultRoot, path);
      mkdirSync(join(full, ".."), { recursive: true });
      writeFileSync(full, path.endsWith(".md") ? "# New\n" : "{}\n", "utf8");
    }
    const marker = "Notes/Later.md";
    writeFileSync(join(config.vaultRoot, marker), "# Later\n", "utf8");

    await waitFor(
      `the note ${marker} to reach the tree`,
      () => host.vault.getFileByPath(marker) !== null,
      () =>
        `batches so far: ${JSON.stringify(host.batches.map((batch) => [...batch.created, ...batch.modified]))}`,
      30_000,
    );

    for (const path of [...HIDDEN_FILES_LATER, ...HIDDEN_FILES]) expectUnreachable(host.vault, path);
    for (const path of HIDDEN_FOLDERS) {
      expectUnreachable(host.vault, path);
      expect(host.vault.getFolderByPath(path), `getFolderByPath(${path})`).toBeNull();
    }
    expectNotListed(host.vault, [...HIDDEN_FILES_LATER, ...HIDDEN_FILES, ...HIDDEN_FOLDERS]);
    // No batch the host applied named a path under a hidden folder.
    const named = host.batches.flatMap((batch) => [...batch.created, ...batch.modified]);
    expect(named.filter((path) => /(^|\/)\.[^/]+\//.test(path))).toEqual([]);
  }, 60_000);
});
