/**
 * Context Tokens Extension
 *
 * Adds a /context-tokens command that shows the estimated token composition
 * of the current context, grouped by pi's own message types: system, user,
 * assistant (split into text / thinking / tool calls, mirroring the
 * AssistantMessage content block kinds), toolResult, bashExecution, custom,
 * branchSummary, compactionSummary. The system prompt's `skills` and
 * `project_context` sections are reported as their own categories.
 *
 * Estimates use pi's exported estimateTokens() (chars/4 heuristic, images
 * ≈1200 tokens) over the session projection, mirroring what the next provider
 * request carries: the system prompt is replayed from the persisted system
 * messages (base prompt and section/tool deltas) instead of summing every
 * delta, assistant turns with stopReason error/aborted are skipped, and tool
 * calls without a recorded result get the synthetic "No result provided"
 * result pi-ai adds. Request-only changes (hidden tool declarations, forced
 * prompts, `context` hooks) are not in the projection and are not counted.
 * No visualization, no config.
 */

import { getCurrentSystemMessage } from "@earendil-works/pi-ai";
import {
  estimateTokens,
  type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";

/** pi's AgentMessage roles (assistant split by content block kind). */
const ROLE_LABELS: Record<string, string> = {
  system: "System prompt (prompt + tool defs)",
  skills: "Skills (system prompt section)",
  project_context: "Project context (AGENTS.md etc.)",
  user: "User messages",
  "assistant/text": "Assistant text",
  "assistant/thinking": "Assistant thinking",
  "assistant/toolCalls": "Assistant tool calls",
  toolResult: "Tool results",
  bashExecution: "Bash executions (! commands)",
  custom: "Extension-injected messages",
  branchSummary: "Branch summaries",
  compactionSummary: "Compaction summary",
};

const format = (n: number): string => n.toLocaleString("en-US");

interface CategoryEntry {
  key: string;
  count: number;
  tokens: number;
}

/** Assistant stop reasons pi-ai's transformMessages drops before a request. */
const EXCLUDED_STOP_REASONS = new Set(["error", "aborted"]);

/** Roles convertToLlm turns into user messages, closing pending tool calls. */
const USER_BOUNDARY_ROLES = new Set([
  "user",
  "custom",
  "bashExecution",
  "branchSummary",
  "compactionSummary",
]);

const ESTIMATED_IMAGE_CHARS = 4800;

/** Token cost of the synthetic result pi-ai inserts for a call with no result. */
const SYNTHETIC_TOOL_RESULT_TOKENS = estimateTokens({
  role: "toolResult",
  toolCallId: "",
  toolName: "",
  content: [{ type: "text", text: "No result provided" }],
  isError: true,
  timestamp: 0,
} as never);

/** Mirror of pi's estimateTextAndImageContentChars. */
function textAndImageChars(content: unknown): number {
  if (typeof content === "string") return content.length;
  if (!Array.isArray(content)) return 0;
  let chars = 0;
  for (const block of content) {
    const b = block as { type: string; text?: string };
    if (b.type === "text" && b.text) chars += b.text.length;
    else if (b.type === "image") chars += ESTIMATED_IMAGE_CHARS;
  }
  return chars;
}

/** System-prompt sections reported as their own categories. */
const SYSTEM_SECTION_CATEGORIES: Record<string, string> = {
  skills: "skills",
  project_context: "project_context",
};

/**
 * Char counts mirroring pi's estimateTokens for a system message, with the
 * sections named in SYSTEM_SECTION_CATEGORIES (pi renders skills and project
 * context as named system-prompt sections; see system-prompt.js) split out
 * from the rest.
 */
function systemCharSplit(
  message: Record<string, unknown>,
): Record<string, number> {
  const chars: Record<string, number> = {
    system: textAndImageChars(message.content),
  };
  const sections = message.sections as
    Record<string, string | null> | undefined;
  if (sections) {
    for (const [name, section] of Object.entries(sections)) {
      if (!section) continue;
      const key = SYSTEM_SECTION_CATEGORIES[name] ?? "system";
      chars[key] = (chars[key] ?? 0) + section.length;
    }
  }
  if (message.toolsAdded)
    chars.system += JSON.stringify(message.toolsAdded).length;
  return chars;
}

/**
 * Split an integer across shares proportional to their sizes, keeping the
 * sum exact (largest-remainder method).
 */
function splitByShare(
  total: number,
  shares: Record<string, number>,
): Record<string, number> {
  const sum = Object.values(shares).reduce((a, b) => a + b, 0);
  const result: Record<string, number> = {};
  let assigned = 0;
  let largestKind: string | null = null;
  let largestFrac = -1;
  for (const [kind, chars] of Object.entries(shares)) {
    const exact = (total * chars) / sum;
    const floor = Math.floor(exact);
    result[kind] = floor;
    assigned += floor;
    const frac = exact - floor;
    if (chars > 0 && frac > largestFrac) {
      largestFrac = frac;
      largestKind = kind;
    }
  }
  if (largestKind !== null) result[largestKind] += total - assigned;
  return result;
}

/** Character counts per assistant content block kind, mirroring estimateTokens. */
function assistantBlockChars(content: unknown): Record<string, number> {
  const chars: Record<string, number> = { text: 0, thinking: 0, toolCalls: 0 };
  if (!Array.isArray(content)) return chars;
  for (const block of content) {
    const b = block as {
      type: string;
      text?: string;
      thinking?: string;
      name?: string;
      arguments?: unknown;
    };
    if (b.type === "text") chars.text += b.text?.length ?? 0;
    else if (b.type === "thinking") chars.thinking += b.thinking?.length ?? 0;
    else if (b.type === "toolCall")
      chars.toolCalls +=
        (b.name?.length ?? 0) +
        (b.arguments !== undefined ? JSON.stringify(b.arguments).length : 0);
  }
  return chars;
}

/** Tool call ids of an assistant message, in block order. */
function toolCallIds(content: unknown): string[] {
  if (!Array.isArray(content)) return [];
  const ids: string[] = [];
  for (const block of content) {
    const b = block as { type?: string; id?: unknown };
    if (b.type === "toolCall" && typeof b.id === "string") ids.push(b.id);
  }
  return ids;
}

function computeCategories(messages: { role: string }[]): CategoryEntry[] {
  const byKey = new Map<string, CategoryEntry>();
  const ensure = (key: string): CategoryEntry => {
    let entry = byKey.get(key);
    if (!entry) {
      entry = { key, count: 0, tokens: 0 };
      byKey.set(key, entry);
    }
    return entry;
  };
  const add = (key: string, tokens: number): void => {
    const entry = ensure(key);
    entry.count++;
    entry.tokens += tokens;
  };
  const addSystem = (system: Record<string, unknown>): void => {
    const tokens = estimateTokens(system as never);
    const chars = systemCharSplit(system);
    const hasSplit = Object.entries(chars).some(
      ([key, value]) => key !== "system" && value > 0,
    );
    if (!hasSplit) {
      add("system", tokens);
      return;
    }
    // Distribute pi's estimate between the extracted sections and the rest.
    const split = splitByShare(tokens, chars);
    for (const [kind, value] of Object.entries(split)) {
      if (value === 0) continue;
      add(kind, value);
    }
  };

  // The transcript stores the prompt as a base system message plus section and
  // tool deltas; replay them so the estimate is the prompt in effect, not the
  // sum of every delta (which double-counts changed sections and tools).
  const system = getCurrentSystemMessage(messages);
  if (system !== undefined) {
    addSystem(system as unknown as Record<string, unknown>);
  }

  // Pending tool calls of the last kept assistant message, mirroring pi-ai's
  // transformMessages: unanswered calls get a synthetic "No result provided"
  // toolResult, closed at the next assistant, user message, or the end.
  let pending: string[] = [];
  let answered = new Set<string>();
  const closePending = (): void => {
    for (const id of pending) {
      if (!answered.has(id)) add("toolResult", SYNTHETIC_TOOL_RESULT_TOKENS);
    }
    pending = [];
    answered = new Set();
  };

  for (const message of messages) {
    if (message.role === "system") continue;
    if (message.role === "assistant") {
      closePending();
      const assistant = message as {
        stopReason?: unknown;
        content?: unknown;
      };
      if (
        typeof assistant.stopReason === "string" &&
        EXCLUDED_STOP_REASONS.has(assistant.stopReason)
      ) {
        continue;
      }
      const tokens = estimateTokens(message as never);
      // Distribute pi's per-message estimate across block kinds by char share,
      // so the three rows sum exactly to pi's own assistant total.
      const chars = assistantBlockChars(assistant.content);
      const sum = chars.text + chars.thinking + chars.toolCalls;
      if (sum > 0) {
        const split = splitByShare(tokens, chars);
        for (const [kind, value] of Object.entries(split)) {
          if (value === 0) continue;
          add(`assistant/${kind}`, value);
        }
      }
      const callIds = toolCallIds(assistant.content);
      if (callIds.length > 0) {
        pending = callIds;
        answered = new Set();
      }
      continue;
    }
    if (message.role === "toolResult") {
      const result = message as { toolCallId?: unknown };
      if (typeof result.toolCallId === "string") {
        answered.add(result.toolCallId);
      }
    } else if (USER_BOUNDARY_ROLES.has(message.role)) {
      closePending();
    }
    add(message.role, estimateTokens(message as never));
  }
  closePending();
  return [...byKey.values()].sort(
    (a, b) => b.tokens - a.tokens || a.key.localeCompare(b.key),
  );
}

function renderLines(
  entries: CategoryEntry[],
  total: number,
  contextWindow: number | undefined,
  modelLabel: string | undefined,
): string[] {
  const lines: string[] = [];
  const width = Math.max(
    ...entries.map((e) => ROLE_LABELS[e.key]?.length ?? 7),
    20,
  );

  for (const entry of entries) {
    const label = ROLE_LABELS[entry.key] ?? entry.key;
    const share = total > 0 ? ((entry.tokens / total) * 100).toFixed(1) : "0.0";
    lines.push(
      `${label.padEnd(width)}  ${format(entry.tokens).padStart(9)} tok  ${share.padStart(5)}%  (${entry.count} msg)`,
    );
  }

  lines.push("");
  lines.push(`Estimated total: ${format(total)} tokens`);
  if (contextWindow && contextWindow > 0) {
    const percent = ((total / contextWindow) * 100).toFixed(1);
    const remaining = Math.max(0, contextWindow - total);
    lines.push(
      `Context window:  ${format(contextWindow)} (${percent}% used, ${format(remaining)} free)`,
    );
  }
  if (modelLabel) {
    lines.push(`Model: ${modelLabel}`);
  }
  return lines;
}

export default function contextTokensExtension(pi: ExtensionAPI) {
  pi.registerCommand("context-tokens", {
    description: "Show estimated context tokens by message type",
    handler: async (_args, ctx) => {
      const messages = ctx.sessionManager.buildSessionProjection().messages as {
        role: string;
      }[];
      const entries = computeCategories(messages);

      if (entries.length === 0) {
        ctx.ui.notify("No context messages yet.", "info");
        return;
      }

      const total = entries.reduce((sum, entry) => sum + entry.tokens, 0);
      const lines = renderLines(
        entries,
        total,
        ctx.model?.contextWindow,
        ctx.model?.name,
      );

      if (ctx.hasUI) {
        await ctx.ui.select("Context tokens (estimated)", lines);
      } else {
        ctx.ui.notify(lines.join("\n"), "info");
      }
    },
  });
}
