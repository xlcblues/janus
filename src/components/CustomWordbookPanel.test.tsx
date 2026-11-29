import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CustomWordbookPanel } from "./CustomWordbookPanel";
import { api } from "../lib/api";
import type { Wordbook } from "../lib/api";

vi.mock("../lib/api", () => ({
  PREVIEW_MESSAGE: "当前为浏览器预览模式",
  toUserMessage: (error: unknown) => (error instanceof Error ? error.message : String(error)),
  api: {
    createCustomWordbook: vi.fn(),
    updateCustomWordbook: vi.fn(),
    deleteCustomWordbook: vi.fn(),
    importWordsText: vi.fn(),
  },
}));

const customBook: Wordbook = {
  id: 10,
  code: "custom_abc",
  title: "我的词书",
  description: "自定义",
  level: "b1",
  difficulty: 1.1,
  word_count: 12,
  sort_order: 7,
  lang: "en",
  kind: "custom",
};

const builtinBook: Wordbook = {
  id: 1,
  code: "senior",
  title: "高中英语",
  description: "",
  level: "b1",
  difficulty: 1.1,
  word_count: 3500,
  sort_order: 3,
  lang: "en",
  kind: "builtin",
};

beforeEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("CustomWordbookPanel", () => {
  it("renders empty state and create form", () => {
    render(<CustomWordbookPanel wordbooks={[]} onRefresh={vi.fn()} onNotify={vi.fn()} />);
    expect(screen.getByText("自定义词书")).toBeInTheDocument();
    expect(screen.getByText("还没有自定义词书，先创建一本吧。")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /创建词书/ })).toBeInTheDocument();
    expect(screen.getByLabelText("词书名")).toBeInTheDocument();
    expect(screen.getByLabelText("学段")).toBeInTheDocument();
    expect(screen.getByLabelText("难度系数")).toBeInTheDocument();
  });

  it("lists custom books only and exposes edit / delete", () => {
    render(
      <CustomWordbookPanel
        wordbooks={[builtinBook, customBook]}
        onRefresh={vi.fn()}
        onNotify={vi.fn()}
      />,
    );
    expect(screen.getByText("我的词书")).toBeInTheDocument();
    expect(screen.queryByText("高中英语")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /编辑/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /删除/ })).toBeInTheDocument();
  });

  it("creates a custom wordbook and refreshes", async () => {
    const onRefresh = vi.fn();
    const onNotify = vi.fn();
    vi.mocked(api.createCustomWordbook).mockResolvedValue(customBook);
    render(<CustomWordbookPanel wordbooks={[customBook]} onRefresh={onRefresh} onNotify={onNotify} />);

    fireEvent.change(screen.getByLabelText("词书名"), { target: { value: "考研词汇" } });
    fireEvent.change(screen.getByLabelText("难度系数"), { target: { value: 1.2 } });
    fireEvent.click(screen.getByRole("button", { name: /创建词书/ }));

    await waitFor(() => {
      expect(api.createCustomWordbook).toHaveBeenCalledWith({
        title: "考研词汇",
        description: "",
        level: "b1",
        difficulty: 1.2,
      });
    });
    expect(onRefresh).toHaveBeenCalled();
    expect(onNotify).toHaveBeenCalledWith("自定义词书已创建。");
  });

  it("imports words text into the selected book", async () => {
    const onRefresh = vi.fn();
    const onNotify = vi.fn();
    vi.mocked(api.importWordsText).mockResolvedValue({
      total: 3,
      added: 2,
      skipped: 1,
      errors: [{ line: 2, message: "释义不能为空" }],
    });
    render(<CustomWordbookPanel wordbooks={[customBook]} onRefresh={onRefresh} onNotify={onNotify} />);

    fireEvent.change(screen.getByLabelText("导入单词文本"), {
      target: { value: "apple | /ˈæpl/ | 苹果 | I eat an apple. | 我吃了一个苹果。\nbanana\n" },
    });
    fireEvent.change(screen.getByLabelText("目标词书"), { target: { value: String(customBook.id) } });
    fireEvent.click(screen.getByRole("button", { name: /导入单词/ }));

    await waitFor(() => {
      expect(api.importWordsText).toHaveBeenCalledWith(customBook.id, expect.stringContaining("apple"));
    });
    expect(screen.getByText(/共 3 行：新增 2，跳过 1，失败 1/)).toBeInTheDocument();
    expect(screen.getByText(/第 2 行：释义不能为空/)).toBeInTheDocument();
    expect(onRefresh).toHaveBeenCalled();
  });
});
