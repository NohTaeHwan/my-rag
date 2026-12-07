import type { AnswerError } from './api/answers';
import type { Turn } from './components/ChatView';

/** 저장하는 완료 턴(답변 또는 오류). seq는 앱 전체에서 증가하는 순번으로, 작을수록 오래된 턴이다. loading은 저장하지 않는다. */
export type CompletedTurn = Exclude<Turn, { status: 'loading' }>;
export type StoredTurn = CompletedTurn & { seq: number };

/** KB 하나의 화면 대화. trimmed는 보관 한도 때문에 실제로 턴이 삭제된 적이 있는지(새 대화로 비우면 해제). */
export type KbChat = { turns: StoredTurn[]; draft: string; trimmed: boolean };

/** 브라우저에 저장하는 전체 상태. chats의 키는 KB ID 문자열이다. */
export type ChatStore = { seq: number; lastKnowledgeBaseId: number | null; chats: Record<string, KbChat> };

/** 버전 있는 전용 키. 형식을 바꾸면 키와 version을 함께 올린다. */
export const STORAGE_KEY = 'my-rag.chat.v1';
const VERSION = 1;

/** 보관 한도(MVP 초기값): KB당 턴, 앱 전체 턴, 직렬화 문자열 길이(JS length). */
export const LIMITS = { perKb: 50, total: 200, chars: 1_000_000 };

const ERROR_KINDS: readonly string[] = [
  'bad-request', 'not-found', 'server', 'network', 'format', 'timeout',
] satisfies readonly AnswerError['kind'][];

export const emptyStore = (): ChatStore => ({ seq: 0, lastKnowledgeBaseId: null, chats: {} });
export const emptyChat = (): KbChat => ({ turns: [], draft: '', trimmed: false });

const isPositiveInt = (v: unknown): v is number => Number.isInteger(v) && (v as number) > 0;
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** localStorage 접근 자체가 예외를 던지는 환경(차단된 저장소 등)도 있어 호출 시점에 꺼낸다. */
const browserStorage = (): Storage => window.localStorage;

const serialize = (store: ChatStore) => JSON.stringify({ version: VERSION, ...store });

function isStoredTurn(v: unknown): v is StoredTurn {
  if (!isObject(v) || !Number.isInteger(v.seq) || typeof v.question !== 'string') return false;
  if (v.status === 'error') return ERROR_KINDS.includes(v.kind as string);
  return (
    v.status === 'answer' &&
    typeof v.answer === 'string' &&
    Array.isArray(v.sources) &&
    v.sources.every((s) => isObject(s) && Number.isInteger(s.documentId) && typeof s.title === 'string' && Number.isInteger(s.chunkIndex))
  );
}

/** 저장 데이터를 신뢰하지 않고 검사한다. 최상위 형식이 틀리면 null, KB 항목·턴 단위 오류는 그 항목만 버린다. */
function parseStore(v: unknown): ChatStore | null {
  if (!isObject(v) || v.version !== VERSION || !Number.isInteger(v.seq) || !isObject(v.chats)) return null;
  if (v.lastKnowledgeBaseId !== null && !isPositiveInt(v.lastKnowledgeBaseId)) return null;
  const chats: Record<string, KbChat> = {};
  let seq = v.seq as number;
  for (const [id, c] of Object.entries(v.chats)) {
    if (!/^[1-9]\d*$/.test(id) || !isObject(c) || !Array.isArray(c.turns) || typeof c.draft !== 'string' || typeof c.trimmed !== 'boolean') continue;
    const turns = c.turns.filter(isStoredTurn);
    for (const t of turns) seq = Math.max(seq, t.seq);
    chats[id] = { turns, draft: c.draft, trimmed: c.trimmed };
  }
  return { seq, lastKnowledgeBaseId: v.lastKnowledgeBaseId as number | null, chats };
}

/**
 * 저장된 대화를 읽는다. 값이 없으면 빈 상태(ok), 읽기 실패·형식 오류면 빈 상태와 ok=false를 돌려준다.
 */
export function loadStore(storage?: Storage): { store: ChatStore; ok: boolean } {
  let raw: string | null;
  try {
    raw = (storage ?? browserStorage()).getItem(STORAGE_KEY);
  } catch {
    return { store: emptyStore(), ok: false };
  }
  if (raw === null) return { store: emptyStore(), ok: true };
  try {
    const store = parseStore(JSON.parse(raw));
    if (store) return { store, ok: true };
  } catch {
    // 아래에서 빈 상태로 처리
  }
  return { store: emptyStore(), ok: false };
}

/**
 * 보관 한도를 KB당 턴 → 전체 턴 → 직렬화 길이 순으로 적용한다. 전체·길이 한도는 KB를 가로질러 가장 오래된 턴부터 지운다.
 * 턴을 지운 KB는 trimmed=true가 된다. 입력은 바꾸지 않는다.
 *
 * @returns 한도 이내면 입력 그대로, 지웠으면 새 상태, 가장 최근 턴(또는 초안)마저 남길 수 없으면 null
 */
export function applyLimits(store: ChatStore, limits = LIMITS): ChatStore | null {
  const chats: Record<string, KbChat> = {};
  for (const [id, c] of Object.entries(store.chats)) chats[id] = { ...c, turns: [...c.turns] };
  const all = Object.values(chats).flatMap((c) => c.turns);
  const newest = all.length > 0 ? Math.max(...all.map((t) => t.seq)) : null;
  let changed = false;
  const drop = (id: string) => {
    const turn = chats[id].turns.shift()!;
    chats[id].trimmed = true;
    changed = true;
    return turn;
  };
  const oldestId = () => {
    let best: string | null = null;
    for (const [id, c] of Object.entries(chats)) {
      if (c.turns.length > 0 && (best === null || c.turns[0].seq < chats[best].turns[0].seq)) best = id;
    }
    return best;
  };
  const next = (): ChatStore => ({ ...store, chats });

  for (const id of Object.keys(chats)) while (chats[id].turns.length > limits.perKb) drop(id);
  for (let count = Object.values(chats).reduce((n, c) => n + c.turns.length, 0); count > limits.total; count--) drop(oldestId()!);

  // 매번 전체를 직렬화하지 않도록 지운 턴 길이(+쉼표)만큼 줄여 추정하고, 추정이 한도 안이면 실제 길이로 다시 확인한다.
  let size: number;
  while ((size = serialize(next()).length) > limits.chars) {
    while (size > limits.chars) {
      const id = oldestId();
      if (id === null) return null;
      size -= JSON.stringify(drop(id)).length + 1;
    }
  }
  if (newest !== null && !Object.values(chats).some((c) => c.turns.at(-1)?.seq === newest)) return null;
  return changed ? next() : store;
}

/**
 * 한도를 적용해 저장한다. 실패하면 저장소를 건드리지 않는다(쓰기 예외 시 브라우저가 기존 값을 유지).
 *
 * @returns 실제로 저장한 상태(한도 적용 후). 최신 턴을 남길 수 없거나 쓰기(할당량 초과 등)가 실패하면 null
 */
export function saveStore(store: ChatStore, storage?: Storage): ChatStore | null {
  const limited = applyLimits(store);
  if (limited === null) return null;
  try {
    (storage ?? browserStorage()).setItem(STORAGE_KEY, serialize(limited));
  } catch {
    return null;
  }
  return limited;
}
