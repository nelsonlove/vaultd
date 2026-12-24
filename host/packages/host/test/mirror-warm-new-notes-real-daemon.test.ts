import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { Mirror } from "../src/mirror/mirror";
import { defaultHostConfig, systemClock } from "../src/config";
import { assembleShim } from "../src/testing/assemble";
import type { HostConfig } from "../src/config";
import type { MutationResponse } from "../src/client/protocol";
import type { MirrorChangeBatch } from "../src/mirror/types";
import type { App } from "../src/shim/app";
import type { Supervisor } from "../src/supervisor";
import { BINARY, BINARY_EXISTS, cleanupRealDaemons, scratchRoot, startedOn, waitFor } from "./real-daemon";

/**
 * Issue #27 against the **real** `vaultd`: a note created after the host
 * started has its metadata, not `null`.
 *
 * `getFileCache` answers `null` for a note with no position index, and the
 * start-up warm-up only indexes the notes the mirror held then. So a note
 * written on disk by another process, or created through the host's own
 * `vault.create`, used to show a plugin no frontmatter at all until the host
 * restarted. The fake-daemon cases are in `mirror-warm-new-notes.test.ts`;
 * these prove the same through the daemon's real events, refetches and reads.
 */

function vaultFor(files: Record<string, string>): HostConfig {
  const root = scratchRoot("vaultd-warm-new-real-");
  const vault = join(root, "vault");
  mkdirSync(vault, { recursive: true });
  for (const [path, source] of Object.entries(files)) {
    writeFileSync(join(vault, path), source, "utf8");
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
  app: App;
  mirror: Mirror;
  supervisor: Supervisor;
  batches: MirrorChangeBatch[];
}

/** A shim over a real engine, warmed as the lifecycle warms it at start. */
async function warmHostOn(config: HostConfig): Promise<Host> {
  const supervisor = await startedOn(config);
  const mirror = await Mirror.open(() => supervisor.client(), config);
  const assembly = assembleShim({
    config,
    client: () => supervisor.client(),
    mirror,
    clock: systemClock(),
  });
  const batches: MirrorChangeBatch[] = [];
  mirror.onBatch((batch) => {
    batches.push(batch);
    assembly.app.vault.applyBatch(batch);
  });
  await mirror.warmPositions();
  return { app: assembly.app, mirror, supervisor, batches };
}

function frontmatterOf(host: Host, path: string): unknown {
  const file = host.app.vault.getFileByPath(path);
  if (file === null) return undefined;
  return host.app.metadataCache.getFileCache(file)?.frontmatter;
}

const OLD = "---\nstatus: draft\n---\n\n# Old\n";

afterEach(cleanupRealDaemons);

describe.skipIf(!BINARY_EXISTS)("notes created after start, against a real vaultd", () => {
  it("gives a note created on disk and a note created through vault.create their frontmatter", async () => {
    const config = vaultFor({ "Old.md": OLD });
    const host = await warmHostOn(config);
    expect(host.mirror.positions("Old.md")).toBeDefined();
    await host.supervisor.subscribe((event) => {
      void host.mirror.applyEvent(event).catch(() => undefined);
    });

    // Another process writes a note on disk.
    writeFileSync(
      join(config.vaultRoot, "New.md"),
      "---\nstatus: open\npriority: 2\n---\n\n# New\n",
      "utf8",
    );
    // The host's own write road.
    await host.app.vault.create("Own.md", "---\nkind: example\n---\n\n# Own\n");
    // The road that always worked, as a guard: a note that existed at start
    // and is modified keeps getting its new frontmatter.
    writeFileSync(join(config.vaultRoot, "Old.md"), "---\nstatus: done\n---\n\n# Old\n", "utf8");

    await waitFor(
      "the created and modified notes to carry their frontmatter",
      () =>
        host.mirror.positions("New.md") !== undefined &&
        host.mirror.positions("Own.md") !== undefined &&
        (frontmatterOf(host, "Old.md") as { status?: string } | undefined)?.status === "done",
      () =>
        `batches so far: ${JSON.stringify(host.batches.map((batch) => [...batch.created, ...batch.modified]))}`,
      30_000,
    );

    expect(frontmatterOf(host, "New.md")).toEqual({ status: "open", priority: 2 });
    expect(frontmatterOf(host, "Own.md")).toEqual({ kind: "example" });
    expect(frontmatterOf(host, "Old.md")).toEqual({ status: "done" });
  }, 60_000);

  it("gives a note created while the host was blind its frontmatter after a resync", async () => {
    const config = vaultFor({ "Old.md": OLD });
    const host = await warmHostOn(config);

    // No subscription: the host does not see this write until the resync.
    await host.supervisor.client().request<MutationResponse>("write_note", {
      path: "Blind.md",
      content: "---\nstatus: open\n---\n\n# Blind\n",
    });
    expect(host.mirror.note("Blind.md")).toBeUndefined();

    await host.mirror.applyEvent({
      type: "resync_required",
      value: { current_generation: null, reason: "watcher_overflow" },
    });

    expect(host.mirror.positions("Blind.md")).toBeDefined();
    expect(frontmatterOf(host, "Blind.md")).toEqual({ status: "open" });
    expect(frontmatterOf(host, "Old.md")).toEqual({ status: "draft" });
  }, 60_000);
});
