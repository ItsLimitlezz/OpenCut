// Makes a long history smaller without asking a model.
import type { ModelMessage } from 'ai';
import { safeJson, type ContentPart } from './context-messages';

/** Stale tool results older than this many messages are replaced with a one-line stub (zero LLM cost). */
const STALE_TOOL_RESULT_AGE = 6;
/** Tool-result parts under this size are never stubbed; the swap cannot save enough. */
const STALE_TOOL_RESULT_MIN_CHARS = 2_000;
/** Single-message rescue: parts above this size are elided even inside the recent tail. */
const RESCUE_PART_MIN_CHARS = 8_000;

/**
 * Mechanical history trim ("shake"): replace stale large tool results with a
 * one-line stub. Zero LLM cost; the call record (name + id) is preserved so
 * the model still knows the call happened. Recent results stay verbatim.
 */
export function shakeStaleToolResults(messages: readonly ModelMessage[]): ModelMessage[] {
  return messages.map((message, index) => {
    if (!Array.isArray(message.content)) return message;
    if (index >= messages.length - STALE_TOOL_RESULT_AGE) return message;
    let changed = false;
    const content = message.content.map((part) => {
      const candidate = part as ContentPart;
      if (candidate.type !== 'tool-result') return part;
      const text = safeJson(candidate.output);
      if (text.length < STALE_TOOL_RESULT_MIN_CHARS) return part;
      changed = true;
      return { ...part, output: { type: 'text', value: `[stale tool result from ${String(candidate.toolName ?? 'unknown')} omitted to save context; ${text.length} chars, reread with a narrow filter or id if needed]` } };
    });
    return changed ? { ...message, content } as ModelMessage : message;
  });
}

/**
 * Dead-end rescue: when one recent message alone exceeds the budget (a huge
 * tool result, pasted JSON, attached images), `recentMessageStart` cannot cut
 * around it. Tier 1 elides oversized text/tool-result parts inside the tail;
 * tier 2 drops image blocks. Returns the rescued messages, or null when
 * nothing could be freed.
 */
export function rescueOversizedTail(messages: readonly ModelMessage[]): ModelMessage[] | null {
  let elided = 0;
  const tier1 = messages.map((message) => {
    if (!Array.isArray(message.content)) return message;
    let changed = false;
    const content = message.content.map((part) => {
      const candidate = part as ContentPart;
      if (candidate.type === 'file' || candidate.type === 'image') return part;
      const raw = typeof candidate.text === 'string'
        ? candidate.text
        : candidate.type === 'tool-result' || candidate.type === 'tool-call'
          ? safeJson(candidate.type === 'tool-result' ? candidate.output : candidate.input)
          : null;
      if (raw === null || raw.length < RESCUE_PART_MIN_CHARS) return part;
      changed = true;
      elided += 1;
      if (typeof candidate.text === 'string') {
        return { ...part, text: `${raw.slice(0, 1_000)}\n…[${raw.length - 1_000} chars elided by context rescue]` };
      }
      if (candidate.type === 'tool-result') {
        return {
          ...part,
          output: { type: 'text', value: `[rescued ${String(candidate.toolName ?? 'part')} output; ${raw.length} chars elided, reread with a narrow filter or id if needed]` },
        };
      }
      // Tool calls keep their identity but lose the oversized input: adding an
      // `output` field to a tool-call part would corrupt its shape AND leave the
      // input untouched, so prepareContext's retry loop could never make progress.
      return {
        ...part,
        input: { rescuedToolCall: true, note: `[rescued tool call input; ${raw.length} chars elided, re-read with a narrow filter or id if needed]` },
      };
    });
    return changed ? { ...message, content } as ModelMessage : message;
  });
  if (elided > 0) return tier1;
  let droppedImages = 0;
  const tier2 = messages.map((message) => {
    if (!Array.isArray(message.content)) return message;
    if (!message.content.some((part) => (part as ContentPart).type === 'file' || (part as ContentPart).type === 'image')) {
      return message;
    }
    droppedImages += 1;
    return {
      ...message,
      content: message.content.filter((part) => (part as ContentPart).type !== 'file' && (part as ContentPart).type !== 'image'),
    } as ModelMessage;
  });
  return droppedImages > 0 ? tier2 : null;
}
