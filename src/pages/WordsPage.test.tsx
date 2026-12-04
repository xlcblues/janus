import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { WordsPage } from "./WordsPage";
import { api } from "../lib/api";
import type { WordCard } from "../lib/api";

function makeCard(over: Partial<WordCard> & { id: number; word: string }): WordCard {
  return {
    phonetic: "/test/",
    meaning: "测试释义",
    example_en: "Test sentence.",
    example_zh: "测试例句。",
    pos: "",
    senses: "[]",
    stage: "learning",
    interval_days: 1,
    due_at: 0,
    difficulty: 1,
    in_vocabulary: false,
    mastered_at: null,
    known_streak: 0,
    preview: {
      again_days: 0,
      fuzzy_days: 0,
      known_days: 2,
      known_needs_again: false,
    },
    ...over,
  };
}

vi.mock("../lib/api", () => ({
  PREVIEW_MESSAGE: "当前为浏览器预览模式",
  toUserMessage: (error: unknown) => (error instanceof Error ? error.message : String(error)),
  api: {
    getOverview: vi.fn(),
    getDailyQueue: vi.fn(),
    getWordbooks: vi.fn(),
    getLearningConfig: vi.fn(),
    answerWord: vi.fn(),
    deleteLearningRecords: vi.fn(),
  },
}));

const queue = (cards: WordCard[]) => ({
  cards,
  new_count: 0,
  review_count: cards.length,
  completed_today: 0,
});

const overview = {
  total_words: 0,
  due_words: 0,
  learned_words: 0,
  mastered_words: 0,
  total_reviews: 0,
  today_reviews: 0,
  review_queue: [],
};

beforeEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.mocked(api.getOverview).mockResolvedValue(overview);
  vi.mocked(api.getWordbooks).mockResolvedValue([
    {
      id: 1,
      code: "senior",
      title: "高中",
      description: "",
      level: "",
      difficulty: 1,
      word_count: 1,
      sort_order: 1,
      lang: "en",
      kind: "builtin",
    },
  ]);
  vi.mocked(api.getLearningConfig).mockResolvedValue({
    enabled: true,
    book_codes: ["senior"],
    selection_mode: "random",
    custom_word_ids: [],
    daily_total: 10,
  });
});

describe("WordsPage", () => {
  it("shows a preview notice instead of fake data outside the desktop runtime", async () => {
    vi.mocked(api.getDailyQueue).mockRejectedValue(new Error("当前为浏览器预览模式"));
    render(<WordsPage onNavigate={vi.fn()} onNotify={vi.fn()} />);
    expect(await screen.findByText(/浏览器预览模式/)).toBeInTheDocument();
    expect(screen.getByText(/复习队列已清空/)).toBeInTheDocument();
  });

  it("does not show a recorded line after rating a card known", async () => {
    vi.mocked(api.getDailyQueue).mockResolvedValue(
      queue([
        makeCard({ id: 1, word: "alpha" }),
        makeCard({ id: 2, word: "beta" }),
      ]),
    );
    vi.mocked(api.answerWord).mockResolvedValue(
      makeCard({ id: 1, word: "alpha", stage: "reviewing", interval_days: 2 }),
    );
    render(<WordsPage onNavigate={vi.fn()} onNotify={vi.fn()} />);
    fireEvent.click(await screen.findByRole("button", { name: /认识/ }));
    await waitFor(() => expect(screen.queryByText(/已记录「认识」/)).not.toBeInTheDocument());
    expect(await screen.findByText("beta")).toBeInTheDocument();
  });

  it("removes the card from the queue when fuzzy schedules a later review (fuzzy_days > 0)", async () => {
    vi.mocked(api.getDailyQueue).mockResolvedValue(
      queue([
        makeCard({
          id: 1,
          word: "alpha",
          preview: { again_days: 0, fuzzy_days: 2, known_days: 3, known_needs_again: false },
        }),
      ]),
    );
    vi.mocked(api.answerWord).mockResolvedValue(
      makeCard({ id: 1, word: "alpha", stage: "learning", interval_days: 2 }),
    );
    render(<WordsPage onNavigate={vi.fn()} onNotify={vi.fn()} />);
    fireEvent.click(await screen.findByRole("button", { name: /模糊/ }));
    expect(await screen.findByText(/复习队列已清空/)).toBeInTheDocument();
  });

  it("requeues the card within the session when fuzzy means same-session relearn (fuzzy_days === 0)", async () => {
    vi.mocked(api.getDailyQueue).mockResolvedValue(
      queue([
        makeCard({
          id: 1,
          word: "alpha",
          preview: { again_days: 0, fuzzy_days: 0, known_days: 3, known_needs_again: false },
        }),
      ]),
    );
    vi.mocked(api.answerWord).mockResolvedValue(
      makeCard({ id: 1, word: "alpha", stage: "learning", interval_days: 0 }),
    );
    render(<WordsPage onNavigate={vi.fn()} onNotify={vi.fn()} />);
    fireEvent.click(await screen.findByRole("button", { name: /模糊/ }));
    expect(await screen.findByText("alpha")).toBeInTheDocument();
  });

  it("deletes the current word's learning record after confirmation", async () => {
    vi.mocked(api.getDailyQueue).mockResolvedValue(
      queue([makeCard({ id: 1, word: "alpha" }), makeCard({ id: 2, word: "beta" })]),
    );
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(true);
    const notify = vi.fn();
    render(<WordsPage onNavigate={vi.fn()} onNotify={notify} />);
    fireEvent.click(await screen.findByRole("button", { name: /删除 alpha 的学习记录/ }));
    expect(api.deleteLearningRecords).toHaveBeenCalledWith(1);
    await waitFor(() => expect(notify).toHaveBeenCalledWith(expect.stringContaining("alpha")));
    confirmSpy.mockRestore();
  });

  it("does not delete the learning record when confirmation is declined", async () => {
    vi.mocked(api.getDailyQueue).mockResolvedValue(
      queue([makeCard({ id: 1, word: "alpha" })]),
    );
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(false);
    render(<WordsPage onNavigate={vi.fn()} onNotify={vi.fn()} />);
    fireEvent.click(await screen.findByRole("button", { name: /删除 alpha 的学习记录/ }));
    expect(api.deleteLearningRecords).not.toHaveBeenCalled();
    confirmSpy.mockRestore();
  });
  it("answers each card exactly once without re-showing answered cards", async () => {
    vi.mocked(api.getDailyQueue).mockResolvedValue(
      queue([
        makeCard({ id: 1, word: "alpha" }),
        makeCard({ id: 2, word: "beta" }),
        makeCard({ id: 3, word: "gamma" }),
      ]),
    );
    vi.mocked(api.answerWord).mockImplementation(async (id: number) =>
      makeCard({ id, word: id === 1 ? "alpha" : id === 2 ? "beta" : "gamma", stage: "reviewing", interval_days: 2 }),
    );
    render(<WordsPage onNavigate={vi.fn()} onNotify={vi.fn()} />);

    expect(await screen.findByText("alpha")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /认识/ }));
    expect(await screen.findByText("beta")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /认识/ }));
    expect(await screen.findByText("gamma")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /认识/ }));

    expect(await screen.findByText(/复习队列已清空/)).toBeInTheDocument();
    expect(screen.queryByText("alpha")).not.toBeInTheDocument();
    expect(screen.queryByText("beta")).not.toBeInTheDocument();
    expect(screen.queryByText("gamma")).not.toBeInTheDocument();
    expect(api.answerWord).toHaveBeenCalledTimes(3);
    expect(api.answerWord).toHaveBeenCalledWith(1, 3, expect.any(Number));
    expect(api.answerWord).toHaveBeenCalledWith(2, 3, expect.any(Number));
    expect(api.answerWord).toHaveBeenCalledWith(3, 3, expect.any(Number));
  });

  it("progress bar advances monotonically and completes at 100%", async () => {
    vi.mocked(api.getDailyQueue).mockResolvedValue(
      queue([
        makeCard({ id: 1, word: "alpha" }),
        makeCard({ id: 2, word: "beta" }),
        makeCard({ id: 3, word: "gamma" }),
      ]),
    );
    vi.mocked(api.answerWord).mockImplementation(async (id: number) =>
      makeCard({ id, word: id === 1 ? "alpha" : id === 2 ? "beta" : "gamma", stage: "reviewing", interval_days: 2 }),
    );
    render(<WordsPage onNavigate={vi.fn()} onNotify={vi.fn()} />);

    expect(await screen.findByText("1 / 3")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /认识/ }));
    expect(await screen.findByText("2 / 3")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /认识/ }));
    expect(await screen.findByText("3 / 3")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /认识/ }));
    expect(await screen.findByText(/复习队列已清空/)).toBeInTheDocument();
  });

  it("requeues a relapsed card a few cards later without advancing progress", async () => {
    vi.mocked(api.getDailyQueue).mockResolvedValue(
      queue([
        makeCard({ id: 1, word: "alpha" }),
        makeCard({ id: 2, word: "beta" }),
        makeCard({ id: 3, word: "gamma" }),
        makeCard({ id: 4, word: "delta" }),
      ]),
    );
    vi.mocked(api.answerWord).mockImplementation(async (id: number) =>
      makeCard({ id, word: id === 1 ? "alpha" : id === 2 ? "beta" : id === 3 ? "gamma" : "delta", stage: "learning", interval_days: 0 }),
    );
    render(<WordsPage onNavigate={vi.fn()} onNotify={vi.fn()} />);

    fireEvent.click(await screen.findByRole("button", { name: /重来/ }));
    expect(await screen.findByText("beta")).toBeInTheDocument();
    expect(screen.getByText("1 / 4")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /认识/ }));
    expect(await screen.findByText("gamma")).toBeInTheDocument();
    expect(screen.getByText("2 / 4")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /认识/ }));
    expect(await screen.findByText("delta")).toBeInTheDocument();
    expect(screen.getByText("3 / 4")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /认识/ }));
    expect(await screen.findByText("alpha")).toBeInTheDocument();
    expect(screen.getByText("4 / 4")).toBeInTheDocument();
  });

  it("requires two knowns after a lapse: first known requeues, second known completes", async () => {
    vi.mocked(api.getDailyQueue).mockResolvedValue(
      queue([
        makeCard({
          id: 1,
          word: "alpha",
          known_streak: 0,
          preview: { again_days: 0, fuzzy_days: 0, known_days: 1, known_needs_again: true },
        }),
        makeCard({ id: 2, word: "beta" }),
        makeCard({ id: 3, word: "gamma" }),
        makeCard({ id: 4, word: "delta" }),
      ]),
    );
    let alphaKnownCalls = 0;
    vi.mocked(api.answerWord).mockImplementation(async (id: number) => {
      if (id === 1) {
        alphaKnownCalls += 1;
        // 第一次「认识」只算确认（known_streak=1）；第二次才算真正记住。
        return makeCard({
          id: 1,
          word: "alpha",
          known_streak: alphaKnownCalls === 1 ? 1 : 0,
          interval_days: alphaKnownCalls === 1 ? 1 : 2,
        });
      }
      return makeCard({ id, word: id === 2 ? "beta" : id === 3 ? "gamma" : "delta", stage: "learning", interval_days: 2 });
    });
    render(<WordsPage onNavigate={vi.fn()} onNotify={vi.fn()} />);

    // 按钮提示：还需再认识一次。
    expect(await screen.findByRole("button", { name: /还需再认识一次/ })).toBeInTheDocument();
    // 第一次「认识」：alpha 插到隔几个单词后，不推进已完成数。
    fireEvent.click(screen.getByRole("button", { name: /认识/ }));
    expect(await screen.findByText("beta")).toBeInTheDocument();
    expect(screen.getByText("1 / 4")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /认识/ })); // beta
    expect(await screen.findByText("gamma")).toBeInTheDocument();
    expect(screen.getByText("2 / 4")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /认识/ })); // gamma
    expect(await screen.findByText("delta")).toBeInTheDocument();
    expect(screen.getByText("3 / 4")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /认识/ })); // delta
    // alpha 再次出现：第二次「认识」才算真正记住。
    expect(await screen.findByText("alpha")).toBeInTheDocument();
    expect(screen.getByText("4 / 4")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /认识/ })); // alpha 第二次
    expect(await screen.findByText(/复习队列已清空/)).toBeInTheDocument();
    expect(api.answerWord).toHaveBeenCalledTimes(5);
    expect(api.answerWord).toHaveBeenCalledWith(1, 3, expect.any(Number));
  });

  it("shows daily study and completed counts instead of complex stats", async () => {
    vi.mocked(api.getDailyQueue).mockResolvedValue(
      queue([makeCard({ id: 1, word: "alpha" })]),
    );
    render(<WordsPage onNavigate={vi.fn()} onNotify={vi.fn()} />);
    await screen.findByText("alpha");
    const stats = document.querySelector(".learning-heading-stats");
    expect(stats?.textContent).toContain("10");
    expect(stats?.textContent).toContain("每日学习");
    expect(stats?.textContent).toContain("需复习");
    expect(stats?.textContent).toContain("需新学");
    expect(stats?.textContent).toContain("0");
    expect(stats?.textContent).toContain("已完成");
    expect(screen.queryByText(/到期/)).not.toBeInTheDocument();
    expect(screen.queryByText(/已掌握/)).not.toBeInTheDocument();
    expect(screen.queryByText(/新词/)).not.toBeInTheDocument();
  });

  it("shows remaining review/new counts that decrease as cards are completed", async () => {
    vi.mocked(api.getDailyQueue).mockResolvedValue(
      queue([
        makeCard({ id: 1, word: "alpha", stage: "reviewing" }),
        makeCard({ id: 2, word: "beta", stage: "new" }),
      ]),
    );
    vi.mocked(api.answerWord).mockImplementation(async (id: number) =>
      makeCard({
        id,
        word: id === 1 ? "alpha" : "beta",
        stage: id === 1 ? "reviewing" : "learning",
        interval_days: 2,
      }),
    );
    render(<WordsPage onNavigate={vi.fn()} onNotify={vi.fn()} />);
    await screen.findByText("alpha");
    const stats = document.querySelector(".learning-heading-stats");
    expect(stats?.textContent).toMatch(/1\s*需复习/);
    expect(stats?.textContent).toMatch(/1\s*需新学/);
    // 完成复习卡 alpha：需复习减为 0，需新学仍为 1
    fireEvent.click(screen.getByRole("button", { name: /认识/ }));
    await screen.findByText("beta");
    const statsAfterReview = document.querySelector(".learning-heading-stats");
    expect(statsAfterReview?.textContent).toMatch(/0\s*需复习/);
    expect(statsAfterReview?.textContent).toMatch(/1\s*需新学/);
    // 完成新卡 beta：需新学减为 0
    fireEvent.click(screen.getByRole("button", { name: /认识/ }));
    await screen.findByText(/复习队列已清空/);
    const statsAfterNew = document.querySelector(".learning-heading-stats");
    expect(statsAfterNew?.textContent).toMatch(/0\s*需复习/);
    expect(statsAfterNew?.textContent).toMatch(/0\s*需新学/);
  });
  it("skips extra senses that duplicate the main meaning (same pos)", async () => {
    vi.mocked(api.getDailyQueue).mockResolvedValue(
      queue([
        makeCard({
          id: 1,
          word: "book",
          pos: "n.",
          meaning: "书；书籍；帐簿",
          senses: JSON.stringify([
            { pos: "n.", meaning: "书", example_en: "I read a book.", example_zh: "我读了一本书。" },
            { pos: "v.", meaning: "登记；预订", example_en: "Book a ticket.", example_zh: "订一张票。" },
          ]),
        }),
      ]),
    );
    render(<WordsPage onNavigate={vi.fn()} onNotify={vi.fn()} />);
    await screen.findByText("book");
    fireEvent.click(screen.getByRole("button", { name: /显示背面/ }));
    // 与主释义同词性且重叠的 n. 义项被过滤，仅保留 v. 额外义项；
    // 主释义行与额外义项组均使用同一 word-sense 结构。
    const senses = document.querySelectorAll(".word-sense");
    expect(senses).toHaveLength(2);
    expect(senses[0].textContent).toContain("书；书籍；帐簿");
    expect(senses[1].textContent).toContain("登记；预订");
    expect(document.querySelectorAll(".word-sense .word-pos")).toHaveLength(2);
  });
  it("merges same-pos extra senses under one part-of-speech label", async () => {
    vi.mocked(api.getDailyQueue).mockResolvedValue(
      queue([
        makeCard({
          id: 1,
          word: "cow",
          pos: "n.",
          meaning: "奶牛",
          senses: JSON.stringify([
            { pos: "n.", meaning: "母牛；母兽" },
            { pos: "vt.", meaning: "恐吓；威胁" },
          ]),
        }),
      ]),
    );
    render(<WordsPage onNavigate={vi.fn()} onNotify={vi.fn()} />);
    await screen.findByText("cow");
    fireEvent.click(screen.getByRole("button", { name: /显示背面/ }));
    // 同词性义项并入主释义行，n. 只显示一次；不同词性单独成组。
    const senses = document.querySelectorAll(".word-sense");
    expect(senses).toHaveLength(2);
    expect(senses[0].textContent).toContain("奶牛；母牛；母兽");
    expect(senses[1].textContent).toContain("恐吓；威胁");
    expect(document.querySelectorAll(".word-pos")).toHaveLength(2); // n. + vt.
  });
});
