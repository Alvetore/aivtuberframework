import { randomUUID } from 'node:crypto';
import { secretKeys, secretEnvironment, serviceOrigin, type SecretKey, type SecretValues } from '../shared/secrets.js';
import { defaultSettings, type Settings } from '../shared/types.js';

const providers = [
  { key: 'llmApiKey', endpoint: 'llmEndpoint', binding: 'llmApiKeyOrigin', label: 'LLM' },
  { key: 'openaiTtsApiKey', endpoint: 'openaiTtsEndpoint', binding: 'openaiTtsApiKeyOrigin', label: 'OpenAI Audio' },
] as const;
type VaultValues = SecretValues & Partial<Record<typeof providers[number]['binding'], string>>;
export type PersistSecrets = (changes: Partial<VaultValues>, onlyMissing?: boolean) => Promise<VaultValues>;

function origin(settings: Partial<Settings>, endpoint: typeof providers[number]['endpoint']) {
  return serviceOrigin(settings[endpoint] || defaultSettings[endpoint] || '');
}

// Main owns durable storage. The server only retains active values.
export class Secrets {
  private values: VaultValues;
  constructor(private persist: PersistSecrets, env = process.env) {
    this.values = Object.fromEntries(secretKeys.map(key => [key, env[secretEnvironment[key]] ?? ''])) as SecretValues;
    for (const { key, binding } of providers) {
      const saved = env[secretEnvironment[key] + '_ORIGIN'];
      if (saved) this.values[binding] = saved;
    }
  }
  get(key: SecretKey) { return this.values[key]; }
  // Associate pre-upgrade keys once. The binding lives in the same encrypted
  // write as the key, even when two installations use different SQLite files.
  async bindLegacyKeys(settings: Settings, durable = true) {
    const bindings: Partial<VaultValues> = {};
    for (const { key, endpoint, binding } of providers) {
      if (this.values[key] && !this.values[binding]) bindings[binding] = origin(settings, endpoint) ?? 'invalid';
    }
    if (!durable) Object.assign(this.values, bindings);
    else await this.update(bindings, true);
  }
  effective<T extends object>(settings: T): T & SecretValues {
    const active = Object.fromEntries(secretKeys.map(key => [key, this.values[key]])) as SecretValues;
    for (const { key, endpoint, binding } of providers) {
      if (this.values[binding] && this.values[binding] !== origin(settings, endpoint)) active[key] = '';
    }
    return { ...settings, ...active };
  }
  publicSettings<T extends object>(settings: T): T & SecretValues {
    const result = this.effective(settings);
    for (const key of secretKeys) result[key] = result[key] ? '***' : '';
    return result;
  }
  async saveForSettings(previous: Settings, input: Partial<Settings>, save: (settings: Partial<Settings>) => Settings) {
    const incoming = { ...input } as Partial<Settings & SecretValues>;
    const active = this.effective(previous);
    const patch: Partial<VaultValues> = {};
    for (const key of secretKeys) {
      const value = incoming[key];
      delete incoming[key];
      if (value === undefined || value === '***') continue;
      // Another database may share the vault but use a different service.
      // Its empty form field must not delete an invisible, unrelated key.
      if (value === '' && this.values[key] && !active[key]) continue;
      patch[key] = value;
    }
    const next = { ...previous, ...incoming };
    for (const { key, endpoint, binding, label } of providers) {
      const target = origin(next, endpoint);
      if (patch[key] !== undefined) {
        if (patch[key] && !target) throw Object.assign(new Error(`Некорректный адрес ${label}.`), { statusCode: 400 });
        patch[binding] = patch[key] ? target : '';
      } else if (active[key] && origin(previous, endpoint) !== target) {
        throw Object.assign(new Error(`Для другого сервера ${label} замените или удалите сохранённый ключ.`), { statusCode: 400 });
      }
    }
    const undo: Partial<VaultValues> = {};
    for (const field of Object.keys(patch) as (keyof VaultValues)[]) undo[field] = this.values[field] ?? '';
    await this.update(patch);
    try {
      return save(incoming);
    } catch (error) {
      await this.update(undo);
      throw error;
    }
  }
  async update(changes: Partial<VaultValues>, onlyMissing = false) {
    if (Object.keys(changes).length) this.values = await this.persist(changes, onlyMissing);
  }
}

export const persistInElectron: PersistSecrets = (changes, onlyMissing = false) => new Promise((resolve, reject) => {
  if (!process.send || !process.connected) return reject(new Error('Protected secret storage requires Electron.'));
  const requestId = randomUUID();
  const finish = (error?: Error, values?: VaultValues) => {
    clearTimeout(timer); process.off('message', onMessage); process.off('disconnect', onDisconnect);
    if (error) reject(error); else resolve(values!);
  };
  const onDisconnect = () => finish(new Error('Secret storage disconnected.'));
  const onMessage = (raw: unknown) => {
    const msg = raw as { type?: string; requestId?: string; error?: string; values?: VaultValues };
    if (msg?.type !== 'secrets:result' || msg.requestId !== requestId) return;
    if (msg.error || !msg.values || !secretKeys.every(key => typeof msg.values![key] === 'string')
      || providers.some(({ binding }) => msg.values![binding] !== undefined && typeof msg.values![binding] !== 'string')) {
      finish(new Error(msg.error || 'Invalid secret storage response.'));
    } else finish(undefined, msg.values);
  };
  const timer = setTimeout(() => finish(new Error('Secret storage timeout.')), 10_000);
  process.on('message', onMessage); process.once('disconnect', onDisconnect);
  process.send({ type: 'secrets:write', requestId, changes, onlyMissing }, error => { if (error) finish(error); });
});
