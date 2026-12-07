import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { DOCUMENT_MAX_BYTES, type KnowledgeBaseDocument } from '../api/documents';
import DocumentPanel, { DOCUMENT_POLL_MS } from './DocumentPanel';

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const doc = (over: Partial<KnowledgeBaseDocument> = {}): KnowledgeBaseDocument => ({
  documentId: 55,
  originalFilename: '1장.md',
  indexStatus: 'INDEXED',
  indexedAt: '2026-10-30T12:00:00',
  fileSizeBytes: 2048,
  latestJobId: 12,
  latestJobStatus: 'INDEXED',
  latestJobError: null,
  ...over,
});

type Deferred = { resolve: (r: Response) => void; reject: (e: unknown) => void; init?: RequestInit };

/** 목록은 lists 순서대로 응답(남으면 마지막 반복)하고, 업로드는 테스트가 응답 시점을 정한다. */
function server(...lists: Array<() => Response>) {
  const uploads: Deferred[] = [];
  let index = 0;
  const fetchMock = vi.fn((_url: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method === 'POST') return new Promise<Response>((resolve, reject) => uploads.push({ resolve, reject, init }));
    const next = lists[Math.min(index++, lists.length - 1)];
    return Promise.resolve(next());
  });
  vi.stubGlobal('fetch', fetchMock);
  const listCalls = () => fetchMock.mock.calls.filter(([, init]) => init?.method === 'GET').length;
  return { fetchMock, uploads, listCalls };
}

const list = (...docs: KnowledgeBaseDocument[]) => () => json(200, docs);
const flush = () => act(async () => {
  await vi.advanceTimersByTimeAsync(0);
});
const tick = () => act(async () => {
  await vi.advanceTimersByTimeAsync(DOCUMENT_POLL_MS);
});

async function renderPanel(kbId = 3) {
  const view = render(<DocumentPanel kbId={kbId} />);
  await flush();
  return view;
}

const fileInput = () => screen.getByLabelText('업로드할 Markdown 파일') as HTMLInputElement;
const uploadButton = () => screen.getByRole('button', { name: /문서 올리기|올리는 중/ }) as HTMLButtonElement;
const items = () => screen.queryAllByRole('listitem');

function choose(file: File) {
  fireEvent.change(fileInput(), { target: { files: [file] } });
}

const md = (name = '1장.md', content = '# 내용') => new File([content], name, { type: 'text/markdown' });

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

// ── 목록 상태 ──

test('불러오는 동안 상태를 알리고 빈 목록은 안내한다', async () => {
  server(list());
  render(<DocumentPanel kbId={3} />);

  expect(screen.getByRole('status').textContent).toMatch(/불러오는 중/);
  await flush();
  expect(screen.getByText(/아직 올린 문서가 없습니다/)).toBeTruthy();
});

test('색인된 문서는 이름·문서 ID·크기·상태를 보여주고 진행 중이 없으면 poll하지 않는다', async () => {
  const { listCalls } = server(list(doc()));
  await renderPanel();

  const item = items()[0];
  expect(within(item).getByText('1장.md')).toBeTruthy();
  expect(within(item).getByText(/문서 #55/)).toBeTruthy();
  expect(within(item).getByText(/2\.0KB/)).toBeTruthy();
  expect(within(item).getByText('색인됨')).toBeTruthy();

  await tick();
  expect(listCalls()).toBe(1);
});

test.each([
  ['대기', { indexStatus: 'PENDING', latestJobStatus: 'PENDING', indexedAt: null }, '대기 중'],
  ['처리 중', { indexStatus: 'PROCESSING', latestJobStatus: 'PROCESSING', indexedAt: null }, '색인 중'],
  ['최신본 교체 대기', { latestJobStatus: 'PENDING' }, '색인됨 · 최신본 처리 중'],
  ['최신본 교체 중', { latestJobStatus: 'PROCESSING' }, '색인됨 · 최신본 처리 중'],
  ['디렉터리 색인 문서', { latestJobId: null, latestJobStatus: null, fileSizeBytes: null }, '색인됨'],
])('상태 표시: %s', async (_, over, label) => {
  server(list(doc(over)));
  await renderPanel();

  expect(within(items()[0]).getByText(label)).toBeTruthy();
});

test('최초 색인 실패는 실패와 서버의 안전한 안내를 보여주고 검색되는 것처럼 표시하지 않는다', async () => {
  server(list(doc({ indexStatus: 'FAILED', latestJobStatus: 'FAILED', latestJobError: 'UTF-8로 읽을 수 없는 파일입니다.', indexedAt: null })));
  await renderPanel();

  expect(within(items()[0]).getByText('색인 실패')).toBeTruthy();
  expect(within(items()[0]).getByText('UTF-8로 읽을 수 없는 파일입니다.')).toBeTruthy();
  expect(within(items()[0]).queryByText('색인됨')).toBeNull();
});

test('최신본 교체 실패는 이전 버전을 계속 쓰는 중임을 알린다', async () => {
  server(list(doc({ latestJobStatus: 'FAILED', latestJobError: '문서를 색인하지 못했습니다.' })));
  await renderPanel();

  expect(within(items()[0]).getByText('이전 버전 사용 중 · 최신본 실패')).toBeTruthy();
  expect(within(items()[0]).getByText('문서를 색인하지 못했습니다.')).toBeTruthy();
});

test('목록 실패는 alert와 다시 시도를 보여주고 다시 시도가 성공하면 표시한다', async () => {
  server(() => json(500, { message: 'secret' }), list(doc()));
  await renderPanel();

  const alert = screen.getByRole('alert');
  expect(alert.textContent).toMatch(/문서 목록을 불러오지 못했습니다/);
  expect(alert.textContent).not.toMatch(/secret/);

  fireEvent.click(within(alert).getByRole('button', { name: '다시 시도' }));
  await flush();
  expect(screen.queryByRole('alert')).toBeNull();
  expect(items()).toHaveLength(1);
});

// ── poll ──

test('진행 중 문서가 있으면 끝날 때까지 poll하고 끝나면 멈춘다', async () => {
  const { listCalls } = server(
    list(doc({ indexStatus: 'PENDING', latestJobStatus: 'PENDING' })),
    list(doc({ indexStatus: 'PROCESSING', latestJobStatus: 'PROCESSING' })),
    list(doc()),
  );
  await renderPanel();
  expect(within(items()[0]).getByText('대기 중')).toBeTruthy();

  await tick();
  expect(within(items()[0]).getByText('색인 중')).toBeTruthy();

  await tick();
  expect(within(items()[0]).getByText('색인됨')).toBeTruthy();
  expect(listCalls()).toBe(3);

  await tick();
  expect(listCalls()).toBe(3);
});

test('poll 실패는 멈추고 마지막 목록을 유지한 채 다시 시도로 재개한다', async () => {
  const { listCalls } = server(
    list(doc({ indexStatus: 'PENDING', latestJobStatus: 'PENDING' })),
    () => json(500, {}),
    list(doc()),
  );
  await renderPanel();
  await tick();

  expect(screen.getByRole('alert').textContent).toMatch(/불러오지 못했습니다/);
  expect(items()).toHaveLength(1);
  await tick();
  expect(listCalls()).toBe(2);

  fireEvent.click(screen.getByRole('button', { name: '다시 시도' }));
  await flush();
  expect(within(items()[0]).getByText('색인됨')).toBeTruthy();
});

test('언마운트하면 예약된 poll을 멈춘다', async () => {
  const { listCalls } = server(list(doc({ indexStatus: 'PENDING', latestJobStatus: 'PENDING' })));
  const { unmount } = await renderPanel();

  unmount();
  await tick();

  expect(listCalls()).toBe(1);
});

test('언마운트하면 진행 중 목록 요청을 취소하고 응답을 반영하지 않는다', async () => {
  const fetchMock = vi.fn((_url: RequestInfo | URL, _init?: RequestInit) => new Promise<Response>(() => {}));
  vi.stubGlobal('fetch', fetchMock);
  const { unmount } = render(<DocumentPanel kbId={3} />);

  unmount();

  expect(fetchMock.mock.calls[0][1]?.signal?.aborted).toBe(true);
});

// ── 업로드 ──

test('업로드 접수는 안내 후 목록을 다시 읽어 poll을 시작하고, 진행 중에는 버튼을 막는다', async () => {
  const { fetchMock, uploads, listCalls } = server(list(), list(doc({ indexStatus: 'PENDING', latestJobStatus: 'PENDING' })), list(doc()));
  await renderPanel();
  const upload = md();

  choose(upload);
  expect(uploadButton().disabled).toBe(true);
  expect(uploadButton().textContent).toMatch(/올리는 중/);
  expect(fileInput().value).toBe('');
  const [url, init] = fetchMock.mock.calls.find(([, i]) => i?.method === 'POST')!;
  expect(url).toBe('/api/knowledge-bases/3/documents');
  expect((init?.body as FormData).get('file')).toBe(upload);

  await act(async () => uploads[0].resolve(json(202, { documentId: 55, indexJobId: 12, status: 'PENDING' })));
  await flush();

  expect(uploadButton().disabled).toBe(false);
  expect(screen.getByRole('status').textContent).toMatch(/접수했습니다/);
  expect(within(items()[0]).getByText('대기 중')).toBeTruthy();

  await tick();
  expect(within(items()[0]).getByText('색인됨')).toBeTruthy();
  expect(listCalls()).toBe(3);
});

test('같은 내용(200)은 다시 색인하지 않았다고 안내한다', async () => {
  const { uploads } = server(list(doc()));
  await renderPanel();

  choose(md());
  await act(async () => uploads[0].resolve(json(200, { documentId: 55, indexStatus: 'INDEXED' })));
  await flush();

  expect(screen.getByRole('status').textContent).toMatch(/내용이 같아 다시 색인하지 않았습니다/);
});

test.each([
  ['409', () => json(409, { message: 'x' }), /같은 이름의 문서를 처리 중/],
  ['400', () => json(400, { message: '/srv/secret' }), /파일을 확인해 주세요/],
  ['404', () => json(404, {}), /지식 공간을 찾을 수 없습니다/],
  ['500', () => json(500, { message: '/srv/secret' }), /문서를 올리지 못했습니다/],
])('업로드 실패(%s)는 고정 안내를 alert로 보여주고 다시 올릴 수 있다', async (_, response, message) => {
  const { uploads } = server(list());
  await renderPanel();

  choose(md());
  await act(async () => uploads[0].resolve(response()));
  await flush();

  const alert = screen.getByRole('alert');
  expect(alert.textContent).toMatch(message);
  expect(alert.textContent).not.toMatch(/secret/);
  expect(uploadButton().disabled).toBe(false);
});

test('명세에 없는 2xx 응답은 실패로 안내하고 거짓 접수·unchanged 안내를 내지 않는다', async () => {
  const { uploads } = server(list());
  await renderPanel();

  choose(md());
  await act(async () => uploads[0].resolve(json(201, { documentId: 55, indexStatus: 'INDEXED' })));
  await flush();

  expect(screen.getByRole('alert').textContent).toMatch(/문서를 올리지 못했습니다/);
  expect(screen.queryByText(/다시 색인하지 않았습니다|접수했습니다/)).toBeNull();
});

test('업로드 네트워크 실패도 안내한다', async () => {
  const { uploads } = server(list());
  await renderPanel();

  choose(md());
  await act(async () => uploads[0].reject(new TypeError('Failed to fetch')));
  await flush();

  expect(screen.getByRole('alert').textContent).toMatch(/문서를 올리지 못했습니다/);
});

test.each([
  ['확장자', md('notes.txt'), /\.md 파일만/],
  ['빈 파일', md('empty.md', ''), /빈 파일/],
  ['크기', Object.defineProperty(md(), 'size', { value: DOCUMENT_MAX_BYTES + 1 }) as File, /20MB 이하/],
])('잘못된 파일(%s)은 요청 없이 안내한다', async (_, file, message) => {
  const { uploads } = server(list());
  await renderPanel();

  choose(file);

  expect(uploads).toHaveLength(0);
  expect(screen.getByRole('alert').textContent).toMatch(message);
});

test('파일을 고르지 않고 취소하면 아무 일도 없다', async () => {
  const { uploads } = server(list());
  await renderPanel();

  fireEvent.change(fileInput(), { target: { files: [] } });

  expect(uploads).toHaveLength(0);
  expect(screen.queryByRole('alert')).toBeNull();
});

test('업로드 버튼은 숨겨진 파일 입력을 열고 .md만 고르게 한다', async () => {
  server(list());
  await renderPanel();
  const click = vi.spyOn(fileInput(), 'click');

  fireEvent.click(uploadButton());

  expect(click).toHaveBeenCalled();
  expect(fileInput().accept).toBe('.md');
  expect(fileInput().multiple).toBe(false);
});

test('업로드 응답 전에 언마운트하면 늦은 응답은 처리하지 않는다', async () => {
  const consoleError = vi.spyOn(console, 'error');
  const { uploads, listCalls } = server(list());
  const { unmount } = await renderPanel();

  choose(md());
  unmount();
  await act(async () => uploads[0].resolve(json(202, { documentId: 55, indexJobId: 12, status: 'PENDING' })));
  await flush();

  expect(listCalls()).toBe(1);
  expect(consoleError).not.toHaveBeenCalled();
});

test('다시 읽기 중 늦게 온 이전 응답이 최신 목록을 덮지 않는다', async () => {
  const pending: Array<(r: Response) => void> = [];
  const uploads: Deferred[] = [];
  vi.stubGlobal('fetch', vi.fn((_url: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method === 'POST') return new Promise<Response>((resolve, reject) => uploads.push({ resolve, reject, init }));
    return new Promise<Response>((resolve) => pending.push(resolve));
  }));
  render(<DocumentPanel kbId={3} />);

  choose(md());
  await act(async () => uploads[0].resolve(json(202, { documentId: 55, indexJobId: 12, status: 'PENDING' })));
  await flush();
  expect(pending).toHaveLength(2);

  await act(async () => pending[1](json(200, [doc({ originalFilename: '최신.md' })])));
  await act(async () => pending[0](json(200, [doc({ originalFilename: '오래된.md' })])));
  await flush();

  expect(screen.getByText('최신.md')).toBeTruthy();
  expect(screen.queryByText('오래된.md')).toBeNull();
});
