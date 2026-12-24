import type { ModelMessage } from 'ai';
import { toolResultModelOutput } from '../../src/agent/tool-result-output';
import type { RunRecoveryRun } from './run-recovery-store-records';

type ToolOutput = Extract<Extract<ModelMessage, { role: 'tool' }>['content'][number], { type: 'tool-result' }>['output'];

/** Pictures must not reach the model as text, which would cost far more than it can hold. */
function outputOf({ success, result }: RunRecoveryRun['tools'][number]): ToolOutput {
  if (success && result && typeof result === 'object' && '__images' in result) return toolResultModelOutput(result);
  return { type: success ? 'json' : 'error-json', value: result ?? null } as ToolOutput;
}

/** Complete only the interrupted request's confirmed calls, then add the user's next instruction. */
export function buildRunContinuationMessages(run: RunRecoveryRun, message: string): ModelMessage[] {
  const messages: ModelMessage[] = [...(run.messages ?? run.executionInput?.messages ?? [])];
  if (run.requestState === 'inflight') {
    const outcomes = run.tools.filter((tool) => tool.state === 'outcome'
      && tool.requestIndex === run.requestIndex && tool.opSeq > run.requestOpBoundary);
    if (outcomes.length) {
      messages.push({ role: 'assistant', content: outcomes.map((tool) => ({
        type: 'tool-call', toolCallId: tool.toolCallId, toolName: tool.name, input: tool.args ?? {},
      })) });
      messages.push({ role: 'tool', content: outcomes.map((tool) => ({
        type: 'tool-result', toolCallId: tool.toolCallId, toolName: tool.name,
        output: outputOf(tool),
      })) });
    }
  }
  messages.push({ role: 'user', content: message });
  return messages;
}
