import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { flushSync } from 'react-dom';
import { AnswerError, requestAnswer } from './api/answers';
import {
  KNOWLEDGE_BASE_NAME_MAX,
  KnowledgeBaseError,
  createKnowledgeBase,
  listKnowledgeBases,
  validateKnowledgeBaseName,
  type KnowledgeBase,
} from './api/knowledgeBases';
import { emptyChat, loadStore, saveStore, type ChatStore, type CompletedTurn, type KbChat } from './chatStorage';
import ChatView, { type Turn } from './components/ChatView';
import Composer from './components/Composer';
import DocumentPanel from './components/DocumentPanel';
import SourceList from './components/SourceList';

type ListState = { status: 'loading' } | { status: 'error' } | { status: 'ready'; items: KnowledgeBase[] };

/** 진행 중 답변 요청. 응답 처리 시 requestRef가 이 값과 같을 때만 반영해 취소·전환 이후의 늦은 응답을 버린다. */
type PendingRequest = { controller: AbortController; kbId: number; question: string };

/** 좁은 화면에서 서랍으로 여는 패널. left는 KB 목록, right는 KB 정보·최근 답변 출처. */
type Panel = 'left' | 'right';

/** 이 폭 이하에서 패널이 서랍이 된다. styles.css의 미디어 쿼리와 같은 값이어야 한다. */
const DRAWER_QUERY: Record<Panel, string> = { left: '(max-width: 700px)', right: '(max-width: 1150px)' };

const EMPTY_CHAT: KbChat = emptyChat();
const LOAD_FAILED = '저장된 대화를 불러오지 못해 빈 대화로 시작합니다.';
const SAVE_FAILED = '대화를 이 브라우저에 저장하지 못했습니다. 현재 화면의 대화는 유지되지만 새로고침하면 사라질 수 있습니다.';
const CREATE_ERRORS: Record<'empty' | 'too-long' | KnowledgeBaseError['kind'], string> = {
  empty: '이름을 입력해 주세요.',
  'too-long': `이름은 앞뒤 공백을 빼고 ${KNOWLEDGE_BASE_NAME_MAX}자 이하여야 합니다.`,
  'bad-request': `이름을 확인해 주세요(앞뒤 공백 제외 1~${KNOWLEDGE_BASE_NAME_MAX}자).`,
  server: '지식 공간을 만들지 못했습니다. 잠시 후 다시 시도해 주세요.',
  network: '지식 공간을 만들지 못했습니다. 잠시 후 다시 시도해 주세요.',
  format: '지식 공간을 만들지 못했습니다. 잠시 후 다시 시도해 주세요.',
};

/** matchMedia가 없는 환경(jsdom 등)은 좁은 화면으로 본다. */
const isDrawer = (panel: Panel) => window.matchMedia?.(DRAWER_QUERY[panel]).matches ?? true;

/**
 * 채팅 화면(v3 어스 톤 4영역: 아이콘 레일 · KB 목록 · 채팅 · KB 정보/최근 답변 출처).
 * 현재 사용자의 KB 목록에서 하나를 골라 같은 출처 POST /api/answers에 그 ID로 질문하고 답변·출처 또는 오류를 표시한다.
 * KB별 완료 대화·입력 초안·마지막 선택은 이 브라우저의 localStorage에만 저장한다(chatStorage). 요청은 한 번에 하나이며,
 * 새 대화·KB 전환은 진행 중 요청을 취소하고 늦게 도착한 응답을 버린다.
 */
export default function App() {
  const [boot] = useState(loadStore);
  const [store, setStore] = useState<ChatStore>(boot.store);
  const [storageNotice, setStorageNotice] = useState<string | null>(boot.ok ? null : LOAD_FAILED);
  const [list, setList] = useState<ListState>({ status: 'loading' });
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [pending, setPending] = useState<{ kbId: number; question: string } | null>(null);
  const [filter, setFilter] = useState('');
  const [createOpen, setCreateOpen] = useState(false);
  const [newName, setNewName] = useState('');
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const [panel, setPanel] = useState<Panel | null>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const filterRef = useRef<HTMLInputElement>(null);
  const newChatRef = useRef<HTMLButtonElement>(null);
  const closeRightRef = useRef<HTMLButtonElement>(null);
  const createButtonRef = useRef<HTMLButtonElement>(null);
  // 패널을 연 버튼. 닫을 때 그 버튼으로 포커스를 돌린다.
  const openerRef = useRef<HTMLElement | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const requestRef = useRef<PendingRequest | null>(null);
  // 목록 요청 순번. 마지막 요청의 응답만 반영한다(다시 시도 연타·언마운트).
  const listRequestRef = useRef(0);
  const creatingRef = useRef(false);
  // 사용자가 목록에서 직접 KB를 고른 횟수. 생성 요청 중 한 번이라도 고르면(되돌아와도) 늦은 생성 응답이 선택을 덮지 않는다.
  const userSelectionsRef = useRef(0);
  const dialogTitleId = useId();

  const items = list.status === 'ready' ? list.items : [];
  const selected = items.find((kb) => kb.id === selectedId) ?? null;
  const chat = (selected && store.chats[selected.id]) || EMPTY_CHAT;
  const turns: Turn[] =
    pending && pending.kbId === selected?.id ? [...chat.turns, { question: pending.question, status: 'loading' }] : chat.turns;
  const busy = pending !== null || selected === null;
  const term = filter.trim().toLowerCase();
  const visibleItems = term ? items.filter((kb) => kb.name.toLowerCase().includes(term)) : items;
  // 오른쪽 패널 기준: 현재 KB에서 가장 최근에 완료된 '답변' 턴(오류·대기 중 턴은 건너뜀). 다른 KB 답변은 쓰지 않는다.
  const latestAnswer = [...chat.turns].reverse().find((t) => t.status === 'answer');

  function updateChat(kbId: number, fn: (c: KbChat) => KbChat) {
    setStore((s) => ({ ...s, chats: { ...s.chats, [kbId]: fn(s.chats[kbId] ?? emptyChat()) } }));
  }

  function loadList() {
    const id = ++listRequestRef.current;
    setList({ status: 'loading' });
    listKnowledgeBases().then(
      (loaded) => {
        if (id !== listRequestRef.current) return;
        setList({ status: 'ready', items: loaded });
        // 저장된 마지막 선택이 목록에 있으면 복원하고, 없으면 목록 첫 항목(최신 생성)을 고른다. 고정 ID를 가정하지 않는다.
        const last = boot.store.lastKnowledgeBaseId;
        setSelectedId(loaded.find((kb) => kb.id === last)?.id ?? loaded[0]?.id ?? null);
      },
      () => {
        if (id === listRequestRef.current) setList({ status: 'error' });
      },
    );
  }

  // 마운트 시 목록을 불러온다. 언마운트하면 진행 중 답변 요청을 취소하고 늦은 목록 응답도 버린다.
  useEffect(() => {
    loadList();
    return () => {
      listRequestRef.current++;
      requestRef.current?.controller.abort();
      requestRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (selectedId !== null) setStore((s) => (s.lastKnowledgeBaseId === selectedId ? s : { ...s, lastKnowledgeBaseId: selectedId }));
  }, [selectedId]);

  // 상태가 바뀔 때마다 한도를 적용해 저장한다. 한도로 턴이 지워졌으면 화면도 저장된 상태로 맞추고, 실패하면 화면은 그대로 두고 알린다.
  // ponytail: 탭 여러 개가 같은 키를 덮어쓴다(마지막 저장 우선). 필요해지면 storage 이벤트로 병합한다.
  useEffect(() => {
    if (store === boot.store) return; // 읽어 온 그대로면 다시 쓰지 않는다(읽기 실패 시 기존 값을 덮지 않음)
    const saved = saveStore(store);
    if (saved === null) {
      setStorageNotice(SAVE_FAILED);
      return;
    }
    setStorageNotice((n) => (n === SAVE_FAILED ? null : n));
    if (saved !== store) setStore(saved);
  }, [store]);

  /** 서랍 패널을 연다. 연 버튼을 기억해 닫을 때 포커스를 돌려준다. */
  function openPanel(next: Panel, opener: HTMLElement) {
    openerRef.current = opener;
    setPanel(next);
  }

  // 가려진 영역의 inert가 DOM에서 먼저 풀려야 그쪽으로 포커스를 옮길 수 있어 flushSync로 즉시 반영한다.
  function closePanel(focus: HTMLElement | null = openerRef.current) {
    flushSync(() => setPanel(null));
    focus?.focus();
  }

  function closeCreate() {
    flushSync(() => setCreateOpen(false));
    createButtonRef.current?.focus();
  }

  // 서랍이 열린 동안: 서랍 안으로 포커스, 화면이 넓어져 서랍이 아니게 되면 닫아 나머지 영역의 inert를 푼다.
  useEffect(() => {
    if (!panel) return;
    (panel === 'left' ? newChatRef : closeRightRef).current?.focus();
    const media = window.matchMedia?.(DRAWER_QUERY[panel]);
    const onMediaChange = (e: { matches: boolean }) => {
      if (!e.matches) setPanel(null);
    };
    media?.addEventListener('change', onMediaChange);
    return () => media?.removeEventListener('change', onMediaChange);
  }, [panel]);

  // Escape는 생성 대화상자를 먼저 닫고, 없으면 열린 서랍을 닫는다.
  useEffect(() => {
    if (!panel && !createOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (createOpen) closeCreate();
      else closePanel();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [panel, createOpen]);

  useEffect(() => {
    scrollRef.current?.scrollTo?.({ top: scrollRef.current.scrollHeight });
  }, [chat.turns, pending, selectedId]);

  // 입력 내용에 맞춰 textarea 높이를 늘린다(최대 높이는 CSS max-height).
  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${el.scrollHeight}px`;
  }, [chat.draft]);

  /** 진행 중 요청을 취소한다. restoreDraft면 그 질문을 원래 KB 입력 초안으로 돌려놓는다(초안이 비어 있을 때만). */
  function cancelPending(restoreDraft: boolean) {
    const p = requestRef.current;
    if (!p) return;
    p.controller.abort();
    requestRef.current = null;
    setPending(null);
    if (restoreDraft) updateChat(p.kbId, (c) => (c.draft ? c : { ...c, draft: p.question }));
  }

  function submit(question: string) {
    if (requestRef.current || selected === null) return; // 렌더 전 연속 Enter 등 중복 제출 방지, KB 미선택 시 전송 금지
    const kbId = selected.id;
    const controller = new AbortController();
    requestRef.current = { controller, kbId, question };
    setPending({ kbId, question });
    // 마지막 오류와 같은 질문을 다시 보내면 그 오류 카드를 대체하고, 다른 질문이면 기존 문맥 뒤에 추가한다.
    updateChat(kbId, (c) => {
      const last = c.turns.at(-1);
      const base = last?.status === 'error' && last.question === question ? c.turns.slice(0, -1) : c.turns;
      return { ...c, turns: base, draft: '' };
    });
    inputRef.current?.focus();

    // 응답은 요청을 보낸 KB(kbId)에만 기록한다. 실패면 그 KB 입력창이 비어 있을 때 질문을 되돌려 다시 보낼 수 있게 한다.
    const settle = (turn: CompletedTurn) => {
      if (requestRef.current?.controller !== controller) return;
      requestRef.current = null;
      setPending(null);
      setStore((s) => {
        const seq = s.seq + 1;
        const c = s.chats[kbId] ?? emptyChat();
        const draft = turn.status === 'error' && !c.draft ? question : c.draft;
        return { ...s, seq, chats: { ...s.chats, [kbId]: { ...c, turns: [...c.turns, { ...turn, seq }], draft } } };
      });
    };
    requestAnswer(question, kbId, controller.signal).then(
      (res) => settle({ question, status: 'answer', answer: res.answer, sources: res.sources }),
      (e: unknown) => {
        if (requestRef.current?.controller !== controller || controller.signal.aborted) return; // 새 대화·전환·언마운트로 취소된 요청
        settle({ question, status: 'error', kind: e instanceof AnswerError ? e.kind : 'server' });
      },
    );
  }

  function selectKb(id: number) {
    if (id === selectedId) return;
    cancelPending(true);
    setSelectedId(id);
  }

  /** 목록에서 직접 고름. 서랍이면 닫고 입력창으로 포커스를 옮긴다. */
  function pickKb(id: number) {
    userSelectionsRef.current++;
    selectKb(id);
    if (panel) closePanel(inputRef.current);
  }

  function startNewChat() {
    cancelPending(false);
    flushSync(() => {
      if (selected) {
        const id = String(selected.id);
        setStore((s) => {
          const { [id]: _removed, ...rest } = s.chats;
          return { ...s, chats: rest };
        });
      }
      setPanel(null);
    });
    inputRef.current?.focus();
  }

  function suggest(question: string) {
    if (selected) updateChat(selected.id, (c) => ({ ...c, draft: question }));
    inputRef.current?.focus();
  }

  function openCreate() {
    setCreateError(null);
    setCreateOpen(true);
  }

  function create(e: FormEvent) {
    e.preventDefault();
    if (creatingRef.current) return;
    const valid = validateKnowledgeBaseName(newName);
    if ('error' in valid) {
      setCreateError(CREATE_ERRORS[valid.error]);
      return;
    }
    creatingRef.current = true;
    setCreating(true);
    setCreateError(null);
    const selectionsAtStart = userSelectionsRef.current;
    createKnowledgeBase(valid.name).then(
      (kb) => {
        // 목록은 최신 생성순이므로 새 KB를 맨 앞에 넣는다(다시 조회하지 않음). 그사이 사용자가 직접 고르지 않았을 때만 새 KB를 선택한다.
        setList((l) => (l.status === 'ready' ? { status: 'ready', items: [kb, ...l.items] } : l));
        setNewName('');
        setFilter('');
        const autoSelect = userSelectionsRef.current === selectionsAtStart;
        if (autoSelect) selectKb(kb.id);
        flushSync(() => {
          setCreateOpen(false);
          if (autoSelect) setPanel(null);
        });
        (autoSelect ? inputRef.current : createButtonRef.current)?.focus();
      },
      (err: unknown) => setCreateError(CREATE_ERRORS[err instanceof KnowledgeBaseError ? err.kind : 'server']),
    ).finally(() => {
      creatingRef.current = false;
      setCreating(false);
    });
  }

  return (
    <>
      {/* 서랍·대화상자가 열린 동안 가려진 영역으로 Tab 포커스·클릭이 새지 않게 inert로 막는다. */}
      <div className={`shell${panel ? ` panel-${panel}` : ''}`} inert={createOpen}>
        <nav className="rail" aria-label="빠른 이동" inert={panel !== null}>
          <div className="rail-logo" aria-hidden="true">
            <svg className="icon" viewBox="0 0 24 24"><path d="M5 4h14v14H9l-4 3V4z" /><path d="M9 9h6M9 13h4" /></svg>
          </div>
          <button type="button" className="active" aria-label="대화 보기" title="대화 보기" onClick={() => inputRef.current?.focus()}>
            <svg className="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 5h16v13H9l-5 3V5z" /></svg>
          </button>
          <button
            type="button"
            aria-label="지식 공간 목록"
            title="지식 공간 목록"
            aria-controls="kb-panel"
            aria-expanded={panel === 'left'}
            onClick={(e) => (isDrawer('left') ? openPanel('left', e.currentTarget) : filterRef.current?.focus())}
          >
            <svg className="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M5 4h14v16H5zM8 9h8M8 13h6" /></svg>
          </button>
        </nav>

        <aside className={`left${panel === 'left' ? ' open' : ''}`} id="kb-panel" aria-label="지식 공간" inert={panel === 'right'}>
          <div className="left-top">
            <input
              ref={filterRef}
              className="filter"
              type="search"
              aria-label="지식 공간 검색"
              placeholder="지식 공간 검색"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
            />
            <button type="button" className="drawer-close" aria-label="지식 공간 목록 닫기" onClick={() => closePanel()}>×</button>
          </div>
          <button type="button" className="new-chat" ref={newChatRef} onClick={startNewChat}><span aria-hidden="true">＋ </span>새 대화</button>
          <div className="nav-heading">
            <span>지식 공간</span>
            {list.status === 'ready' && (
              <button type="button" ref={createButtonRef} aria-label="지식 공간 만들기" aria-haspopup="dialog" onClick={openCreate}>+</button>
            )}
          </div>
          {list.status === 'loading' && <p className="kb-state" role="status">지식 공간을 불러오는 중…</p>}
          {list.status === 'error' && (
            <div className="kb-state" role="alert">
              지식 공간 목록을 불러오지 못했습니다.
              <button type="button" className="kb-retry" onClick={loadList}>다시 시도</button>
            </div>
          )}
          {list.status === 'ready' && items.length === 0 && (
            <p className="kb-state">선택할 수 있는 지식 공간이 없습니다. + 버튼으로 새로 만들어 주세요.</p>
          )}
          {list.status === 'ready' && items.length > 0 && (
            <nav className="kb-list" aria-label="지식 공간 선택">
              {visibleItems.map((kb) => (
                <button
                  type="button"
                  key={kb.id}
                  className={`kb${kb.id === selectedId ? ' active' : ''}`}
                  aria-current={kb.id === selectedId ? 'true' : undefined}
                  title={kb.name}
                  onClick={() => pickKb(kb.id)}
                >
                  <span className="kb-name">{kb.name}</span> <small>#{kb.id}</small>
                </button>
              ))}
              {visibleItems.length === 0 && <p className="kb-state">‘{filter.trim()}’와 일치하는 지식 공간이 없습니다.</p>}
            </nav>
          )}
          <div className="left-foot">
            <strong>이 브라우저에 보관</strong>
            대화 기록은 이 브라우저에만 평문으로 저장됩니다(지식 공간별 최근 50개·전체 200개). 서버나 다른 기기에는 저장되지 않으며
            브라우저 데이터를 지우면 사라집니다. 공유 기기에서는 &apos;새 대화&apos;로 현재 지식 공간의 기록을 지우세요.
          </div>
        </aside>

        <main className="chat" inert={panel !== null}>
          <header className="chat-head">
            <div className="chat-title">
              <h1>{selected ? selected.name : '선택된 지식 공간 없음'}</h1>
              {selected && <span className="meta">#{selected.id} · 선택한 지식 공간에서 질문</span>}
            </div>
            <button
              type="button"
              className="open-right"
              aria-label="문서, 출처 및 지식 공간 정보 열기"
              aria-controls="info-panel"
              aria-expanded={panel === 'right'}
              onClick={(e) => openPanel('right', e.currentTarget)}
            >
              문서 · 출처
            </button>
          </header>
          <div className="stream" ref={scrollRef}>
            <ChatView turns={turns} trimmed={chat.trimmed} onSuggest={suggest} />
          </div>
          <Composer
            ref={inputRef}
            value={chat.draft}
            onChange={(draft) => selected && updateChat(selected.id, (c) => ({ ...c, draft }))}
            onSubmit={submit}
            busy={busy}
            notice={storageNotice}
          />
        </main>

        {panel && <div className="overlay" data-testid="overlay" onClick={() => closePanel()} />}

        <aside className={`right${panel === 'right' ? ' open' : ''}`} id="info-panel" aria-label="출처와 지식 공간 정보" inert={panel === 'left'}>
          <div className="right-head">
            <strong>지식 공간 정보</strong>
            <button type="button" className="drawer-close" ref={closeRightRef} aria-label="정보 패널 닫기" onClick={() => closePanel()}>×</button>
          </div>
          <div className="right-tag">현재 선택</div>
          <h2 className="right-kb">{selected ? selected.name : '선택된 지식 공간 없음'}</h2>
          {selected && <p className="right-id">지식 공간 #{selected.id}</p>}
          <p className="right-description">
            질문하면 이 지식 공간에 색인된 문서만 대상으로 답합니다.
          </p>
          <div className="separator" />
          {/* key: KB가 바뀌면 다시 만들어 상태·poll·늦은 응답이 다른 KB에 섞이지 않게 한다. */}
          {selected && <DocumentPanel key={selected.id} kbId={selected.id} />}
          {selected && <div className="separator" />}
          {latestAnswer && latestAnswer.sources.length > 0 ? (
            <SourceList sources={latestAnswer.sources} title="최근 답변의 출처" />
          ) : (
            <h3 className="references-title">최근 답변의 출처</h3>
          )}
          <p className="no-source">
            {!latestAnswer
              ? '이 지식 공간에는 아직 받은 답변이 없습니다. 답변에 출처가 있으면 여기에 표시합니다.'
              : `질문: ${latestAnswer.question}${latestAnswer.sources.length === 0 ? ' — 이 답변에 연결된 출처가 없습니다.' : ''}`}
          </p>
          <p className="disclaimer">출처는 문서 제목·문서 ID·구간 번호만 표시합니다. 원문 보기·다운로드는 지원하지 않습니다. 각 답변의 출처는 대화 본문에도 함께 표시됩니다.</p>
        </aside>
      </div>

      {createOpen && (
        <div className="dialog" onClick={(e) => e.target === e.currentTarget && closeCreate()}>
          <div className="dialog-box" role="dialog" aria-modal="true" aria-labelledby={dialogTitleId}>
            <h2 id={dialogTitleId}>지식 공간 만들기</h2>
            <p>새 공간의 이름을 정합니다(앞뒤 공백 제외 1~{KNOWLEDGE_BASE_NAME_MAX}자). 문서는 만든 뒤 오른쪽 패널에서 올릴 수 있습니다.</p>
            <form onSubmit={create}>
              <label htmlFor="kb-name">새 지식 공간 이름</label>
              <input id="kb-name" autoFocus placeholder="예: 독서 기록" value={newName} onChange={(e) => setNewName(e.target.value)} />
              {createError && <p className="create-error" role="alert">{createError}</p>}
              <div className="dialog-actions">
                <button type="button" onClick={closeCreate}>취소</button>
                <button type="submit" className="primary" disabled={creating}>만들기</button>
              </div>
            </form>
          </div>
        </div>
      )}
    </>
  );
}
