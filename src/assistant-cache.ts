import type { AssistantSettings, ChatHistory } from '../shared/assistant';
import { cacheEpoch } from './offline-cache';
import { subscribeKeys } from './keyring';

const recent = new Map<string, { time: number; history: ChatHistory }>();
let settings: { expires: number; value: AssistantSettings } | undefined;
let generation = 0;
let session = cacheEpoch();
export const conversationEpoch = () => cacheEpoch() + ':' + generation;
function reset() {
  session = cacheEpoch();
  generation++;
  recent.clear();
  settings = undefined;
}
subscribeKeys(reset);
for (const event of ['note:unauthenticated', 'note:cache-reset', 'note:keys-locked'])
  window.addEventListener(event, reset);

export function cachedSettings() {
  if (session !== cacheEpoch()) reset();
  return settings && settings.expires > Date.now() ? settings.value : undefined;
}
export function rememberSettings(value: AssistantSettings) {
  settings = { value, expires: Date.now() + 300_000 };
}
export function recentConversation(id: string) {
  if (session !== cacheEpoch()) reset();
  const entry = recent.get(id);
  if (entry && Date.now() - entry.time < 15_000) return entry.history;
  recent.delete(id);
}
export function rememberConversation(id: string, history?: ChatHistory) {
  recent.delete(id);
  if (!history || history.busy || history.messages.some((m) => m.status === 'pending')) return;
  if (recent.size >= 3) recent.delete(recent.keys().next().value!);
  const time = Date.now();
  const entry = { time, history };
  recent.set(id, entry);
  window.setTimeout(() => {
    if (recent.get(id)?.time === time) recent.delete(id);
  }, 15000);
}
