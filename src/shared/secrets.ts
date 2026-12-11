export const secretKeys = ['twitchOauthToken', 'llmApiKey', 'openaiTtsApiKey', 'elevenlabsApiKey', 'vtsAuthToken'] as const;
export type SecretKey = typeof secretKeys[number];
export type SecretValues = Record<SecretKey, string>;

/** URL.origin normalizes host casing and default ports. Never match two invalid URLs. */
export function serviceOrigin(endpoint: string): string | undefined {
  try {
    const url = new URL(endpoint);
    if (url.username || url.password || !['http:', 'https:'].includes(url.protocol)) return undefined;
    return url.origin;
  } catch {
    return undefined;
  }
}
export const secretEnvironment: Record<SecretKey, string> = {
  twitchOauthToken: 'TWITCH_OAUTH_TOKEN', llmApiKey: 'LLM_API_KEY',
  openaiTtsApiKey: 'OPENAI_TTS_API_KEY', elevenlabsApiKey: 'ELEVENLABS_API_KEY',
  vtsAuthToken: 'VTS_AUTH_TOKEN',
};
