/**
 * Compaction arithmetic — how many tokens a context costs, where a cut may
 * fall, and when a cut is due (port of eta-agent's
 * harness/compaction/compaction.ts, adapted to the kernel's entry vocabulary).
 *
 * This used to live in the kernel. It does not belong there: the kernel's
 * runner only ever asks a `CompactionDriver` whether to compact, and this
 * arithmetic is what a driver decides *with*. Two callers need it and both sit
 * above core: the harness's `CompactionService` (the decision) and the
 * compaction plugin (the cut). Core keeps the seam's types and nothing else.
 *
 * Nothing here summarizes: the model call belongs to the summarizer plugin.
 */

import type { AssistantMessage, Usage } from "@earendil-works/pi-ai";
import type { AgentMessage, CompactionSettings } from "@eta/core";
import type { Entry, MessageEntry } from "@eta/core/session";

/**
 * The window-independent ceiling (REFACTOR.md, memory #40/#50).
 *
 * Thresholding on `contextWindow - reserveTokens` alone lets a 1M-token model
 * resend nearly a million tokens: slow, expensive, and invisible until the
 * bill arrives. The ceiling caps how much history any single request may
 * carry, whatever the window says. Override per provider through
 * `settings.maxContextTokens`.
 *
 * 160k leaves a session whose system prompt, tool declarations and memory are
 * heavy (a Captain session freezes at ~74k tokens) room to hold a conversation
 * between compactions. A 64k ceiling sat under that static part, so every turn
 * crossed it while the part compaction cannot touch stayed over it.
 */
export const DEFAULT_MAX_CONTEXT_TOKENS = 160_000;

/** Total context tokens from provider usage. */
export function calculateContextTokens(usage: Usage): number {
  return (
    usage.totalTokens ||
    usage.input + usage.output + usage.cacheRead + usage.cacheWrite
  );
}

function getAssistantUsage(message: AgentMessage): Usage | undefined {
  if (message.role !== "assistant") return undefined;
  const assistant = message as AssistantMessage;
  if (assistant.stopReason === "aborted" || assistant.stopReason === "error")
    return undefined;
  if (assistant.usage === undefined) return undefined;
  return calculateContextTokens(assistant.usage) > 0
    ? assistant.usage
    : undefined;
}

/** Estimated context-token usage for a message list. */
export interface ContextUsageEstimate {
  /** Estimated total context tokens. */
  tokens: number;
  /** Tokens reported by the most recent assistant usage block. */
  usageTokens: number;
  /** Estimated tokens after the most recent assistant usage block. */
  trailingTokens: number;
  /** Index of the message that provided usage, or null when none exists. */
  lastUsageIndex: number | null;
}

function getLastAssistantUsageInfo(
  messages: readonly AgentMessage[],
): { usage: Usage; index: number } | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const usage = getAssistantUsage(messages[index]!);
    if (usage !== undefined) return { usage, index };
  }
  return undefined;
}

const ESTIMATED_IMAGE_CHARS = 4800;

function estimateTextAndImageContentChars(
  content: string | Array<{ type: string; text?: string }>,
): number {
  if (typeof content === "string") return content.length;
  let chars = 0;
  for (const block of content) {
    if (block.type === "text" && block.text) chars += block.text.length;
    else if (block.type === "image") chars += ESTIMATED_IMAGE_CHARS;
  }
  return chars;
}

function safeJsonStringify(value: unknown): string {
  try {
    return JSON.stringify(value) ?? "";
  } catch {
    return "";
  }
}

/** Estimate token count for one message using the conservative chars/4 heuristic. */
export function estimateTokens(message: AgentMessage): number {
  switch (message.role) {
    case "user":
      return Math.ceil(
        estimateTextAndImageContentChars(message.content as never) / 4,
      );
    case "assistant": {
      let chars = 0;
      for (const block of (message as AssistantMessage).content) {
        if (block.type === "text") chars += block.text.length;
        else if (block.type === "thinking") chars += block.thinking.length;
        else if (block.type === "toolCall")
          chars +=
            block.name.length + safeJsonStringify(block.arguments).length;
      }
      return Math.ceil(chars / 4);
    }
    case "toolResult":
      return Math.ceil(
        estimateTextAndImageContentChars(message.content as never) / 4,
      );
    case "compactionSummary":
      return Math.ceil(message.summary.length / 4);
    case "branchSummary":
      return Math.ceil(message.summary.length / 4);
    default:
      return 0;
  }
}

/** Estimated tokens of the messages themselves, ignoring provider usage. */
export function estimateMessagesTokens(
  messages: readonly AgentMessage[],
): number {
  let tokens = 0;
  for (const message of messages) tokens += estimateTokens(message);
  return tokens;
}

/** Estimate context tokens for messages, using provider usage when available. */
export function estimateContextTokens(
  messages: readonly AgentMessage[],
): ContextUsageEstimate {
  const usageInfo = getLastAssistantUsageInfo(messages);
  if (usageInfo === undefined) {
    const estimated = estimateMessagesTokens(messages);
    return {
      tokens: estimated,
      usageTokens: 0,
      trailingTokens: estimated,
      lastUsageIndex: null,
    };
  }

  const usageTokens = calculateContextTokens(usageInfo.usage);
  let trailingTokens = 0;
  for (let index = usageInfo.index + 1; index < messages.length; index += 1) {
    trailingTokens += estimateTokens(messages[index]!);
  }
  return {
    tokens: usageTokens + trailingTokens,
    usageTokens,
    trailingTokens,
    lastUsageIndex: usageInfo.index,
  };
}

/**
 * The context-token ceiling for a model: the window's reserve, or the absolute
 * ceiling, whichever comes first.
 */
export function compactionThreshold(
  contextWindow: number | undefined,
  settings: CompactionSettings,
): number {
  const ceiling = settings.maxContextTokens ?? DEFAULT_MAX_CONTEXT_TOKENS;
  // A model that does not report a window still gets the ceiling: a missing
  // window must not silently switch compaction off.
  const windowThreshold =
    contextWindow !== undefined &&
    Number.isFinite(contextWindow) &&
    contextWindow > 0
      ? contextWindow - settings.reserveTokens
      : Number.POSITIVE_INFINITY;
  return Math.min(windowThreshold, ceiling);
}

/** Whether context usage has crossed the compaction threshold. */
export function shouldCompact(
  contextTokens: number,
  contextWindow: number | undefined,
  settings: CompactionSettings,
): boolean {
  if (!settings.enabled) return false;
  return contextTokens > compactionThreshold(contextWindow, settings);
}

/**
 * Whether a threshold compaction can undo the pressure that triggered it.
 *
 * A cut replaces conversation messages only: what the provider's usage counts
 * beyond them (system prompt, tool declarations, memory) survives every
 * compaction, and the kept recent window (`keepRecentTokens`) sits on top of
 * it. When the messages fit inside that window there is nothing to cut, so a
 * cut helps only while the baseline alone is under the threshold. When the
 * messages exceed the window but baseline + kept window already reaches the
 * threshold, a cut lands at or above the threshold: worth taking once, since
 * it replaces the history that crossed the threshold, and thrash when
 * repeated — the next turn crosses the threshold again. `compactedBefore`
 * tells the two apart.
 *
 * `manual()` and `overflow()` do not consult this: a person or a rejected
 * request is the reason for them.
 *
 * `estimate` is the usage-based estimate of the context, `messageTokens` the
 * estimate of the messages alone (`estimateMessagesTokens`), and
 * `compactedBefore` whether the journal already holds a compaction.
 */
export function canThresholdCompact(
  estimate: ContextUsageEstimate,
  messageTokens: number,
  contextWindow: number | undefined,
  settings: CompactionSettings,
  compactedBefore: boolean,
): boolean {
  const threshold = compactionThreshold(contextWindow, settings);
  // Usage counts what the messages do not: the static part of the prompt.
  const baselineTokens = Math.max(0, estimate.tokens - messageTokens);
  // The messages fit inside the window a cut would keep: there is nothing to
  // trim, so a cut helps only while the baseline itself is under the ceiling.
  if (messageTokens <= settings.keepRecentTokens)
    return baselineTokens < threshold;
  // A cut that lands at or above the threshold will be asked for again on the
  // next turn. The first one is still the answer to the crossed threshold; a
  // repeat is thrash and is declined.
  const floorTokens = baselineTokens + settings.keepRecentTokens;
  if (floorTokens >= threshold) return !compactedBefore;
  return true;
}

/** Entries a cut may fall on: user/assistant messages and branch summaries. */
function findValidCutPoints(
  entries: Entry[],
  startIndex: number,
  endIndex: number,
): number[] {
  const cutPoints: number[] = [];
  for (let index = startIndex; index < endIndex; index += 1) {
    const entry = entries[index]!;
    if (entry.type === "branch_summary") {
      cutPoints.push(index);
      continue;
    }
    if (entry.type !== "message") continue;
    const role = (entry as MessageEntry).message.role;
    // A tool result belongs with the assistant call that produced it: cutting
    // between them would leave the model a result for a call it never made.
    if (role === "user" || role === "assistant") cutPoints.push(index);
  }
  return cutPoints;
}

/** Find the user-visible message that starts the turn containing an entry. */
export function findTurnStartIndex(
  entries: Entry[],
  entryIndex: number,
  startIndex: number,
): number {
  for (let index = entryIndex; index >= startIndex; index -= 1) {
    const entry = entries[index]!;
    if (entry.type === "branch_summary") return index;
    if (
      entry.type === "message" &&
      (entry as MessageEntry).message.role === "user"
    )
      return index;
  }
  return -1;
}

export interface CutPointResult {
  /** Index of the first entry retained after compaction. */
  firstKeptEntryIndex: number;
  /** Index of the turn-start entry when the cut splits a turn, otherwise -1. */
  turnStartIndex: number;
  /** Whether the selected cut point splits an in-progress turn. */
  isSplitTurn: boolean;
}

/** Find the cut point that keeps approximately the requested recent-token budget. */
export function findCutPoint(
  entries: Entry[],
  startIndex: number,
  endIndex: number,
  keepRecentTokens: number,
): CutPointResult {
  const cutPoints = findValidCutPoints(entries, startIndex, endIndex);
  if (cutPoints.length === 0)
    return {
      firstKeptEntryIndex: startIndex,
      turnStartIndex: -1,
      isSplitTurn: false,
    };

  let accumulatedTokens = 0;
  let cutIndex = cutPoints[0]!;
  for (let index = endIndex - 1; index >= startIndex; index -= 1) {
    const entry = entries[index]!;
    if (entry.type !== "message") continue;
    accumulatedTokens += estimateTokens((entry as MessageEntry).message);
    if (accumulatedTokens < keepRecentTokens) continue;
    for (const candidate of cutPoints) {
      if (candidate >= index) {
        cutIndex = candidate;
        break;
      }
    }
    break;
  }

  // Never cut in the middle of the non-message run above a message: the entry
  // before the cut has to be a compaction or a message for the replay to read.
  while (cutIndex > startIndex) {
    const previous = entries[cutIndex - 1]!;
    if (previous.type === "compaction" || previous.type === "message") break;
    cutIndex -= 1;
  }

  const cutEntry = entries[cutIndex]!;
  const isUserMessage =
    cutEntry.type === "message" &&
    (cutEntry as MessageEntry).message.role === "user";
  const turnStartIndex = isUserMessage
    ? -1
    : findTurnStartIndex(entries, cutIndex, startIndex);
  return {
    firstKeptEntryIndex: cutIndex,
    turnStartIndex,
    isSplitTurn: !isUserMessage && turnStartIndex !== -1,
  };
}

/**
 * Settings written for a large window cannot hold a recent tail as large as a
 * small model's whole context, so a session switched down from a bigger model
 * would compact into a history that still does not fit. The reserve is left
 * alone: a reserve the window cannot afford pushes the threshold earlier,
 * which asks for compaction sooner rather than letting an oversized history
 * through.
 */
export function fitCompactionSettings(
  settings: CompactionSettings,
  model: { contextWindow: number },
): CompactionSettings {
  const windowTokens = model.contextWindow > 0 ? model.contextWindow : 128_000;
  if (windowTokens > settings.keepRecentTokens) return settings;
  return { ...settings, keepRecentTokens: Math.floor(windowTokens / 3) };
}
