import { afterEach, expect, test, vi } from 'vitest';
import {
  KnowledgeBaseError,
  createKnowledgeBase,
  listKnowledgeBases,
  validateKnowledgeBaseName,
} from './knowledgeBases';

afterEach(() => {
  vi.unstubAllGlobals();
});

const json = (status: number, body: unknown) =>
  new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

function stubFetch(impl: (...args: Parameters<typeof fetch>) => Promise<Response>) {
  const fetchMock = vi.fn(impl);
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

async function errorKind(promise: Promise<unknown>) {
  const error = await promise.then(() => null, (e: unknown) => e);
  expect(error).toBeInstanceOf(KnowledgeBaseError);
  expect(String((error as Error).message)).not.toMatch(/secret/);
  return (error as KnowledgeBaseError).kind;
}

// ── 목록 ──

test('GET /api/knowledge-bases 목록을 순서 그대로 id·name·status만 돌려준다', async () => {
  const fetchMock = stubFetch(async () =>
    json(200, [
      { id: 3, name: '한국 소설', status: 'ACTIVE', extra: 'x' },
      { id: 1, name: '기본 Knowledge Base', status: 'ACTIVE' },
    ]),
  );

  await expect(listKnowledgeBases()).resolves.toEqual([
    { id: 3, name: '한국 소설', status: 'ACTIVE' },
    { id: 1, name: '기본 Knowledge Base', status: 'ACTIVE' },
  ]);
  const [url, init] = fetchMock.mock.calls[0];
  expect(url).toBe('/api/knowledge-bases');
  expect(init?.method ?? 'GET').toBe('GET');
});

test('빈 목록은 정상이다', async () => {
  stubFetch(async () => json(200, []));

  await expect(listKnowledgeBases()).resolves.toEqual([]);
});

test.each([
  ['JSON이 아님', '<html>oops</html>'],
  ['배열이 아님', { items: [] }],
  ['id가 양의 정수가 아님', [{ id: 0, name: 'a', status: 'ACTIVE' }]],
  ['id가 문자열', [{ id: '1', name: 'a', status: 'ACTIVE' }]],
  ['name 누락', [{ id: 1, status: 'ACTIVE' }]],
  ['status 누락', [{ id: 1, name: 'a' }]],
  ['항목이 null', [null]],
])('목록 200이어도 형식이 맞지 않으면(%s) format 오류', async (_, body) => {
  stubFetch(async () => json(200, body));

  expect(await errorKind(listKnowledgeBases())).toBe('format');
});

test.each([
  [500, 'server'],
  [503, 'server'],
  [400, 'bad-request'],
])('목록 HTTP %i는 %s 오류이며 서버 본문을 싣지 않는다', async (status, kind) => {
  stubFetch(async () => json(status, { message: 'secret db host' }));

  expect(await errorKind(listKnowledgeBases())).toBe(kind);
});

test('목록 fetch 자체가 실패하면 network 오류', async () => {
  stubFetch(async () => {
    throw new TypeError('Failed to fetch');
  });

  expect(await errorKind(listKnowledgeBases())).toBe('network');
});

test('목록 요청이 취소되면 AbortError를 그대로 던진다', async () => {
  stubFetch((_, init) =>
    new Promise((_, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
    }),
  );
  const controller = new AbortController();

  const pending = listKnowledgeBases(controller.signal);
  controller.abort();

  await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
});

// ── 이름 검증 ──

test.each([
  ['', { error: 'empty' }],
  ['   \n\t', { error: 'empty' }],
  ['  한국 소설 ', { name: '한국 소설' }],
  [` ${'가'.repeat(100)} `, { name: '가'.repeat(100) }],
  ['가'.repeat(101), { error: 'too-long' }],
])('이름 %j는 앞뒤 공백 제거 후 1~100자만 허용한다', (raw, expected) => {
  expect(validateKnowledgeBaseName(raw)).toEqual(expected);
});

// ── 생성 ──

test('POST /api/knowledge-bases로 앞뒤 공백을 제거한 이름만 보내고 생성 항목을 돌려준다', async () => {
  const fetchMock = stubFetch(async () =>
    json(201, { id: 9, name: '한국 소설', status: 'ACTIVE', createdAt: '2026-10-30T12:34:56.123456' }),
  );

  await expect(createKnowledgeBase('  한국 소설  ')).resolves.toEqual({ id: 9, name: '한국 소설', status: 'ACTIVE' });
  const [url, init] = fetchMock.mock.calls[0];
  expect(url).toBe('/api/knowledge-bases');
  expect(init?.method).toBe('POST');
  expect(init?.headers).toEqual({ 'Content-Type': 'application/json' });
  expect(JSON.parse(init?.body as string)).toEqual({ name: '한국 소설' });
});

test.each(['', '   ', '가'.repeat(101)])('생성 이름이 유효하지 않으면(%j) 요청하지 않고 bad-request 오류', async (name) => {
  const fetchMock = stubFetch(async () => json(201, {}));

  expect(await errorKind(createKnowledgeBase(name))).toBe('bad-request');
  expect(fetchMock).not.toHaveBeenCalled();
});

test.each([
  [400, 'bad-request'],
  [500, 'server'],
])('생성 HTTP %i는 %s 오류', async (status, kind) => {
  stubFetch(async () => json(status, { message: 'secret' }));

  expect(await errorKind(createKnowledgeBase('이름'))).toBe(kind);
});

test.each([
  ['id 누락', { name: '이름', status: 'ACTIVE', createdAt: '2026-10-30T00:00:00' }],
  ['createdAt 누락', { id: 1, name: '이름', status: 'ACTIVE' }],
  ['배열', []],
])('생성 응답 형식이 맞지 않으면(%s) format 오류', async (_, body) => {
  stubFetch(async () => json(201, body));

  expect(await errorKind(createKnowledgeBase('이름'))).toBe('format');
});

test('생성 fetch 자체가 실패하면 network 오류', async () => {
  stubFetch(async () => {
    throw new TypeError('Failed to fetch');
  });

  expect(await errorKind(createKnowledgeBase('이름'))).toBe('network');
});
