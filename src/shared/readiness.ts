import { serviceOrigin } from './secrets.js';
import type { Settings } from './types.js';

export function isLocalModel(endpoint: string): boolean {
  const origin = serviceOrigin(endpoint);
  return Boolean(origin && ['127.0.0.1', 'localhost', '[::1]'].includes(new URL(origin).hostname));
}

export function modelConfigured(s: Settings): boolean {
  return Boolean(s.llmModel.trim() && (s.llmApiKey || isLocalModel(s.llmEndpoint)));
}

export function liveBlocker(s: Settings, twitch: boolean, player: boolean) {
  if (!modelConfigured(s)) return 'llm';
  if (!twitch) return 'twitch';
  if (s.ttsEnabled && !player) return 'player';
}
