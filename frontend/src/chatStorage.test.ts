import { beforeEach, expect, test } from 'vitest';
import {
  LIMITS,
  STORAGE_KEY,
  applyLimits,
  emptyStore,
  loadStore,
  saveStore,
  type ChatStore,
  type StoredTurn,
} from './chatStorage';

beforeEach(() => {
  localStorage.clear();
});

const answer = (seq: number, text = `답변 ${seq}`): StoredTurn => ({
  seq,
  question: `질문 ${seq}`,
  status: 'answer',
  answer: text,
  sources: [{ documentId: 1, title: 'a.md', chunkIndex: 0 }],
});

/** kb ID별 턴 seq 범위로 저장소 상태를 만든다. seq는 전체에서 고유하고 클수록 최근이다. */
function storeOf(chats: Record<number, StoredTurn[]>, extra: Partial<ChatStore> = {}): ChatStore {
  const all = Object.values(chats).flat();
  return {
    seq: Math.max(0, ...all.map((t) => t.seq)),
    lastKnowledgeBaseId: null,
    chats: Object.fromEntries(Object.entries(chats).map(([id, turns]) => [id, { turns, draft: '', trimmed: false }])),
    ...extra,
  };
}

const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => answer(from + i));

/** getItem·setItem 동작을 바꿀 수 있는 가짜 Storage. */
function fakeStorage(overrides: Partial<Storage>): Storage {
  return { ...localStorage, getItem: () => null, setItem: () => {}, ...overrides } as Storage;
}

// ── 읽기 ──

test('저장된 값이 없으면 빈 상태로 시작한다', () => {
  expect(loadStore()).toEqual({ store: emptyStore(), ok: true });
});

test('저장한 KB별 완료 턴·초안·삭제 여부·마지막 선택을 버전 있는 키에 저장하고 그대로 복원한다', () => {
  const store: ChatStore = {
    seq: 3,
    lastKnowledgeBaseId: 2,
    chats: {
      '1': { turns: [answer(1), { seq: 3, question: '실패', status: 'error', kind: 'server' }], draft: 'A 초안', trimmed: true },
      '2': { turns: [answer(2)], draft: '', trimmed: false },
    },
  };

  expect(saveStore(store)).toBe(store);

  expect(STORAGE_KEY).toMatch(/v1/);
  expect(JSON.parse(localStorage.getItem(STORAGE_KEY)!).version).toBe(1);
  expect(loadStore()).toEqual({ store, ok: true });
});

test('읽을 때 loading 턴과 형식이 맞지 않는 턴은 버리고 나머지는 복원한다', () => {
  localStorage.setItem(
    STORAGE_KEY,
    JSON.stringify({
      version: 1,
      seq: 5,
      lastKnowledgeBaseId: 1,
      chats: {
        '1': {
          turns: [
            answer(1),
            { seq: 2, question: '진행 중', status: 'loading' },
            { seq: 3, question: '나쁜 출처', status: 'answer', answer: 'x', sources: [{ documentId: '1' }] },
            { seq: 4, question: '나쁜 오류', status: 'error', kind: 'unknown' },
            { seq: 5, question: '<img onerror=1>', status: 'error', kind: 'timeout' },
          ],
          draft: '초안',
          trimmed: false,
        },
      },
    }),
  );

  const { store, ok } = loadStore();

  expect(ok).toBe(true);
  expect(store.chats['1'].turns.map((t) => t.seq)).toEqual([1, 5]);
  expect(store.chats['1'].draft).toBe('초안');
});

test('KB ID 형식이 아닌 키나 구조가 깨진 KB 항목은 버린다', () => {
  localStorage.setItem(
    STORAGE_KEY,
    JSON.stringify({
      version: 1,
      seq: 2,
      lastKnowledgeBaseId: 1,
      chats: {
        '1': { turns: [answer(1)], draft: '', trimmed: false },
        '0': { turns: [], draft: '', trimmed: false },
        abc: { turns: [], draft: '', trimmed: false },
        '2': { turns: 'nope', draft: '', trimmed: false },
        '3': { turns: [], draft: 5, trimmed: false },
      },
    }),
  );

  expect(Object.keys(loadStore().store.chats)).toEqual(['1']);
});

test.each([
  ['JSON이 아님', '{oops'],
  ['다른 버전', JSON.stringify({ version: 2, seq: 0, lastKnowledgeBaseId: null, chats: {} })],
  ['배열', '[]'],
  ['chats 누락', JSON.stringify({ version: 1, seq: 0, lastKnowledgeBaseId: null })],
  ['마지막 선택이 양의 정수가 아님', JSON.stringify({ version: 1, seq: 0, lastKnowledgeBaseId: 'x', chats: {} })],
])('저장 데이터가 잘못되면(%s) 빈 상태와 읽기 실패를 돌려준다', (_, raw) => {
  localStorage.setItem(STORAGE_KEY, raw);

  expect(loadStore()).toEqual({ store: emptyStore(), ok: false });
});

test('저장소 읽기 자체가 실패하면 빈 상태와 읽기 실패를 돌려준다', () => {
  const storage = fakeStorage({
    getItem: () => {
      throw new DOMException('denied', 'SecurityError');
    },
  });

  expect(loadStore(storage)).toEqual({ store: emptyStore(), ok: false });
});

test('seq가 턴의 seq보다 작게 저장돼 있어도 다음 턴 seq가 겹치지 않게 보정한다', () => {
  localStorage.setItem(
    STORAGE_KEY,
    JSON.stringify({ version: 1, seq: 0, lastKnowledgeBaseId: null, chats: { '1': { turns: [answer(9)], draft: '', trimmed: false } } }),
  );

  expect(loadStore().store.seq).toBe(9);
});

// ── 보관 한도 ──

test('한도 이내면 같은 객체를 그대로 돌려준다(삭제 없음)', () => {
  const store = storeOf({ 1: range(1, 50), 2: range(51, 100) });

  expect(applyLimits(store)).toBe(store);
});

test('KB당 50턴을 넘으면 그 KB의 가장 오래된 턴부터 제거하고 그 KB만 삭제 표시한다', () => {
  expect(LIMITS).toEqual({ perKb: 50, total: 200, chars: 1_000_000 });
  const store = storeOf({ 1: range(1, 51), 2: range(52, 53) });

  const limited = applyLimits(store)!;

  expect(limited.chats['1'].turns).toHaveLength(50);
  expect(limited.chats['1'].turns[0].seq).toBe(2);
  expect(limited.chats['1'].trimmed).toBe(true);
  expect(limited.chats['2'].turns).toHaveLength(2);
  expect(limited.chats['2'].trimmed).toBe(false);
  // 입력 상태는 바꾸지 않는다.
  expect(store.chats['1'].turns).toHaveLength(51);
});

test('전체 200턴을 넘으면 KB를 가로질러 가장 오래된 턴부터 제거한다', () => {
  // KB 2의 턴이 가장 오래됐다(seq 1~50). KB 1은 51~100, 3은 101~150, 4는 151~200, 5에 새 턴 201.
  const store = storeOf({ 1: range(51, 100), 2: range(1, 50), 3: range(101, 150), 4: range(151, 200), 5: range(201, 201) });

  const limited = applyLimits(store)!;

  const total = Object.values(limited.chats).reduce((n, c) => n + c.turns.length, 0);
  expect(total).toBe(200);
  expect(limited.chats['2'].turns[0].seq).toBe(2);
  expect(limited.chats['2'].trimmed).toBe(true);
  expect(['1', '3', '4', '5'].map((id) => limited.chats[id].trimmed)).toEqual([false, false, false, false]);
});

test('직렬화 길이가 1,000,000자를 넘으면 가장 오래된 턴부터 제거해 한도 안으로 맞춘다', () => {
  const store = storeOf({
    1: [answer(1, 'a'.repeat(600_000))],
    2: [answer(2, 'b'.repeat(300_000)), answer(3, 'c'.repeat(300_000))],
  });

  const limited = applyLimits(store)!;

  expect(JSON.stringify({ version: 1, ...limited }).length).toBeLessThanOrEqual(1_000_000);
  expect(limited.chats['1'].turns).toEqual([]);
  expect(limited.chats['1'].trimmed).toBe(true);
  expect(limited.chats['2'].turns.map((t) => t.seq)).toEqual([2, 3]);
  expect(limited.chats['2'].trimmed).toBe(false);
});

test('가장 최근 턴 하나만으로도 길이 한도를 넘으면 저장하지 않고 null(실패)을 돌려주며 기존 저장값을 지우지 않는다', () => {
  saveStore(storeOf({ 1: [answer(1)] }));
  const before = localStorage.getItem(STORAGE_KEY);
  const store = storeOf({ 1: [answer(1), answer(2, 'x'.repeat(1_000_001))] });

  expect(applyLimits(store)).toBeNull();
  expect(saveStore(store)).toBeNull();
  expect(localStorage.getItem(STORAGE_KEY)).toBe(before);
});

test('턴이 없는데 초안만으로 길이 한도를 넘어도 저장 실패다', () => {
  const store: ChatStore = { ...emptyStore(), chats: { '1': { turns: [], draft: 'x'.repeat(1_000_001), trimmed: false } } };

  expect(saveStore(store)).toBeNull();
});

test('저장 시 한도를 적용한 상태를 실제 저장소에 쓰고 그 상태를 돌려준다', () => {
  const limited = saveStore(storeOf({ 1: range(1, 51) }))!;

  expect(limited.chats['1'].turns).toHaveLength(50);
  const persisted = loadStore().store;
  expect(persisted.chats['1'].turns).toHaveLength(50);
  expect(persisted.chats['1'].turns.some((t) => t.seq === 1)).toBe(false);
  expect(persisted.chats['1'].trimmed).toBe(true);
});

test('저장소 쓰기(할당량 초과 등)가 실패하면 null을 돌려준다', () => {
  const storage = fakeStorage({
    setItem: () => {
      throw new DOMException('full', 'QuotaExceededError');
    },
  });

  expect(saveStore(storeOf({ 1: [answer(1)] }), storage)).toBeNull();
});
