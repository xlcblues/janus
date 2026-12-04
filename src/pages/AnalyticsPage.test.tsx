import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AnalyticsPage } from "./AnalyticsPage";
import { api } from "../lib/api";
import type { ClearResult, DailyStat, MasteryProgress, MistakeBook, StudyStats } from "../lib/api";

const emptyStats: StudyStats = {
  total_reviews: 0,
  correct_reviews: 0,
  accuracy_percent: 0,
  total_duration_min: 0,
  today_reviews: 0,
  today_duration_min: 0,
  due_words: 0,
  mastered_words: 0,
  vocabulary_count: 0,
};

const emptyMastery: MasteryProgress = {
  word_stages: [],
  sentence_statuses: [],
  learned_words: 0,
  mastered_words: 0,
  vocabulary_count: 0,
  mastery_percent: 0,
};

const emptyMistake: MistakeBook = {
  weak_dictation: [],
  weak_speaking: [],
  conversation_corrections: [],
  low_score_words: [],
};

vi.mock("../lib/api", () => ({
  PREVIEW_MESSAGE: "当前为浏览器预览模式",
  toUserMessage: (error: unknown) => (error instanceof Error ? error.message : String(error)),
  emptyStats: {
    total_reviews: 0,
    correct_reviews: 0,
    accuracy_percent: 0,
    total_duration_min: 0,
    today_reviews: 0,
    today_duration_min: 0,
    due_words: 0,
    mastered_words: 0,
    vocabulary_count: 0,
  },
  emptyMasteryProgress: {
    word_stages: [],
    sentence_statuses: [],
    learned_words: 0,
    mastered_words: 0,
    vocabulary_count: 0,
    mastery_percent: 0,
  },
  emptyMistakeBook: {
    weak_dictation: [],
    weak_speaking: [],
    conversation_corrections: [],
    low_score_words: [],
  },
  api: {
    getStats: vi.fn(),
    getWeeklyStats: vi.fn(),
    getMasteryProgress: vi.fn(),
    getMistakeBook: vi.fn(),
    exportData: vi.fn(),
    clearLearningData: vi.fn(),
  },
}));

beforeEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.mocked(api.getStats).mockResolvedValue(emptyStats);
  vi.mocked(api.getWeeklyStats).mockResolvedValue([] as DailyStat[]);
  vi.mocked(api.getMasteryProgress).mockResolvedValue(emptyMastery);
  vi.mocked(api.getMistakeBook).mockResolvedValue(emptyMistake);
});

describe("AnalyticsPage", () => {
  it("shows a full-screen waiting overlay while clearing learning data", async () => {
    let resolveClear: (value: ClearResult) => void = () => {};
    vi.mocked(api.clearLearningData).mockImplementation(
      () =>
        new Promise<ClearResult>((resolve) => {
          resolveClear = resolve;
        }),
    );
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(true);
    const notify = vi.fn();
    render(<AnalyticsPage onNotify={notify} />);

    fireEvent.click(await screen.findByRole("button", { name: /清除学习数据/ }));

    // 清除进行中：全屏等待遮罩出现
    expect(await screen.findByText("正在清除学习数据")).toBeInTheDocument();
    expect(document.querySelector(".data-clearing-overlay")).not.toBeNull();

    // 完成：遮罩消失，并提示备份路径
    resolveClear({ backup_path: "C:\\backup\\janus.db" });
    await waitFor(() => expect(document.querySelector(".data-clearing-overlay")).toBeNull());
    await waitFor(() => expect(notify).toHaveBeenCalledWith(expect.stringContaining("备份")));
    confirmSpy.mockRestore();
  });

  it("does not show the overlay when confirmation is declined", async () => {
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(false);
    render(<AnalyticsPage onNotify={vi.fn()} />);
    fireEvent.click(await screen.findByRole("button", { name: /清除学习数据/ }));
    expect(api.clearLearningData).not.toHaveBeenCalled();
    expect(document.querySelector(".data-clearing-overlay")).toBeNull();
    confirmSpy.mockRestore();
  });
});
