// subagent_send to a background child that answered and went idle, twice: first with a message
// alone, then with a message, an agent and a model. From OpenCode 2.3, which reports a run that a
// plugin's message starts to the subagent's parent, each message wakes the child: the result says
// so, the child runs once, its model request carries the message as written, and the parent gets
// one completed report carrying the child's reply and runs to read it. The second call switches the
// child to explore on simulation/sim-b#high before the message wakes it, so its run makes its
// request as explore with sim-b and the `high` variant's body field; the host records the switch by
// the time the plugin reads the child again to wake it. Before 2.3 both calls are refused as idle,
// and nothing reaches the child: no inbox item, no run, no model request, no report, no switch.
// Either way, the tool description the parent's model sees says what happens to an idle subagent.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { Effect, Stream } from "effect";
import { Llm, OpenCodeDriver } from "opencode-drive";
import {
  call,
  captureToolResults,
  capturedToolResult,
  type ChatRequest,
  childOf,
  completionNotices,
  events,
  finishScenario,
  forSession,
  hostVersion,
  instanceFor,
  isBusy,
  notices,
  noticeState,
  parentMessageText,
  parseSubagentNotice,
  probePlugin,
  REPO_ROOT,
  readLog,
  recordRequest,
  reportsWokenRuns,
  runDir,
  shellScenarioHosts,
  toolCallResponse,
  until,
  waitIdle,
} from "../harness";

const dir = runDir("send-wakes-idle");
const MESSAGE = "Also check the empty-file case & report Vec<u8> sizes.";
const REPLY = "WOKEN-REPLY-4d2";
const SWITCH_MESSAGE = "Switching you over: re-run the size report on sim-b.";
const SWITCH_REPLY = "SWITCHED-REPLY-8e5";
const SWITCH_MODEL = "simulation/sim-b#high";
/** In the description when a message wakes an idle subagent. */
const WAKES_TEXT = "A message to an idle subagent you launched wakes it";
/** In the description when an idle subagent is refused. */
const REFUSES_TEXT =
  "For an idle subagent, use subagent with its sessionID instead.";

if (!existsSync(join(REPO_ROOT, "dist", "index.js")))
  throw new Error("dist/index.js is missing; run `bun run build` first");

interface SeenRequest {
  readonly at: number;
  readonly request: ChatRequest;
  /** The model and the variant's body field the provider received. */
  readonly model: unknown;
  readonly variant: unknown;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The description of the tool `name` offered in a chat-completions request body. */
function toolDescription(body: unknown, name: string): string | undefined {
  const tools = isRecord(body) && Array.isArray(body.tools) ? body.tools : [];
  for (const tool of tools) {
    if (!isRecord(tool) || !isRecord(tool.function)) continue;
    const { name: toolName, description } = tool.function;
    if (toolName === name && typeof description === "string")
      return description;
  }
  return undefined;
}

export default OpenCodeDriver.use(
  {
    hosts: shellScenarioHosts(),
    config: {
      permissions: [],
      plugins: [probePlugin(dir), { package: REPO_ROOT, options: {} }],
      providers: {
        simulation: {
          models: {
            "sim-b": {
              name: "Sim B",
              capabilities: { tools: true, input: ["text"], output: ["text"] },
              limit: { context: 128_000, output: 16_000 },
              // The variant adds this field to the request body, so the request shows it was used.
              variants: [{ id: "high", body: { variant_marker: "high" } }],
            },
          },
        },
      },
    },
  },
  ({ hosts, directory }) =>
    Effect.gen(function* () {
      let child = "";
      let sendDescription: string | undefined;
      const parentRequests: SeenRequest[] = [];
      const childRequests: SeenRequest[] = [];

      yield* hosts.llm.serve((request, index) => {
        const req = recordRequest(dir, request.body, index);
        captureToolResults(dir, request.body);
        const body = isRecord(request.body) ? request.body : {};
        const seen = {
          at: Date.now(),
          request: req,
          model: body.model,
          variant: body.variant_marker,
        };
        const { last } = req;
        if (req.role === "parent") {
          parentRequests.push(seen);
          if (last.role === "tool") {
            if (last.toolCallID === "p_sub")
              return Stream.make(Llm.text("Launched."));
            if (last.toolCallID === "p_send")
              return Stream.make(Llm.text("SEND-REPLIED"));
            if (last.toolCallID === "p_switch_send")
              return Stream.make(Llm.text("SWITCH-SEND-REPLIED"));
          }
          if (last.text.includes("CMD-WAKE-SWITCH"))
            return toolCallResponse("p_switch_send", "subagent_send", {
              sessionID: child,
              agent: "explore",
              model: SWITCH_MODEL,
              message: SWITCH_MESSAGE,
            });
          if (last.text.includes("CMD-SEND")) {
            sendDescription = toolDescription(request.body, "subagent_send");
            return toolCallResponse("p_send", "subagent_send", {
              sessionID: child,
              message: MESSAGE,
            });
          }
          if (last.text.includes(REPLY) || last.text.includes(SWITCH_REPLY))
            return Stream.make(Llm.text("PARENT-READ-REPLY"));
          if (
            last.text.includes("<subagent") ||
            last.text.includes("<background-result")
          )
            return Stream.make(Llm.text("PARENT-NOTED"));
          if (last.text.includes("ROLE<parent>"))
            return toolCallResponse("p_sub", "subagent", {
              agent: "general",
              description: "idle child",
              prompt: "ROLE<child> FIRST-TASK",
              background: true,
            });
          return Stream.make(Llm.text("parent-other"));
        }
        if (req.role === "child") {
          childRequests.push(seen);
          if (last.role === "user" && last.text.startsWith("<parent-message"))
            return Stream.make(
              Llm.text(
                last.text.includes(SWITCH_MESSAGE) ? SWITCH_REPLY : REPLY,
              ),
            );
          if (last.role === "user" && last.text.includes("FIRST-TASK"))
            return Stream.make(Llm.text("FIRST-DONE"));
          return Stream.make(Llm.text("CHILD-UNEXPECTED"));
        }
        return Stream.make(Llm.text("other"));
      });

      const instance = yield* Effect.promise(() => instanceFor(dir, directory));
      const ctl = <T = unknown>(
        op: string,
        args: Record<string, unknown> = {},
      ) => Effect.promise(() => call<T>(instance, op, args));
      const settle = (...ids: string[]) =>
        Effect.promise(async () => {
          for (const id of ids) await waitIdle(instance, id, 30_000);
        });
      const stored = (sessionID: string) =>
        ctl<{ agent?: unknown; model?: unknown }>("get", { sessionID }).pipe(
          Effect.map((info) => ({ agent: info.agent, model: info.model })),
        );
      const version = yield* Effect.promise(() => hostVersion(instance));
      const wakes = reportsWokenRuns(version);

      /**
       * Prompts the parent with `command`, which makes the subagent_send call `callID`, and waits for
       * its result; when the host wakes the child, also for the woken run's report and the parent's
       * request that reads `reply`. Then leaves time for a second run or report, or a delivery a
       * refusal let through, and settles both sessions.
       */
      const sendPhase = (command: string, callID: string, reply: string) =>
        Effect.gen(function* () {
          const at = Date.now();
          yield* ctl("prompt", { sessionID: parent, text: command });
          const text = yield* Effect.promise(() =>
            until(
              `${callID} result`,
              () => capturedToolResult(dir, callID),
              30_000,
            ),
          );
          if (wakes) {
            yield* Effect.promise(() =>
              until(
                `report of the run ${callID} woke`,
                () =>
                  completionNotices(dir, parent, child).find((n) => n.at >= at),
                30_000,
              ),
            );
            yield* Effect.promise(() =>
              until(
                `parent request carrying ${reply}`,
                () =>
                  parentRequests.find(
                    (r) =>
                      r.at >= at &&
                      r.request.userTexts.some((t) => t.includes(reply)),
                  ),
                30_000,
              ),
            );
          }
          yield* Effect.sleep(2000);
          yield* settle(parent, child);
          const busy = yield* Effect.promise(() => isBusy(instance, child));
          return { at, end: Date.now(), text, busy };
        });

      /** What reached the child, and what the parent heard, in `[since, before)`. */
      const traces = (since: number, before: number, reply: string) => {
        const inWindow = (at: number) => at >= since && at < before;
        const childEvents = forSession(events(readLog(dir)), child).filter(
          (e) => inWindow(e.at),
        );
        const requests = childRequests.filter((r) => inWindow(r.at));
        const reports = completionNotices(dir, parent, child).filter((n) =>
          inWindow(n.at),
        );
        return {
          enqueued: notices(dir, child)
            .filter((n) => inWindow(n.at))
            .map((n) => n.metadata),
          runs: childEvents.filter(
            (e) => e.type === "session.execution.started",
          ).length,
          requests: requests.map((r) => ({
            t: r.at - since,
            agent: r.request.agent,
            model: r.model,
            variant: r.variant,
            last: r.request.last,
          })),
          reports: reports.map((n) => ({
            t: n.at - since,
            state: noticeState(n),
            body: parseSubagentNotice(n.text)?.body,
          })),
          parentReadReply: parentRequests.some(
            (r) =>
              inWindow(r.at) &&
              r.request.userTexts.some((text) => text.includes(reply)),
          ),
        };
      };
      type Traces = ReturnType<typeof traces>;

      /** One parent message from the parent enqueued, one run whose single request carries it. */
      const wokeOnce = (t: Traces, message: string) =>
        t.enqueued.length === 1 &&
        JSON.stringify(t.enqueued[0]).includes(`"kind":"parent-message"`) &&
        JSON.stringify(t.enqueued[0]).includes(`"from":"${parent}"`) &&
        t.runs === 1 &&
        t.requests.length === 1 &&
        t.requests[0]?.last.role === "user" &&
        t.requests[0]?.last.text === parentMessageText(parent, message);
      /** One completed report, carrying `reply`, which the parent read. */
      const reportedOnce = (t: Traces, reply: string) =>
        t.reports.length === 1 &&
        t.reports[0]?.state === "completed" &&
        t.reports[0]?.body?.includes(reply) === true &&
        t.parentReadReply;
      const nothingArrived = (t: Traces, busy: boolean) =>
        t.enqueued.length === 0 &&
        t.runs === 0 &&
        t.requests.length === 0 &&
        t.reports.length === 0 &&
        !busy;

      // A background child that answers, and whose run ends and is reported.
      const parent = (yield* ctl<{ id: string }>("create", { title: "parent" }))
        .id;
      yield* ctl("prompt", {
        sessionID: parent,
        text: "ROLE<parent> CMD-LAUNCH",
      });
      child = yield* Effect.promise(() =>
        until("child", () => childOf(dir, parent)),
      );
      yield* Effect.promise(() =>
        until("first completed report", () =>
          completionNotices(dir, parent, child).find(
            (n) => noticeState(n) === "completed",
          ),
        ),
      );
      yield* Effect.sleep(300);
      yield* settle(parent, child);

      // A message alone to the idle child.
      const send = yield* sendPhase("CMD-SEND", "p_send", REPLY);
      const storedBeforeSwitch = yield* stored(child);

      // A message with an agent and a model to the child, idle again.
      const switchSend = yield* sendPhase(
        "CMD-WAKE-SWITCH",
        "p_switch_send",
        SWITCH_REPLY,
      );
      const storedAfterSwitch = yield* stored(child);
      const childContext = JSON.stringify(
        yield* ctl<ReadonlyArray<unknown>>("context", { sessionID: child }),
      );

      const sendTraces = traces(send.at, switchSend.at, REPLY);
      const switchTraces = traces(
        switchSend.at,
        Number.POSITIVE_INFINITY,
        SWITCH_REPLY,
      );
      const evidence = {
        dir,
        version,
        wakes,
        parent,
        child,
        sendDescription,
        send: { ...send, traces: sendTraces },
        switchSend: { ...switchSend, traces: switchTraces },
        storedBeforeSwitch,
        storedAfterSwitch,
      };

      const common = {
        versionKnown: version !== undefined,
        descriptionMatches:
          sendDescription?.includes(wakes ? WAKES_TEXT : REFUSES_TEXT) ===
            true &&
          !sendDescription.includes(wakes ? REFUSES_TEXT : WAKES_TEXT),
        probeNeverEnforced: readLog(dir).every((r) => r.kind !== "enforce"),
      };
      const checks = wakes
        ? {
            ...common,
            sendResultSaysWoke:
              send.text.startsWith(`Message sent to ${child}`) &&
              send.text.includes(
                "It was idle, so your message started a new run of it.",
              ),
            sendWokeOnce: wokeOnce(sendTraces, MESSAGE),
            sendReportedOnce: reportedOnce(sendTraces, REPLY),
            switchResultSaysSwitchedAndWoke:
              switchSend.text.startsWith(`Switched ${child}`) &&
              switchSend.text.includes(
                "Message sent. It was idle, so your message started a new run of it with the new agent and model.",
              ),
            switchWokeOnce: wokeOnce(switchTraces, SWITCH_MESSAGE),
            switchRunUsesNewAgentAndModel:
              switchTraces.requests[0]?.agent === "explore" &&
              switchTraces.requests[0]?.model === "sim-b" &&
              switchTraces.requests[0]?.variant === "high",
            switchReportedOnce: reportedOnce(switchTraces, SWITCH_REPLY),
            storedSwitch:
              storedAfterSwitch.agent === "explore" &&
              JSON.stringify(storedAfterSwitch.model).includes('"sim-b"') &&
              JSON.stringify(storedAfterSwitch.model).includes('"high"'),
            childIdleAtEnd: !send.busy && !switchSend.busy,
          }
        : {
            ...common,
            sendRefusedIdle: send.text.includes(
              `Subagent ${child} is idle, so nothing was sent: a message only reaches a running subagent.`,
            ),
            sendRefusalSaysContinue: send.text.includes(
              "call subagent with its sessionID",
            ),
            sendNothingArrived: nothingArrived(sendTraces, send.busy),
            switchRefusedIdle: switchSend.text.includes(
              `Subagent ${child} is idle, so nothing was switched or sent: subagent_send only reaches a running subagent.`,
            ),
            switchNothingArrived: nothingArrived(switchTraces, switchSend.busy),
            nothingSwitched:
              storedBeforeSwitch.agent === "general" &&
              JSON.stringify(storedAfterSwitch) ===
                JSON.stringify(storedBeforeSwitch),
            messagesNotPersisted:
              !childContext.includes("empty-file case") &&
              !childContext.includes("Switching you over"),
          };

      yield* finishScenario(dir, "send-wakes-idle", evidence, checks);
    }),
);
