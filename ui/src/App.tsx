import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { THEMES, type Theme, applyTheme, savedTheme } from './theme';
import {
  AGENT_ID,
  type ChatMessage,
  MODEL_CONTEXT_KEY,
  type Me,
  type ModelOption,
  type Thread,
  clearActiveRun,
  client,
  deleteThread,
  type WorkflowStep,
  describeActivity,
  friendlyError,
  getActiveRun,
  getMe,
  getModels,
  listThreads,
  loadMessages,
  newId,
  observeRun,
  resourceId,
  runsWorkAgents,
  saveActiveRun,
  stopRun,
  workflowSteps,
  saveModel,
  savedModel,
  sendFeedback,
} from './api';

const threadFromPath = () => window.location.pathname.match(/^\/c\/([A-Za-z0-9_-]{1,100})$/)?.[1] ?? null;

export function App() {
  const [me, setMe] = useState<Me | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    getMe()
      .then(user => {
        if (!user) window.location.href = '/factory/login';
        else setMe(user);
      })
      .catch(err => setError(String(err.message ?? err)));
  }, []);

  if (error) return <div className="center">{error}</div>;
  if (!me) return <div className="center muted">Loading…</div>;
  return <Workspace me={me} />;
}

/** Keep in step with the mobile breakpoint in styles.css. */
const MOBILE_QUERY = '(max-width: 760px)';
const SIDEBAR_COLLAPSED_KEY = 'factory.sidebarCollapsed';

/** Browser storage can be unavailable (private windows, blocked site data); the sidebar then just starts shown. */
function readFlag(key: string): boolean {
  try {
    return window.localStorage.getItem(key) === '1';
  } catch {
    return false;
  }
}
function writeFlag(key: string, value: boolean) {
  try {
    if (value) window.localStorage.setItem(key, '1');
    else window.localStorage.removeItem(key);
  } catch {
    // Not remembered; it still works for this visit.
  }
}

function Workspace({ me }: { me: Me }) {
  const [threads, setThreads] = useState<Thread[]>([]);
  const [threadId, setThreadId] = useState<string | null>(threadFromPath());
  // Changes only when the user opens another conversation or starts a new one, so
  // the chat isn't rebuilt when a new conversation gets its ID mid-reply.
  const [chatKey, setChatKey] = useState(() => threadFromPath() ?? 'new');
  // Mobile: the sidebar is a drawer, closed by default. Desktop: it's shown unless collapsed (remembered).
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(() => readFlag(SIDEBAR_COLLAPSED_KEY));
  const toggleSidebar = () => {
    if (window.matchMedia(MOBILE_QUERY).matches) {
      setSidebarOpen(open => !open);
      return;
    }
    setSidebarCollapsed(collapsed => {
      writeFlag(SIDEBAR_COLLAPSED_KEY, !collapsed);
      return !collapsed;
    });
  };
  const [models, setModels] = useState<ModelOption[]>([]);
  const [model, setModel] = useState<string | null>(null);

  useEffect(() => {
    getModels()
      .then(({ models: options, default: fallback }) => {
        setModels(options);
        const saved = savedModel();
        setModel(options.some(option => option.id === saved) ? saved : fallback);
      })
      .catch(() => undefined);
  }, []);

  const refreshThreads = useCallback(() => {
    listThreads(me).then(setThreads).catch(() => undefined);
  }, [me]);

  useEffect(() => {
    refreshThreads();
  }, [refreshThreads]);
  useEffect(() => {
    const onPop = () => {
      setThreadId(threadFromPath());
      setChatKey(threadFromPath() ?? `new-${Date.now()}`);
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  const open = (id: string | null) => {
    window.history.pushState(null, '', id ? `/c/${id}` : '/');
    setThreadId(id);
    setChatKey(id ?? `new-${Date.now()}`);
    setSidebarOpen(false);
  };

  const remove = async (id: string) => {
    if (!window.confirm('Delete this conversation? Sites and merge requests are not affected.')) return;
    await deleteThread(id);
    if (id === threadId) open(null);
    refreshThreads();
  };

  return (
    <div className={`layout ${sidebarCollapsed ? 'sidebar-collapsed' : ''}`}>
      <aside className={`sidebar ${sidebarOpen ? 'open' : ''}`}>
        <button className="new" onClick={() => open(null)}>+ New conversation</button>
        <nav>
          {threads.map(thread => (
            <div key={thread.id} className={`thread ${thread.id === threadId ? 'active' : ''}`}>
              <button className="thread-title" onClick={() => open(thread.id)} title={thread.title}>
                {thread.title || 'New conversation'}
              </button>
              <button className="thread-delete" onClick={() => remove(thread.id)} aria-label="Delete conversation">×</button>
            </div>
          ))}
          {threads.length === 0 && <p className="muted small">No conversations yet.</p>}
        </nav>
      </aside>
      {/* Tapping outside the open sidebar (mobile) closes it. */}
      {sidebarOpen && <button className="sidebar-backdrop" onClick={() => setSidebarOpen(false)} aria-label="Close conversations" tabIndex={-1} />}

      <main>
        <header>
          <button className="menu" onClick={toggleSidebar} aria-label={sidebarCollapsed ? 'Show conversations' : 'Conversations'} title="Show or hide conversations">☰</button>
          <strong>Site Manager</strong>
          <span className="spacer" />
          <ThemeToggle />
          {!me.singleUser && (
            <>
              <span className="muted small">{me.name}</span>
              <a href="/factory/settings">Settings</a>
              <a href="/factory/logout">Sign out</a>
            </>
          )}
        </header>
        {!me.hasAnthropicKey && (
          <div className="notice">
            Add your Anthropic API key in <a href="/factory/settings">Settings</a>, or pick a local model below to chat without one (building and reviews need the key).
          </div>
        )}
        <Chat
          key={chatKey}
          me={me}
          threadId={threadId}
          models={models}
          model={model}
          onModelChange={id => {
            setModel(id);
            saveModel(id);
          }}
          onStarted={id => {
            if (!threadId) window.history.replaceState(null, '', `/c/${id}`);
            setThreadId(id);
          }}
          onFinished={refreshThreads}
        />
      </main>
    </div>
  );
}

type StreamChunk = { type: string; runId?: string; payload?: Record<string, unknown> };

/** Progress of a running workflow: its steps, which have finished and which is running. */
type Progress = {
  steps: WorkflowStep[];
  done: string[];
  running: string | null;
  failed: string | null;
  /** When the running step started (browser clock), for its timer. */
  since: number | null;
  /** What the running step is doing right now, from the factory's progress events. */
  detail: { activity: string; actions?: number } | null;
};

type ChatProps = {
  me: Me;
  threadId: string | null;
  models: ModelOption[];
  model: string | null;
  onModelChange: (id: string) => void;
  onStarted: (id: string) => void;
  onFinished: () => void;
};

function Chat({ me, threadId, models, model, onModelChange, onStarted, onFinished }: ChatProps) {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [activity, setActivity] = useState<string | null>(null);
  const [progress, setProgress] = useState<Progress | null>(null);
  // The model doing the work right now, when it isn't the one picked (e.g. Claude builds while a local model chats).
  const [runsOn, setRunsOn] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  // The running reply's run, for Stop.
  const runRef = useRef<string | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  // Follow new text only while the reader is at the bottom of the conversation.
  const stickToBottom = useRef(true);

  // The message box grows with what's typed (wrapped lines too), up to a cap set in CSS; then it scrolls.
  const fitInput = useCallback(() => {
    const input = inputRef.current;
    if (!input) return;
    input.style.height = 'auto';
    input.style.height = `${input.scrollHeight + input.offsetHeight - input.clientHeight}px`;
  }, []);
  useLayoutEffect(fitInput, [draft, fitInput]);
  useEffect(() => {
    window.addEventListener('resize', fitInput);
    return () => window.removeEventListener('resize', fitInput);
  }, [fitInput]);
  // Keeps the conversation ID stable once the first message creates it.
  const idRef = useRef<string | null>(threadId);

  // Load an existing conversation once, when this chat opens it (not when a new one gets its ID).
  useEffect(() => {
    if (threadId) {
      loadMessages(threadId)
        .then(stored => {
          setMessages(stored);
          void reconnect(threadId, stored);
        })
        .catch(err => {
          if ((err as { status?: number }).status === 404) {
            // Deleted (hidden) or not yours: start a new conversation instead of writing into it.
            idRef.current = null;
            window.history.replaceState(null, '', '/');
            setError("This conversation was deleted or doesn't exist. Your next message starts a new one.");
          } else setError(String(err.message ?? err));
        });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Scroll only the message list (never the page). Braces matter: an effect must not
  // return a value, or React treats it as a cleanup function.
  useEffect(() => {
    const list = listRef.current;
    if (list && stickToBottom.current) list.scrollTop = list.scrollHeight;
  }, [messages, activity, progress, error]);

  type ReplyStream = Awaited<ReturnType<typeof observeRun>>;

  /**
   * Shows a reply as it streams in: its text, the activity label and, for
   * workflows, the step list with live progress. Used both for a new message
   * and for reconnecting to one still running after a refresh (the events
   * replay from the start, so the steps rebuild). Resolves to 'gone' when
   * there was nothing to reconnect to.
   */
  const followReply = async (id: string, start: (signal: AbortSignal) => Promise<ReplyStream>): Promise<'done' | 'gone' | 'stopped'> => {
    setError(null);
    setBusy(true);
    stickToBottom.current = true;
    setActivity(null);
    setProgress(null);
    const replyId = newId();
    setMessages(current => [...current, { id: replyId, role: 'assistant', text: '', ...(model ? { model } : {}) }]);
    const appendReply = (delta: string) =>
      setMessages(current => current.map(message => (message.id === replyId ? { ...message, text: message.text + delta } : message)));

    const abort = new AbortController();
    abortRef.current = abort;
    // This reply's own run, and the tool call the activity panel is showing. Chunks
    // from other runs (an agent working inside a workflow) and other tool calls
    // must not replace the workflow's label and steps.
    let chatRun: string | null = null;
    let shownCall: { id: string; workflow: boolean } | null = null;
    let outcome: 'done' | 'gone' | 'stopped' = 'done';
    try {
      const response = await start(abort.signal);
      await response.processDataStream({
        onChunk: async raw => {
          const chunk = raw as unknown as StreamChunk;
          if (chunk.runId) {
            if (!chatRun) {
              chatRun = chunk.runId;
              runRef.current = chatRun;
              // Remember the run Mastra actually uses, in case it isn't the one we asked for.
              const saved = getActiveRun(id);
              if (saved && saved.runId !== chatRun) saveActiveRun(id, { ...saved, runId: chatRun });
            }
            if (chunk.runId !== chatRun) return;
          }
          if (chunk.type === 'text-delta') {
            setActivity(null);
            appendReply(String(chunk.payload?.text ?? ''));
          } else if (chunk.type === 'tool-call') {
            const toolName = String(chunk.payload?.toolName ?? '');
            const callId = String(chunk.payload?.toolCallId ?? '');
            // A running workflow keeps the panel until its own result arrives.
            if (shownCall?.workflow && shownCall.id !== callId) return;
            const steps = workflowSteps(toolName);
            shownCall = { id: callId, workflow: Boolean(steps) };
            setActivity(describeActivity(toolName));
            const workModel = models.find(option => option.id === model)?.workModelLabel;
            setRunsOn(workModel && runsWorkAgents(toolName) ? workModel : null);
            setProgress(steps ? { steps, done: [], running: null, failed: null, since: null, detail: null } : null);
          } else if (chunk.type === 'tool-output') {
            // A workflow's own events, passed through while it runs.
            if (shownCall && chunk.payload?.toolCallId && chunk.payload.toolCallId !== shownCall.id) return;
            const event = chunk.payload?.output as
              | { type?: string; payload?: { id?: string; status?: string; startedAt?: number; output?: { type?: string; activity?: string; actions?: number } } }
              | undefined;
            // What a step is doing right now (written by the step, see src/mastra/factory/progress.ts).
            const update = event?.type === 'workflow-step-output' ? event.payload?.output : undefined;
            if (update?.type === 'factory-progress' && update.activity) {
              const detail = { activity: update.activity, actions: update.actions };
              setProgress(current => current && { ...current, detail });
              return;
            }
            const stepId = event?.payload?.id;
            if (!stepId) return;
            if (event?.type === 'workflow-step-start') {
              // The server's start time, so the timer stays right when the events are replayed after a refresh.
              const since = typeof event.payload?.startedAt === 'number' ? event.payload.startedAt : Date.now();
              setProgress(current => current && { ...current, running: stepId, since, detail: null });
            } else if (event?.type === 'workflow-step-result') {
              setProgress(current => {
                if (!current) return current;
                const ok = event.payload?.status === 'success';
                return {
                  ...current,
                  running: current.running === stepId ? null : current.running,
                  done: ok && !current.done.includes(stepId) ? [...current.done, stepId] : current.done,
                  failed: ok ? current.failed : stepId,
                };
              });
            }
          } else if (chunk.type === 'tool-result') {
            if (shownCall?.workflow && chunk.payload?.toolCallId !== shownCall.id) return;
            shownCall = null;
            setActivity(null);
            setProgress(null);
            setRunsOn(null);
            // Separate text written before and after a tool call.
            appendReply('\n\n');
          } else if (chunk.type === 'error') {
            setError(friendlyError(chunk.payload?.error ?? 'Something went wrong.'));
          }
        },
      });
      // Finished while this page watched it: nothing left to reconnect to.
      clearActiveRun(id);
    } catch (err) {
      if (abort.signal.aborted) outcome = 'stopped';
      else if ((err as { status?: number }).status === 404) outcome = 'gone';
      else setError(friendlyError(err));
      // Otherwise the run may still be going (a dropped connection): it stays remembered, so opening the
      // conversation again reconnects, or finds it finished.
    } finally {
      setBusy(false);
      setActivity(null);
      setProgress(null);
      setRunsOn(null);
      abortRef.current = null;
      runRef.current = null;
      setMessages(current => current.filter(message => message.id !== replyId || message.text.trim()));
      if (outcome !== 'gone') {
        // Replace the streamed copy with what was stored, so replies carry their real IDs (for feedback).
        loadMessages(id)
          .then(stored => {
            if (stored.length) setMessages(stored);
          })
          .catch(() => undefined);
        onFinished();
      }
    }
    return outcome;
  };

  const send = async () => {
    const text = draft.trim();
    if (!text || busy) return;
    const id = idRef.current ?? newId();
    idRef.current = id;
    onStarted(id);
    setDraft('');
    setMessages(current => [...current, { id: newId(), role: 'user', text }]);
    const runId = newId();
    saveActiveRun(id, { runId, text, startedAt: Date.now() });
    await followReply(
      id,
      signal =>
        client.getAgent(AGENT_ID).stream(text, {
          runId,
          memory: { thread: id, resource: resourceId(me) },
          ...(model ? { requestContext: { [MODEL_CONTEXT_KEY]: model } } : {}),
          abortSignal: signal,
        } as never) as unknown as Promise<ReplyStream>,
    );
  };

  /**
   * After a refresh: if this conversation had a reply running, show the message
   * that started it and reconnect, or say it didn't finish.
   */
  const reconnect = async (id: string, stored: ChatMessage[]) => {
    const saved = getActiveRun(id);
    if (!saved) return;
    // Stored replies only appear once the turn is over: if the message and a reply are there, it finished.
    const lastUser = stored.map(message => message.role).lastIndexOf('user');
    if (lastUser >= 0 && stored[lastUser].text.trim() === saved.text.trim() && lastUser < stored.length - 1) {
      clearActiveRun(id);
      return;
    }
    setMessages(current => [...current, { id: newId(), role: 'user', text: saved.text }]);
    const outcome = await followReply(id, signal => observeRun(saved.runId, signal));
    if (outcome !== 'gone') return;
    clearActiveRun(id);
    const latest = await loadMessages(id).catch(() => stored);
    const last = latest.map(message => message.role).lastIndexOf('user');
    if (last >= 0 && latest[last].text.trim() === saved.text.trim() && last < latest.length - 1) {
      // It finished between loading the conversation and reconnecting.
      setMessages(latest);
      onFinished();
      return;
    }
    setMessages(latest);
    setDraft(current => current || saved.text);
    setError("Your last message didn't get a reply: the factory stopped before it finished (for example, it was restarted). It's back in the message box to send again.");
  };

  const stop = () => {
    abortRef.current?.abort();
    const id = idRef.current;
    if (runRef.current) void stopRun(runRef.current);
    if (id) clearActiveRun(id);
  };

  return (
    <section className="chat">
      <div
        className="messages"
        ref={listRef}
        onScroll={event => {
          const list = event.currentTarget;
          stickToBottom.current = list.scrollHeight - list.scrollTop - list.clientHeight < 80;
        }}
      >
        {messages.length === 0 && !busy && (
          <div className="empty">
            <h1>What would you like to do?</h1>
            <p className="muted">Create a site in a GitLab project, change an existing site, or ask for a site's status.</p>
            <div className="suggestions">
              {['Which sites do we have?', 'Create a new site', "What's the status of my site?"].map(suggestion => (
                <button key={suggestion} onClick={() => setDraft(suggestion)}>{suggestion}</button>
              ))}
            </div>
          </div>
        )}
        {groupTurns(messages).map((turn, index, turns) => (
          <div key={turn.id} className={`message ${turn.role}`}>
            {turn.role === 'assistant' ? (
              <>
                {/* At the top, so it stays put while the reply grows and tools run below it. */}
                <ModelDisclaimer text={models.find(option => option.id === (turn.model ?? (busy && index === turns.length - 1 ? model : undefined)))?.disclaimer} />
                {turn.text.trim() && (
                  <Markdown
                    remarkPlugins={[remarkGfm]}
                    components={{ a: ({ node: _node, ...props }) => <a {...props} target="_blank" rel="noopener noreferrer" /> }}
                  >
                    {turn.text}
                  </Markdown>
                )}
                {/* Waiting for text: before the first word, or after a tool step. */}
                {busy && !activity && index === turns.length - 1 && (!turn.text.trim() || turn.text.endsWith('\n\n')) && <TypingDots />}
                {idRef.current && !(busy && index === turns.length - 1) && <Feedback threadId={idRef.current} messageId={turn.id} />}
              </>
            ) : (
              <p>{turn.text}</p>
            )}
          </div>
        ))}
        {activity && (
          <div className="activity" role="status">
            <div className="activity-label">
              <span className="spinner" /> {activity}…
            </div>
            {runsOn && (
              <div className="runs-on">
                Running on <strong>{runsOn}</strong>, not your local model: local models only run the chat.
              </div>
            )}
            {progress && <StepList progress={progress} />}
          </div>
        )}
        {error && <div className="error"><Markdown remarkPlugins={[remarkGfm]}>{error}</Markdown></div>}
      </div>

      <form
        className="composer"
        onSubmit={event => {
          event.preventDefault();
          void send();
        }}
      >
        <textarea
          ref={inputRef}
          value={draft}
          placeholder="Message the Site Manager"
          rows={1}
          onChange={event => setDraft(event.target.value)}
          onKeyDown={event => {
            if (event.key === 'Enter' && !event.shiftKey) {
              event.preventDefault();
              void send();
            }
          }}
        />
        {busy ? (
          <button type="button" className="stop" onClick={stop}>Stop</button>
        ) : (
          <button type="submit" disabled={!draft.trim()}>Send</button>
        )}
      </form>
      {models.length > 0 && model && (
        <div className="model-picker">
          <label>
            Model{' '}
            <select value={model} onChange={event => onModelChange(event.target.value)} disabled={busy}>
              {models.map(option => (
                <option key={option.id} value={option.id} title={option.description}>
                  {option.label}
                </option>
              ))}
            </select>
          </label>
          <ModelInfo description={models.find(option => option.id === model)?.description} />
        </div>
      )}
    </section>
  );
}

/**
 * One reply can be stored as several assistant messages (text before and after
 * tool calls); show them as one block. Feedback goes on the last one.
 */
function groupTurns(messages: ChatMessage[]): ChatMessage[] {
  const turns: ChatMessage[] = [];
  for (const message of messages) {
    const previous = turns[turns.length - 1];
    if (message.role === 'assistant' && previous?.role === 'assistant') {
      turns[turns.length - 1] = { ...previous, id: message.id, text: `${previous.text.trimEnd()}\n\n${message.text}`, model: message.model ?? previous.model };
    } else {
      turns.push(message);
    }
  }
  return turns;
}

function Feedback({ threadId, messageId }: { threadId: string; messageId: string }) {
  const storageKey = `software-factory:feedback:${messageId}`;
  const [given, setGiven] = useState(() => window.localStorage.getItem(storageKey));
  const [rating, setRating] = useState<1 | -1 | null>(null);
  const [comment, setComment] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (given) return <div className="feedback muted small">Thanks for the feedback.</div>;

  const submit = async () => {
    if (!rating) return;
    setSending(true);
    setError(null);
    try {
      await sendFeedback({ threadId, messageId, rating, comment: comment.trim() || undefined });
      window.localStorage.setItem(storageKey, String(rating));
      setGiven(String(rating));
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSending(false);
    }
  };

  return (
    <div className="feedback">
      <button className={rating === 1 ? 'selected' : ''} onClick={() => setRating(1)} title="Helpful" aria-label="Helpful" aria-pressed={rating === 1}><ThumbIcon /></button>
      <button className={rating === -1 ? 'selected' : ''} onClick={() => setRating(-1)} title="Not helpful" aria-label="Not helpful" aria-pressed={rating === -1}><ThumbIcon down /></button>
      {rating && (
        <form
          className="feedback-form"
          onSubmit={event => {
            event.preventDefault();
            void submit();
          }}
        >
          <textarea
            value={comment}
            maxLength={2000}
            rows={2}
            placeholder={rating === -1 ? 'What went wrong or could be better? (optional)' : 'What was helpful? (optional)'}
            onChange={event => setComment(event.target.value)}
          />
          <div className="feedback-actions">
            <button type="submit" disabled={sending}>{sending ? 'Sending…' : 'Send feedback'}</button>
            <button type="button" className="link" onClick={() => setRating(null)}>Cancel</button>
            {error && <span className="error-text">{error}</span>}
          </div>
        </form>
      )}
    </div>
  );
}

/** A small outline thumb in the text colour (quieter than an emoji). */
function ThumbIcon({ down = false }: { down?: boolean }) {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={down ? { transform: 'rotate(180deg)' } : undefined}>
      <path d="M7 10v11H4a1 1 0 0 1-1-1v-9a1 1 0 0 1 1-1h3Z" />
      <path d="M7 10l4-8a3 3 0 0 1 3 3v4h5.5a2 2 0 0 1 2 2.3l-1.4 8A2 2 0 0 1 18.1 21H7" />
    </svg>
  );
}

function StepList({ progress }: { progress: Progress }) {
  return (
    <ol className="steps">
      {progress.steps.map(step => {
        const state =
          step.id === progress.failed ? 'failed' : progress.done.includes(step.id) ? 'done' : step.id === progress.running ? 'running' : 'pending';
        return (
          <li key={step.id} className={`step ${state}`}>
            <span className="step-icon" aria-hidden="true">
              {state === 'done' ? '✓' : state === 'failed' ? '✕' : state === 'running' ? <span className="spinner" /> : '○'}
            </span>
            <span className="step-text">
              <span>{step.label}</span>
              {state === 'running' && <StepDetail progress={progress} />}
            </span>
            <span className="visually-hidden">{state === 'done' ? ' (done)' : state === 'running' ? ' (running)' : state === 'failed' ? ' (failed)' : ''}</span>
          </li>
        );
      })}
    </ol>
  );
}

/** Under the running step: what it's doing now, how many actions the builder took, and how long the step has run. */
function StepDetail({ progress }: { progress: Progress }) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  const parts: string[] = [];
  if (progress.detail) parts.push(progress.detail.activity);
  if (progress.detail?.actions) parts.push(`${progress.detail.actions} ${progress.detail.actions === 1 ? 'action' : 'actions'}`);
  if (progress.since) parts.push(formatElapsed(now - progress.since));
  if (!parts.length) return null;
  return (
    <span className="step-detail" aria-live="off">
      {parts.join(' · ')}
    </span>
  );
}

function formatElapsed(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(seconds / 60);
  return minutes ? `${minutes}m ${String(seconds % 60).padStart(2, '0')}s` : `${seconds}s`;
}

/** The warning a model's replies carry (small local models), shown while the reply is written and after. */
function ModelDisclaimer({ text }: { text?: string }) {
  if (!text) return null;
  return (
    <p className="model-disclaimer">
      <span aria-hidden="true">⚠️</span> {text}
    </p>
  );
}

/** An info icon that shows the chosen model's description on hover, focus or tap. */
function ModelInfo({ description }: { description?: string }) {
  if (!description) return null;
  return (
    <span className="info">
      <button type="button" className="info-icon" aria-label="About this model" aria-describedby="model-description">
        i
      </button>
      <span role="tooltip" id="model-description" className="info-tooltip">
        {description}
      </span>
    </span>
  );
}

const THEME_LABELS: Record<Theme, { icon: string; label: string }> = {
  system: { icon: '◐', label: 'System' },
  light: { icon: '☀', label: 'Light' },
  dark: { icon: '☾', label: 'Dark' },
};

/** Cycles System → Light → Dark. System follows the computer's appearance setting. */
function ThemeToggle() {
  const [theme, setTheme] = useState<Theme>(savedTheme);
  const next = THEMES[(THEMES.indexOf(theme) + 1) % THEMES.length]!;
  return (
    <button
      type="button"
      className="theme-toggle"
      title={`Theme: ${THEME_LABELS[theme].label}. Click for ${THEME_LABELS[next].label}.`}
      aria-label={`Theme: ${THEME_LABELS[theme].label}. Switch to ${THEME_LABELS[next].label}`}
      onClick={() => {
        applyTheme(next);
        setTheme(next);
      }}
    >
      <span aria-hidden="true">{THEME_LABELS[theme].icon}</span>
      {THEME_LABELS[theme].label}
    </button>
  );
}

function TypingDots() {
  return (
    <span className="typing" role="status" aria-label="The Site Manager is responding">
      <span />
      <span />
      <span />
    </span>
  );
}
