// Adapters from the plugin context to the ports the core modules use. Plugin domain methods ignore
// abort signals, so nothing here takes one, and the one call that can stay pending indefinitely,
// `session.wait`, is shared per session instead of repeated. From OpenCode 2.4, `session.wait` and
// `session.instructions` belong to the host's experimental session API, which can change within
// the supported range, so they are only used here and `wait` is checked for before use.

import type { Plugin } from "@opencode/plugin";
import {
  type Clock,
  type Json,
  type Logger,
  type ModelReader,
  type PermissionReader,
  PLUGIN_ID,
  type Scheduler,
  type SessionControl,
  type SessionCompactor,
  type SessionID,
  type SessionInstructionEntries,
  type SessionMessenger,
  type SessionReader,
  type SessionSwitcher,
  type Store,
} from "@/core/ports";
import type { SubagentPermissionRequest } from "@/tools/send";
import { TOOL_PERMISSION } from "@/tools/shared";
import type { StopPermissionRequest } from "@/tools/stop";

/** Children per `session.list` page. */
export const LIST_PAGE_SIZE = 100;
/** Entries per storage scan page; the host caps a page at 1000. */
export const SCAN_PAGE_SIZE = 1000;
/** Permission action checked before a stop when `confirmStop` is on. */
export const STOP_PERMISSION = "subagent_stop";

/**
 * Whether OpenCode of `version`, as `ctx.app.version` gives it, reports a run that a plugin's message
 * starts in an idle subagent to the subagent's parent, the way it reports a run its `subagent` tool
 * starts. OpenCode does from 2.3.0. Before that such a run has no subagent job, so its result
 * reaches no one. True for a semver version at or after 2.3.0, and false for a missing version, for
 * one that isn't `major.minor.patch` with an optional prerelease and build suffix, and for one
 * before 2.3.0. Semver orders a prerelease before its release, so `2.3.0-beta.1` counts as before
 * 2.3.0, while `2.4.0-beta.1` doesn't. Dev builds, versioned `0.0.0-dev-…`, count as before 2.3.0.
 */
export function reportsPluginRuns(version: string | undefined): boolean {
  if (version === undefined) return false;
  const match = /^(\d+)\.(\d+)\.(\d+)(-[^+]*)?(?:\+.*)?$/.exec(version.trim());
  if (match === null) return false;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (major !== 2) return major > 2;
  if (minor !== 3) return minor > 3;
  return patch > 0 || match[4] === undefined;
}

export interface Host {
  readonly reader: SessionReader;
  readonly models: ModelReader;
  readonly compactor: SessionCompactor;
  readonly control: SessionControl;
  readonly permissions: PermissionReader;
  readonly messenger: SessionMessenger;
  readonly switcher: SessionSwitcher;
  readonly instructions: SessionInstructionEntries;
  readonly store: Store;
  readonly clock: Clock;
  readonly scheduler: Scheduler;
  readonly logger: Logger;
  /**
   * Whether the host offers `session.wait`. Without it, `control.waitIdle` rejects, so probes
   * report unknown.
   */
  readonly waitAvailable: boolean;
  /**
   * Asks for the `subagent_stop` permission on one root agent. Resolves when allowed; a deny rule
   * or a refusal rejects, and the rejection must propagate out of the tool.
   */
  readonly assertStop: (request: StopPermissionRequest) => Promise<void>;
  /**
   * Asks for the `subagent` permission on the agent a subagent is switched to, as OpenCode's own
   * `subagent` tool does before it runs an agent as a subagent. Resolves when allowed; a deny rule or
   * a refusal rejects, and the rejection must propagate out of the tool.
   */
  readonly assertSubagent: (
    request: SubagentPermissionRequest,
  ) => Promise<void>;
}

export function createHost(ctx: Plugin.Context, logger: Logger): Host {
  const waitAvailable = typeof ctx.session.wait === "function";
  if (!waitAvailable) {
    logger.warn(
      "this OpenCode has no session.wait: run state that no event has shown is reported as unknown, and stall notices and run-state reconciliation are off",
    );
  }
  return {
    reader: sessionReader(ctx),
    models: {
      async list(directory) {
        return (await ctx.model.list({ location: { directory } })).data;
      },
    },
    compactor: {
      async compact(input) {
        const item = await ctx.session.compact(input);
        return { id: item.id, delivery: item.delivery };
      },
    },
    control: sessionControl(ctx, waitAvailable),
    permissions: {
      async pendingRequestIDs(sessionID) {
        const requests = await ctx.permission.list({ sessionID });
        return requests.map((request) => request.id);
      },
    },
    messenger: sessionMessenger(ctx),
    switcher: sessionSwitcher(ctx),
    instructions: {
      list: (sessionID) => ctx.session.instructions.entry.list({ sessionID }),
      put: (input) => ctx.session.instructions.entry.put(input),
      remove: (input) => ctx.session.instructions.entry.remove(input),
    },
    store: pluginStore(ctx),
    clock: systemClock,
    scheduler: unrefScheduler,
    logger,
    waitAvailable,
    assertStop: (request) =>
      assertToolPermission(ctx, STOP_PERMISSION, request.rootAgent, request),
    assertSubagent: (request) =>
      assertToolPermission(ctx, TOOL_PERMISSION, request.subagent, request),
  };
}

/**
 * Asserts `action` on one resource for a tool call, and saves an "always" answer for that
 * resource. OpenCode asks a person only when the caller's rules say to ask.
 */
function assertToolPermission(
  ctx: Plugin.Context,
  action: string,
  resource: string,
  call: {
    readonly sessionID: string;
    readonly agent: string;
    readonly messageID: string;
    readonly callID: string;
  },
): Promise<void> {
  return ctx.permission.assert({
    action,
    resources: [resource],
    save: [resource],
    sessionID: call.sessionID,
    agent: call.agent,
    source: { type: "tool", messageID: call.messageID, id: call.callID },
  });
}

/**
 * Reads this instance's own catalog. `ctx.model.list` returns it whatever location it is given, so
 * neither list is asked for another location. Like the other adapters, it reads `ctx` only on use.
 */
function sessionSwitcher(ctx: Plugin.Context): SessionSwitcher {
  return {
    get directory() {
      return ctx.location.directory;
    },
    async agents() {
      return (await ctx.agent.list()).data;
    },
    async models(types) {
      return (await ctx.model.list(types === undefined ? {} : { types })).data;
    },
    switchAgent: (sessionID, agent) =>
      ctx.session.switchAgent({ sessionID, agent }),
    switchModel: (sessionID, model) =>
      ctx.session.switchModel({ sessionID, model }),
  };
}

function sessionReader(ctx: Plugin.Context): SessionReader {
  return {
    async get(sessionID) {
      try {
        return await ctx.session.get({ sessionID });
      } catch (error) {
        if (isMissingSession(error)) return undefined;
        throw error;
      }
    },
    async children(parentID, cursor, order = "asc") {
      // Core pages by `time.updated` with a keyset cursor that keeps the order. In ascending order,
      // a child that is updated while the walk is paging moves past the cursor and appears on a
      // later page, so it can be listed twice (callers drop repeats) but never skipped, which
      // descending order allows.
      const page = await ctx.session.list({
        parentID,
        order,
        limit: LIST_PAGE_SIZE,
        ...(cursor === undefined ? {} : { cursor }),
      });
      // Core returns a `next` cursor for every non-empty page; a short page is the last one, so
      // stopping there saves a request that would come back empty.
      const next =
        page.data.length < LIST_PAGE_SIZE
          ? undefined
          : (page.cursor.next ?? undefined);
      return next === undefined
        ? { data: page.data }
        : { data: page.data, next };
    },
    context: (sessionID) => ctx.session.context({ sessionID }),
    async pendingPermissions(sessionID) {
      const requests = await ctx.permission.list({ sessionID });
      return requests.map((request) => request.action);
    },
  };
}

/**
 * The Promise adapter rejects with the host's typed failure itself. A missing session fails with
 * the public `SessionNotFoundError` from OpenCode 2.6.0, and with the internal
 * `Session.NotFoundError` before that. An ID that is not shaped like a session ID fails input
 * decoding with a `SchemaError` before any lookup. None of them can name one of the caller's
 * sessions.
 */
const MISSING_SESSION_TAGS: ReadonlySet<string> = new Set([
  "SessionNotFoundError",
  "Session.NotFoundError",
  "SchemaError",
]);

function isMissingSession(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "_tag" in error &&
    typeof error._tag === "string" &&
    MISSING_SESSION_TAGS.has(error._tag)
  );
}

function sessionControl(
  ctx: Plugin.Context,
  waitAvailable: boolean,
): SessionControl {
  const waits = new Map<SessionID, Promise<void>>();
  return {
    async interrupt(sessionID) {
      const result = await ctx.session.interrupt({ sessionID, resume: false });
      return result.interrupted;
    },
    waitIdle(sessionID) {
      if (!waitAvailable) {
        return Promise.reject(new Error("session.wait is not available"));
      }
      const pending = waits.get(sessionID);
      if (pending !== undefined) return pending;
      const wait: Promise<void> = ctx.session
        .wait({ sessionID })
        .finally(() => {
          if (waits.get(sessionID) === wait) waits.delete(sessionID);
        });
      waits.set(sessionID, wait);
      return wait;
    },
  };
}

function sessionMessenger(ctx: Plugin.Context): SessionMessenger {
  return {
    async synthetic(message) {
      const item = await ctx.session.synthetic({
        sessionID: message.sessionID,
        ...(message.id === undefined ? {} : { id: message.id }),
        text: message.text,
        description: message.description,
        metadata: message.metadata,
        delivery: message.delivery,
        resume: message.resume,
      });
      return { id: item.id, createdAt: item.time.created };
    },
  };
}

function pluginStore(ctx: Plugin.Context): Store {
  return {
    get: (key) => ctx.storage.get(key),
    set: (key, value: Json) => ctx.storage.set(key, value),
    remove: (key) => ctx.storage.remove(key),
    async scan(prefix) {
      const entries: Array<{ readonly key: string; readonly value: Json }> = [];
      let after: string | undefined;
      do {
        const page = await ctx.storage.scan({
          prefix,
          limit: SCAN_PAGE_SIZE,
          ...(after === undefined ? {} : { after }),
        });
        entries.push(...page.entries);
        after = page.next;
      } while (after !== undefined);
      return entries;
    },
  };
}

export const systemClock: Clock = {
  now: () => Date.now(),
  sleep: (ms, signal) =>
    new Promise<void>((resolve) => {
      if (signal?.aborted) {
        resolve();
        return;
      }
      const done = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      signal?.addEventListener("abort", done, { once: true });
    }),
};

export const unrefScheduler: Scheduler = {
  schedule(ms, task) {
    const timer = setTimeout(task, ms);
    timer.unref();
    return () => clearTimeout(timer);
  },
};

/** Writes to the console of the server process the plugin runs in. */
export function consoleLogger(prefix = `[${PLUGIN_ID}]`): Logger {
  return {
    info: (message, data) =>
      data === undefined
        ? console.info(prefix, message)
        : console.info(prefix, message, data),
    warn: (message, data) =>
      data === undefined
        ? console.warn(prefix, message)
        : console.warn(prefix, message, data),
  };
}
