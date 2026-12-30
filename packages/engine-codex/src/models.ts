import type { DiscoveredModel } from '@otherbench/core/ports/chat-engine.js';
import type { AppServer } from './app-server.js';
import type { Model } from './protocol/v2/Model.js';

/** Lowest first. A model has some of these. */
const EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'];
const MAX_PAGES = 20;

/** The models this sign-in may use, without those Codex hides. */
export async function modelsOf(server: AppServer): Promise<Model[]> {
  const models: Model[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < MAX_PAGES; page++) {
    const answer: { data: Model[]; nextCursor: string | null } = await server.request('model/list', { cursor });
    models.push(...answer.data);
    cursor = answer.nextCursor;
    if (!cursor) break;
  }
  return models.filter((model) => !model.hidden);
}

export const discovered = (model: Model): DiscoveredModel => ({
  modelId: model.model,
  displayName: model.displayName,
  contextWindow: null,
  supportsVision: model.inputModalities.includes('image'),
  supportsTools: true,
});

/**
 * The effort to ask a model for: `wanted`, or the nearest lower one it has, or its lowest. With none wanted, its own
 * default, said outright because a thread keeps the last one it was given. Null when the model isn't known.
 */
export function effortFor(model: Model | undefined, wanted: string | undefined): string | null {
  if (!model) return wanted ?? null;
  if (wanted === undefined) return model.defaultReasoningEffort;
  const has = model.supportedReasoningEfforts.map((option) => option.reasoningEffort).filter((effort) => EFFORTS.includes(effort));
  has.sort((a, b) => EFFORTS.indexOf(a) - EFFORTS.indexOf(b));
  return has.filter((effort) => EFFORTS.indexOf(effort) <= EFFORTS.indexOf(wanted)).at(-1) ?? has[0] ?? model.defaultReasoningEffort;
}
