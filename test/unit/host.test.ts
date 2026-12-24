import { describe, expect, test } from "bun:test";
import type { Plugin } from "@opencode/plugin";
import { Result, Schema } from "effect";
import { createHost } from "@/host";
import { RecordingLogger } from "./fixtures";

const MISSING = "ses_missing";

// The errors below are copies of the host's own classes, declared the way OpenCode declares them, so
// each rejection has the class, tag and fields a real host gives it.

/**
 * The public error OpenCode 2.6.0 and later reject a lookup of a missing session with
 * (https://github.com/anomalyco/opencode/pull/70874).
 */
class SessionNotFoundError extends Schema.TaggedError<SessionNotFoundError>()(
  "SessionNotFoundError",
  { sessionID: Schema.String, message: Schema.String },
) {}

/** The internal error OpenCode before 2.6.0 rejects a lookup of a missing session with. */
class InternalSessionNotFoundError extends Schema.TaggedError<InternalSessionNotFoundError>()(
  "Session.NotFoundError",
  { sessionID: Schema.String },
) {}

/** Another public not-found error that names a session but does not mean the session is missing. */
class MessageNotFoundError extends Schema.TaggedError<MessageNotFoundError>()(
  "MessageNotFoundError",
  { sessionID: Schema.String, messageID: Schema.String },
) {}

/** The failure input decoding gives a value of the wrong shape, as the host does for a malformed ID. */
function decodeFailure(): Schema.SchemaError {
  return Result.getOrThrow(
    Result.flip(Schema.decodeUnknownResult(Schema.Number)("not-a-session")),
  );
}

/** The host's session reader over a host whose every session lookup rejects with `error`. */
function readerRejecting(error: Error) {
  const ctx = {
    session: {
      wait: async () => {},
      get: () => Promise.reject(error),
    },
  } as unknown as Plugin.Context;
  return createHost(ctx, new RecordingLogger()).reader;
}

describe("reading a session the host can't find", () => {
  test.each<[string, () => Error]>([
    [
      "the public SessionNotFoundError of OpenCode 2.6.0 and later",
      () =>
        new SessionNotFoundError({
          sessionID: MISSING,
          message: `Session not found: ${MISSING}`,
        }),
    ],
    [
      "the internal Session.NotFoundError of OpenCode before 2.6.0",
      () => new InternalSessionNotFoundError({ sessionID: MISSING }),
    ],
    ["the SchemaError of an ID not shaped like a session ID", decodeFailure],
  ])("reads no session when the host rejects with %s", async (_, error) => {
    await expect(
      readerRejecting(error()).get(MISSING),
    ).resolves.toBeUndefined();
  });

  test.each<[string, Error]>([
    ["a plain Error", new Error("database is locked")],
    [
      "another not-found error that names the session",
      new MessageNotFoundError({ sessionID: MISSING, messageID: "msg_gone" }),
    ],
  ])("rethrows %s unchanged", async (_, error) => {
    await expect(readerRejecting(error).get(MISSING)).rejects.toBe(error);
  });
});
