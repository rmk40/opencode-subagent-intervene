// A subagent stops an idle subagent of its own whose background child still runs
// (`experimental.subagent_depth: 3`). The root launches A, A launches B, and B launches C, all in the
// background. B has ended its run and C holds a shell when A calls subagent_stop on B and then ends
// its own run. C's cancelled notice wakes B and the latch interrupts that run, so B reports to A,
// from OpenCode 2.3 as cancelled, and A's own answer reaches the root. From OpenCode 2.7 a notice B
// never reads would hold back the reports of B and A for good. B keeps the stop reason for the prompt
// that continues it.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { Effect, Option, Stream } from "effect";
import { Llm, type OpenCode, OpenCodeDriver } from "opencode-drive";
import {
  call,
  captureToolResults,
  capturedToolResult,
  childOf,
  codeModeValue,
  completionNotices,
  events,
  finishScenario,
  forSession,
  hostVersion,
  instanceFor,
  isBusy,
  LIST_SUBTREE_CODE,
  listedLatches,
  noticeState,
  pluginConsole,
  probePlugin,
  REPO_ROOT,
  readLog,
  recordRequest,
  reportsWokenRuns,
  runDir,
  shellCalls,
  shellScenarioHosts,
  takeCall,
  toolCallResponse,
  until,
  waitEvent,
  waitIdle,
} from "../harness";

const dir = runDir("stop-idle-parent");
const REASON = "not needed";
const ANSWER = "A-ANSWER";
const WOKEN_REPLY = "B-WOKEN-REPLY";
const USER_ANSWER = "B-USER-ANSWER";

type PromptInput = Parameters<OpenCode["session"]["prompt"]>[0];

if (!existsSync(join(REPO_ROOT, "dist", "index.js")))
  throw new Error("dist/index.js is missing; run `bun run build` first");

/** Whether `check` holds within `timeoutMs`, so a miss fails a named check instead of the program. */
const within = (check: () => boolean, timeoutMs: number) =>
  Effect.promise(() =>
    until("condition", () => check() || undefined, timeoutMs).catch(
      () => false,
    ),
  );

const launch = (id: string, role: string) =>
  toolCallResponse(id, "subagent", {
    agent: "general",
    description: role,
    prompt: `ROLE<${role}> TASK-${role}`,
    background: true,
  });

const holdShell = (id: string) =>
  toolCallResponse(id, "shell", { command: "hold", description: "hold" });

export default OpenCodeDriver.use(
  {
    hosts: shellScenarioHosts(),
    config: {
      experimental: { subagent_depth: 3 },
      plugins: [probePlugin(dir), { package: REPO_ROOT, options: {} }],
    },
  },
  ({ hosts, directory, opencode, artifacts }) =>
    Effect.gen(function* () {
      const shells = shellCalls(hosts.shell);
      const has = (id: string) => capturedToolResult(dir, id) !== undefined;
      let b = "";
      let userPromptSeen: string | undefined;

      // A notice can arrive between any two requests, so the replies follow from the tool results
      // and prompts so far, not from the last message.
      yield* hosts.llm.serve((request, index) => {
        const req = recordRequest(dir, request.body, index);
        captureToolResults(dir, request.body);
        if (req.role === "root") {
          if (!has("r_sub")) return launch("r_sub", "a");
          if (
            req.userTexts.some((text) => text.includes("CMD-LIST")) &&
            !has("r_list")
          )
            return toolCallResponse("r_list", "execute", {
              code: LIST_SUBTREE_CODE,
            });
          return Stream.make(Llm.text("ROOT-OK"));
        }
        if (req.role === "a") {
          if (!has("a_sub")) return launch("a_sub", "b");
          if (!has("a_hold")) return holdShell("a_hold");
          if (!has("a_stop"))
            return toolCallResponse("a_stop", "subagent_stop", {
              sessionIDs: [b],
              reason: REASON,
            });
          return Stream.make(Llm.text(ANSWER));
        }
        if (req.role === "b") {
          if (!has("b_sub")) return launch("b_sub", "c");
          const prompt = req.userTexts.find((text) =>
            text.includes("USER-DIRECT"),
          );
          if (prompt !== undefined) {
            userPromptSeen ??= prompt;
            return Stream.make(Llm.text(USER_ANSWER));
          }
          if (req.last.role === "tool")
            return Stream.make(Llm.text("B-LAUNCHED"));
          return Stream.make(Llm.pause(1500), Llm.text(WOKEN_REPLY));
        }
        if (req.role === "c") {
          if (!has("c_hold") && req.last.text.includes("TASK-c"))
            return holdShell("c_hold");
          return Stream.make(Llm.pause(1500), Llm.text("C-WOKEN-REPLY"));
        }
        return Stream.make(Llm.text("other"));
      });

      const instance = yield* Effect.promise(() => instanceFor(dir, directory));
      const version = yield* Effect.promise(() => hostVersion(instance));
      const ctl = <T = unknown>(
        op: string,
        args: Record<string, unknown> = {},
      ) => Effect.promise(() => call<T>(instance, op, args));
      const childSession = (parentID: string) =>
        Effect.promise(() =>
          until(`child of ${parentID}`, () => childOf(dir, parentID)),
        );

      const root = (yield* ctl<{ id: string }>("create", { title: "root" })).id;
      yield* ctl("prompt", { sessionID: root, text: "ROLE<root> launch" });
      const a = yield* childSession(root);
      b = yield* childSession(a);
      const c = yield* childSession(b);
      const aHold = yield* takeCall(shells, "a_hold");
      const cHold = yield* takeCall(shells, "c_hold");
      yield* aHold.progress("holding\n");
      yield* cHold.progress("holding\n");
      yield* Effect.promise(() =>
        waitEvent(dir, b, "session.execution.succeeded"),
      );
      yield* Effect.promise(() => waitIdle(instance, b));
      yield* Effect.sleep(500);
      const before = yield* Effect.promise(async () => ({
        aBusy: await isBusy(instance, a),
        bBusy: await isBusy(instance, b),
        cBusy: await isBusy(instance, c),
        rootReports: completionNotices(dir, root, a).length,
      }));

      const releaseAt = Date.now();
      yield* aHold.succeed({ output: "released\n", exit: 0 });
      const cInterrupted = yield* cHold
        .awaitInterrupted()
        .pipe(Effect.as(true), Effect.timeoutOption(15_000));
      const stopText = yield* Effect.promise(() =>
        until("stop result", () => capturedToolResult(dir, "a_stop"), 30_000),
      );
      const bRuns = (type: string) =>
        forSession(events(readLog(dir)), b).filter(
          (e) => e.at >= releaseAt && e.type === `session.execution.${type}`,
        ).length;
      const bWoken = yield* within(() => bRuns("interrupted") > 0, 10_000);
      const cancelledReports = () =>
        completionNotices(dir, a, b).filter(
          (n) => n.at >= releaseAt && noticeState(n) === "cancelled",
        );
      const aHeardCancelled = yield* within(
        () => cancelledReports().length > 0,
        reportsWokenRuns(version) ? 10_000 : 1000,
      );
      const rootHeardAnswer = yield* within(
        () =>
          completionNotices(dir, root, a).some(
            (n) =>
              n.at >= releaseAt &&
              noticeState(n) === "completed" &&
              typeof n.text === "string" &&
              n.text.includes(ANSWER),
          ),
        15_000,
      );
      // Longer than B's scripted reply takes, so a woken run the latch missed would have answered.
      yield* Effect.sleep(2500);
      yield* Effect.promise(async () => {
        for (const id of [c, b, a, root]) await waitIdle(instance, id);
      });
      const bContext = yield* ctl<ReadonlyArray<unknown>>("context", {
        sessionID: b,
      });
      const bRunsWhileStopped = {
        started: bRuns("started"),
        interrupted: bRuns("interrupted"),
        succeeded: bRuns("succeeded"),
        failed: bRuns("failed"),
      };

      yield* ctl("prompt", { sessionID: root, text: "CMD-LIST" });
      const listText = yield* Effect.promise(() =>
        until("list result", () => capturedToolResult(dir, "r_list"), 30_000),
      );
      yield* Effect.promise(() => waitIdle(instance, root));
      const latches = listedLatches(codeModeValue(listText));

      const userAt = Date.now();
      yield* opencode.session
        .prompt({
          sessionID: b as PromptInput["sessionID"],
          text: "USER-DIRECT carry on",
        })
        .pipe(Effect.orDie);
      const userRunSucceeded = yield* within(
        () =>
          forSession(events(readLog(dir)), b).some(
            (e) => e.at >= userAt && e.type === "session.execution.succeeded",
          ),
        15_000,
      );
      const userContext = yield* ctl<ReadonlyArray<unknown>>("context", {
        sessionID: b,
      });
      // B's report wakes A, whose answer wakes the root.
      yield* Effect.sleep(1000);
      yield* Effect.promise(async () => {
        for (const id of [b, a, root]) await waitIdle(instance, id);
      });

      const lineFor = (id: string) =>
        stopText.split("\n").find((line) => line.startsWith(`- ${id}`)) ?? "";
      const noticesTo = (sessionID: string, childID: string) =>
        completionNotices(dir, sessionID, childID).map((n) => ({
          t: n.at - releaseAt,
          text: n.text,
        }));

      const evidence = {
        dir,
        version,
        sessions: { root, a, b, c },
        before,
        stopText,
        bEvents: forSession(events(readLog(dir)), b).map((e) => ({
          t: e.at - releaseAt,
          type: e.type,
          itemType: e.itemType,
          reason: e.reason,
        })),
        bRunsWhileStopped,
        reports: {
          toB: noticesTo(b, c),
          toA: noticesTo(a, b),
          toRoot: noticesTo(root, a),
        },
        aHeardCancelled,
        latches: Object.fromEntries(
          [a, b, c].map((id) => [id, latches.get(id) ?? null]),
        ),
        userPromptAfterReleaseMs: userAt - releaseAt,
        userPromptSeen,
        plugin: pluginConsole(artifacts),
      };

      const checks = {
        setUp:
          before.aBusy &&
          !before.bBusy &&
          before.cBusy &&
          before.rootReports === 0,
        cShellInterrupted: Option.isSome(cInterrupted),
        bCovered: /: (already idle|stopped)$/.test(lineFor(b)),
        cStopped: lineFor(c).endsWith(`, launched by ${b}: stopped`),
        bWokenRunInterrupted:
          bWoken &&
          bRunsWhileStopped.started > 0 &&
          bRunsWhileStopped.interrupted === bRunsWhileStopped.started,
        bNeverAnsweredWhileStopped:
          bRunsWhileStopped.succeeded === 0 &&
          !JSON.stringify(bContext).includes(WOKEN_REPLY),
        aHeardBCancelled: !reportsWokenRuns(version) || aHeardCancelled,
        rootHeardAnswer,
        latchesActive:
          latches.get(b) === "active" && latches.get(c) === "active",
        userPromptCarriedNote:
          userPromptSeen !== undefined &&
          userPromptSeen.startsWith('<stopped-by-parent at="') &&
          userPromptSeen.includes(`>${REASON}</stopped-by-parent>`),
        userPromptAnswered:
          userRunSucceeded && JSON.stringify(userContext).includes(USER_ANSWER),
        probeNeverEnforced: readLog(dir).every((r) => r.kind !== "enforce"),
      };

      yield* finishScenario(dir, "stop-idle-parent", evidence, checks);
    }),
);
