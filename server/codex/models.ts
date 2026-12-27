import type { CodexAgentModel } from '../../shared/codex-agent.ts';

function object(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

export function reasoningEffort(value: unknown): string | null {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value) ? value : null;
}

function mapReasoningEfforts(value: unknown): CodexAgentModel['supportedReasoningEfforts'] {
  if (!Array.isArray(value)) return [];
  const efforts: Array<CodexAgentModel['supportedReasoningEfforts'][number]> = [];
  const seen = new Set<string>();
  for (const candidate of value) {
    const effort = object(candidate);
    const name = reasoningEffort(effort?.reasoningEffort);
    if (!name || seen.has(name)) continue;
    seen.add(name);
    const description = typeof effort?.description === 'string' && effort.description.length <= 512
      ? effort.description.trim()
      : '';
    efforts.push({ reasoningEffort: name, description });
  }
  return efforts;
}

export function mapCodexModels(value: unknown): CodexAgentModel[] {
  const data = object(value)?.data;
  if (!Array.isArray(data)) throw new Error('invalid model response');
  const models: CodexAgentModel[] = [];
  const seen = new Set<string>();
  for (const candidate of data) {
    const model = object(candidate);
    const rawId = typeof model?.id === 'string' ? model.id : typeof model?.model === 'string' ? model.model : '';
    if (!rawId || rawId.length > 256 || seen.has(rawId) || model?.hidden === true) continue;
    seen.add(rawId);
    const displayName = typeof model?.displayName === 'string' && model.displayName.length <= 512
      ? model.displayName.trim()
      : '';
    const supportedReasoningEfforts = mapReasoningEfforts(model?.supportedReasoningEfforts);
    const defaultReasoningEffort = reasoningEffort(model?.defaultReasoningEffort);
    models.push({
      ...(Array.isArray(model?.inputModalities) ? { supportsImages: model.inputModalities.includes('image') } : {}),
      id: rawId,
      label: displayName || rawId,
      isDefault: model?.isDefault === true,
      defaultReasoningEffort,
      supportedReasoningEfforts,
    });
  }
  return models;
}
