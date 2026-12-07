import { afterEach, expect, test, vi } from 'vitest';
import { DOCUMENT_MAX_BYTES, DocumentError, listDocuments, uploadDocument, validateUploadFile } from './documents';

afterEach(() => {
  vi.useRealTimers();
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

const DOC = {
  documentId: 55,
  originalFilename: '1장.md',
  indexStatus: 'INDEXED',
  indexedAt: '2026-10-30T12:00:00',
  fileSizeBytes: 2048,
  latestJobId: 12,
  latestJobStatus: 'INDEXED',
  latestJobError: null,
};

const file = (name = '1장.md', content = '# 내용') => new File([content], name, { type: 'text/markdown' });

// ── 업로드 전 검증 ──

test('validateUploadFile은 .md·1바이트~20MB만 통과시킨다', () => {
  expect(validateUploadFile(file())).toBeNull();
  expect(validateUploadFile(file('notes.txt'))).toBe('not-markdown');
  expect(validateUploadFile(file('notes.MD'))).toBe('not-markdown');
  expect(validateUploadFile(file('empty.md', ''))).toBe('empty');
  const sized = (size: number) => Object.defineProperty(file(), 'size', { value: size });
  expect(validateUploadFile(sized(DOCUMENT_MAX_BYTES))).toBeNull();
  expect(validateUploadFile(sized(DOCUMENT_MAX_BYTES + 1))).toBe('too-large');
});

// ── 목록 ──

test('listDocuments는 KB ID 경로로 GET하고 표시 필드만 남긴다', async () => {
  const fetchMock = stubFetch(async () => json(200, [{ ...DOC, storedPath: '/srv/secret', extra: 1 }]));

  expect(await listDocuments(3)).toEqual([DOC]);
  expect(fetchMock.mock.calls[0][0]).toBe('/api/knowledge-bases/3/documents');
  expect(fetchMock.mock.calls[0][1]?.method).toBe('GET');
});

test('listDocuments는 null 가능 필드(디렉터리 색인 문서)를 허용한다', async () => {
  const directory = { ...DOC, indexedAt: null, fileSizeBytes: null, latestJobId: null, latestJobStatus: null };
  stubFetch(async () => json(200, [directory]));

  expect(await listDocuments(1)).toEqual([directory]);
});

test.each([
  ['배열 아님', () => json(200, { nope: true }), 'format'],
  ['필드 형식 오류', () => json(200, [{ ...DOC, documentId: 'x' }]), 'format'],
  ['JSON 아님', () => json(200, 'not-json'), 'format'],
  ['404', () => json(404, { message: 'x' }), 'not-found'],
  ['500', () => json(500, { message: 'secret' }), 'server'],
])('listDocuments 실패(%s)는 종류만 담은 DocumentError다', async (_, response, kind) => {
  stubFetch(async () => response());

  await expect(listDocuments(3)).rejects.toMatchObject({ kind });
});

test('listDocuments 네트워크 실패는 network다', async () => {
  stubFetch(async () => {
    throw new TypeError('Failed to fetch');
  });

  await expect(listDocuments(3)).rejects.toMatchObject({ kind: 'network' });
});

test('listDocuments는 호출자가 취소하면 AbortError를 그대로 던진다', async () => {
  stubFetch(async (_, init) => {
    if (init?.signal?.aborted) throw new DOMException('aborted', 'AbortError');
    return json(200, []);
  });
  const controller = new AbortController();
  controller.abort();

  await expect(listDocuments(3, controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
});

test('listDocuments는 응답이 없으면 시간 초과로 끝나 poll이 영원히 걸리지 않는다', async () => {
  vi.useFakeTimers();
  stubFetch((_, init) => new Promise((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
  }));

  const result = listDocuments(3);
  const assertion = expect(result).rejects.toMatchObject({ kind: 'network' });
  await vi.advanceTimersByTimeAsync(15_000);
  await assertion;
});

// ── 업로드 ──

test('uploadDocument는 file 파트의 FormData만 보내고 Content-Type은 브라우저에 맡긴다', async () => {
  const fetchMock = stubFetch(async () => json(202, { documentId: 55, indexJobId: 12, status: 'PENDING' }));
  const upload = file();

  expect(await uploadDocument(3, upload)).toEqual({ kind: 'accepted', documentId: 55, indexJobId: 12 });

  const [url, init] = fetchMock.mock.calls[0];
  expect(url).toBe('/api/knowledge-bases/3/documents');
  expect(init?.method).toBe('POST');
  expect(init?.headers).toBeUndefined();
  expect((init?.body as FormData).get('file')).toBe(upload);
  expect([...(init?.body as FormData).keys()]).toEqual(['file']);
});

test('uploadDocument는 같은 내용 응답(200)을 unchanged로 돌려준다', async () => {
  stubFetch(async () => json(200, { documentId: 55, indexStatus: 'INDEXED' }));

  expect(await uploadDocument(3, file())).toEqual({ kind: 'unchanged', documentId: 55 });
});

test.each([
  ['400', () => json(400, { message: 'x' }), 'bad-request'],
  ['404', () => json(404, { message: 'x' }), 'not-found'],
  ['409', () => json(409, { message: 'x' }), 'conflict'],
  ['500', () => json(500, { message: '/srv/secret' }), 'server'],
  ['202 형식 오류', () => json(202, { documentId: 55 }), 'format'],
  ['200 형식 오류', () => json(200, { indexStatus: 'INDEXED' }), 'format'],
])('uploadDocument 실패(%s)', async (_, response, kind) => {
  stubFetch(async () => response());

  const error = await uploadDocument(3, file()).catch((e: unknown) => e);
  expect(error).toBeInstanceOf(DocumentError);
  expect(error).toMatchObject({ kind });
  expect(String((error as Error).message)).not.toMatch(/secret/);
});

test.each([
  ['201 + unchanged 형식 본문', () => json(201, { documentId: 55, indexStatus: 'INDEXED' })],
  ['201 + accepted 형식 본문', () => json(201, { documentId: 55, indexJobId: 12, status: 'PENDING' })],
  ['203 + unchanged 형식 본문', () => json(203, { documentId: 55, indexStatus: 'INDEXED' })],
  ['206 + documentId만', () => json(206, { documentId: 55 })],
  ['204 + 본문 없음', () => new Response(null, { status: 204 })],
])('uploadDocument는 명세에 없는 2xx(%s)를 format으로 거부하고 unchanged로 보지 않는다', async (_, response) => {
  stubFetch(async () => response());

  await expect(uploadDocument(3, file())).rejects.toMatchObject({ name: 'DocumentError', kind: 'format' });
});

test('uploadDocument 네트워크 실패는 network다', async () => {
  stubFetch(async () => {
    throw new TypeError('Failed to fetch');
  });

  await expect(uploadDocument(3, file())).rejects.toMatchObject({ kind: 'network' });
});
