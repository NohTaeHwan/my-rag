import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import App from './App';
import { STORAGE_KEY, type ChatStore, type StoredTurn } from './chatStorage';

const json = (status: number, body: unknown) =>
  new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

type KbItem = { id: number; name: string; status: string };
const KBS: KbItem[] = [
  { id: 3, name: '한국 소설', status: 'ACTIVE' },
  { id: 1, name: '기본 Knowledge Base', status: 'ACTIVE' },
];

type Deferred = { init?: RequestInit; resolve: (r: Response) => void; reject: (e: unknown) => void };

/**
 * 같은 출처 API를 흉내 내는 fetch. 목록은 즉시 응답하고(list로 바꿀 수 있음), 답변·생성은 테스트가 응답 시점을 정한다.
 * 신호는 일부러 무시해 늦은 응답 경쟁을 재현할 수 있다. 실제 서버로는 나가지 않는다.
 */
function server(
  list: () => Promise<Response> = async () => json(200, KBS),
  documents: (kbId: number) => Promise<Response> = async () => json(200, []),
) {
  const calls: Deferred[] = [];
  const creates: Deferred[] = [];
  const fetchMock = vi.fn((url: RequestInfo | URL, init?: RequestInit) => {
    const documentsUrl = typeof url === 'string' && url.match(/^\/api\/knowledge-bases\/(\d+)\/documents$/);
    if (documentsUrl) return documents(Number(documentsUrl[1]));
    if (url === '/api/knowledge-bases' && init?.method === 'POST') {
      return new Promise<Response>((resolve, reject) => creates.push({ init, resolve, reject }));
    }
    if (url === '/api/knowledge-bases') return list();
    return new Promise<Response>((resolve, reject) => calls.push({ init, resolve, reject }));
  });
  vi.stubGlobal('fetch', fetchMock);
  const answerBodies = () =>
    fetchMock.mock.calls.filter(([url]) => url === '/api/answers').map(([, init]) => JSON.parse(init?.body as string));
  return { fetchMock, calls, creates, answerBodies };
}

beforeEach(() => {
  localStorage.clear();
  server();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const input = () => screen.getByRole('textbox', { name: '질문 입력' });
const sendButton = () => screen.getByRole('button', { name: '질문 보내기' });
const thread = () => screen.getByRole('log', { name: '대화' });
const kbNav = () => screen.getByRole('navigation', { name: '지식 공간 선택' });
const kbButtons = () => within(kbNav()).getAllByRole('button');
/** 목록에서 aria-current로 표시된 KB의 ID(문자열). */
const selectedKbId = () => kbButtons().find((b) => b.getAttribute('aria-current') === 'true')?.textContent?.match(/#(\d+)$/)?.[1];
const kbButton = (id: number) => kbButtons().find((b) => b.textContent?.endsWith(`#${id}`))!;
const infoPanel = () => screen.getByRole('complementary', { name: '출처와 지식 공간 정보' });

function type(value: string) {
  fireEvent.change(input(), { target: { value } });
}

function ask(question: string) {
  type(question);
  fireEvent.keyDown(input(), { key: 'Enter' });
}

function choose(id: number) {
  fireEvent.click(kbButton(id));
}

/** 채팅 머리글(h1)과 오른쪽 패널이 같은 KB 이름·ID를 가리키는지 확인한다. */
function expectScope(name: string, id: number) {
  expect(screen.getByRole('heading', { level: 1 }).textContent).toBe(name);
  expect(within(infoPanel()).getByRole('heading', { level: 2 }).textContent).toBe(name);
  expect(within(infoPanel()).getByText(`지식 공간 #${id}`)).toBeTruthy();
}

/** 렌더 후 목록 응답이 반영될 때까지 기다린다. */
async function renderApp() {
  const view = render(<App />);
  await screen.findByRole('navigation', { name: '지식 공간 선택' });
  return view;
}

const answerTurn = (seq: number, question = `질문 ${seq}`, answer = `답변 ${seq}`): StoredTurn => ({
  seq,
  question,
  status: 'answer',
  answer,
  sources: [],
});

function seed(chats: ChatStore['chats'], lastKnowledgeBaseId: number | null = null) {
  const seq = Math.max(0, ...Object.values(chats).flatMap((c) => c.turns.map((t) => t.seq)));
  localStorage.setItem(STORAGE_KEY, JSON.stringify({ version: 1, seq, lastKnowledgeBaseId, chats }));
}

const persisted = (): ChatStore => JSON.parse(localStorage.getItem(STORAGE_KEY)!);

// ── 기본 화면·입력 ──

test('빈 화면은 선택된 지식 공간의 이름과 ID를 표시하고 답변·출처는 없다', async () => {
  await renderApp();

  expect(screen.getByRole('heading', { name: /어떤 문서가 궁금하신가요/ })).toBeTruthy();
  expect(selectedKbId()).toBe('3');
  expectScope('한국 소설', 3);
  expect(screen.queryByText('기본 지식 공간')).toBeNull();
  expect(screen.queryByRole('list', { name: '참고한 문서' })).toBeNull();
  expect(screen.queryByRole('list', { name: '최근 답변의 출처' })).toBeNull();
  expect(within(infoPanel()).getByText(/아직 받은 답변이 없습니다/)).toBeTruthy();
});

test('브라우저에만 평문으로 저장된다는 안내와 새 대화로 지우는 방법을 보여준다', async () => {
  await renderApp();

  const note = screen.getByText(/이 브라우저에만 평문으로 저장/);
  expect(note.textContent).toMatch(/서버나 다른 기기에는 저장되지 않/);
  expect(note.textContent).toMatch(/새 대화/);
});

test('Enter는 질문을 보내고 입력을 비우며 로딩을 표시한다', async () => {
  const { answerBodies } = server();
  await renderApp();

  type('  첫 질문  ');
  fireEvent.keyDown(input(), { key: 'Enter' });

  expect(within(thread()).getByText('첫 질문')).toBeTruthy();
  expect(within(thread()).getByRole('status').textContent).toMatch(/답변을 준비하고 있습니다/);
  expect((input() as HTMLTextAreaElement).value).toBe('');
  expect(document.activeElement).toBe(input());
  expect(answerBodies()).toEqual([{ question: '첫 질문', knowledgeBaseId: 3 }]);
});

test('Shift+Enter와 한글 조합 중 Enter는 전송하지 않는다', async () => {
  await renderApp();

  type('줄바꿈');
  expect(fireEvent.keyDown(input(), { key: 'Enter', shiftKey: true })).toBe(true);
  fireEvent.keyDown(input(), { key: 'Enter', isComposing: true });

  expect(within(thread()).queryByText('줄바꿈')).toBeNull();
  expect((input() as HTMLTextAreaElement).value).toBe('줄바꿈');
});

test('공백만 입력하면 전송 버튼이 비활성이고 Enter도 무시한다', async () => {
  await renderApp();

  type('   \n ');
  expect((sendButton() as HTMLButtonElement).disabled).toBe(true);
  fireEvent.keyDown(input(), { key: 'Enter' });

  expect(screen.getByRole('heading', { name: /어떤 문서가 궁금하신가요/ })).toBeTruthy();
});

test('답변 준비 중에는 중복 제출을 막는다', async () => {
  const { answerBodies } = server();
  await renderApp();

  ask('이전 질문');
  type('두 번째 질문');
  expect((sendButton() as HTMLButtonElement).disabled).toBe(true);
  fireEvent.keyDown(input(), { key: 'Enter' });
  fireEvent.submit(input().closest('form')!);

  expect(within(thread()).queryByText('두 번째 질문')).toBeNull();
  expect(answerBodies()).toHaveLength(1);
});

test('저장된 오류 턴은 alert로 알리고 질문을 남긴다', async () => {
  seed({ '3': { turns: [{ seq: 1, question: '실패한 질문', status: 'error', kind: 'server' }], draft: '', trimmed: false } });
  await renderApp();

  expect(screen.getByRole('alert').textContent).toMatch(/답변을 불러오지 못했습니다/);
  expect(within(thread()).getByText('실패한 질문')).toBeTruthy();
});

test('저장된 답변 턴은 본문과 출처 메타데이터(제목·문서 ID·구간)만 표시한다', async () => {
  seed({
    '3': {
      turns: [{ seq: 1, question: '요약해줘', status: 'answer', answer: '첫 문단\n\n둘째 문단', sources: [{ documentId: 7, title: 'guide.md', chunkIndex: 2 }] }],
      draft: '',
      trimmed: false,
    },
  });
  await renderApp();

  expect(within(thread()).getByText('첫 문단')).toBeTruthy();
  expect(within(thread()).getByText('둘째 문단')).toBeTruthy();
  const sources = screen.getByRole('list', { name: '참고한 문서' });
  expect(within(sources).getByText('guide.md')).toBeTruthy();
  expect(within(sources).getByText('문서 #7 · 구간 2')).toBeTruthy();
});

test('추천 질문은 입력창만 채우고 전송하지 않는다', async () => {
  const { answerBodies } = server();
  await renderApp();

  fireEvent.click(screen.getByRole('button', { name: /핵심 내용 요약하기/ }));

  expect((input() as HTMLTextAreaElement).value).toBe('이 문서의 핵심 내용을 요약해줘');
  expect(document.activeElement).toBe(input());
  expect(answerBodies()).toHaveLength(0);
});

test('저장된 답변이 여러 개여도 각 출처 목록은 자기 제목을 가리킨다', async () => {
  const turn = (seq: number, title: string): StoredTurn => ({
    seq,
    question: title,
    status: 'answer',
    answer: '본문',
    sources: [{ documentId: 1, title, chunkIndex: 0 }],
  });
  seed({ '3': { turns: [turn(1, 'a.md'), turn(2, 'b.md')], draft: '', trimmed: false } });
  await renderApp();

  const lists = screen.getAllByRole('list', { name: '참고한 문서' });
  expect(lists).toHaveLength(2);
  const ids = lists.map((list) => list.getAttribute('aria-labelledby'));
  expect(new Set(ids).size).toBe(2);
  lists.forEach((list, i) => {
    const heading = document.getElementById(ids[i]!)!;
    expect(heading.textContent).toBe('참고한 문서');
    expect(heading.closest('section')!.contains(list)).toBe(true);
  });
});

// ── 모바일 서랍 패널(matchMedia 없는 jsdom은 좁은 화면으로 동작) ──

const chatMain = () => document.querySelector('main.chat')!;

test('지식 공간 서랍은 열면 새 대화로 포커스를 옮기고, Escape·배경 클릭으로 닫히며 연 버튼에 포커스를 돌린다', async () => {
  await renderApp();
  const toggle = screen.getByRole('button', { name: '지식 공간 목록' });

  fireEvent.click(toggle);
  expect(toggle.getAttribute('aria-expanded')).toBe('true');
  expect(document.activeElement).toBe(screen.getByRole('button', { name: '새 대화' }));
  expect(chatMain().hasAttribute('inert')).toBe(true);
  expect(chatMain().contains(input())).toBe(true);
  // 서랍 안에서 KB 검색·선택·생성에 접근할 수 있다.
  const drawer = screen.getByRole('complementary', { name: '지식 공간' });
  expect(drawer.hasAttribute('inert')).toBe(false);
  expect(within(drawer).getByRole('searchbox', { name: '지식 공간 검색' })).toBeTruthy();
  expect(within(drawer).getByRole('button', { name: '지식 공간 만들기' })).toBeTruthy();

  fireEvent.keyDown(document, { key: 'Escape' });
  expect(toggle.getAttribute('aria-expanded')).toBe('false');
  expect(chatMain().hasAttribute('inert')).toBe(false);
  expect(document.activeElement).toBe(toggle);

  fireEvent.click(toggle);
  fireEvent.click(screen.getByTestId('overlay'));
  expect(toggle.getAttribute('aria-expanded')).toBe('false');
  expect(screen.queryByTestId('overlay')).toBeNull();

  fireEvent.click(toggle);
  fireEvent.click(screen.getByRole('button', { name: '지식 공간 목록 닫기' }));
  expect(toggle.getAttribute('aria-expanded')).toBe('false');
  expect(document.activeElement).toBe(toggle);
});

test('서랍에서 KB를 고르거나 새 대화를 누르면 서랍을 닫고 입력창으로 포커스를 옮긴다', async () => {
  await renderApp();
  const toggle = screen.getByRole('button', { name: '지식 공간 목록' });

  fireEvent.click(toggle);
  choose(1);
  expect(toggle.getAttribute('aria-expanded')).toBe('false');
  expect(selectedKbId()).toBe('1');
  expect(document.activeElement).toBe(input());

  fireEvent.click(toggle);
  fireEvent.click(screen.getByRole('button', { name: '새 대화' }));
  expect(chatMain().hasAttribute('inert')).toBe(false);
  expect(document.activeElement).toBe(input());
});

test('출처·정보 서랍은 닫기 버튼으로 포커스를 옮기고, 닫으면 연 버튼으로 돌아오며 나머지 영역은 열린 동안 inert다', async () => {
  await renderApp();
  const open = screen.getByRole('button', { name: '문서, 출처 및 지식 공간 정보 열기' });

  fireEvent.click(open);
  expect(open.getAttribute('aria-expanded')).toBe('true');
  expect(infoPanel().className).toMatch(/\bopen\b/);
  expect(document.activeElement).toBe(screen.getByRole('button', { name: '정보 패널 닫기' }));
  expect(chatMain().hasAttribute('inert')).toBe(true);
  expect(screen.getByRole('complementary', { name: '지식 공간' }).hasAttribute('inert')).toBe(true);
  expect(screen.getByRole('navigation', { name: '빠른 이동' }).hasAttribute('inert')).toBe(true);

  fireEvent.click(screen.getByRole('button', { name: '정보 패널 닫기' }));
  expect(open.getAttribute('aria-expanded')).toBe('false');
  expect(document.activeElement).toBe(open);
  expect(chatMain().hasAttribute('inert')).toBe(false);
});

test('서랍이 열린 채 화면이 넓어져 서랍이 아니게 되면 닫아 inert로 남지 않는다', async () => {
  const listeners: Array<(e: { matches: boolean }) => void> = [];
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: true,
    media: query,
    addEventListener: (_: string, fn: (e: { matches: boolean }) => void) => listeners.push(fn),
    removeEventListener: () => {},
  }));
  await renderApp();
  const open = screen.getByRole('button', { name: '문서, 출처 및 지식 공간 정보 열기' });

  fireEvent.click(open);
  act(() => listeners.forEach((fn) => fn({ matches: false })));

  expect(open.getAttribute('aria-expanded')).toBe('false');
  expect(chatMain().hasAttribute('inert')).toBe(false);
});

test('넓은 화면(목록이 항상 보임)에서 지식 공간 버튼은 서랍 대신 검색창으로 포커스를 옮긴다', async () => {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
  await renderApp();
  const toggle = screen.getByRole('button', { name: '지식 공간 목록' });

  fireEvent.click(toggle);
  expect(toggle.getAttribute('aria-expanded')).toBe('false');
  expect(document.activeElement).toBe(screen.getByRole('searchbox', { name: '지식 공간 검색' }));
  expect(chatMain().hasAttribute('inert')).toBe(false);
});

// ── KB 목록 검색 ──

test('검색은 이름으로 목록을 거르고, 일치가 없으면 안내하며, 지우면 전체가 돌아온다', async () => {
  await renderApp();
  const search = screen.getByRole('searchbox', { name: '지식 공간 검색' });

  fireEvent.change(search, { target: { value: 'knowledge' } });
  expect(kbButtons().map((b) => b.textContent)).toEqual(['기본 Knowledge Base #1']);
  choose(1);
  expect(selectedKbId()).toBe('1');

  fireEvent.change(search, { target: { value: '없는 이름' } });
  expect(within(kbNav()).queryAllByRole('button')).toHaveLength(0);
  expect(within(kbNav()).getByText(/일치하는 지식 공간이 없습니다/)).toBeTruthy();
  expectScope('기본 Knowledge Base', 1); // 거르기는 선택을 바꾸지 않는다

  fireEvent.change(search, { target: { value: '' } });
  expect(kbButtons()).toHaveLength(2);
});

// ── 오른쪽 패널: 실제 최근 답변의 출처 ──

test('오른쪽 패널은 현재 KB의 가장 최근 답변 출처와 그 질문을 보여주고, 이후 오류 턴은 건너뛴다', async () => {
  const { calls } = server();
  await renderApp();

  ask('첫 질문');
  await act(async () => calls[0].resolve(json(200, { answer: '첫 답변', sources: [{ documentId: 7, title: 'a.md', chunkIndex: 2 }] })));
  const panelList = () => within(infoPanel()).getByRole('list', { name: '최근 답변의 출처' });
  expect(within(panelList()).getByText('a.md')).toBeTruthy();
  expect(within(panelList()).getByText('문서 #7 · 구간 2')).toBeTruthy();
  expect(within(infoPanel()).getByText('질문: 첫 질문')).toBeTruthy();
  // 답변 본문의 출처 목록도 그대로 남는다.
  expect(within(thread()).getByRole('list', { name: '참고한 문서' })).toBeTruthy();

  ask('둘째 질문');
  await act(async () => calls[1].resolve(json(200, { answer: '둘째 답변', sources: [{ documentId: 8, title: 'b.md', chunkIndex: 0 }] })));
  expect(within(panelList()).getByText('b.md')).toBeTruthy();
  expect(within(panelList()).queryByText('a.md')).toBeNull();

  ask('실패 질문');
  await act(async () => calls[2].resolve(json(500, {})));
  expect(within(panelList()).getByText('b.md')).toBeTruthy();
  expect(within(infoPanel()).getByText('질문: 둘째 질문')).toBeTruthy();
});

test('오른쪽 패널은 출처 없는 최근 답변을 그대로 알리고, 다른 KB로 바꾸면 그 KB 기준으로 바뀐다', async () => {
  seed({
    '3': { turns: [answerTurn(1, '소설 질문', '근거 부족')], draft: '', trimmed: false },
    '1': { turns: [{ seq: 2, question: '기본 질문', status: 'answer', answer: '답변', sources: [{ documentId: 4, title: 'base.md', chunkIndex: 1 }] }], draft: '', trimmed: false },
  }, 3);
  await renderApp();

  expect(within(infoPanel()).queryByRole('list')).toBeNull();
  expect(within(infoPanel()).getByText('질문: 소설 질문 — 이 답변에 연결된 출처가 없습니다.')).toBeTruthy();

  choose(1);
  expect(within(infoPanel()).getByText('base.md')).toBeTruthy();
  expect(within(infoPanel()).getByText('질문: 기본 질문')).toBeTruthy();

  fireEvent.click(screen.getByRole('button', { name: '새 대화' }));
  expect(within(infoPanel()).queryByRole('list')).toBeNull();
  expect(within(infoPanel()).getByText(/아직 받은 답변이 없습니다/)).toBeTruthy();
});

// ── POST /api/answers 연결(모의 fetch만 사용) ──

test('정상 응답은 실제 답변 평문(줄바꿈 보존·HTML 미해석)과 출처 표시 필드만 보여준다', async () => {
  const { calls, answerBodies } = server();
  await renderApp();

  ask('요약해줘');
  expect(answerBodies()).toEqual([{ question: '요약해줘', knowledgeBaseId: 3 }]);

  await act(async () =>
    calls[0].resolve(
      json(200, {
        answer: '첫 문단 <b>굵게</b>\n둘째 줄\n\n셋째 문단',
        sources: [{ documentId: 7, title: 'guide.md', source: '/home/me/guide.md', chunkIndex: 2, distance: 0.13 }],
      }),
    ),
  );

  expect(within(thread()).queryByRole('status')).toBeNull();
  expect(within(thread()).getByText(/첫 문단 <b>굵게<\/b>/).textContent).toBe('첫 문단 <b>굵게</b>\n둘째 줄');
  expect(within(thread()).getByText('셋째 문단')).toBeTruthy();
  expect(thread().querySelector('.answer-text b')).toBeNull();
  const sources = screen.getByRole('list', { name: '참고한 문서' });
  expect(within(sources).getByText('guide.md')).toBeTruthy();
  expect(within(sources).getByText('문서 #7 · 구간 2')).toBeTruthy();
  expect(thread().textContent).not.toMatch(/home\/me|0\.13/);
});

test('빈 sources는 정상 답변으로 보여주고 출처가 없다고 안내한다', async () => {
  const { calls } = server();
  await renderApp();

  ask('없는 내용');
  await act(async () => calls[0].resolve(json(200, { answer: '근거가 부족합니다.', sources: [] })));

  expect(within(thread()).getByText('근거가 부족합니다.')).toBeTruthy();
  expect(within(thread()).getByText('이 답변에 연결된 출처가 없습니다.')).toBeTruthy();
  expect(screen.queryByRole('list', { name: '참고한 문서' })).toBeNull();
  expect(screen.queryByRole('alert')).toBeNull();
});

test.each([
  ['형식 오류', () => json(200, { answer: 1 }), /응답 형식을 확인할 수 없습니다/],
  ['400', () => json(400, { message: 'debug /srv/secret' }), /질문을 처리할 수 없습니다/],
  ['404', () => json(404, { message: 'kb 1 owner 42' }), /지식 공간을 찾을 수 없거나 사용할 수 없습니다/],
  ['500', () => json(500, { message: 'LLM stacktrace /srv/secret' }), /서버 오류/],
])('%s는 고정 안내를 alert로 보여주고 로딩을 끝내며 질문을 입력창에 되돌린다', async (_, response, message) => {
  const { calls } = server();
  await renderApp();

  ask('실패할 질문');
  await act(async () => calls[0].resolve(response()));

  const alert = screen.getByRole('alert');
  expect(alert.textContent).toMatch(message);
  expect(alert.textContent).not.toMatch(/secret|owner|stacktrace/);
  expect(within(thread()).queryByRole('status')).toBeNull();
  expect(within(thread()).getByText('실패할 질문')).toBeTruthy();
  expect((input() as HTMLTextAreaElement).value).toBe('실패할 질문');
  expect((sendButton() as HTMLButtonElement).disabled).toBe(false);
});

test('네트워크 오류 후 같은 질문을 다시 보낼 수 있다', async () => {
  const { calls, answerBodies } = server();
  await renderApp();

  ask('재시도');
  await act(async () => calls[0].reject(new TypeError('Failed to fetch')));
  expect(screen.getByRole('alert').textContent).toMatch(/서버에 연결하지 못했습니다/);

  fireEvent.keyDown(input(), { key: 'Enter' });
  expect(answerBodies()).toHaveLength(2);
  expect(answerBodies()[1].question).toBe('재시도');
  await act(async () => calls[1].resolve(json(200, { answer: '두 번째 성공', sources: [] })));
  expect(within(thread()).getByText('두 번째 성공')).toBeTruthy();
});

test('응답 대기 중 Enter·버튼·submit을 반복해도 요청은 한 번만 간다', async () => {
  const { answerBodies } = server();
  await renderApp();

  ask('한 번만');
  type('또');
  fireEvent.keyDown(input(), { key: 'Enter' });
  fireEvent.click(sendButton());
  fireEvent.submit(input().closest('form')!);

  expect(answerBodies()).toHaveLength(1);
});

test('새 대화는 진행 중 요청을 취소하고, 신호를 무시한 늦은 응답·오류도 새 화면에 나타나지 않는다', async () => {
  const { calls } = server();
  await renderApp();

  ask('이전 질문');
  fireEvent.click(screen.getByRole('button', { name: '새 대화' }));
  expect(calls[0].init?.signal?.aborted).toBe(true);
  expect(screen.getByRole('heading', { name: /어떤 문서가 궁금하신가요/ })).toBeTruthy();

  ask('새 질문');
  await act(async () => calls[0].resolve(json(200, { answer: '늦은 이전 답변', sources: [] })));
  expect(within(thread()).queryByText('늦은 이전 답변')).toBeNull();
  expect(within(thread()).getByRole('status')).toBeTruthy();

  await act(async () => calls[1].resolve(json(200, { answer: '새 답변', sources: [] })));
  expect(within(thread()).getByText('새 답변')).toBeTruthy();
  expect(within(thread()).queryByText('이전 질문')).toBeNull();
});

test('새 대화 후 이전 요청의 늦은 오류도 표시하지 않는다', async () => {
  const { calls } = server();
  await renderApp();

  ask('이전 질문');
  fireEvent.click(screen.getByRole('button', { name: '새 대화' }));
  await act(async () => calls[0].resolve(json(500, {})));

  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.getByRole('heading', { name: /어떤 문서가 궁금하신가요/ })).toBeTruthy();
  expect((input() as HTMLTextAreaElement).value).toBe('');
});

test('120초 무응답이면 로딩을 끝내고 타임아웃 안내·질문 복원 후 재시도할 수 있으며, 늦은 응답은 화면을 덮지 않는다', async () => {
  const { calls, answerBodies } = server();
  await renderApp();
  vi.useFakeTimers();

  ask('느린 질문');
  await act(async () => {
    await vi.advanceTimersByTimeAsync(120_000);
  });

  expect(within(thread()).queryByRole('status')).toBeNull();
  expect(screen.getByRole('alert').textContent).toMatch(/응답 시간이 초과되었습니다/);
  expect((input() as HTMLTextAreaElement).value).toBe('느린 질문');
  expect(calls[0].init?.signal?.aborted).toBe(true);

  await act(async () => calls[0].resolve(json(200, { answer: '늦게 온 답변', sources: [] })));
  expect(within(thread()).queryByText('늦게 온 답변')).toBeNull();

  fireEvent.keyDown(input(), { key: 'Enter' });
  expect(answerBodies()).toHaveLength(2);
});

test('새 대화 후에는 이전 요청의 타임아웃이 발생하지 않는다', async () => {
  await renderApp();
  vi.useFakeTimers();

  ask('이전 질문');
  fireEvent.click(screen.getByRole('button', { name: '새 대화' }));
  await act(async () => {
    await vi.advanceTimersByTimeAsync(120_000);
  });

  expect(screen.queryByRole('alert')).toBeNull();
  expect((input() as HTMLTextAreaElement).value).toBe('');
});

test('언마운트하면 요청을 취소하고, 신호를 무시한 늦은 성공·실패는 처리되지 않는다', async () => {
  const { calls } = server();
  const consoleError = vi.spyOn(console, 'error');
  const { unmount } = await renderApp();

  ask('언마운트 질문');
  unmount();
  expect(calls[0].init?.signal?.aborted).toBe(true);

  const late = json(200, { answer: '늦은 답변', sources: [] });
  const readBody = vi.spyOn(late, 'json');
  await act(async () => calls[0].resolve(late));
  await act(async () => calls[0].reject(new TypeError('late failure')));

  expect(readBody).not.toHaveBeenCalled();
  expect(consoleError).not.toHaveBeenCalled();
  expect(JSON.stringify(persisted())).not.toMatch(/늦은 답변/);
});

test('실패한 질문을 그대로 다시 보내면 오류 카드를 로딩→결과로 대체해 중복 누적하지 않는다', async () => {
  const { calls } = server();
  await renderApp();

  ask('같은 질문');
  await act(async () => calls[0].resolve(json(500, {})));
  expect(screen.getAllByRole('alert')).toHaveLength(1);

  fireEvent.keyDown(input(), { key: 'Enter' });
  expect(within(thread()).getAllByText('같은 질문')).toHaveLength(1);
  expect(screen.queryByRole('alert')).toBeNull();
  expect(within(thread()).getByRole('status')).toBeTruthy();

  await act(async () => calls[1].resolve(json(500, {})));
  expect(screen.getAllByRole('alert')).toHaveLength(1);
  expect(within(thread()).getAllByText('같은 질문')).toHaveLength(1);

  fireEvent.keyDown(input(), { key: 'Enter' });
  await act(async () => calls[2].resolve(json(200, { answer: '이번엔 성공', sources: [] })));
  expect(within(thread()).getAllByText('같은 질문')).toHaveLength(1);
  expect(screen.queryByRole('alert')).toBeNull();
  expect(within(thread()).getByText('이번엔 성공')).toBeTruthy();
});

test('실패 후 질문을 바꿔 보내면 이전 오류 문맥은 유지하고 새 질문을 추가한다', async () => {
  const { calls } = server();
  await renderApp();

  ask('첫 질문');
  await act(async () => calls[0].resolve(json(404, {})));
  ask('바꾼 질문');
  await act(async () => calls[1].resolve(json(200, { answer: '새 답변', sources: [] })));

  expect(within(thread()).getByText('첫 질문')).toBeTruthy();
  expect(screen.getAllByRole('alert')).toHaveLength(1);
  expect(within(thread()).getByText('바꾼 질문')).toBeTruthy();
  expect(within(thread()).getByText('새 답변')).toBeTruthy();
});

// ── KB 목록 상태 ──

test('목록을 불러오는 동안 로딩을 표시하고 질문 전송을 막는다', async () => {
  const { answerBodies } = server(() => new Promise<Response>(() => {}));
  render(<App />);

  expect(screen.getByText('지식 공간을 불러오는 중…')).toBeTruthy();
  type('질문');
  expect((sendButton() as HTMLButtonElement).disabled).toBe(true);
  fireEvent.keyDown(input(), { key: 'Enter' });
  expect(answerBodies()).toHaveLength(0);
  expect(screen.getAllByText('선택된 지식 공간 없음').length).toBeGreaterThan(0);
});

test.each([
  ['500', async () => json(500, { message: 'secret db' })],
  ['network', async () => {
    throw new TypeError('Failed to fetch');
  }],
  ['형식 오류', async () => json(200, { nope: true })],
])('목록 실패(%s)는 alert와 다시 시도를 보여주고, 다시 시도가 성공하면 선택할 수 있다', async (_, failure) => {
  let attempt = 0;
  server(() => (attempt++ === 0 ? failure() : Promise.resolve(json(200, KBS))));
  render(<App />);

  const alert = await screen.findByRole('alert');
  expect(alert.textContent).toMatch(/지식 공간 목록을 불러오지 못했습니다/);
  expect(alert.textContent).not.toMatch(/secret/);
  type('질문');
  expect((sendButton() as HTMLButtonElement).disabled).toBe(true);

  fireEvent.click(within(alert).getByRole('button', { name: '다시 시도' }));
  await screen.findByRole('navigation', { name: '지식 공간 선택' });
  expect(selectedKbId()).toBe('3');
  type('질문');
  expect((sendButton() as HTMLButtonElement).disabled).toBe(false);
});

test('목록이 비면 선택할 KB가 없다고 알리고 질문을 막되 생성은 할 수 있다', async () => {
  const { answerBodies } = server(async () => json(200, []));
  render(<App />);

  expect(await screen.findByText(/선택할 수 있는 지식 공간이 없습니다/)).toBeTruthy();
  expect(screen.queryByRole('navigation', { name: '지식 공간 선택' })).toBeNull();
  type('질문');
  expect((sendButton() as HTMLButtonElement).disabled).toBe(true);
  fireEvent.keyDown(input(), { key: 'Enter' });
  expect(answerBodies()).toHaveLength(0);
  fireEvent.click(screen.getByRole('button', { name: '지식 공간 만들기' }));
  expect(screen.getByRole('textbox', { name: '새 지식 공간 이름' })).toBeTruthy();
  expect((screen.getByRole('button', { name: '만들기' }) as HTMLButtonElement).disabled).toBe(false);
});

test('저장된 마지막 선택 KB가 목록에 있으면 복원하고, 없으면 목록 첫 항목을 고른다', async () => {
  seed({}, 1);
  const first = await renderApp();
  expect(selectedKbId()).toBe('1');
  first.unmount();

  seed({}, 99);
  await renderApp();
  expect(selectedKbId()).toBe('3');
});

test('목록에 없는 KB의 저장 기록은 화면에 보이지 않는다', async () => {
  seed({ '99': { turns: [answerTurn(1, '숨은 질문')], draft: '숨은 초안', trimmed: true } }, 99);
  await renderApp();

  expect(screen.queryByText('숨은 질문')).toBeNull();
  expect((input() as HTMLTextAreaElement).value).toBe('');
  expect(screen.queryByText('오래된 대화는 삭제되었습니다')).toBeNull();
});

// ── KB 선택·전환 ──

test('다른 KB를 고르면 그 ID로만 질문하고 화면 이름·ID가 바뀐다', async () => {
  const { answerBodies } = server();
  await renderApp();

  choose(1);
  expectScope('기본 Knowledge Base', 1);
  ask('기본 질문');

  expect(answerBodies()).toEqual([{ question: '기본 질문', knowledgeBaseId: 1 }]);
});

test('A→B→A 전환 시 KB별 대화와 입력 초안을 따로 보존하고 복원한다', async () => {
  const { calls } = server();
  await renderApp();

  ask('A 질문');
  await act(async () => calls[0].resolve(json(200, { answer: 'A 답변', sources: [] })));
  type('A 초안');

  choose(1);
  expect(within(thread()).queryByText('A 질문')).toBeNull();
  expect(screen.getByRole('heading', { name: /어떤 문서가 궁금하신가요/ })).toBeTruthy();
  expect((input() as HTMLTextAreaElement).value).toBe('');
  type('B 초안');

  choose(3);
  expect(within(thread()).getByText('A 답변')).toBeTruthy();
  expect((input() as HTMLTextAreaElement).value).toBe('A 초안');

  choose(1);
  expect((input() as HTMLTextAreaElement).value).toBe('B 초안');
  expect(within(thread()).queryByText('A 답변')).toBeNull();
});

test('이름이 같은 서로 다른 KB도 ID별로 대화를 분리한다', async () => {
  const { calls, answerBodies } = server(async () =>
    json(200, [
      { id: 5, name: '같은 이름', status: 'ACTIVE' },
      { id: 4, name: '같은 이름', status: 'ACTIVE' },
    ]),
  );
  await renderApp();

  ask('5번 질문');
  await act(async () => calls[0].resolve(json(200, { answer: '5번 답변', sources: [] })));
  choose(4);

  expect(within(thread()).queryByText('5번 답변')).toBeNull();
  expectScope('같은 이름', 4);
  expect(kbButtons().map((b) => b.textContent)).toEqual(['같은 이름 #5', '같은 이름 #4']);
  ask('4번 질문');
  expect(answerBodies()[1]).toEqual({ question: '4번 질문', knowledgeBaseId: 4 });
});

test('응답 대기 중 KB를 바꾸면 요청을 취소하고, 늦은 응답은 어느 KB에도 섞이지 않으며 질문은 원래 KB 초안으로 돌아간다', async () => {
  const { calls } = server();
  await renderApp();

  ask('A 대기 질문');
  choose(1);
  expect(calls[0].init?.signal?.aborted).toBe(true);
  expect(within(thread()).queryByRole('status')).toBeNull();
  expect((sendButton() as HTMLButtonElement).disabled).toBe(true); // 입력이 비어 있을 뿐 busy 아님
  type('B 질문');
  expect((sendButton() as HTMLButtonElement).disabled).toBe(false);

  await act(async () => calls[0].resolve(json(200, { answer: '늦은 A 답변', sources: [] })));
  expect(within(thread()).queryByText('늦은 A 답변')).toBeNull();

  choose(3);
  expect(within(thread()).queryByText('늦은 A 답변')).toBeNull();
  expect(within(thread()).queryByText('A 대기 질문')).toBeNull();
  expect((input() as HTMLTextAreaElement).value).toBe('A 대기 질문');
  expect(JSON.stringify(persisted())).not.toMatch(/늦은 A 답변/);
});

test('새 대화는 현재 KB의 기록·초안만 비우고 다른 KB 기록은 유지한다', async () => {
  seed(
    {
      '3': { turns: [answerTurn(1, 'A 질문')], draft: 'A 초안', trimmed: true },
      '1': { turns: [answerTurn(2, 'B 질문')], draft: 'B 초안', trimmed: false },
    },
    3,
  );
  await renderApp();
  expect(screen.getByText('오래된 대화는 삭제되었습니다')).toBeTruthy();

  fireEvent.click(screen.getByRole('button', { name: '새 대화' }));

  expect(within(thread()).queryByText('A 질문')).toBeNull();
  expect(screen.queryByText('오래된 대화는 삭제되었습니다')).toBeNull();
  expect((input() as HTMLTextAreaElement).value).toBe('');
  expect(persisted().chats['3']).toBeUndefined();
  expect(persisted().chats['1'].turns[0].question).toBe('B 질문');

  choose(1);
  expect(within(thread()).getByText('B 질문')).toBeTruthy();
  expect((input() as HTMLTextAreaElement).value).toBe('B 초안');
});

// ── 새로고침·재방문 복원 ──

test('새로고침(재마운트) 후 KB별 완료 대화·초안·마지막 선택을 복원하고 진행 중 요청은 복원하지 않는다', async () => {
  const { calls } = server();
  const first = await renderApp();

  ask('A 질문');
  await act(async () => calls[0].resolve(json(200, { answer: 'A 답변', sources: [] })));
  choose(1);
  type('B 초안');
  ask('B 진행 중');
  first.unmount();

  server();
  await renderApp();

  expect(selectedKbId()).toBe('1');
  expect(within(thread()).queryByText('B 진행 중')).toBeNull();
  expect(within(thread()).queryByRole('status')).toBeNull();
  choose(3);
  expect(within(thread()).getByText('A 질문')).toBeTruthy();
  expect(within(thread()).getByText('A 답변')).toBeTruthy();
});

test('입력 초안은 새로고침 후에도 KB별로 복원된다', async () => {
  const first = await renderApp();
  type('A 초안');
  choose(1);
  type('B 초안');
  first.unmount();

  await renderApp();
  expect((input() as HTMLTextAreaElement).value).toBe('B 초안');
  choose(3);
  expect((input() as HTMLTextAreaElement).value).toBe('A 초안');
});

// ── 보관 한도·삭제 안내 ──

test('KB 50턴을 넘기면 가장 오래된 턴을 저장소에서 실제 삭제하고 그 KB 맨 위에만 클릭 불가 안내를 표시한다', async () => {
  const turns = Array.from({ length: 50 }, (_, i) => answerTurn(i + 1));
  seed({ '3': { turns, draft: '', trimmed: false }, '1': { turns: [], draft: '', trimmed: false } }, 3);
  const { calls } = server();
  const first = await renderApp();
  expect(screen.queryByText('오래된 대화는 삭제되었습니다')).toBeNull();

  ask('51번째');
  await act(async () => calls[0].resolve(json(200, { answer: '51번째 답변', sources: [] })));

  const note = screen.getByText('오래된 대화는 삭제되었습니다');
  expect(note.closest('button, a')).toBeNull();
  expect(thread().firstElementChild).toBe(note);
  expect(within(thread()).queryByText('질문 1')).toBeNull();
  expect(within(thread()).getByText('질문 2')).toBeTruthy();
  const stored = persisted().chats['3'];
  expect(stored.turns).toHaveLength(50);
  expect(stored.turns.some((t) => t.question === '질문 1')).toBe(false);
  expect(stored.trimmed).toBe(true);

  choose(1);
  expect(screen.queryByText('오래된 대화는 삭제되었습니다')).toBeNull();
  first.unmount();

  // 새로고침 후에도 삭제 안내가 유지된다(마지막 선택은 KB 1이므로 KB 3으로 돌아가 확인).
  await renderApp();
  expect(screen.queryByText('오래된 대화는 삭제되었습니다')).toBeNull();
  choose(3);
  expect(screen.getByText('오래된 대화는 삭제되었습니다')).toBeTruthy();
});

test('가장 최근 답변 하나가 저장 한도를 넘으면 저장 실패를 알리고 현재 화면 대화는 유지한다', async () => {
  const { calls } = server();
  await renderApp();

  ask('큰 답변 질문');
  await act(async () => calls[0].resolve(json(200, { answer: 'x'.repeat(1_000_001), sources: [] })));

  expect(screen.getByRole('alert').textContent).toMatch(/이 브라우저에 저장하지 못했습니다/);
  expect(within(thread()).getByText('큰 답변 질문')).toBeTruthy();
  expect(localStorage.getItem(STORAGE_KEY) ?? '').not.toMatch(/큰 답변 질문/);
});

test('저장소 쓰기가 실패하면 저장 실패를 알리고 현재 화면 대화는 유지한다', async () => {
  const { calls } = server();
  await renderApp();
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new DOMException('full', 'QuotaExceededError');
  });

  ask('저장 안 될 질문');
  await act(async () => calls[0].resolve(json(200, { answer: '화면에는 남는 답변', sources: [] })));

  expect(screen.getByRole('alert').textContent).toMatch(/이 브라우저에 저장하지 못했습니다/);
  expect(within(thread()).getByText('화면에는 남는 답변')).toBeTruthy();
});

test('저장 데이터가 잘못됐으면 빈 대화로 시작하고 불러오지 못했다고 알린다', async () => {
  localStorage.setItem(STORAGE_KEY, '{broken');
  await renderApp();

  expect(screen.getByRole('alert').textContent).toMatch(/저장된 대화를 불러오지 못해 빈 대화로 시작합니다/);
  expect(screen.getByRole('heading', { name: /어떤 문서가 궁금하신가요/ })).toBeTruthy();
});

// ── KB 생성 ──

const nameInput = () => screen.getByRole('textbox', { name: '새 지식 공간 이름' });
const createButton = () => screen.getByRole('button', { name: '만들기' });
function submitName(value: string) {
  if (!screen.queryByRole('dialog')) fireEvent.click(screen.getByRole('button', { name: '지식 공간 만들기' }));
  fireEvent.change(nameInput(), { target: { value } });
  fireEvent.click(createButton());
}

test('생성은 앞뒤 공백을 제거한 이름을 보내고, 성공하면 목록 맨 앞에 추가해 선택한다', async () => {
  const { creates, answerBodies } = server();
  await renderApp();

  submitName('  새 공간  ');
  expect(creates).toHaveLength(1);
  expect(JSON.parse(creates[0].init?.body as string)).toEqual({ name: '새 공간' });
  expect((createButton() as HTMLButtonElement).disabled).toBe(true);

  await act(async () =>
    creates[0].resolve(json(201, { id: 9, name: '새 공간', status: 'ACTIVE', createdAt: '2026-10-30T12:00:00' })),
  );

  expect(selectedKbId()).toBe('9');
  expect(kbButtons().map((b) => b.textContent)).toEqual(['새 공간 #9', '한국 소설 #3', '기본 Knowledge Base #1']);
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(document.activeElement).toBe(input());
  ask('새 공간 질문');
  expect(answerBodies()).toEqual([{ question: '새 공간 질문', knowledgeBaseId: 9 }]);
});

test.each([
  ['   ', /이름을 입력해 주세요/],
  ['가'.repeat(101), /100자 이하/],
])('생성 이름이 유효하지 않으면(%j) 요청하지 않고 안내한다', async (value, message) => {
  const { creates } = server();
  await renderApp();

  submitName(value);

  expect(creates).toHaveLength(0);
  expect(screen.getByRole('alert').textContent).toMatch(message);
});

test('생성 이름 100자는 허용한다', async () => {
  const { creates } = server();
  await renderApp();

  submitName('가'.repeat(100));

  expect(creates).toHaveLength(1);
});

test.each([
  ['400', () => json(400, { message: 'secret' }), /이름을 확인해 주세요/],
  ['500', () => json(500, { message: 'secret' }), /지식 공간을 만들지 못했습니다/],
])('생성 실패(%s)는 안내하고 목록·선택을 바꾸지 않는다', async (_, response, message) => {
  const { creates } = server();
  await renderApp();

  submitName('실패할 이름');
  await act(async () => creates[0].resolve(response()));

  expect(screen.getByRole('alert').textContent).toMatch(message);
  expect(screen.getByRole('alert').textContent).not.toMatch(/secret/);
  expect(selectedKbId()).toBe('3');
  expect(kbButtons()).toHaveLength(2);
  expect(screen.getByRole('dialog')).toBeTruthy();
  expect((nameInput() as HTMLInputElement).value).toBe('실패할 이름');
  expect((createButton() as HTMLButtonElement).disabled).toBe(false);
});

test('생성 요청 중 반복 제출해도 POST는 한 번만 간다', async () => {
  const { creates } = server();
  await renderApp();

  submitName('한 번');
  fireEvent.click(createButton());
  fireEvent.submit(nameInput().closest('form')!);

  expect(creates).toHaveLength(1);
});

test('빈 목록에서 생성하면 그 KB를 선택해 질문할 수 있다', async () => {
  const { creates, answerBodies } = server(async () => json(200, []));
  render(<App />);
  await screen.findByText(/선택할 수 있는 지식 공간이 없습니다/);

  submitName('첫 공간');
  await act(async () =>
    creates[0].resolve(json(201, { id: 2, name: '첫 공간', status: 'ACTIVE', createdAt: '2026-10-30T12:00:00' })),
  );

  expect(selectedKbId()).toBe('2');
  ask('질문');
  expect(answerBodies()).toEqual([{ question: '질문', knowledgeBaseId: 2 }]);
});

// ── 리뷰 후속: 생성 응답 지연 중 사용자 선택 보존 ──

test.each([
  ['다른 KB 선택', [1], '1'],
  ['다른 KB로 갔다가 원래 KB로 되돌아옴', [1, 3], '3'],
])('생성 응답 대기 중 사용자가 직접 선택하면(%s) 늦은 생성 성공이 그 선택을 덮지 않고 목록에만 추가된다', async (_, picks, expected) => {
  const { creates, answerBodies } = server();
  await renderApp();

  submitName('늦은 공간');
  fireEvent.click(screen.getByRole('button', { name: '취소' })); // 대화상자는 모달이라 닫은 뒤에야 목록을 고를 수 있다
  picks.forEach(choose);
  await act(async () =>
    creates[0].resolve(json(201, { id: 9, name: '늦은 공간', status: 'ACTIVE', createdAt: '2026-10-30T12:00:00' })),
  );

  expect(selectedKbId()).toBe(expected);
  expect(kbButtons().map((b) => b.textContent)).toEqual(['늦은 공간 #9', '한국 소설 #3', '기본 Knowledge Base #1']);
  expect(persisted().lastKnowledgeBaseId).toBe(Number(expected));
  ask('선택 유지 질문');
  expect(answerBodies()).toEqual([{ question: '선택 유지 질문', knowledgeBaseId: Number(expected) }]);
});

test('생성 응답 대기 중 선택을 바꾸지 않았으면 새 KB를 자동 선택한다(대기 중 답변 요청은 취소)', async () => {
  const { creates, calls } = server();
  await renderApp();

  ask('대기 질문');
  submitName('새 공간');
  await act(async () =>
    creates[0].resolve(json(201, { id: 9, name: '새 공간', status: 'ACTIVE', createdAt: '2026-10-30T12:00:00' })),
  );

  expect(selectedKbId()).toBe('9');
  expect(calls[0].init?.signal?.aborted).toBe(true);
  choose(3);
  expect((input() as HTMLTextAreaElement).value).toBe('대기 질문');
});

// ── 생성 대화상자 ──

test('생성 대화상자는 이름 입력에 포커스하고, 열린 동안 뒤 화면은 inert이며 Escape·취소로 닫혀 + 버튼에 포커스를 돌린다', async () => {
  const { creates } = server();
  await renderApp();
  const plus = screen.getByRole('button', { name: '지식 공간 만들기' });
  const shell = () => document.querySelector('.shell')!;

  fireEvent.click(plus);
  expect(screen.getByRole('dialog', { name: '지식 공간 만들기' })).toBeTruthy();
  expect(document.activeElement).toBe(nameInput());
  expect(shell().hasAttribute('inert')).toBe(true);

  fireEvent.keyDown(document, { key: 'Escape' });
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(shell().hasAttribute('inert')).toBe(false);
  expect(document.activeElement).toBe(plus);

  fireEvent.click(plus);
  fireEvent.change(nameInput(), { target: { value: '취소할 이름' } });
  fireEvent.click(screen.getByRole('button', { name: '취소' }));
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(document.activeElement).toBe(plus);
  expect(creates).toHaveLength(0);
});

test('지식 공간 서랍이 열린 채 대화상자를 열면 Escape는 대화상자만 닫는다', async () => {
  await renderApp();
  const toggle = screen.getByRole('button', { name: '지식 공간 목록' });

  fireEvent.click(toggle);
  fireEvent.click(screen.getByRole('button', { name: '지식 공간 만들기' }));
  fireEvent.keyDown(document, { key: 'Escape' });

  expect(screen.queryByRole('dialog')).toBeNull();
  expect(toggle.getAttribute('aria-expanded')).toBe('true');
});

// ── 문서 패널: 선택 KB 기준 격리 ──

const documentRow = (documentId: number, originalFilename: string) => ({
  documentId,
  originalFilename,
  indexStatus: 'INDEXED',
  indexedAt: '2026-10-30T12:00:00',
  fileSizeBytes: 2048,
  latestJobId: documentId,
  latestJobStatus: 'INDEXED',
  latestJobError: null,
});

const documentsSection = () => within(infoPanel()).getByRole('region', { name: '이 지식 공간의 문서' });

test('문서 목록은 선택한 KB의 ID로 읽고, KB를 바꾸면 그 KB 문서만 보여준다', async () => {
  const { fetchMock } = server(undefined, async (kbId) =>
    json(200, kbId === 3 ? [documentRow(55, '소설.md')] : [documentRow(66, '기본.md')]));
  await renderApp();

  expect(await within(documentsSection()).findByText('소설.md')).toBeTruthy();
  expect(fetchMock.mock.calls.some(([url]) => url === '/api/knowledge-bases/3/documents')).toBe(true);

  choose(1);

  expect(await within(documentsSection()).findByText('기본.md')).toBeTruthy();
  expect(within(documentsSection()).queryByText('소설.md')).toBeNull();
});

test('이전 KB의 늦은 목록 응답은 새 KB 화면에 나타나지 않는다', async () => {
  let resolveA: (r: Response) => void = () => {};
  server(undefined, (kbId) =>
    kbId === 3 ? new Promise<Response>((resolve) => { resolveA = resolve; }) : Promise.resolve(json(200, [documentRow(66, '기본.md')])));
  await renderApp();

  choose(1);
  await within(documentsSection()).findByText('기본.md');
  await act(async () => resolveA(json(200, [documentRow(55, '늦은 소설.md')])));

  expect(within(documentsSection()).queryByText('늦은 소설.md')).toBeNull();
  expect(within(documentsSection()).getByText('기본.md')).toBeTruthy();
});

test('KB를 고르기 전에는 문서 패널이 없고 요청도 보내지 않는다', async () => {
  const { fetchMock } = server(() => new Promise<Response>(() => {}));
  render(<App />);

  expect(within(infoPanel()).queryByRole('region', { name: '이 지식 공간의 문서' })).toBeNull();
  expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith('/documents'))).toBe(false);
});

test('한 KB의 업로드 안내는 다른 KB에 남지 않고 돌아와도 다시 보이지 않는다', async () => {
  const { fetchMock } = server();
  await renderApp();
  await within(documentsSection()).findByText(/아직 올린 문서가 없습니다/);

  fireEvent.change(screen.getByLabelText('업로드할 Markdown 파일'), { target: { files: [new File(['x'], 'notes.txt')] } });
  expect(screen.getByRole('alert').textContent).toMatch(/\.md 파일만/);

  choose(1);
  await within(documentsSection()).findByText(/아직 올린 문서가 없습니다/);
  expect(screen.queryByRole('alert')).toBeNull();
  expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(0);
});

test('출처 목록의 문서 ID는 문서 목록의 문서 ID와 이어진다', async () => {
  const { calls } = server(undefined, async () => json(200, [documentRow(55, '소설.md')]));
  await renderApp();
  await within(documentsSection()).findByText('소설.md');

  ask('요약해줘');
  await act(async () => calls[0].resolve(json(200, { answer: '답변', sources: [{ documentId: 55, title: '소설', chunkIndex: 1 }] })));

  expect(within(infoPanel()).getByRole('list', { name: '최근 답변의 출처' }).textContent).toMatch(/문서 #55/);
  expect(documentsSection().textContent).toMatch(/문서 #55/);
});

test('좁은 화면에서도 출처·정보 서랍에서 문서 패널에 접근하고, 업로드 버튼이 서랍 안에서 포커스를 받는다', async () => {
  server();
  await renderApp();

  fireEvent.click(screen.getByRole('button', { name: '문서, 출처 및 지식 공간 정보 열기' }));

  expect(infoPanel().hasAttribute('inert')).toBe(false);
  const upload = within(documentsSection()).getByRole('button', { name: '문서 올리기' }) as HTMLButtonElement;
  upload.focus();
  expect(document.activeElement).toBe(upload);
});

test('새 대화는 문서 목록을 건드리지 않는다', async () => {
  server(undefined, async () => json(200, [documentRow(55, '소설.md')]));
  await renderApp();
  await within(documentsSection()).findByText('소설.md');

  fireEvent.click(screen.getByRole('button', { name: '새 대화' }));

  expect(within(documentsSection()).getByText('소설.md')).toBeTruthy();
});
