import { createMockProvider } from '../../src/modules/rag/mock-provider.js';
import type { GenerationRequest, ModelProvider } from '../../src/modules/rag/provider.js';

/** Mock provider that records everything sent to the "model" (for leakage assertions). */
export function recordingProvider(overrides: Partial<ModelProvider> = {}) {
  const base = createMockProvider();
  const sent: { embeds: string[]; generations: GenerationRequest[] } = { embeds: [], generations: [] };
  const provider: ModelProvider = {
    name: 'recording',
    embed: async (texts) => {
      sent.embeds.push(...texts);
      return (overrides.embed ?? base.embed)(texts);
    },
    generate: async (req) => {
      sent.generations.push(req);
      return (overrides.generate ?? base.generate)(req);
    },
  };
  return { provider, sent, everythingSent: () => JSON.stringify(sent) };
}
