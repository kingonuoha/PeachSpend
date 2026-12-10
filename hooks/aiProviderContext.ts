import { geminiClient, openRouterClient } from '../ai/providerClients';
import type { AiProvider, AiProviderClient } from '../ai/contracts';
import { databaseService } from '../services/DatabaseService';

// Phase 21 M7. One reader for the user's active AI provider settings.
//
// Insights and voice capture both need the same four values: which provider is
// active, its key, its model, and the client that talks to it. Insights had this
// inline; voice capture needs the identical shape. Rather than a second copy of the
// key selection, the shape lives here and both consume it.
//
// The key is read only to hand to the provider client. It is never returned to a
// component, never logged, and never included in an error.

export interface AiProviderContext {
  isConnected: boolean;
  provider: AiProvider;
  apiKey: string | null;
  model: string;
  client: AiProviderClient;
}

export const GEMINI_INSIGHT_MODEL = 'gemini-2.5-flash';

export async function resolveAiProviderContext(isConnected = true): Promise<AiProviderContext> {
  const provider: AiProvider = (await databaseService.getSetting('chat_provider')) === 'openrouter'
    ? 'openrouter'
    : 'gemini';
  const apiKey = provider === 'openrouter'
    ? await databaseService.getSecret('chat_openrouter_api_key')
    : await databaseService.getSecret('gemini_api_key');
  const model = provider === 'openrouter'
    ? (await databaseService.getSetting('chat_openrouter_model')) || 'openrouter/auto'
    : GEMINI_INSIGHT_MODEL;
  const client = provider === 'openrouter' ? openRouterClient : geminiClient;
  return { isConnected, provider, apiKey, model, client };
}
