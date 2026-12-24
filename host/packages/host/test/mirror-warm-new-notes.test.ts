import { afterEach, describe, expect, it } from "vitest";

import { MirrorHarness } from "../src/testing/mirror-harness";
import type { GenerationCommittedEventDto, RuntimeEventDto } from "../src/client/protocol";

/**
 * A note the mirror learns about **after** the start-up warm-up has a position
 * index too (issue #27).
 *
 * Until a note has a position index, `Mirror.positions` answers `undefined`
 * and `getFileCache` answers `null`, so a plugin sees no frontmatter for it.
 * The start-up warm-up builds the index of every note the mirror held then.
 * Every case here is a road by which a note arrives, or loses its index,
 * after that point — and each one used to leave the note cold until a
 * restart, because the re-warm only took a note that already had an index.
 */

const harnesses: MirrorHarness[] = [];

afterEach(async () => {
  for (const harness of harnesses.splice(0)) await harness.stop();
});

async function hydrated(...args: Parameters<typeof MirrorHarness.hydrated>): Promise<MirrorHarness> {
  const harness = await MirrorHarness.hydrated(...args);
  harnesses.push(harness);
  return harness;
}

function committed(value: Partial<GenerationCommittedEventDto> & { generation: number }): RuntimeEventDto {
  return {
    type: "generation_committed",
    value: {
      previous_generation: value.generation - 1,
      cause: "watcher",
      changes: { kind: "detailed", created: [], modified: [], deleted: [] },
      affected_note_count: 0,
      affected_reference_count: 0,
      ...value,
    },
  };
}

/** A hydrated mirror holding `A.md`, with the start-up warm-up done. */
async function warmMirror(): Promise<MirrorHarness> {
  const harness = await hydrated({
    generation: 5,
    entries: [{ path: "A.md", kind: "note", revision: "blake3:a1" }],
    notes: [{ path: "A.md", revision: "blake3:a1" }],
  });
  const warming = harness.mirror.warmPositions();
  await harness.answerWarm({ "A.md": "# A\n" });
  await warming;
  expect(harness.mirror.positions("A.md")).toBeDefined();
  return harness;
}

describe("position indexes of notes that arrive after the warm-up", () => {
  it("warms a note created after the warm-up", async () => {
    const harness = await warmMirror();

    const applying = harness.mirror.applyEvent(
      committed({
        generation: 6,
        changes: { kind: "detailed", created: ["New.md"], modified: [], deleted: [] },
        affected_note_count: 1,
      }),
    );
    await harness.answerRefetch(6, [{ path: "New.md", revision: "blake3:n1" }]);
    expect(await harness.answerWarm({ "New.md": "---\nstatus: open\n---\n" })).toBe(1);
    await applying;

    expect(harness.mirror.note("New.md")?.revision).toBe("blake3:n1");
    expect(harness.mirror.positions("New.md")?.byteLength).toBe(21);
  });

  it("warms a note the host's own write created after the warm-up", async () => {
    const harness = await warmMirror();

    const mutating = harness.mirror.applyMutation(6, ["Own.md"]);
    await harness.answerRefetch(6, [{ path: "Own.md", revision: "blake3:o1" }]);
    expect(await harness.answerWarm({ "Own.md": "# Own\n" })).toBe(1);
    await mutating;

    expect(harness.mirror.positions("Own.md")).toBeDefined();
  });

  it("leaves a mirror that was never warmed cold", async () => {
    // Before the first warm-up nothing is indexed, and the start-up order
    // depends on that: the lifecycle warms once, then fires `resolved`.
    const harness = await hydrated({
      generation: 5,
      entries: [{ path: "A.md", kind: "note", revision: "blake3:a1" }],
      notes: [{ path: "A.md", revision: "blake3:a1" }],
    });

    const applying = harness.mirror.applyEvent(
      committed({
        generation: 6,
        changes: { kind: "detailed", created: ["New.md"], modified: [], deleted: [] },
        affected_note_count: 1,
      }),
    );
    await harness.answerRefetch(6, [{ path: "New.md", revision: "blake3:n1" }]);
    await applying;
    await harness.quiesce();

    expect(harness.methodsSeen()).not.toContain("read_file");
    expect(harness.mirror.positions("New.md")).toBeUndefined();
  });

  it("warms a note a re-hydration found new", async () => {
    const harness = await warmMirror();

    const applying = harness.mirror.applyEvent({
      type: "resync_required",
      value: { current_generation: 9, reason: "watcher_overflow" },
    });
    await harness.answerHydration({
      generation: 9,
      entries: [
        { path: "A.md", kind: "note", revision: "blake3:a1" },
        { path: "New.md", kind: "note", revision: "blake3:n1" },
      ],
      notes: [
        { path: "A.md", revision: "blake3:a1" },
        { path: "New.md", revision: "blake3:n1" },
      ],
    });
    // Exactly one read: `A.md` kept its index, because its revision did not move.
    expect(await harness.answerWarm({ "New.md": "---\nstatus: open\n---\n" })).toBe(1);
    await applying;

    expect(harness.mirror.positions("A.md")).toBeDefined();
    expect(harness.mirror.positions("New.md")).toBeDefined();
  });

  it("warms a note whose warm was skipped, on the generation that follows", async () => {
    const harness = await warmMirror();

    // The created note's bytes have already moved past the row the refetch
    // answered, so its warm is skipped: an index built from newer bytes would
    // put every span a few characters off.
    harness.forceServedRevision("New.md", "blake3:n2");
    harness.autoServeFiles({ "New.md": "# New, edited\n" });
    const creating = harness.mirror.applyEvent(
      committed({
        generation: 6,
        changes: { kind: "detailed", created: ["New.md"], modified: [], deleted: [] },
        affected_note_count: 1,
      }),
    );
    await harness.answerRefetch(6, [{ path: "New.md", revision: "blake3:n1" }]);
    await creating;
    expect(harness.mirror.positions("New.md")).toBeUndefined();

    // The generation for that newer write arrives, and the note is warmed.
    harness.forceServedRevision("New.md", null);
    const modifying = harness.mirror.applyEvent(
      committed({
        generation: 7,
        changes: { kind: "detailed", created: [], modified: ["New.md"], deleted: [] },
        affected_note_count: 1,
      }),
    );
    await harness.answerRefetch(7, [{ path: "New.md", revision: "blake3:n2" }]);
    await modifying;

    expect(harness.mirror.positions("New.md")?.byteLength).toBe(14);
  });

  it("warms a note whose row was replaced while the start-up warm was reading it", async () => {
    const harness = await hydrated({
      generation: 5,
      entries: [{ path: "A.md", kind: "note", revision: "blake3:a1" }],
      notes: [{ path: "A.md", revision: "blake3:a1" }],
    });
    const warming = harness.mirror.warmPositions();
    const firstRead = await harness.expectRequest("read_file");

    // A delta replaces the row while that read is in flight.
    const applying = harness.mirror.applyEvent(
      committed({
        generation: 6,
        changes: { kind: "detailed", created: [], modified: ["A.md"], deleted: [] },
        affected_note_count: 1,
      }),
    );
    await harness.answerRefetch(6, [{ path: "A.md", revision: "blake3:a2" }]);

    // The read answers with the new bytes. They do not match the row the warm
    // started from, so that warm is skipped; the note must not stay cold.
    harness.respondReadFile(firstRead.id, "# A, edited\n", "blake3:a2");
    await warming;
    await harness.answerWarm({ "A.md": "# A, edited\n" });
    await applying;

    expect(harness.mirror.note("A.md")?.revision).toBe("blake3:a2");
    expect(harness.mirror.positions("A.md")?.byteLength).toBe(12);
  });

  it("re-warms a note that was warm at start and is modified", async () => {
    const harness = await warmMirror();

    const applying = harness.mirror.applyEvent(
      committed({
        generation: 6,
        changes: { kind: "detailed", created: [], modified: ["A.md"], deleted: [] },
        affected_note_count: 1,
      }),
    );
    await harness.answerRefetch(6, [{ path: "A.md", revision: "blake3:a2" }]);
    expect(await harness.answerWarm({ "A.md": "# A, longer now\n" })).toBe(1);
    await applying;

    expect(harness.mirror.positions("A.md")?.byteLength).toBe(16);
  });
});
