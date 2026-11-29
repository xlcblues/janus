import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ListeningPage } from "./ListeningPage";
import { api } from "../lib/api";
import type { AudioCatalogEntry, DictationStats, ListeningClip, ListeningDetail } from "../lib/api";

vi.mock("../lib/api", () => ({
  PREVIEW_MESSAGE: "当前为浏览器预览模式",
  toUserMessage: (error: unknown) => (error instanceof Error ? error.message : String(error)),
  api: {
    getAudioCatalog: vi.fn(),
    getDictationStats: vi.fn(),
    getListeningDetail: vi.fn(),
    deleteListeningAudio: vi.fn(),
    pickAudioFile: vi.fn(),
    importListeningAudio: vi.fn(),
    recordDictation: vi.fn(),
  },
}));

const stats: DictationStats = {
  total_attempts: 0,
  correct_attempts: 0,
  accuracy_percent: 0,
  today_attempts: 0,
  today_correct: 0,
  weakest_clips: [],
};

const importedEntry: AudioCatalogEntry = {
  id: 21,
  title: "晨间广播",
  text_zh: "",
  source: "import",
  file_name: "import-1.mp3",
  file_path: "C:/cache/import-1.mp3",
  duration_ms: 6100,
  segment_count: 3,
  dictation_attempts: 0,
  dictation_correct: 0,
};

const importedClip: ListeningClip = {
  id: 21,
  title: "晨间广播",
  lang: "en",
  source: "import",
  file_name: "import-1.mp3",
  duration_ms: 6100,
  segment_count: 3,
  created_at: 1,
};

const importedDetail: ListeningDetail = {
  clip: importedClip,
  segments: [
    { id: 1, clip_id: 21, seq: 1, text_en: "Good morning everyone.", text_zh: "", start_ms: 0, end_ms: 1500 },
  ],
};

beforeEach(() => {
  cleanup();
  vi.clearAllMocks();
  localStorage.clear();
  vi.mocked(api.getAudioCatalog).mockResolvedValue([importedEntry]);
  vi.mocked(api.getDictationStats).mockResolvedValue(stats);
  vi.mocked(api.getListeningDetail).mockResolvedValue(importedDetail);
});

describe("ListeningPage", () => {
  it("shows a preview notice instead of fake audio outside the desktop runtime", async () => {
    vi.mocked(api.getAudioCatalog).mockRejectedValue(new Error("当前为浏览器预览模式"));
    render(<ListeningPage onNavigate={vi.fn()} onNotify={vi.fn()} />);
    expect(await screen.findByText(/浏览器预览模式/)).toBeInTheDocument();
    expect(screen.queryByText(/正在读取本地音频库/)).not.toBeInTheDocument();
  });

  it("renders the real-audio import section", async () => {
    render(<ListeningPage onNavigate={vi.fn()} onNotify={vi.fn()} />);
    expect(await screen.findByLabelText("导入真实听力音频")).toBeInTheDocument();
    expect(screen.getByText("导入真实听力")).toBeInTheDocument();
    expect(screen.getByPlaceholderText("片段标题（留空则使用文件名）")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /选择文件并导入/ })).toBeInTheDocument();
  });

  it("does nothing when the file picker is cancelled", async () => {
    vi.mocked(api.pickAudioFile).mockResolvedValue(null);
    render(<ListeningPage onNavigate={vi.fn()} onNotify={vi.fn()} />);
    fireEvent.click(await screen.findByRole("button", { name: /选择文件并导入/ }));
    await waitFor(() => expect(api.pickAudioFile).toHaveBeenCalled());
    expect(api.importListeningAudio).not.toHaveBeenCalled();
  });

  it("imports a real clip with an explicit title and refreshes the catalog", async () => {
    vi.mocked(api.pickAudioFile).mockResolvedValue("D:/audio/晨间广播.mp3");
    vi.mocked(api.importListeningAudio).mockResolvedValue(importedClip);
    const notify = vi.fn();
    render(<ListeningPage onNavigate={vi.fn()} onNotify={notify} />);
    fireEvent.change(await screen.findByPlaceholderText("片段标题（留空则使用文件名）"), {
      target: { value: "晨间广播" },
    });
    fireEvent.click(screen.getByRole("button", { name: /选择文件并导入/ }));

    await waitFor(() => expect(api.importListeningAudio).toHaveBeenCalledWith("D:/audio/晨间广播.mp3", "晨间广播"));
    expect(notify).toHaveBeenCalledWith("已导入「晨间广播」，自动切分为 3 句。");
    expect(api.getAudioCatalog).toHaveBeenCalledTimes(2);
    // A successful import navigates into the player view, so the import form unmounts.
    await waitFor(() =>
      expect(screen.queryByPlaceholderText("片段标题（留空则使用文件名）")).not.toBeInTheDocument(),
    );
  });

  it("falls back to the file name when no title is given", async () => {
    vi.mocked(api.pickAudioFile).mockResolvedValue("C:\\audio\\daily news.mp3");
    vi.mocked(api.importListeningAudio).mockResolvedValue(importedClip);
    render(<ListeningPage onNavigate={vi.fn()} onNotify={vi.fn()} />);
    fireEvent.click(await screen.findByRole("button", { name: /选择文件并导入/ }));
    await waitFor(() =>
      expect(api.importListeningAudio).toHaveBeenCalledWith("C:\\audio\\daily news.mp3", "daily news"),
    );
  });

  it("shows the transcription error and re-enables the button", async () => {
    vi.mocked(api.pickAudioFile).mockResolvedValue("D:/audio/noise.mp3");
    vi.mocked(api.importListeningAudio).mockRejectedValue(new Error("未能从音频中识别出语音"));
    render(<ListeningPage onNavigate={vi.fn()} onNotify={vi.fn()} />);
    fireEvent.click(await screen.findByRole("button", { name: /选择文件并导入/ }));
    expect(await screen.findByText(/未能从音频中识别出语音/)).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /选择文件并导入/ })).not.toBeDisabled(),
    );
  });

  it("shows a decoding state while importing", async () => {
    let release: (clip: ListeningClip) => void = () => {};
    const pending = new Promise<ListeningClip>((resolve) => {
      release = resolve;
    });
    vi.mocked(api.pickAudioFile).mockResolvedValue("D:/audio/pending.mp3");
    vi.mocked(api.importListeningAudio).mockReturnValue(pending);
    render(<ListeningPage onNavigate={vi.fn()} onNotify={vi.fn()} />);
    fireEvent.click(await screen.findByRole("button", { name: /选择文件并导入/ }));

    await waitFor(() => expect(screen.getByText(/正在解码并识别语音…/)).toBeInTheDocument());
    expect(screen.getByRole("button", { name: /正在解码并识别语音…/ })).toBeDisabled();
    release(importedClip);
    await waitFor(() => expect(screen.getByRole("button", { name: /选择文件并导入/ })).toBeInTheDocument());
  });
});
