import { describe, expect, test } from "bun:test";
import { Effect, Queue, Stream } from "effect";
import { Message, type LanguageModel } from "@opencode/ai";
import { AI, WebSocket, ai } from "@opencode/ai/effect";
import { anthropic } from "@opencode/ai/providers/anthropic";
import { openai } from "@opencode/ai/providers/openai";
import { compileRequest } from "@opencode/ai/testing";

const warning =
  "160k / 200k input (80%) · 40k remaining · UI/context 64% of 250k · measured 2026-11-01T22:00:00Z · assumed default auto ~170k (10k away) · Context planning update. Continue while the next step and its expected output fit before the automatic-compaction point, leaving room for results not yet measured, and narrow large results when possible. This notice alone is not a reason to compact. · openai/gpt-5, initial context (no completed compaction) · Later messages and pending tool or subagent results are not included in this measurement.";
const toolID = "call_read";
const history = [
  Message.user("Review the source and continue with the next file."),
  Message.assistant([
    {
      type: "tool-call",
      id: toolID,
      name: "read",
      input: { path: "source.ts" },
    },
  ]),
  Message.tool({
    id: toolID,
    name: "read",
    result: { type: "text", value: "export const value = 1" },
  }),
];

const request = (model: LanguageModel, messages: readonly Message[]) =>
  ai.request({
    model,
    messages,
    system: [{ type: "text", text: "Stable session instructions." }],
    tools: [],
    cache: { system: true, messages: { tail: 2 } },
  });

const record = (value: unknown): Record<string, unknown> => {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error("expected object");
  return value as Record<string, unknown>;
};
const list = (value: unknown): unknown[] => {
  if (!Array.isArray(value)) throw new Error("expected array");
  return value;
};

describe("durable context warnings through released provider serializers", () => {
  test("keeps the existing Anthropic tool-result cache breakpoint and warning bytes on later requests", async () => {
    const model = anthropic({ apiKey: "fixture-no-network" }).model(
      "claude-sonnet-4-5",
    );
    const compile = async (messages: readonly Message[]) =>
      record(
        (await Effect.runPromise(compileRequest(request(model, messages))))
          .body as unknown,
      );
    const before = await compile(history);
    const withWarning = await compile([...history, Message.user(warning)]);
    const later = await compile([
      ...history,
      Message.user(warning),
      Message.assistant("Proceeding."),
      Message.user("Next file."),
    ]);
    const content = (body: Record<string, unknown>) =>
      list(body.messages).flatMap((message) => list(record(message).content));
    const findResult = (body: Record<string, unknown>) =>
      content(body).find((part) => record(part).type === "tool_result");
    expect(record(findResult(before)).cache_control).toEqual({
      type: "ephemeral",
    });
    expect(findResult(withWarning)).toEqual(findResult(before));
    const findWarning = (body: Record<string, unknown>) =>
      content(body).filter((part) => record(part).text === warning);
    expect(findWarning(withWarning)).toHaveLength(1);
    expect(findWarning(later)).toHaveLength(1);
    expect(record(findWarning(later)[0]).text).toBe(
      record(findWarning(withWarning)[0]).text,
    );
    expect(
      content(withWarning).find((part) => record(part).type === "tool_use"),
    ).toMatchObject({ id: "call_read", name: "read" });
    expect(record(findResult(withWarning)).tool_use_id).toBe("call_read");
  });

  test("uses incremental Responses continuation after durable append and falls back after rewriting history", async () => {
    const model = openai({ apiKey: "fixture-no-network" }).model("gpt-5");
    const replies = ["Proceeding.", "Next.", "Done.", "Finished."];
    const sent: Record<string, unknown>[] = [];
    const connector: WebSocket.Connector = {
      connect: () =>
        Effect.gen(function* () {
          const inbox = yield* Queue.unbounded<string>();
          return {
            send: (frame: string) =>
              Effect.sync(() => {
                const turn = sent.push(record(JSON.parse(frame) as unknown));
                const id = `resp_${turn}`;
                Queue.offerUnsafe(
                  inbox,
                  JSON.stringify({
                    type: "response.created",
                    response: { id },
                  }),
                );
                Queue.offerUnsafe(
                  inbox,
                  JSON.stringify({
                    type: "response.completed",
                    response: {
                      id,
                      output: [
                        {
                          type: "message",
                          id: `msg_${turn}`,
                          role: "assistant",
                          content: [
                            { type: "output_text", text: replies[turn - 1] },
                          ],
                        },
                      ],
                    },
                  }),
                );
              }),
            receive: Stream.fromQueue(inbox),
            close: Effect.asVoid(Queue.shutdown(inbox)),
          };
        }),
    };

    const rewrittenWarning = warning.replace("80%", "90%");
    const withWarning = (text: string) => [
      ...history,
      Message.assistant("Proceeding."),
      Message.user(text),
    ];
    const third = (text: string) => [
      ...withWarning(text),
      Message.assistant("Next."),
      Message.user("Continue."),
    ];
    // The last turn extends the third one and differs only in the warning, so only that
    // rewrite can make it a full send.
    const turns = [
      history,
      withWarning(warning),
      third(warning),
      [
        ...third(rewrittenWarning),
        Message.assistant("Done."),
        Message.user("Keep going."),
      ],
    ];
    await Effect.runPromise(
      Effect.gen(function* () {
        // Without HTTP fallback, a socket failure fails the test instead of reaching the network.
        const pool = yield* WebSocket.pool({ connector, fallback: "never" });
        for (const messages of turns)
          yield* ai
            .stream(request(model, messages), {
              webSocket: { session: "fixture" },
            })
            .pipe(
              Stream.runDrain,
              Effect.provideService(WebSocket.Service, pool),
            );
      }).pipe(Effect.scoped, Effect.provide(AI.layerFetch)),
    );

    expect(sent.map((frame) => frame.previous_response_id)).toEqual([
      undefined,
      "resp_1",
      "resp_2",
      undefined,
    ]);
    const [create, append, thirdSend, rewritten] = sent.map((frame) =>
      list(frame.input),
    );
    expect(append).toHaveLength(1);
    expect(JSON.stringify(append)).toContain(warning);
    expect(thirdSend).toHaveLength(1);
    expect(JSON.stringify(thirdSend)).toContain("Continue.");
    expect(create?.length).toBeGreaterThan(1);
    expect(rewritten?.length).toBeGreaterThan(1);
    expect(JSON.stringify(rewritten)).toContain(rewrittenWarning);
  });
});
