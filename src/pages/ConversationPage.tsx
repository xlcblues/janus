import { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertCircle,
  ChevronLeft,
  Loader2,
  MessageSquare,
  Mic,
  Play,
  Send,
  Settings,
  Sparkles,
  Square,
  StopCircle,
  Volume2,
  Wand2,
} from "lucide-react";
import { api, toUserMessage } from "../lib/api";
import type {
  ConversationMessage,
  ConversationScene,
  ConversationSessionSummary,
  ConversationSettings,
  ConversationStats,
  Correction,
} from "../lib/api";
import { emptyConversationSettings, emptyConversationStats, PREVIEW_MESSAGE } from "../lib/api";
import { isTauriRuntime } from "../lib/desktop";
import { useRecorder } from "../lib/recorder";
import { mergePartialTranscript } from "../lib/asrMerge";
import type { NavId } from "../data/navigation";

interface ConversationPageProps {
  onNavigate: (id: NavId) => void;
  onNotify: (message: string) => void;
}

function formatWhen(secs: number): string {
  const date = new Date(secs * 1000);
  const now = new Date();
  if (date.toDateString() === now.toDateString()) {
    return date.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" });
  }
  return date.toLocaleDateString("zh-CN", { month: "2-digit", day: "2-digit" });
}

/** 从消息里解析已存储的纠错 JSON；"{}" 或无纠错时返回 null。 */
function parseStoredCorrection(message: ConversationMessage): Correction | null {
  if (!message.correction) return null;
  try {
    const parsed = JSON.parse(message.correction) as Correction;
    if (parsed.original || parsed.suggestion || parsed.note) return parsed;
  } catch {
    // 忽略格式异常的本地记录
  }
  return null;
}

/** 从累积的流式文本中切出完整句子（英文句号/问号/感叹号、中文句号/问号/感叹号与换行）。 */
const SENTENCE_BOUNDARY = new Set([".", "!", "?", "。", "！", "？", "\n"]);
function takeSentences(buffer: string): { sentences: string[]; rest: string } {
  const sentences: string[] = [];
  let start = 0;
  for (let i = 0; i < buffer.length; i += 1) {
    if (SENTENCE_BOUNDARY.has(buffer[i])) {
      const end = i + 1;
      const piece = buffer.slice(start, end).trim();
      if (piece) sentences.push(piece);
      start = end;
    }
  }
  const rest = buffer.slice(start);
  // 剩余部分无边界且过长时，在最后一个空格处强制切分，控制首音频延迟
  if (rest.length > 200) {
    const space = rest.lastIndexOf(" ", 200);
    const end = space > 0 ? space : 200;
    const piece = rest.slice(0, end).trim();
    if (piece) sentences.push(piece);
    return { sentences, rest: rest.slice(end) };
  }
  return { sentences, rest };
}

/** 自动停止录音：检测到语音后连续静音达到该时长（毫秒）即自动停止。 */
const AUTO_STOP_SILENCE_MS = 1100;
/** 流式 ASR 实时回显的轮询间隔（毫秒）：每轮把最新整段音频送后端做一次部分转写。 */
const PARTIAL_TRANSCRIBE_POLL_MS = 800;
/** 自动停止检测的轮询间隔（毫秒）。 */
const AUTO_STOP_POLL_MS = 500;
/** 流式 TTS 预取深度：当前片段播放的同时，最多并行合成队列中接下来几个片段（限制并发请求数）。 */
const TTS_PREFETCH_DEPTH = 2;

export function ConversationPage({ onNavigate, onNotify }: ConversationPageProps) {
  const [scenes, setScenes] = useState<ConversationScene[]>([]);
  const [sessions, setSessions] = useState<ConversationSessionSummary[]>([]);
  const [stats, setStats] = useState<ConversationStats>(emptyConversationStats);
  const [settings, setSettings] = useState<ConversationSettings>(emptyConversationSettings);
  const [loading, setLoading] = useState(true);
  const [notice, setNotice] = useState<string | null>(null);

  // 进行中的会话
  const [session, setSession] = useState<ConversationSessionSummary | null>(null);
  const [activeScene, setActiveScene] = useState<ConversationScene | null>(null);
  const [messages, setMessages] = useState<ConversationMessage[]>([]);
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [streamingText, setStreamingText] = useState<string | null>(null);
  const [streamingUserText, setStreamingUserText] = useState<string | null>(null);
  const streamingRef = useRef<string>("");
  const [pendingCorrections, setPendingCorrections] = useState<number[]>([]);
  const chatEndRef = useRef<HTMLDivElement | null>(null);

  // 录音与转写（优先使用设置页选择的麦克风）
  const [micDeviceId, setMicDeviceId] = useState<string>("");
  useEffect(() => {
    if (!isTauriRuntime) return;
    api
      .getMicrophoneSettings()
      .then((settings) => setMicDeviceId(settings.device_id))
      .catch(() => setMicDeviceId(""));
  }, []);
  const recorder = useRecorder(micDeviceId);
  const [transcribing, setTranscribing] = useState(false);
  // 自动停止录音：最新实时 WAV 字节 + 轮询定时器 + 停止中标记
  const latestWavRef = useRef<Uint8Array | null>(null);
  const endpointPollRef = useRef<number | null>(null);
  const stoppingRef = useRef(false);
  // 流式 ASR 实时回显：录音过程中显示“正在识别”的增量文本（最长前缀重叠去重）
  const [liveEcho, setLiveEcho] = useState<string | null>(null);
  const liveEchoRef = useRef<string>("");
  const partialPollRef = useRef<number | null>(null);
  const partialInFlightRef = useRef(false);
  const playbackRef = useRef<HTMLAudioElement | null>(null);
  const [playbackUrl, setPlaybackUrl] = useState<string | null>(null);
  const speechRef = useRef<HTMLAudioElement | null>(null);
  const [speechUrl, setSpeechUrl] = useState<string | null>(null);
  const [speakingId, setSpeakingId] = useState<number | null>(null);
  // AI 回复朗读队列（自动朗读与手动朗读共用）；每个片段带唯一 id，用于并行预合成
  const ttsQueueRef = useRef<{ id: number; text: string; speakId: number }[]>([]);
  const ttsActiveRef = useRef(false);
  const ttsTokenRef = useRef(0);
  const ttsWakeRef = useRef<(() => void) | null>(null);
  const ttsBufferRef = useRef("");
  const ttsSeqRef = useRef(0);
  // 片段合成缓存：id → Promise<结果>；当前片段播放时并行预取后续片段，打断后整体清空
  const ttsFetchRef = useRef(
    new Map<number, Promise<{ ok: true; bytes: number[] } | { ok: false; error: string }>>(),
  );
  const suppressTtsRef = useRef(false);

  // 设置面板
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [draftSettings, setDraftSettings] = useState<ConversationSettings>(emptyConversationSettings);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<string | null>(null);
  const [savingSettings, setSavingSettings] = useState(false);

  const configured = Boolean(
    settings.base_url.trim() && settings.api_key.trim() && settings.model.trim(),
  );

  const refreshData = useCallback(async () => {
    if (!isTauriRuntime) {
      setLoading(false);
      return;
    }
    try {
      const [nextScenes, nextSessions, nextStats, nextSettings] = await Promise.all([
        api.getConversationScenes(),
        api.getConversationSessions(),
        api.getConversationStats(),
        api.getConversationSettings(),
      ]);
      setScenes(nextScenes);
      setSessions(nextSessions);
      setStats(nextStats);
      setSettings(nextSettings);
      setDraftSettings(nextSettings);
      setNotice(null);
    } catch (error) {
      setNotice(toUserMessage(error));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refreshData();
  }, [refreshData]);

  // 新消息到达时自动滚到底部
  useEffect(() => {
    chatEndRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [messages, pendingCorrections]);

  // 录音回放 URL 生命周期
  useEffect(() => {
    return () => {
      if (playbackUrl) URL.revokeObjectURL(playbackUrl);
    };
  }, [playbackUrl]);

  // AI 回复朗读音频 URL 生命周期
  useEffect(() => {
    const url = speechUrl;
    return () => {
      if (url) URL.revokeObjectURL(url);
    };
  }, [speechUrl]);

  // 卸载时停止自动停止轮询并释放麦克风
  useEffect(() => {
    return () => {
      stopEndpointPoll();
      stopPartialPoll();
      recorder.cancel();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleStartScene = async (sceneId: number) => {
    stopTts();
    ttsBufferRef.current = "";
    setSending(true);
    setNotice(null);
    try {
      const result = await api.startConversation(sceneId);
      setSession(result.session);
      setActiveScene(scenes.find((item) => item.id === sceneId) ?? null);
      setMessages([result.greeting]);
      setDraft("");
      if (settings.auto_read) {
        enqueueTts(result.greeting.content, result.greeting.id);
      }
    } catch (error) {
      setNotice(toUserMessage(error));
    } finally {
      setSending(false);
    }
  };

  const handleOpenSession = async (sessionId: number) => {
    stopTts();
    ttsBufferRef.current = "";
    setSending(true);
    setNotice(null);
    try {
      const [history, nextSessions] = await Promise.all([
        api.getConversationHistory(sessionId),
        api.getConversationSessions(),
      ]);
      const target = nextSessions.find((item) => item.id === sessionId) ?? null;
      setSessions(nextSessions);
      setSession(target);
      setActiveScene(target ? scenes.find((item) => item.id === target.scene_id) ?? null : null);
      setMessages(history);
      setDraft("");
    } catch (error) {
      setNotice(toUserMessage(error));
    } finally {
      setSending(false);
    }
  };

  const handleEndSession = async () => {
    if (!session) return;
    stopTts();
    ttsBufferRef.current = "";
    setSending(true);
    try {
      const ended = await api.endConversation(session.id);
      setNotice(`会话已结束：${ended.summary}`);
      setSession(null);
      setActiveScene(null);
      setMessages([]);
      await refreshData();
    } catch (error) {
      setNotice(toUserMessage(error));
    } finally {
      setSending(false);
    }
  };

  const analyzeTurn = useCallback(async (userMessage: ConversationMessage) => {
    if (!session) return;
    setPendingCorrections((prev) => [...prev, userMessage.id]);
    try {
      const correction = await api.analyzeConversationCorrection(session.id, userMessage.id);
      if (correction) {
        setMessages((prev) =>
          prev.map((item) =>
            item.id === userMessage.id
              ? { ...item, correction: JSON.stringify(correction) }
              : item,
          ),
        );
      }
    } catch {
      // 纠错分析是增强功能，失败不影响对话
    } finally {
      setPendingCorrections((prev) => prev.filter((id) => id !== userMessage.id));
    }
  }, [session]);

  const sendTurn = async (raw: string) => {
    const content = raw.trim();
    if (!content || !session || sending) return;
    const autoReadNow = settings.auto_read;
    suppressTtsRef.current = false;
    setSending(true);
    setNotice(null);
    streamingRef.current = "";
    setStreamingText("");
    setStreamingUserText(content);
    try {
      const result = await api.streamConversationMessage(session.id, content, (delta) => {
        streamingRef.current += delta;
        setStreamingText(streamingRef.current);
        if (autoReadNow && !suppressTtsRef.current) {
          ttsBufferRef.current += delta;
          const { sentences, rest } = takeSentences(ttsBufferRef.current);
          ttsBufferRef.current = rest;
          for (const sentence of sentences) {
            enqueueTts(sentence, -1);
          }
        }
      });
      setMessages((prev) => [...prev, result.user_message, result.assistant_message]);
      setDraft("");
      setSession((prev) => (prev ? { ...prev, turn_count: result.turn_count } : prev));
      if (result.interrupted) {
        setNotice("回复生成已中断，已保留已生成的内容。");
      }
      if (autoReadNow) {
        if (suppressTtsRef.current) {
          suppressTtsRef.current = false;
        } else {
          const rest = ttsBufferRef.current.trim();
          if (rest) {
            enqueueTts(rest, -1);
          }
        }
        ttsBufferRef.current = "";
        retagTts(result.assistant_message.id);
      } else {
        ttsBufferRef.current = "";
      }
      void analyzeTurn(result.user_message);
    } catch (error) {
      setNotice(toUserMessage(error));
    } finally {
      setSending(false);
      setStreamingText(null);
      setStreamingUserText(null);
      streamingRef.current = "";
      if (!autoReadNow) {
        ttsBufferRef.current = "";
      }
    }
  };

  const handleCancelReply = () => {
    stopTts();
    ttsBufferRef.current = "";
    void api.cancelConversationStream().catch(() => {
      setNotice("取消失败，请稍后重试。");
    });
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      void sendTurn(draft);
    }
  };

  /** 停止自动停止轮询。 */
  const stopEndpointPoll = () => {
    if (endpointPollRef.current !== null) {
      window.clearInterval(endpointPollRef.current);
      endpointPollRef.current = null;
    }
  };

  /** 轮询一次：用最新实时音频做静音端点检测，连续静音达标则自动停止录音。 */
  const pollEndpoint = async () => {
    if (stoppingRef.current) return;
    const wav = latestWavRef.current;
    if (!wav) return;
    try {
      const report = await api.detectSpeechEndpoint(Array.from(wav));
      if (report.has_speech && report.trailing_silence_ms >= AUTO_STOP_SILENCE_MS) {
        void handleStopRecording();
      }
    } catch {
      // 瞬时失败（如后端繁忙）时忽略，等待下一轮重试
    }
  };

  /** 开启自动停止轮询。 */
  const startEndpointPoll = () => {
    stopEndpointPoll();
    endpointPollRef.current = window.setInterval(() => {
      void pollEndpoint();
    }, AUTO_STOP_POLL_MS);
  };

  /** 停止流式 ASR 实时回显轮询。 */
  const stopPartialPoll = () => {
    if (partialPollRef.current !== null) {
      window.clearInterval(partialPollRef.current);
      partialPollRef.current = null;
    }
  };

  /** 轮询一次：把最新整段音频做一次部分转写，用最长前缀重叠去重后增量回显。 */
  const pollPartial = async () => {
    if (stoppingRef.current || partialInFlightRef.current) return;
    const wav = latestWavRef.current;
    if (!wav) return;
    partialInFlightRef.current = true;
    try {
      const partial = await api.transcribePartial(Array.from(wav));
      const text = partial.text.trim();
      if (text) {
        const merged = mergePartialTranscript(liveEchoRef.current, text);
        if (merged !== liveEchoRef.current) {
          liveEchoRef.current = merged;
          setLiveEcho(merged);
        }
      }
    } catch {
      // 预览模式 / 后端繁忙时静默降级，不打断录音
    } finally {
      partialInFlightRef.current = false;
    }
  };

  /** 开启流式 ASR 实时回显轮询。 */
  const startPartialPoll = () => {
    stopPartialPoll();
    partialPollRef.current = window.setInterval(() => {
      void pollPartial();
    }, PARTIAL_TRANSCRIBE_POLL_MS);
  };

  const handleStartRecording = async () => {
    setNotice(null);
    // 语音打断：开始说话时停止 AI 自动朗读，并抑制本次回复剩余内容的朗读
    suppressTtsRef.current = true;
    stopTts();
    latestWavRef.current = null;
    stoppingRef.current = false;
    liveEchoRef.current = "";
    setLiveEcho(null);
    try {
      await recorder.start((wavBytes) => {
        latestWavRef.current = wavBytes;
      });
      startPartialPoll();
      if (settings.auto_stop) {
        startEndpointPoll();
      }
    } catch (error) {
      setNotice(toUserMessage(error));
    }
  };

  const handleStopRecording = async () => {
    if (stoppingRef.current) return;
    stoppingRef.current = true;
    stopEndpointPoll();
    stopPartialPoll();
    stopTts();
    const result = recorder.stop();
    if (!result) {
      stoppingRef.current = false;
      return;
    }
    liveEchoRef.current = "";
    setLiveEcho(null);
    if (playbackUrl) URL.revokeObjectURL(playbackUrl);
    setPlaybackUrl(URL.createObjectURL(result.wavBlob));
    setTranscribing(true);
    try {
      const transcript = await api.transcribeSpeech(Array.from(result.wavBytes));
      if (transcript.text.trim()) {
        setDraft((prev) => (prev ? `${prev} ${transcript.text}` : transcript.text));
      } else {
        setNotice("未能识别到语音，请靠近麦克风再试一次。");
      }
    } catch (error) {
      setNotice(toUserMessage(error));
    } finally {
      setTranscribing(false);
      stoppingRef.current = false;
    }
  };

  const handlePlayback = () => {
    const audio = playbackRef.current;
    if (!audio || !playbackUrl) return;
    if (!audio.paused) {
      audio.pause();
      return;
    }
    void audio.play();
  };

  /** 等待当前音频播放结束；被 stopTts 打断时立即返回。 */
  const waitForEnded = (audio: HTMLAudioElement, token: number): Promise<void> =>
    new Promise<void>((resolve) => {
      if (token !== ttsTokenRef.current) {
        resolve();
        return;
      }
      const done = () => {
        audio.removeEventListener("ended", onEnded);
        audio.removeEventListener("error", onError);
        if (ttsWakeRef.current === done) ttsWakeRef.current = null;
        resolve();
      };
      const onEnded = () => done();
      const onError = () => done();
      ttsWakeRef.current = done;
      audio.addEventListener("ended", onEnded);
      audio.addEventListener("error", onError);
    });

  /** 停止当前朗读并清空待读队列（语音打断 / 取消生成 / 手动切换共用）。 */
  const stopTts = () => {
    ttsTokenRef.current += 1;
    ttsQueueRef.current = [];
    ttsFetchRef.current = new Map();
    const audio = speechRef.current;
    if (audio) {
      audio.pause();
      audio.currentTime = 0;
    }
    setSpeakingId(null);
    const wake = ttsWakeRef.current;
    if (wake) wake();
  };

  /** 取得片段音频字节：命中预取缓存则复用同一 Promise，避免同一片段重复合成。 */
  const fetchChunkBytes = (
    chunk: { id: number; text: string },
  ): Promise<{ ok: true; bytes: number[] } | { ok: false; error: string }> => {
    const cached = ttsFetchRef.current.get(chunk.id);
    if (cached) return cached;
    const promise = api
      .synthesizeSpeech(chunk.text)
      .then((bytes) =>
        bytes && bytes.length
          ? { ok: true as const, bytes }
          : { ok: false as const, error: "语音朗读暂不可用：AI 语音服务未返回音频数据。" },
      )
      .catch((error) => ({ ok: false as const, error: toUserMessage(error) }));
    ttsFetchRef.current.set(chunk.id, promise);
    return promise;
  };

  /** 预取队列中接下来的片段：当前片段播放的同时并行合成后续片段，降低句间等待。 */
  const prefetchUpcoming = () => {
    const queue = ttsQueueRef.current;
    const depth = Math.min(TTS_PREFETCH_DEPTH, queue.length);
    for (let i = 0; i < depth; i += 1) {
      if (!ttsFetchRef.current.has(queue[i].id)) {
        void fetchChunkBytes(queue[i]);
      }
    }
  };

  /** 等待朗读音频元素挂载：自动朗读可能在会话视图首次渲染完成前入队。 */
  const waitForSpeechAudio = async (token: number): Promise<HTMLAudioElement | null> => {
    const deadline = Date.now() + 2000;
    while (token === ttsTokenRef.current) {
      const audio = speechRef.current;
      if (audio) return audio;
      if (Date.now() >= deadline) return null;
      await new Promise<void>((resolve) => setTimeout(resolve, 16));
    }
    return null;
  };

  const playChunk = async (
    chunk: { id: number; text: string; speakId: number },
    token: number,
  ): Promise<boolean> => {
    if (token !== ttsTokenRef.current) return false;
    const result = await fetchChunkBytes(chunk);
    ttsFetchRef.current.delete(chunk.id);
    if (token !== ttsTokenRef.current) return false;
    if (!result.ok) {
      setNotice(result.error);
      return false;
    }
    const audio = await waitForSpeechAudio(token);
    if (!audio) return false;
    const url = URL.createObjectURL(new Blob([new Uint8Array(result.bytes)], { type: "audio/mpeg" }));
    setSpeechUrl(url);
    setSpeakingId(chunk.speakId);
    audio.src = url;
    void audio.play().catch(() => stopTts());
    prefetchUpcoming();
    await waitForEnded(audio, token);
    return true;
  };

  /** 依次朗读队列中的片段；打断（token 变化）后立即停止。 */
  const flushTts = async () => {
    if (ttsActiveRef.current) return;
    ttsActiveRef.current = true;
    const token = ttsTokenRef.current;
    try {
      while (ttsQueueRef.current.length > 0 && token === ttsTokenRef.current) {
        const chunk = ttsQueueRef.current.shift()!;
        const ok = await playChunk(chunk, token);
        if (!ok) break;
      }
    } finally {
      ttsActiveRef.current = false;
      ttsFetchRef.current = new Map();
      if (token === ttsTokenRef.current) setSpeakingId(null);
    }
  };

  const enqueueTts = (text: string, speakId: number) => {
    const trimmed = text.trim();
    if (!trimmed) return;
    ttsSeqRef.current += 1;
    ttsQueueRef.current.push({ id: ttsSeqRef.current, text: trimmed, speakId });
    prefetchUpcoming();
    void flushTts();
  };

  /** 流式自动朗读结束后，把仍使用临时 id（-1）的片段改绑到真实消息 id。 */
  const retagTts = (speakId: number) => {
    ttsQueueRef.current = ttsQueueRef.current.map((chunk) =>
      chunk.speakId === -1 ? { ...chunk, speakId } : chunk,
    );
    setSpeakingId((prev) => (prev === -1 ? speakId : prev));
  };

  const handleSpeakTurn = (content: string, speakId: number) => {
    if (speakingId === speakId && speechRef.current && !speechRef.current.paused) {
      stopTts();
      return;
    }
    stopTts();
    enqueueTts(content, speakId);
  };

  const handleTestConnection = async () => {
    setTesting(true);
    setTestResult(null);
    try {
      const result = await api.testConversationConnection(draftSettings);
      setTestResult(result.message);
    } catch (error) {
      setTestResult(toUserMessage(error));
    } finally {
      setTesting(false);
    }
  };

  const handleSaveSettings = async () => {
    setSavingSettings(true);
    try {
      await api.saveConversationSettings(draftSettings);
      setSettings(draftSettings);
      setSettingsOpen(false);
      onNotify("AI 对话服务配置已保存。");
    } catch (error) {
      setNotice(toUserMessage(error));
    } finally {
      setSavingSettings(false);
    }
  };

  if (!isTauriRuntime) {
    return (
      <div className="learning-page conversation-page">
        <header className="learning-heading page-heading">
          <div>
            <p className="eyebrow">Janus · M5</p>
            <h1>AI 对话</h1>
            <p>场景化角色扮演，语音输入 + AI 实时回复 + 表达纠错反馈。</p>
          </div>
        </header>
        <div className="listening-empty">
          <Sparkles size={22} />
          <p>{PREVIEW_MESSAGE}</p>
        </div>
      </div>
    );
  }

  if (loading) {
    return (
      <div className="learning-page">
        <header className="learning-heading page-heading">
          <div>
            <p className="eyebrow">Janus · M5</p>
            <h1>AI 对话</h1>
          </div>
        </header>
        <div className="conversation-loading">
          <Loader2 size={18} className="spin" />
          <span>正在加载对话模块…</span>
        </div>
      </div>
    );
  }

  return (
    <div className="learning-page conversation-page">
      <header className="learning-heading page-heading">
        <div>
          <p className="eyebrow">Janus · M5</p>
          <h1>AI 对话</h1>
          <p>场景化角色扮演，语音输入 + AI 实时回复 + 表达纠错反馈。</p>
        </div>
        <div className="learning-heading-actions">
          <button
            type="button"
            className="button-secondary"
            onClick={() => setSettingsOpen((open) => !open)}
          >
            <Settings size={14} /> 对话设置
          </button>
        </div>
      </header>

      {notice ? <div className="notice-bar">{notice}</div> : null}

      {!configured && !notice ? (
        <div className="conversation-setup-hint">
          <AlertCircle size={15} />
          <span>尚未配置 AI 对话服务。请先填写 Base URL、API Key 与模型名称，即可开始实时对话。</span>
          <button type="button" className="button-secondary" onClick={() => setSettingsOpen(true)}>
            前往配置
          </button>
        </div>
      ) : null}

      {settingsOpen ? (
        <section className="conversation-settings panel" aria-label="AI 对话设置">
          <div className="panel-heading">
            <b>对话设置</b>
            <span>仅保存在本地数据库，不会写入前端构建产物</span>
          </div>
          <div className="conversation-settings-body">
            <label className="field">
              <span>Base URL</span>
              <input
                type="text"
                value={draftSettings.base_url}
                onChange={(event) =>
                  setDraftSettings({ ...draftSettings, base_url: event.target.value })
                }
                placeholder="https://api.openai.com/v1"
              />
            </label>
            <label className="field">
              <span>API Key</span>
              <input
                type="password"
                value={draftSettings.api_key}
                onChange={(event) =>
                  setDraftSettings({ ...draftSettings, api_key: event.target.value })
                }
                placeholder="sk-..."
              />
            </label>
            <label className="field">
              <span>模型</span>
              <input
                type="text"
                value={draftSettings.model}
                onChange={(event) =>
                  setDraftSettings({ ...draftSettings, model: event.target.value })
                }
                placeholder="gpt-4o-mini"
              />
            </label>
            <label className="conversation-settings-checkbox">
              <input
                type="checkbox"
                checked={draftSettings.auto_read}
                onChange={(event) =>
                  setDraftSettings({ ...draftSettings, auto_read: event.target.checked })
                }
              />
              <span>自动朗读 AI 回复（说话时可打断）</span>
            </label>
            <label className="conversation-settings-checkbox">
              <input
                type="checkbox"
                checked={draftSettings.auto_stop}
                onChange={(event) =>
                  setDraftSettings({ ...draftSettings, auto_stop: event.target.checked })
                }
              />
              <span>说话停顿后自动停止录音</span>
            </label>
            <div className="conversation-settings-actions">
              <button
                type="button"
                className="button-secondary"
                disabled={testing}
                onClick={() => void handleTestConnection()}
              >
                {testing ? <Loader2 size={14} className="spin" /> : <Wand2 size={14} />} 测试连接
              </button>
              <button
                type="button"
                className="button-primary"
                disabled={savingSettings}
                onClick={() => void handleSaveSettings()}
              >
                {savingSettings ? <Loader2 size={14} className="spin" /> : null} 保存设置
              </button>
            </div>
            {testResult ? <p className="conversation-test-result">{testResult}</p> : null}
          </div>
        </section>
      ) : null}

      {session ? (
        <section className="conversation-chat panel" aria-label="AI 对话练习">
          <div className="conversation-chat-head">
            <button
              type="button"
              className="button-secondary"
              onClick={() => {
                setSession(null);
                setActiveScene(null);
                setMessages([]);
              }}
              disabled={sending}
            >
              <ChevronLeft size={14} /> 返回场景
            </button>
            <div className="conversation-chat-title">
              <h3>{activeScene?.title ?? session.scene_title}</h3>
              <p>{activeScene?.goal}</p>
            </div>
            <button
              type="button"
              className="button-secondary"
              onClick={() => void handleEndSession()}
              disabled={sending}
            >
              <StopCircle size={14} /> 结束会话
            </button>
          </div>

          <div className="conversation-stream">
            {messages.map((message) => {
              const correction = parseStoredCorrection(message);
              const analyzing = pendingCorrections.includes(message.id);
              return (
                <div
                  key={message.id}
                  className={`conversation-bubble ${message.role === "user" ? "user" : "assistant"}`}
                >
                  <div className="conversation-bubble-meta">
                    <span>{message.role === "user" ? "我" : activeScene?.title ?? "AI"}</span>
                    <time>{formatWhen(message.created_at)}</time>
                  </div>
                  <p className="conversation-bubble-text">{message.content}</p>
                  {message.role === "assistant" ? (
                    <button
                      type="button"
                      className="conversation-speak-btn"
                      onClick={() => void handleSpeakTurn(message.content, message.id)}
                      title="朗读 AI 回复"
                    >
                      {speakingId === message.id ? <Square size={12} /> : <Volume2 size={12} />}
                      {speakingId === message.id ? "停止" : "朗读"}
                    </button>
                  ) : null}
                  {message.role === "user" ? (
                    <>
                      {analyzing ? (
                        <div className="conversation-correction pending">
                          <Loader2 size={12} className="spin" /> 正在检查表达…
                        </div>
                      ) : null}
                      {correction ? (
                        <div className="conversation-correction">
                          <b>表达建议</b>
                          {correction.original ? (
                            <p className="conversation-correction-original">
                              原句：{correction.original}
                            </p>
                          ) : null}
                          {correction.suggestion ? (
                            <p className="conversation-correction-suggestion">
                              建议：{correction.suggestion}
                            </p>
                          ) : null}
                          {correction.note ? (
                            <p className="conversation-correction-note">{correction.note}</p>
                          ) : null}
                        </div>
                      ) : null}
                    </>
                  ) : null}
                </div>
              );
            })}
            {sending && streamingUserText !== null ? (
              <>
                <div className="conversation-bubble user">
                  <div className="conversation-bubble-meta">
                    <span>我</span>
                  </div>
                  <p className="conversation-bubble-text">{streamingUserText}</p>
                </div>
                <div className="conversation-bubble assistant">
                  <div className="conversation-bubble-meta">
                    <span>{activeScene?.title ?? "AI"}</span>
                  </div>
                  <p
                    className={
                      streamingText
                        ? "conversation-bubble-text streaming"
                        : "conversation-bubble-text typing"
                    }
                  >
                    {streamingText ? (
                      streamingText
                    ) : (
                      <>
                        <Loader2 size={12} className="spin" /> 正在生成回复…
                      </>
                    )}
                  </p>
                  {streamingText ? (
                    <button
                      type="button"
                      className="conversation-speak-btn"
                      onClick={() => void handleSpeakTurn(streamingText, -1)}
                      title="朗读 AI 回复"
                    >
                      {speakingId === -1 ? <Square size={12} /> : <Volume2 size={12} />}
                      {speakingId === -1 ? "停止" : "朗读"}
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="conversation-streaming-stop"
                    onClick={handleCancelReply}
                  >
                    <Square size={12} /> 停止生成
                  </button>
                </div>
              </>
            ) : null}
            <div ref={chatEndRef} />
          </div>

          {configured ? (
            <>
              {recorder.recording ? (
                <div className="conversation-live-echo" aria-live="polite">
                  <Loader2 size={12} className="spin" />
                  {liveEcho ? (
                    <>
                      <span>正在识别：</span>
                      <b>{liveEcho}</b>
                    </>
                  ) : (
                    <span>正在聆听…</span>
                  )}
                </div>
              ) : null}
              <div className="conversation-composer">
                {recorder.recording ? (
                  <button
                    type="button"
                    className="recorder-button recording"
                    onClick={() => void handleStopRecording()}
                  >
                    <Square size={16} /> 停止录音
                  </button>
                ) : (
                  <button
                    type="button"
                    className="recorder-button"
                    onClick={() => void handleStartRecording()}
                    disabled={transcribing || sending}
                  >
                    {transcribing ? <Loader2 size={16} className="spin" /> : <Mic size={16} />} 语音输入
                  </button>
                )}
                {playbackUrl ? (
                  <button type="button" className="recorder-button replay" onClick={handlePlayback}>
                    <Play size={14} />
                  </button>
                ) : null}
                <textarea
                  className="conversation-input"
                  value={draft}
                  onChange={(event) => setDraft(event.target.value)}
                  onKeyDown={handleKeyDown}
                  placeholder="输入英文，或点击麦克风录音转写…"
                  disabled={sending}
                  rows={2}
                />
                <button
                  type="button"
                  className="button-primary conversation-send"
                  onClick={() => void sendTurn(draft)}
                  disabled={sending || !draft.trim()}
                >
                  {sending ? <Loader2 size={14} className="spin" /> : <Send size={14} />} 发送
                </button>
              </div>
            </>
          ) : (
            <div className="conversation-composer-hint">
              <AlertCircle size={14} />
              <span>完成“对话设置”后即可开始语音 / 文字对话。</span>
              <button type="button" className="button-secondary" onClick={() => setSettingsOpen(true)}>
                <Settings size={14} /> 打开设置
              </button>
            </div>
          )}
          {recorder.error ? <p className="recorder-error">{recorder.error}</p> : null}
          <audio ref={playbackRef} src={playbackUrl ?? undefined} />
          <audio
            ref={speechRef}
            src={speechUrl ?? undefined}
            onEnded={() => setSpeakingId(null)}
            onError={() => {
              setSpeakingId(null);
              setNotice("语音朗读暂不可用。");
            }}
          />
        </section>
      ) : (
        <>
          <section className="listening-stats" aria-label="对话统计">
            <article className="stat-card">
              <MessageSquare size={18} />
              <div>
                <span>累计会话</span>
                <b>{stats.total_sessions}</b>
              </div>
            </article>
            <article className="stat-card">
              <Sparkles size={18} />
              <div>
                <span>累计轮次</span>
                <b>{stats.total_turns}</b>
              </div>
            </article>
            <article className="stat-card">
              <MessageSquare size={18} />
              <div>
                <span>今日会话</span>
                <b>{stats.today_sessions}</b>
              </div>
            </article>
            <article className="stat-card">
              <Sparkles size={18} />
              <div>
                <span>今日轮次</span>
                <b>{stats.today_turns}</b>
              </div>
            </article>
          </section>

          <section className="conversation-scenes" aria-label="对话场景">
            <div className="catalog-head">
              <p className="eyebrow">选择场景开始对话</p>
              <p className="catalog-note">
                与角色进行 3–8 轮真实对话，AI 会给出回复并在后台检查你的表达。
              </p>
            </div>
            {scenes.length > 0 ? (
              <div className="conversation-scene-grid">
                {scenes.map((scene) => (
                  <article key={scene.id} className="conversation-scene-card">
                    <div className="conversation-scene-top">
                      <span className="stage-badge">{scene.level.toUpperCase()}</span>
                      <span className="conversation-scene-lang">
                        {scene.lang === "en" ? "English" : scene.lang}
                      </span>
                    </div>
                    <h3>{scene.title}</h3>
                    <p className="conversation-scene-goal">{scene.goal}</p>
                    <p className="conversation-scene-greeting">开场白：{scene.greeting}</p>
                    <button
                      type="button"
                      className="button-primary"
                      disabled={sending || !configured}
                      onClick={() => void handleStartScene(scene.id)}
                    >
                      {sending ? <Loader2 size={14} className="spin" /> : <Sparkles size={14} />} 开始对话
                    </button>
                  </article>
                ))}
              </div>
            ) : (
              !notice && (
                <div className="learning-empty">
                  <Sparkles size={28} />
                  <h3>暂无可用场景</h3>
                  <p>场景数据仅桌面端可用，请先确认应用已正常运行。</p>
                </div>
              )
            )}
          </section>

          {sessions.length > 0 ? (
            <section className="conversation-history" aria-label="历史会话">
              <div className="catalog-head">
                <p className="eyebrow">历史会话</p>
                <p className="catalog-note">继续之前的对话，或查看已完成的练习记录。</p>
              </div>
              <ul>
                {sessions.map((item) => (
                  <li key={item.id}>
                    <button
                      type="button"
                      onClick={() => void handleOpenSession(item.id)}
                      disabled={sending}
                    >
                      <span className="conversation-history-title">{item.scene_title}</span>
                      <span className="conversation-history-meta">
                        {item.turn_count} 轮 · {item.message_count} 条消息 · {formatWhen(item.started_at)}
                        {item.ended_at ? "" : " · 进行中"}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          ) : null}

          <p className="page-tip conversation-tip">
            提示：语音由本地 Whisper 转写，AI 回复与纠错通过网络请求完成；对话记录保存在本地学习数据。
            <button type="button" onClick={() => onNavigate("analytics")}>查看学习数据</button>
          </p>
        </>
      )}
    </div>
  );
}
