import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ConversationPage } from "./ConversationPage";
import { api } from "../lib/api";
import type {
  ConversationMessage,
  ConversationScene,
  ConversationSessionSummary,
  ConversationSettings,
  ConversationStats,
  StreamedTurnResult,
} from "../lib/api";

vi.mock("../lib/desktop", () => ({
  isTauriRuntime: true,
}));

const mockRecorderStart = vi.fn().mockResolvedValue(undefined);
const mockRecorderStop = vi.fn().mockReturnValue(null);
// 录音状态随 start/stop 变化，便于测试“正在识别”实时回显 UI。
let mockRecordingState = false;
vi.mock("../lib/recorder", () => ({
  useRecorder: () => ({
    recording: mockRecordingState,
    result: null,
    error: null,
    start: mockRecorderStart,
    stop: mockRecorderStop,
    cancel: vi.fn(),
    clearError: vi.fn(),
  }),
}));

vi.mock("../lib/api", () => ({
  PREVIEW_MESSAGE: "当前为浏览器预览模式",
  emptyConversationSettings: { base_url: "", api_key: "", model: "", auto_read: true, auto_stop: true },
  emptyConversationStats: {
    total_sessions: 0,
    total_turns: 0,
    today_sessions: 0,
    today_turns: 0,
    recent_scenes: [],
  },
  toUserMessage: (error: unknown) => (error instanceof Error ? error.message : String(error)),
  api: {
    getConversationScenes: vi.fn(),
    getConversationSessions: vi.fn(),
    getConversationStats: vi.fn(),
    getConversationSettings: vi.fn(),
    getMicrophoneSettings: vi.fn(),
    startConversation: vi.fn(),
    getConversationHistory: vi.fn(),
    endConversation: vi.fn(),
    streamConversationMessage: vi.fn(),
    cancelConversationStream: vi.fn().mockResolvedValue(undefined),
    synthesizeSpeech: vi.fn(),
    analyzeConversationCorrection: vi.fn(),
    transcribeSpeech: vi.fn(),
    transcribePartial: vi.fn(),
    detectSpeechEndpoint: vi.fn(),
    testConversationConnection: vi.fn(),
    saveConversationSettings: vi.fn(),
  },
}));

const settings: ConversationSettings = {
  base_url: "https://api.example.com/v1",
  api_key: "sk-test",
  model: "gpt-test",
  auto_read: false,
  auto_stop: true,
};

const stats: ConversationStats = {
  total_sessions: 1,
  total_turns: 2,
  today_sessions: 1,
  today_turns: 2,
  recent_scenes: [],
};

const scene: ConversationScene = {
  id: 1,
  title: "机场问路",
  goal: "练习问路与指路表达",
  role: "机场工作人员",
  user_goal: "问清到达登机口的路线",
  target_words: "gate, terminal",
  level: "A2",
  greeting: "Hello! How can I help you today?",
  lang: "en",
};

const session: ConversationSessionSummary = {
  id: 7,
  scene_id: 1,
  scene_title: "机场问路",
  started_at: 1700000000,
  ended_at: null,
  turn_count: 0,
  summary: "",
  message_count: 1,
};

const greeting: ConversationMessage = {
  id: 1,
  session_id: 7,
  role: "assistant",
  content: "Hello! How can I help you today?",
  correction: null,
  latency_ms: 0,
  created_at: 1700000000,
};

beforeEach(() => {
  cleanup();
  Element.prototype.scrollIntoView = vi.fn();
  mockRecordingState = false;
  vi.clearAllMocks();
  localStorage.clear();
  vi.mocked(api.getConversationScenes).mockResolvedValue([scene]);
  vi.mocked(api.getConversationSessions).mockResolvedValue([session]);
  vi.mocked(api.getConversationStats).mockResolvedValue(stats);
  vi.mocked(api.getConversationSettings).mockResolvedValue(settings);
  vi.mocked(api.getMicrophoneSettings).mockResolvedValue({ device_id: "", device_label: "" });
  vi.mocked(api.startConversation).mockResolvedValue({ session, greeting });
  vi.mocked(api.getConversationHistory).mockResolvedValue([greeting]);
  vi.mocked(api.analyzeConversationCorrection).mockResolvedValue(null);
});

describe("ConversationPage streaming", () => {
  it("streams assistant reply deltas, supports cancellation, and keeps partial content", async () => {
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
    let onDelta: ((delta: string) => void) | undefined;
    let resolveStream: ((result: StreamedTurnResult) => void) | undefined;
    vi.mocked(api.streamConversationMessage).mockImplementation(
      (_sessionId: number, _content: string, callback: (delta: string) => void) => {
        onDelta = callback;
        return new Promise((resolve) => {
          resolveStream = resolve;
        });
      },
    );

    render(<ConversationPage onNavigate={vi.fn()} onNotify={vi.fn()} />);

    // 选择场景并开始对话
    fireEvent.click(await screen.findByRole("button", { name: /开始对话/ }));

    // 输入消息并发送
    const input = await screen.findByPlaceholderText(/输入英文/);
    fireEvent.change(input, { target: { value: "Excuse me, where is gate 12?" } });
    fireEvent.click(screen.getByRole("button", { name: /发送/ }));

    // 流式进行中：用户气泡 + 生成中提示 + 停止按钮
    expect(await screen.findByText(/正在生成回复/)).toBeInTheDocument();
    expect(screen.getAllByText("Excuse me, where is gate 12?").length).toBeGreaterThan(0);
    const stopButton = screen.getByRole("button", { name: /停止生成/ });
    expect(stopButton).toBeInTheDocument();

    // 逐段推送增量文本
    act(() => {
      onDelta!("Hi there");
      onDelta!("! Gate 12 is this");
      onDelta!(" way.");
    });
    expect(await screen.findByText(/Hi there! Gate 12 is this way/)).toBeInTheDocument();

    // 点击停止 → 通知后端取消
    fireEvent.click(stopButton);
    expect(api.cancelConversationStream).toHaveBeenCalledTimes(1);

    // 后端返回中断结果，已生成内容应保留在消息流中
    const userMessage: ConversationMessage = {
      id: 2,
      session_id: 7,
      role: "user",
      content: "Excuse me, where is gate 12?",
      correction: null,
      latency_ms: 0,
      created_at: 1700000001,
    };
    const assistantMessage: ConversationMessage = {
      id: 3,
      session_id: 7,
      role: "assistant",
      content: "Hi there! Gate 12 is this way.",
      correction: null,
      latency_ms: 0,
      created_at: 1700000001,
    };
    act(() => {
      resolveStream!({
        user_message: userMessage,
        assistant_message: assistantMessage,
        turn_count: 1,
        interrupted: true,
      });
    });

    expect(await screen.findByText(/回复生成已中断/)).toBeInTheDocument();
    expect(screen.getAllByText("Hi there! Gate 12 is this way.").length).toBeGreaterThan(0);
    expect(screen.queryByRole("button", { name: /停止生成/ })).not.toBeInTheDocument();
    expect(screen.queryByText(/正在生成回复/)).not.toBeInTheDocument();
  });

  it("reads assistant replies aloud via TTS and stops on repeat click", async () => {
    vi.mocked(api.synthesizeSpeech).mockResolvedValue([0x49, 0x44, 0x33, 0x03]);
    const createObjectURL = vi.fn(() => "blob:mock-tts");
    const revokeObjectURL = vi.fn();
    vi.stubGlobal("URL", { createObjectURL, revokeObjectURL });
    let playing = false;
    const playSpy = vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(() => {
      playing = true;
      return Promise.resolve();
    });
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {
      playing = false;
    });
    Object.defineProperty(HTMLMediaElement.prototype, "paused", {
      configurable: true,
      get: () => !playing,
    });

    render(<ConversationPage onNavigate={vi.fn()} onNotify={vi.fn()} />);
    fireEvent.click(await screen.findByRole("button", { name: /开始对话/ }));

    // 会话开始的问候语是 AI 消息，应出现“朗读”按钮
    const speakButton = await screen.findByRole("button", { name: /朗读/ });
    fireEvent.click(speakButton);

    expect(api.synthesizeSpeech).toHaveBeenCalledTimes(1);
    expect(api.synthesizeSpeech).toHaveBeenCalledWith("Hello! How can I help you today?");
    await waitFor(() => expect(playSpy).toHaveBeenCalledTimes(1));

    // 再次点击同一消息 → 停止播放并切换为“朗读”
    const stopButton = screen.getByRole("button", { name: /停止/ });
    fireEvent.click(stopButton);
    expect(screen.queryByRole("button", { name: /停止/ })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /朗读/ })).toBeInTheDocument();
  });
  it("auto-reads AI replies in sentence chunks when enabled", async () => {
    vi.mocked(api.getConversationSettings).mockResolvedValue({ ...settings, auto_read: true });
    vi.mocked(api.synthesizeSpeech).mockResolvedValue([0x49, 0x44, 0x33, 0x03]);
    vi.stubGlobal("URL", {
      createObjectURL: vi.fn(() => "blob:mock-tts"),
      revokeObjectURL: vi.fn(),
    });
    let playing = false;
    const playSpy = vi
      .spyOn(HTMLMediaElement.prototype, "play")
      .mockImplementation(function (this: HTMLMediaElement) {
        playing = true;
        setTimeout(() => {
          playing = false;
          this.dispatchEvent(new Event("ended"));
        }, 10);
        return Promise.resolve();
      });
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {
      playing = false;
    });
    Object.defineProperty(HTMLMediaElement.prototype, "paused", {
      configurable: true,
      get: () => !playing,
    });

    let onDelta: ((delta: string) => void) | undefined;
    let resolveStream: ((result: StreamedTurnResult) => void) | undefined;
    vi.mocked(api.streamConversationMessage).mockImplementation(
      (_sessionId: number, _content: string, callback: (delta: string) => void) => {
        onDelta = callback;
        return new Promise((resolve) => {
          resolveStream = resolve;
        });
      },
    );

    render(<ConversationPage onNavigate={vi.fn()} onNotify={vi.fn()} />);
    fireEvent.click(await screen.findByRole("button", { name: /开始对话/ }));

    // greeting is read aloud automatically
    await waitFor(() =>
      expect(api.synthesizeSpeech).toHaveBeenCalledWith("Hello! How can I help you today?"),
    );

    // streamed reply is read in complete-sentence chunks
    const input = await screen.findByPlaceholderText(/输入英文/);
    fireEvent.change(input, { target: { value: "Excuse me, where is gate 12?" } });
    fireEvent.click(screen.getByRole("button", { name: /发送/ }));

    act(() => {
      onDelta!("Hello there! ");
      onDelta!("Gate 12 is this way.");
    });
    await waitFor(() => expect(api.synthesizeSpeech).toHaveBeenCalledWith("Hello there!"));
    await waitFor(() =>
      expect(api.synthesizeSpeech).toHaveBeenCalledWith("Gate 12 is this way."),
    );
    await waitFor(() => expect(playSpy).toHaveBeenCalled());

    const userMessage: ConversationMessage = {
      id: 2,
      session_id: 7,
      role: "user",
      content: "Excuse me, where is gate 12?",
      correction: null,
      latency_ms: 0,
      created_at: 1700000001,
    };
    const assistantMessage: ConversationMessage = {
      id: 3,
      session_id: 7,
      role: "assistant",
      content: "Hello there! Gate 12 is this way.",
      correction: null,
      latency_ms: 0,
      created_at: 1700000001,
    };
    act(() => {
      resolveStream!({
        user_message: userMessage,
        assistant_message: assistantMessage,
        turn_count: 1,
        interrupted: false,
      });
    });

    await waitFor(() => {
      expect(screen.getAllByText("Hello there! Gate 12 is this way.").length).toBeGreaterThan(0);
    });
    expect(api.synthesizeSpeech).toHaveBeenCalledTimes(3);
  });

  it("prefetches the next sentence's audio while the current one is playing (M25)", async () => {
    vi.mocked(api.getConversationSettings).mockResolvedValue({ ...settings, auto_read: true });
    const events: string[] = [];
    vi.mocked(api.synthesizeSpeech).mockImplementation(async (text: string) => {
      events.push(`synth:${text}`);
      return [0x49, 0x44, 0x33, 0x03];
    });
    vi.stubGlobal("URL", {
      createObjectURL: vi.fn(() => "blob:mock-tts"),
      revokeObjectURL: vi.fn(),
    });
    // 手动控制每段播放的结束时机，确保“第二句合成发生在第一句播放期间”可被确定性断言
    const releases: Array<() => void> = [];
    let playing = false;
    vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(function (this: HTMLMediaElement) {
      playing = true;
      events.push("play");
      releases.push(() => {
        playing = false;
        events.push("ended");
        this.dispatchEvent(new Event("ended"));
      });
      return Promise.resolve();
    });
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {
      playing = false;
    });
    Object.defineProperty(HTMLMediaElement.prototype, "paused", {
      configurable: true,
      get: () => !playing,
    });
    const playCount = () => events.filter((event) => event === "play").length;
    const endedCount = () => events.filter((event) => event === "ended").length;

    let onDelta: ((delta: string) => void) | undefined;
    let resolveStream: ((result: StreamedTurnResult) => void) | undefined;
    vi.mocked(api.streamConversationMessage).mockImplementation(
      (_sessionId: number, _content: string, callback: (delta: string) => void) => {
        onDelta = callback;
        return new Promise((resolve) => {
          resolveStream = resolve;
        });
      },
    );

    render(<ConversationPage onNavigate={vi.fn()} onNotify={vi.fn()} />);
    fireEvent.click(await screen.findByRole("button", { name: /开始对话/ }));

    // 问候语自动朗读：等待其合成并开始播放（play #1）
    await waitFor(() => expect(events).toContain("synth:Hello! How can I help you today?"));
    await waitFor(() => expect(playCount()).toBe(1));

    const input = await screen.findByPlaceholderText(/输入英文/);
    fireEvent.change(input, { target: { value: "Excuse me, where is gate 12?" } });
    fireEvent.click(screen.getByRole("button", { name: /发送/ }));

    // 第一句流式到达并入队；结束问候语后第一句立即开始播放（play #2）
    act(() => {
      onDelta!("Hello there! ");
    });
    await waitFor(() => expect(events).toContain("synth:Hello there!"));
    releases[0]();
    await waitFor(() => expect(playCount()).toBe(2));
    expect(endedCount()).toBe(1);

    // 第一句仍在播放时第二句到达：应立即并行合成（预取），而不是等第一句播完再合成
    act(() => {
      onDelta!("Gate 12 is this way.");
    });
    await waitFor(() => expect(events).toContain("synth:Gate 12 is this way."));
    expect(playCount()).toBe(2);
    expect(endedCount()).toBe(1);

    // 释放第一句 → 第二句立刻播放（无需再等待合成）；再释放第二句 → 全部播完
    releases[1]();
    await waitFor(() => expect(playCount()).toBe(3));
    expect(endedCount()).toBe(2);
    releases[2]();
    await waitFor(() => expect(endedCount()).toBe(3));
    expect(api.synthesizeSpeech).toHaveBeenCalledTimes(3);

    const userMessage: ConversationMessage = {
      id: 2,
      session_id: 7,
      role: "user",
      content: "Excuse me, where is gate 12?",
      correction: null,
      latency_ms: 0,
      created_at: 1700000001,
    };
    const assistantMessage: ConversationMessage = {
      id: 3,
      session_id: 7,
      role: "assistant",
      content: "Hello there! Gate 12 is this way.",
      correction: null,
      latency_ms: 0,
      created_at: 1700000001,
    };
    act(() => {
      resolveStream!({
        user_message: userMessage,
        assistant_message: assistantMessage,
        turn_count: 1,
        interrupted: false,
      });
    });
    await waitFor(() => {
      expect(screen.getAllByText("Hello there! Gate 12 is this way.").length).toBeGreaterThan(0);
    });
  });

  it("auto-stops voice input after a trailing silence when enabled", async () => {
    vi.mocked(api.getConversationSettings).mockResolvedValue({ ...settings, auto_stop: true });
    vi.mocked(api.transcribeSpeech).mockResolvedValue({
      text: "hello there",
      confidence: 0.9,
      low_confidence: false,
    });
    // 录音开始后，持续把最新实时 WAV 交给页面缓存
    mockRecorderStart.mockImplementation(
      (onSamples?: (wavBytes: Uint8Array, _durationMs: number) => void) => {
        if (onSamples) {
          onSamples(new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x00]), 100);
        }
        return Promise.resolve();
      },
    );
    mockRecorderStop.mockReturnValue({
      wavBytes: new Uint8Array([0x52, 0x49, 0x46, 0x46]),
      wavBlob: new Blob(),
      durationMs: 200,
      sampleCount: 4,
    });
    vi.stubGlobal("URL", {
      createObjectURL: vi.fn(() => "blob:mock-record"),
      revokeObjectURL: vi.fn(),
    });

    render(<ConversationPage onNavigate={vi.fn()} onNotify={vi.fn()} />);
    // 录音控件只在会话开始后出现
    fireEvent.click(await screen.findByRole("button", { name: /开始对话/ }));
    fireEvent.click(await screen.findByRole("button", { name: /语音输入/ }));
    expect(mockRecorderStart).toHaveBeenCalledTimes(1);

    // 端点检测回报：有语音 + 静音已超过 1.1s 阈值 → 应自动停止录音并转写
    vi.mocked(api.detectSpeechEndpoint).mockResolvedValue({
      has_speech: true,
      trailing_silence_ms: 1300,
    });

    await waitFor(() => expect(mockRecorderStop).toHaveBeenCalled(), { timeout: 2500 });
    await waitFor(() => expect(api.transcribeSpeech).toHaveBeenCalled());
    const input = screen.getByPlaceholderText(/输入英文/) as HTMLInputElement;
    await waitFor(() => expect(input.value).toContain("hello there"));
  });

  it("streams live ASR echo during recording and replaces it with the final transcript on stop", async () => {
    vi.mocked(api.getConversationSettings).mockResolvedValue({ ...settings, auto_stop: true });
    // 录音期间先回报“无语音”，避免过早自动停止；回显确认后再回报静音达标
    vi.mocked(api.detectSpeechEndpoint).mockResolvedValue({
      has_speech: false,
      trailing_silence_ms: 0,
    });
    // 部分转写按轮返回累计文本：hello → hello there（第二轮只新增 there）
    const partialTexts = ["hello", "hello there"];
    let partialCalls = 0;
    vi.mocked(api.transcribePartial).mockImplementation(() => {
      const text = partialTexts[Math.min(partialCalls, partialTexts.length - 1)];
      partialCalls += 1;
      return Promise.resolve({ text, confidence: 0.9, low_confidence: false });
    });
    mockRecorderStart.mockImplementation(
      (onSamples?: (wavBytes: Uint8Array, _durationMs: number) => void) => {
        if (onSamples) {
          onSamples(new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x00]), 100);
        }
        return Promise.resolve();
      },
    );
    mockRecorderStop.mockImplementation(() => {
      mockRecordingState = false;
      return {
        wavBytes: new Uint8Array([0x52, 0x49, 0x46, 0x46]),
        wavBlob: new Blob(),
        durationMs: 200,
        sampleCount: 4,
      };
    });
    vi.mocked(api.transcribeSpeech).mockResolvedValue({
      text: "hello there",
      confidence: 0.9,
      low_confidence: false,
    });
    vi.stubGlobal("URL", {
      createObjectURL: vi.fn(() => "blob:mock-record"),
      revokeObjectURL: vi.fn(),
    });

    render(<ConversationPage onNavigate={vi.fn()} onNotify={vi.fn()} />);
    fireEvent.click(await screen.findByRole("button", { name: /开始对话/ }));
    fireEvent.click(await screen.findByRole("button", { name: /语音输入/ }));
    expect(mockRecorderStart).toHaveBeenCalledTimes(1);
    mockRecordingState = true;

    // 第一轮部分转写（约 800ms 后）→ 输入框上方出现“正在识别：hello”
    expect(await screen.findByText("正在识别：", undefined, { timeout: 3000 })).toBeInTheDocument();
    expect(screen.getByText("hello")).toBeInTheDocument();

    // 第二轮 → 增量合并为 “hello there”，回显不重复 “hello”
    expect(await screen.findByText("hello there", undefined, { timeout: 3000 })).toBeInTheDocument();
    expect(screen.queryByText("hello")).not.toBeInTheDocument();
    expect(screen.queryByText("hello hello")).not.toBeInTheDocument();

    // 端点检测回报静音达标 → 自动停止 → 最终全量转写进入输入框，回显消失
    vi.mocked(api.detectSpeechEndpoint).mockResolvedValue({
      has_speech: true,
      trailing_silence_ms: 1300,
    });
    await waitFor(() => expect(mockRecorderStop).toHaveBeenCalled(), { timeout: 2500 });
    await waitFor(() => expect(api.transcribeSpeech).toHaveBeenCalled());
    const input = screen.getByPlaceholderText(/输入英文/) as HTMLInputElement;
    await waitFor(() => expect(input.value).toContain("hello there"));
    expect(screen.queryByText("正在识别：")).not.toBeInTheDocument();
  });

});
