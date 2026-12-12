import type { ChatMessage } from '../shared/types.js';

// Keep word order, numbers, negations and symbols such as C++ and C# intact.
function normalize(text: string) {
  return text.normalize('NFKC').toLowerCase().replace(/ё/g, 'е')
    .replace(/[?!.,…]+$/u, '').replace(/\s+/gu, ' ').trim();
}

export function questionKey(message: ChatMessage, name: string) {
  let text = normalize(message.message.trim());
  const host = normalize(name);
  if (text.startsWith('@' + host)) text = text.slice(1);
  if (text.startsWith(host) && /^[,!: ]/.test(text.slice(host.length))) text = text.slice(host.length).replace(/^[,!: ]+/, '');
  text = text.replace(/^(?:(?:подскажи|скажи|пожалуйста|please)[, ]+)+/u, '')
    .replace(/[, ]+(?:пожалуйста|please)$/u, '');
  // Ambiguous short lines and personal questions must not combine different viewers.
  const personal = !text.includes(' ') || !/[?？]/u.test(message.message) ||
    /(?:^|[^\p{L}])(?:я|меня|мне|мной|мой|моя|мо[ие]\p{L}*|мою|наш\p{L}*|мы|нас|нам|i|me|my|mine|we|us|our)(?!\p{L})/u.test(text);
  return JSON.stringify([personal ? message.twitchId : null, text || normalize(message.message)]);
}

export function replyKey(text: string) {
  const key = normalize(text.trim());
  // A short confirmation or a one-word factual answer may legitimately recur.
  return key.split(' ').length >= 4 ? key : undefined;
}

export interface QuestionGroup {
  key: string;
  operationId: string;
  messageIds: string[];
  viewers: Set<string>;
  addressed: boolean;
  question: boolean;
}

function score(group: QuestionGroup) {
  return Number(group.question) * 2 + Number(group.addressed) + 2 * Math.min(3, group.viewers.size - 1);
}

/** One bounded round, one answer. A repeated message from the same account has no extra vote. */
export class QuestionBatch {
  readonly readyAt: number;
  readonly expiresAt: number;
  private groups = new Map<string, QuestionGroup>();
  winner?: QuestionGroup;

  constructor(now: number) {
    this.readyAt = now + 2_000;
    this.expiresAt = now + 45_000;
  }

  get size() { return this.groups.size; }

  add(key: string, operationId: string, message: ChatMessage, addressed: boolean, question: boolean) {
    const existing = this.groups.get(key);
    // Reposts of one line cannot fill all the slots for new topics.
    if (!existing && this.groups.size >= 100) return 'selection_full';
    const group: QuestionGroup = existing ?? {key, operationId, messageIds: [], viewers: new Set<string>(), addressed, question};
    group.messageIds.push(message.id);
    if (group.messageIds.length > 200) group.messageIds.shift();
    if (group.viewers.size < 100) group.viewers.add(message.twitchId);
    group.addressed ||= addressed;
    group.question ||= question;
    this.groups.set(key, group);
    if (!this.winner || score(group) > score(this.winner)) this.winner = group;
    return existing ? 'similar' : 'not_selected';
  }
}
