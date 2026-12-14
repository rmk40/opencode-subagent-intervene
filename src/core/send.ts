// Sends a message from a parent to one of its subagents without stopping it, and can switch the
// subagent's agent or model. The message is steered into the subagent's inbox, so a running subagent
// reads it at its next step boundary. An idle subagent is woken by the message only when it is a
// direct child of the caller and the host reports a run the plugin starts to the session's parent,
// as OpenCode does from 2.3: the woken run's result then reaches the caller as a subagent report,
// as after `subagent`. Before 2.3 such a run has no subagent job, so its result would never reach
// the parent. A grandchild's run reports to its own parent instead of the caller. Idle targets are
// refused in both cases. OpenCode reads a session's agent and model when each step and each retry
// starts, before it takes in steered messages. The switch is made before the message is posted, so
// the step that reads the message runs with what was switched, unless that step had already read
// the agent and model when the switch landed.

import { type ActivityTracker, idleSince } from "@/core/activity";
import { assertDescendant, type Descendant } from "@/core/ancestry";
import { errorMessage, overLimit } from "@/core/errors";
import type { Latch } from "@/core/latch";
import {
  type Clock,
  type ModelRef,
  PLUGIN_ID,
  type RunState,
  type SessionID,
  type SessionInfo,
  type SessionMessenger,
  type SessionReader,
  type SessionSwitcher,
} from "@/core/ports";
import type { RunStateTracker } from "@/core/run-state";
import { sanitizeBlock, sanitizeText } from "@/core/sanitize";
import { CONTINUE_NESTED_NOTE, CONTINUE_OWN_NOTE } from "@/core/stop";
import { formatDuration } from "@/core/summarize";
import { codePointCount } from "@/core/text";
import {
  agentChange,
  describeChanges,
  formatModelRef,
  modelChange,
  NOTHING_SWITCHED,
  parseModelRef,
  planSwitch,
  sameModel,
  type SwitchPlan,
  switchedValues,
} from "@/core/switch";

export const MESSAGE_MAX_CODE_POINTS = 8000;
/** The element that wraps a parent message in the text the subagent reads. */
export const MESSAGE_WRAPPER = "parent-message";
/** Shown to people in OpenCode next to the message. */
export const MESSAGE_DESCRIPTION = "Message from parent";
/** `kind` in the metadata of a parent message. */
export const MESSAGE_KIND = "parent-message";
/** Cap on the caller's session ID inside the message markup. */
const CALLER_ID_MAX_CODE_POINTS = 100;
/** How often a switch is planned again because someone else switched the target meanwhile. */
const MAX_REPLANS = 2;
/**
 * How often the agent a woken run would use is checked again because it changed while the call was
 * checked.
 */
const MAX_WAKE_RECHECKS = 2;
/** Ends the errors of a call without a switch that sent nothing. */
export const NOTHING_SENT = "Nothing was sent.";

const CONTINUE_IDLE_NOTE =
  "To give it your message, continue it: call subagent with its sessionID and the message.";

const WAKE_WITH_MESSAGE_NOTE =
  "To switch it and wake it, call subagent_send again with the same model or agent and a message.";

const WAKE_WITH_AGENT_NOTE =
  "To switch it and wake it, call subagent_send again with the same model, an agent and a message.";

/** Nothing was sent, or what the message says was switched. The message is written for the calling model. */
export class SendError extends Error {
  override name = "SendError";
}

export interface SendDeps {
  readonly reader: SessionReader;
  readonly messenger: SessionMessenger;
  readonly switcher: SessionSwitcher;
  readonly latch: Pick<Latch, "isActive">;
  readonly runState: Pick<RunStateTracker, "observe">;
  readonly clock: Pick<Clock, "now">;
  /** Live activity, for the target's last activity. Without it, none is known. */
  readonly activity?: Pick<ActivityTracker, "get">;
}

export interface SendCall {
  readonly callerID: SessionID;
  /** Aborted when the calling tool call is interrupted. */
  readonly signal: AbortSignal;
  /**
   * Checks that the caller may run `agent` as a subagent, before the target is switched to it or
   * woken to run it. A rejection propagates, and nothing is switched or sent.
   */
  readonly confirmAgent: (agent: string) => Promise<void>;
}

export interface SendRequest {
  readonly sessionID: SessionID;
  /** Model-written; sanitized before it is sent. Optional when `model` or `agent` is given. */
  readonly message?: string;
  /** Model-written `providerID/modelID[#variant]`. Blank counts as absent. */
  readonly model?: string;
  /** Model-written agent ID. Blank counts as absent. */
  readonly agent?: string;
}

export interface SendOptions {
  /** Whether stopped sessions are kept stopped. With it on, a stopped target is refused. Default true. */
  readonly latch?: boolean;
  /**
   * Whether a message wakes an idle direct child instead of being refused. Turn it on only when the
   * host reports a run the plugin starts to the session's parent, as OpenCode does from 2.3; before
   * that, the woken run's result reaches no one. Default false.
   */
  readonly wakeIdle?: boolean;
}

export interface PostedMessage {
  /**
   * The message's inbox item ID. Core keeps it as the message's ID once the message is delivered,
   * so finding it among the target's messages shows the target has read it.
   */
  readonly messageID: string;
  /** When the message was admitted, in epoch milliseconds. */
  readonly postedAt: number;
}

export interface SendResult {
  /** The target, with its record as last read: for a switch, right before it changed anything. */
  readonly target: Descendant;
  /** The message posted; absent when the call carried none. */
  readonly posted?: PostedMessage;
  /** What the call asked to switch, and what it switched; absent when it asked for neither. */
  readonly switch?: SwitchPlan;
  /**
   * What the target ran when it was read again after the switch, where that differs from what the
   * call set: `agent Y`, `its default agent`, `model Z`, `its default model`, or an agent and a model
   * joined by `and`. Someone else switched it meanwhile, so the call's switch may have been replaced.
   * Set only when the call was to wake the target, switched it, and then found it no longer idle with
   * a recorded end, so the message only went in its queue.
   */
  readonly replaced?: string;
  /**
   * Run state observed before anything was switched or posted: running or unknown, or idle when the
   * call set out to wake the target. `woke` says whether it did.
   */
  readonly before: RunState;
  /**
   * Whether the message was posted to wake the idle target. The run it starts reports to the caller
   * when it ends.
   */
  readonly woke: boolean;
  /** Run state observed right after the message was admitted, or after the switch without one. */
  readonly after: RunState;
}

/**
 * Switches a subagent of the caller to the agent or model asked for, then steers the message into
 * it. A running target reads the message at its next step. With `options.wakeIdle`, an idle direct
 * child that recorded the end of its last run and has an agent is woken by the message, once
 * `call.confirmAgent` has passed for the agent the woken run uses; a switch that already confirmed
 * that agent counts. Throws `SendError`, `SwitchError` or an `AncestryError` before anything is
 * switched or sent: a stopped target is refused, and so is an idle one that is not woken, including
 * one OpenCode reports idle although its last run recorded no end, since nothing would read the
 * message or use the switch until it is continued. A switch is also refused for a target in another
 * directory than the switcher's. Checking the catalog and the permission can take long, so before a
 * switch or a wake changes anything, the target's record, stop and run state are read again, and
 * once more after a switch when the message is to wake the target. A switch that fails partway,
 * and a message that fails or is withheld after the switch, throw a `SendError` that says what was
 * switched. Resolves `undefined` when `call.signal` aborts before anything is switched or posted.
 * Surrounding whitespace in the session ID is ignored.
 */
export async function sendToSubagent(
  deps: SendDeps,
  call: SendCall,
  request: SendRequest,
  options: SendOptions = {},
): Promise<SendResult | undefined> {
  const latching = options.latch ?? true;
  const agent = optionalInput(request.agent);
  const modelInput = optionalInput(request.model);
  const switching = agent !== undefined || modelInput !== undefined;
  const message =
    request.message === undefined
      ? undefined
      : sanitizeMessage(request.message, switching);
  const model =
    modelInput === undefined ? undefined : parseModelRef(modelInput);
  if (message === undefined && !switching) {
    throw new SendError(
      "Nothing was sent: give a message, a model or an agent.",
    );
  }
  const target = await assertDescendant(
    deps.reader,
    request.sessionID.trim(),
    call.callerID,
  );
  const nothing = switching ? NOTHING_SWITCHED : NOTHING_SENT;
  // The agent a woken run would use is the one asked for, which the switch sets, or the recorded one.
  const wakeOf = (info: SessionInfo): Wake | undefined =>
    options.wakeIdle === true
      ? {
          direct: target.depth === 1,
          message: message !== undefined,
          agent: agent ?? info.agent,
        }
      : undefined;
  const wakeAgent = (info: SessionInfo) => wakingAgent(wakeOf(info));
  // The agents the caller was confirmed to be allowed to run as a subagent during this call: those
  // a switch changes to and those a woken run uses. None is asked about twice.
  const approved = new Set<string>();
  const confirm = async (name: string) => {
    if (approved.has(name)) return;
    await call.confirmAgent(name);
    approved.add(name);
  };
  await refuseStopped(deps, target, switching, latching);
  let before = await observeTarget(
    deps,
    target,
    switching,
    wakeOf(target.info),
  );
  let plan: SwitchPlan | undefined;
  // The target as last read; a switch or a wake reads it again before it changes anything.
  let current = target;
  const asked = {
    ...(agent === undefined ? {} : { agent }),
    ...(model === undefined ? {} : { model }),
  };
  if (switching) {
    refuseOtherDirectory(deps.switcher, target, target.info);
    plan = await planSwitch(deps.switcher, target.info, asked);
    const switchTo = agentChange(plan)?.to;
    if (switchTo !== undefined) await confirm(switchTo);
  }
  const toWake = before === "idle" ? wakeAgent(target.info) : undefined;
  if (toWake !== undefined) await confirm(toWake);
  if (switching || before === "idle") {
    // Catalog reads, and a permission prompt waiting on a person, leave time for the subagent to be
    // moved, switched by someone else, stopped, continued or finish its run. Its record is read
    // again, and the switch planned again while that record shows another agent or model. The stop
    // and the run state are checked last, so nothing else runs between them and the first change.
    // A target that finished its run meanwhile, or whose agent changed, is woken only once the
    // agent its woken run uses is confirmed. Replans and those checks are counted apart, so one
    // outside change does not use up both.
    let replans = 0;
    let wakeRechecks = 0;
    for (;;) {
      const fresh = await deps.reader.get(target.id);
      if (fresh === undefined) {
        throw new SendError(
          `Subagent ${target.id} was deleted while this call was checked. ${nothing}`,
        );
      }
      if (switching) refuseOtherDirectory(deps.switcher, target, fresh);
      const replan = switching && !sameSelection(fresh, current.info);
      current = { ...target, info: fresh };
      if (replan) {
        replans += 1;
        if (replans > MAX_REPLANS) {
          throw new SendError(
            `Subagent ${target.id} kept being switched by someone else while this call was checked. ${nothing}`,
          );
        }
        plan = await planSwitch(deps.switcher, fresh, asked);
        const newAgent = agentChange(plan);
        // Its agent changed away from the one asked for, which this call has not confirmed.
        if (newAgent !== undefined && !approved.has(newAgent.to)) {
          throw new SendError(
            `Subagent ${target.id} was switched to agent ${fresh.agent ?? "(its default)"} while this call was checked. ${nothing} To switch it to ${newAgent.to}, call subagent_send again.`,
          );
        }
        continue;
      }
      await refuseStopped(deps, current, switching, latching);
      before = await observeTarget(deps, current, switching, wakeOf(fresh));
      const unconfirmed = before === "idle" ? wakeAgent(fresh) : undefined;
      if (unconfirmed !== undefined && !approved.has(unconfirmed)) {
        wakeRechecks += 1;
        if (wakeRechecks > MAX_WAKE_RECHECKS) {
          throw new SendError(
            `The agent of subagent ${target.id} kept changing while this call was checked. ${nothing}`,
          );
        }
        await confirm(unconfirmed);
        continue;
      }
      break;
    }
  }
  if (call.signal.aborted) return undefined;
  // The agent the woken run uses, which this call confirmed; undefined when nothing is woken.
  const wakeWith = before === "idle" ? wakeAgent(current.info) : undefined;
  let woke = wakeWith !== undefined;
  let replaced: string | undefined;

  if (plan !== undefined) await applySwitch(deps.switcher, current, plan);
  const switched =
    plan === undefined ? undefined : describeChanges(switchedValues(plan));
  if (wakeWith !== undefined && plan !== undefined && switched !== undefined) {
    // Switching awaits the host, which leaves time for the subagent to be stopped, switched again
    // or continued before the message would wake it.
    const recheck = await recheckWake(
      deps,
      current,
      {
        agent: wakeWith,
        ...(plan.model === undefined ? {} : { model: plan.model.to }),
      },
      switched,
      latching,
    );
    woke = recheck.wake;
    replaced = recheck.replaced;
  }
  let posted: PostedMessage | undefined;
  if (message !== undefined) {
    if (call.signal.aborted) {
      if (switched === undefined) return undefined;
      throw new SendError(
        `The call was cancelled after it switched ${target.id} ${switched}, so your message was not sent. The switch stays in effect from its next model request.`,
      );
    }
    try {
      // For a wake, the stop, the run state and the agent were last checked right before this post.
      // A stop or a switch that lands between that check and the host admitting the post can still
      // let the message wake the subagent; only a host call that posts on those conditions could
      // close that window. With stops kept, the latch interrupts a run woken in a stopped subagent.
      const item = await deps.messenger.synthetic({
        sessionID: target.id,
        text: renderParentMessage(call.callerID, message),
        description: MESSAGE_DESCRIPTION,
        metadata: {
          plugin: PLUGIN_ID,
          kind: MESSAGE_KIND,
          from: call.callerID,
        },
        delivery: "steer",
        resume: woke,
      });
      posted = { messageID: item.id, postedAt: item.createdAt };
    } catch (error) {
      if (switched === undefined) throw error;
      throw new SendError(
        `Switched ${target.id} ${switched}, but your message could not be sent: ${errorMessage(error)}. The switch stays in effect from its next model request. To deliver the message, call subagent_send again without model or agent.`,
      );
    }
  }

  const after = await deps.runState.observe(current.id, current.info);
  return {
    target: current,
    ...(posted === undefined ? {} : { posted }),
    ...(plan === undefined ? {} : { switch: plan }),
    ...(replaced === undefined ? {} : { replaced }),
    before,
    woke,
    after: after.state,
  };
}

/** Throws `SendError` when stops are kept and the target is stopped. */
async function refuseStopped(
  deps: SendDeps,
  target: Descendant,
  switching: boolean,
  latching: boolean,
): Promise<void> {
  if (latching && (await deps.latch.isActive(target.id))) {
    throw new SendError(
      `Subagent ${target.id} is stopped, so ${switching ? "nothing was switched or sent" : "nothing was sent"}. ${continueNote(target, CONTINUE_OWN_NOTE)}`,
    );
  }
}

/** What a call that switched the target expects to find before the message wakes it. */
interface WakeSelection {
  /** The agent the switch set, or the one the call confirmed for the woken run. */
  readonly agent: string;
  /** The model the switch set; absent when the plan names none. */
  readonly model?: ModelRef;
}

/** What `recheckWake` found. */
interface WakeRecheck {
  /** Whether the message still wakes the target. */
  readonly wake: boolean;
  /** What the target runs instead of what the call set, as `selectionChange` writes it. */
  readonly replaced?: string;
}

/**
 * What `info` runs that differs from `expected`: `agent Y`, `its default agent`, `model Z`, `its
 * default model`, or an agent and a model joined by `and`. The model is compared only when
 * `expected` names one, with its variant. Undefined when nothing differs.
 */
function selectionChange(
  info: SessionInfo,
  expected: WakeSelection,
): string | undefined {
  const changed = [
    ...(info.agent === expected.agent
      ? []
      : [
          info.agent === undefined
            ? "its default agent"
            : `agent ${info.agent}`,
        ]),
    ...(expected.model === undefined || sameModel(info.model, expected.model)
      ? []
      : [
          info.model === undefined
            ? "its default model"
            : `model ${formatModelRef(info.model)}`,
        ]),
  ];
  return changed.length === 0 ? undefined : changed.join(" and ");
}

/**
 * After a switch, whether the message still wakes the target. Reads its record, then its stop, then
 * its run state. No wake when it is running, its run state is unknown or it is idle with no
 * recorded end: the message then only goes in its queue, and `replaced` says what it runs when that
 * differs from what the call set, `expected`. A target still idle with a recorded end must run
 * `expected`, since the woken run uses its agent and model and the permission was checked for that
 * agent. Throws `SendError`, saying what was switched, when the target was deleted, stopped or
 * switched to another agent or model meanwhile, or when a read fails.
 */
async function recheckWake(
  deps: SendDeps,
  target: Descendant,
  expected: WakeSelection,
  switched: string,
  latching: boolean,
): Promise<WakeRecheck> {
  const unsent = `Switched ${target.id} ${switched}, but your message could not be sent`;
  const read = async <T>(what: string, run: () => Promise<T>): Promise<T> => {
    try {
      return await run();
    } catch (error) {
      throw new SendError(
        `${unsent}: ${what} could not be read: ${errorMessage(error)}. The switch stays in effect from its next model request. To deliver the message, call subagent_send again without model or agent.`,
      );
    }
  };
  const fresh = await read("its record", () => deps.reader.get(target.id));
  if (fresh === undefined) {
    throw new SendError(`${unsent}: it was deleted meanwhile.`);
  }
  if (
    latching &&
    (await read("whether it is stopped", () => deps.latch.isActive(target.id)))
  ) {
    throw new SendError(
      `${unsent}: it was stopped meanwhile. The switch stays in effect from its next model request. ${CONTINUE_OWN_NOTE}`,
    );
  }
  const observed = await read("its run state", () =>
    deps.runState.observe(target.id, fresh),
  );
  const replaced = selectionChange(fresh, expected);
  if (observed.state !== "idle" || observed.noRecordedEnd === true) {
    return { wake: false, ...(replaced === undefined ? {} : { replaced }) };
  }
  if (fresh.agent === undefined) {
    throw new SendError(
      `${unsent}: its agent is no longer recorded, so the switch this call made may have been replaced, and waking it needs a permission check for an agent. To deliver the message, call subagent_send again with an agent and the message, or continue it with subagent.`,
    );
  }
  if (replaced !== undefined) {
    throw new SendError(
      `${unsent}: it was switched to ${replaced} meanwhile, so the switch this call made may have been replaced. To deliver the message, call subagent_send again with the message, and with model or agent if you still want it switched.`,
    );
  }
  return { wake: true };
}

/**
 * Throws `SendError` when `info` puts the target in another directory than the switcher's. OpenCode
 * keeps a catalog per location and gives the plugin only its own location's, so a model or agent
 * elsewhere cannot be checked. A session records only the directory of its location, so the
 * directory is what is compared.
 */
function refuseOtherDirectory(
  switcher: Pick<SessionSwitcher, "directory">,
  target: Descendant,
  info: SessionInfo,
): void {
  if (info.location.directory === switcher.directory) return;
  throw new SendError(
    `Subagent ${target.id} runs in ${info.location.directory}, a different directory from this plugin instance's (${switcher.directory}), so its model and agent can't be checked from here: OpenCode gives the plugin only the agents and models of its own directory. ${NOTHING_SWITCHED} To switch it, call subagent_send from a session in that directory${target.depth === 1 ? ", or continue it with subagent, its sessionID, an agent and model" : ""}.`,
  );
}

/** Whether two reads of a session record the same agent and model. */
function sameSelection(a: SessionInfo, b: SessionInfo): boolean {
  return (
    a.agent === b.agent &&
    a.model?.providerID === b.model?.providerID &&
    a.model?.id === b.model?.id &&
    a.model?.variant === b.model?.variant
  );
}

/** The input trimmed; undefined when absent or blank, as models fill optional fields with "". */
function optionalInput(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed === undefined || trimmed === "" ? undefined : trimmed;
}

/** How the call would wake the target if it is idle, when waking is on. */
interface Wake {
  /**
   * Whether the target is a direct child of the caller. A woken run reports to the target's own
   * parent, so only a direct child's report reaches the caller.
   */
  readonly direct: boolean;
  /** Whether the call carries a message; only a message wakes the target. */
  readonly message: boolean;
  /** The agent the woken run would use; undefined when none was asked for or recorded. */
  readonly agent: string | undefined;
}

/**
 * The agent a woken run would use, when the call can wake the target: it is a direct child, the
 * call carries a message, and the agent is known, since waking needs the permission check for it.
 */
function wakingAgent(wake: Wake | undefined): string | undefined {
  return wake?.direct === true && wake.message ? wake.agent : undefined;
}

/**
 * The target's run state: running or unknown, or idle when `wake` can wake it and the last run
 * recorded its end. `wake` is undefined when waking is off. Throws `SendError` when it is idle
 * otherwise, including idle with no recorded end. `switching` names the switch in the error and
 * adds how to continue a direct child with a different model. With `wake`, an idle refusal says why
 * the target was not woken.
 */
async function observeTarget(
  deps: SendDeps,
  target: Descendant,
  switching: boolean,
  wake: Wake | undefined,
): Promise<RunState> {
  const observed = await deps.runState.observe(target.id, target.info);
  if (observed.state !== "idle") return observed.state;
  if (wakingAgent(wake) !== undefined && observed.noRecordedEnd !== true) {
    return "idle";
  }
  // Read again: the session may have ended its run since the ancestry check read it.
  const info = (await deps.reader.get(target.id)) ?? target.info;
  const nothing = switching
    ? "nothing was switched or sent"
    : "nothing was sent";
  const unread = switching
    ? "neither a switch nor a message would take effect"
    : "the message would not be read";
  const how = continueNote(
    target,
    switching
      ? `To continue it with a different model or agent, call subagent with its sessionID, a prompt, model, and agent: ${info.agent === undefined ? "its current agent" : `its current agent, ${info.agent},`} to keep that agent, or another agent to switch to it.`
      : CONTINUE_IDLE_NOTE,
  );
  const age = idleAge(info, deps.clock.now());
  if (observed.noRecordedEnd === true) {
    throw new SendError(
      `Subagent ${target.id} is not running, so ${nothing}: OpenCode reports it idle, but its last run recorded no end, so ${unread} until it is continued with subagent. ${unendedAge(deps, target.id)} ${how}`,
    );
  }
  if (wake !== undefined && !wake.direct) {
    throw new SendError(
      `Subagent ${target.id} is idle, so ${nothing}: it can't be woken from here, because a run it starts reports to its own parent, not to you. ${age} ${how}`,
    );
  }
  if (wake !== undefined && !wake.message) {
    throw new SendError(
      wake.agent === undefined
        ? `Subagent ${target.id} is idle, so ${nothing}: a switch without a message doesn't start it. Waking it would also need an agent, since its agent isn't recorded and waking needs a permission check for an agent. ${age} ${WAKE_WITH_AGENT_NOTE} ${how}`
        : `Subagent ${target.id} is idle, so ${nothing}: a switch without a message doesn't start it. ${age} ${WAKE_WITH_MESSAGE_NOTE} ${how}`,
    );
  }
  if (wake !== undefined) {
    throw new SendError(
      `Subagent ${target.id} is idle, so ${nothing}: it can't be woken, since its agent isn't recorded and waking it needs a permission check for that agent. ${age} To wake it, make the same call with an agent added, which switches it to that agent. ${how}`,
    );
  }
  throw new SendError(
    `Subagent ${target.id} is idle, so ${nothing}: ${switching ? "subagent_send only reaches a running subagent" : "a message only reaches a running subagent"}. ${age} ${how}`,
  );
}

/**
 * Switches the agent, then the model. Throws `SendError`: when the agent fails nothing was switched,
 * and when the model fails after the agent, the error says the agent was switched.
 */
async function applySwitch(
  switcher: SessionSwitcher,
  target: Descendant,
  plan: SwitchPlan,
): Promise<void> {
  const agent = agentChange(plan);
  const model = modelChange(plan);
  if (agent !== undefined) {
    try {
      await switcher.switchAgent(target.id, agent.to);
    } catch (error) {
      throw new SendError(
        `Could not switch ${target.id} to agent ${agent.to}: ${errorMessage(error)}. ${NOTHING_SWITCHED}`,
      );
    }
  }
  if (model !== undefined) {
    try {
      await switcher.switchModel(target.id, model.to);
    } catch (error) {
      const to = formatModelRef(model.to);
      throw new SendError(
        agent === undefined
          ? `Could not switch ${target.id} to model ${to}: ${errorMessage(error)}. ${NOTHING_SWITCHED}`
          : `Switched ${target.id} ${describeChanges({ agent })}, but could not switch its model to ${to}: ${errorMessage(error)}. Nothing was sent. It runs agent ${agent.to} with ${model.from === undefined ? "its previous model" : `model ${formatModelRef(model.from)}`} from its next model request.`,
      );
    }
  }
}

/**
 * The text the subagent reads: the message from `sanitizeBlock`, on lines of its own between the
 * tags that mark it as coming from the caller.
 */
export function renderParentMessage(
  callerID: SessionID,
  message: string,
): string {
  const from = sanitizeText(
    callerID,
    CALLER_ID_MAX_CODE_POINTS,
    "attribute",
  ).text;
  return `<${MESSAGE_WRAPPER} from="${from}">\n${message}\n</${MESSAGE_WRAPPER}>`;
}

/**
 * `own` for a direct child of the caller. Only a session's own parent can continue it, so for a
 * deeper target the note names that parent instead.
 */
export function continueNote(target: Descendant, own: string): string {
  return target.depth === 1
    ? own
    : `${CONTINUE_NESTED_NOTE} This one was launched by ${target.parentID}.`;
}

/**
 * The message from `sanitizeBlock`. One with no visible text is refused, or counts as absent when
 * the call switches something.
 */
function sanitizeMessage(raw: string, switching: boolean): string | undefined {
  const text = sanitizeBlock(raw, MESSAGE_WRAPPER);
  if (text === "") {
    if (switching) return undefined;
    throw new SendError("message must contain visible text; nothing was sent.");
  }
  const length = codePointCount(text);
  if (length > MESSAGE_MAX_CODE_POINTS) {
    throw new SendError(
      `message is ${overLimit(length, MESSAGE_MAX_CODE_POINTS)}. ${switching ? NOTHING_SWITCHED : NOTHING_SENT}`,
    );
  }
  return text;
}

/** How long ago an idle session went idle, as a sentence. */
function idleAge(info: SessionInfo, now: number): string {
  const idle = idleSince(info, false);
  return idle === undefined
    ? "When it went idle was not recorded."
    : `It went idle ${formatDuration(Math.max(0, now - idle))} ago.`;
}

/** For a session whose last run recorded no end, its idle time is unknown; its last activity may not be. */
function unendedAge(deps: SendDeps, sessionID: SessionID): string {
  const last = deps.activity?.get(sessionID)?.lastProgressAt;
  return last === undefined
    ? "When it stopped running is unknown."
    : `When it stopped running is unknown; its last activity was ${formatDuration(Math.max(0, deps.clock.now() - last))} ago.`;
}
