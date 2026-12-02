import { useMemo, useState } from "react";
import { BookOpen, Plus, Trash2, Upload } from "lucide-react";
import { api, toUserMessage } from "../lib/api";
import type {
  CustomWordbookInput,
  WordImportResult,
  Wordbook,
} from "../lib/api";

const LEVEL_OPTIONS = [
  { value: "a1", label: "小学 (a1)" },
  { value: "a2", label: "初中 (a2)" },
  { value: "b1", label: "高中 (b1)" },
  { value: "b2", label: "大学 (b2)" },
  { value: "c1", label: "雅思 / 专业 (c1)" },
];

const EMPTY_FORM: CustomWordbookInput = {
  title: "",
  description: "",
  level: "b1",
  difficulty: 1.0,
};

interface CustomWordbookPanelProps {
  wordbooks: Wordbook[];
  onRefresh: () => Promise<void>;
  onNotify: (message: string) => void;
}

export function CustomWordbookPanel({ wordbooks, onRefresh, onNotify }: CustomWordbookPanelProps) {
  const customBooks = useMemo(() => wordbooks.filter((book) => book.kind === "custom"), [wordbooks]);
  const [form, setForm] = useState<CustomWordbookInput>(EMPTY_FORM);
  const [editingId, setEditingId] = useState<number | null>(null);
  const [importTargetId, setImportTargetId] = useState<number | null>(null);
  const [importText, setImportText] = useState("");
  const [importResult, setImportResult] = useState<WordImportResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const updateForm = (patch: Partial<CustomWordbookInput>) => {
    setForm((current) => ({ ...current, ...patch }));
  };

  const startCreate = () => {
    setEditingId(null);
    setForm(EMPTY_FORM);
    setError(null);
    setImportResult(null);
  };

  const startEdit = (book: Wordbook) => {
    setEditingId(book.id);
    setForm({
      title: book.title,
      description: book.description,
      level: book.level,
      difficulty: book.difficulty,
    });
    setError(null);
    setImportResult(null);
  };

  const handleSave = async () => {
    setBusy(true);
    setError(null);
    try {
      if (editingId === null) {
        await api.createCustomWordbook(form);
        onNotify("自定义词书已创建。");
      } else {
        await api.updateCustomWordbook(editingId, form);
        onNotify("自定义词书已更新。");
      }
      setForm(EMPTY_FORM);
      setEditingId(null);
      await onRefresh();
    } catch (err) {
      setError(toUserMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const handleDelete = async (book: Wordbook) => {
    const confirmed = window.confirm(
      `确定删除词书「${book.title}」吗？仅属于该词书的单词会一并删除，与其他词书共用的单词保留学习记录。`,
    );
    if (!confirmed) return;
    setBusy(true);
    setError(null);
    try {
      const result = await api.deleteCustomWordbook(book.id);
      onNotify(
        `词书「${book.title}」已删除${result.removed_words > 0 ? `，清理 ${result.removed_words} 个专属单词` : ""}。`,
      );
      if (importTargetId === book.id) setImportTargetId(null);
      await onRefresh();
    } catch (err) {
      setError(toUserMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const handleImport = async () => {
    if (importTargetId === null) return;
    setBusy(true);
    setError(null);
    setImportResult(null);
    try {
      const result = await api.importWordsText(importTargetId, importText);
      setImportResult(result);
      onNotify(`导入完成：新增 ${result.added} 个，跳过 ${result.skipped} 个。`);
      await onRefresh();
    } catch (err) {
      setError(toUserMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="panel settings-panel" aria-labelledby="custom-book-title">
      <div className="panel-heading">
        <BookOpen size={16} />
        <b id="custom-book-title">自定义词书</b>
        <span>custom wordbook</span>
      </div>
      <div className="settings-panel-body">
        <p className="settings-hint">
          创建自己的词书并批量导入单词。格式：单词 | 音标 | 中文释义 | 英文例句 | 中文例句（音标与例句可省略）。创建后可在上方「词库与每日学习数量」中勾选使用。
        </p>

        <div className="custom-book-list">
          {customBooks.length === 0 ? (
            <span className="settings-hint">还没有自定义词书，先创建一本吧。</span>
          ) : (
            customBooks.map((book) => (
              <div key={book.id} className="custom-book-item">
                <div className="custom-book-info">
                  <span className="custom-book-title">{book.title}</span>
                  <small>
                    {book.word_count} 词 · 难度 {book.difficulty.toFixed(1)} · {book.level}
                  </small>
                </div>
                <div className="custom-book-actions">
                  <button
                    type="button"
                    className="button-secondary"
                    onClick={() => startEdit(book)}
                    disabled={busy}
                  >
                    编辑
                  </button>
                  <button
                    type="button"
                    className="button-danger"
                    onClick={() => void handleDelete(book)}
                    disabled={busy}
                  >
                    <Trash2 size={12} /> 删除
                  </button>
                </div>
              </div>
            ))
          )}
        </div>

        <div className="custom-book-form">
          <div className="custom-book-form-head">
            <b>{editingId === null ? "新建词书" : "编辑词书"}</b>
            {editingId !== null ? (
              <button type="button" className="button-secondary" onClick={startCreate} disabled={busy}>
                取消编辑
              </button>
            ) : null}
          </div>
          <div className="settings-fields">
            <div className="field">
              <span>词书名</span>
              <input
                type="text"
                maxLength={60}
                value={form.title}
                onChange={(event) => updateForm({ title: event.target.value })}
                aria-label="词书名"
              />
            </div>
            <div className="field">
              <span>学段</span>
              <select
                value={form.level}
                onChange={(event) => updateForm({ level: event.target.value })}
                aria-label="学段"
              >
                {LEVEL_OPTIONS.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
            </div>
            <div className="field">
              <span>难度系数</span>
              <div className="field-input-wrap">
                <input
                  type="number"
                  min={0.5}
                  max={2}
                  step={0.1}
                  value={form.difficulty}
                  onChange={(event) => updateForm({ difficulty: Number(event.target.value) })}
                  aria-label="难度系数"
                />
                <small>0.5–2.0</small>
              </div>
            </div>
          </div>
          <div className="field custom-book-desc-field">
            <span>描述</span>
            <input
              type="text"
              maxLength={120}
              value={form.description}
              onChange={(event) => updateForm({ description: event.target.value })}
              aria-label="描述"
              placeholder="选填"
            />
          </div>
          <div className="custom-book-form-actions">
            <button
              type="button"
              className="button-primary"
              onClick={() => void handleSave()}
              disabled={busy || form.title.trim().length === 0}
            >
              <Plus size={14} /> {editingId === null ? "创建词书" : "保存修改"}
            </button>
          </div>
        </div>

        <div className="custom-book-import">
          <div className="custom-book-form-head">
            <b>批量导入单词</b>
          </div>
          <div className="custom-book-import-row">
            <label htmlFor="custom-book-import-target">目标词书</label>
            <select
              id="custom-book-import-target"
              value={importTargetId ?? ""}
              onChange={(event) => {
                setImportTargetId(event.target.value ? Number(event.target.value) : null);
                setImportResult(null);
              }}
              disabled={customBooks.length === 0}
            >
              <option value="">请选择词书</option>
              {customBooks.map((book) => (
                <option key={book.id} value={book.id}>
                  {book.title}（{book.word_count} 词）
                </option>
              ))}
            </select>
          </div>
          <textarea
            className="custom-book-import-text"
            value={importText}
            onChange={(event) => {
              setImportText(event.target.value);
              setImportResult(null);
            }}
            placeholder={"apple | /ˈæpl/ | 苹果 | I eat an apple. | 我吃了一个苹果。\n每行一个单词，音标和例句可省略"}
            aria-label="导入单词文本"
            rows={6}
          />
          <div className="custom-book-import-actions">
            <button
              type="button"
              className="button-primary"
              onClick={() => void handleImport()}
              disabled={busy || importTargetId === null || importText.trim().length === 0}
            >
              <Upload size={14} /> 导入单词
            </button>
            {importResult ? (
              <span className="custom-book-import-summary">
                共 {importResult.total} 行：新增 {importResult.added}，跳过 {importResult.skipped}
                {importResult.errors.length > 0 ? `，失败 ${importResult.errors.length}` : ""}
              </span>
            ) : null}
          </div>
          {importResult && importResult.errors.length > 0 ? (
            <ul className="custom-book-import-errors">
              {importResult.errors.map((err, index) => (
                <li key={index}>
                  第 {err.line} 行：{err.message}
                </li>
              ))}
            </ul>
          ) : null}
        </div>

        {error ? <p className="settings-mic-hint">{error}</p> : null}
      </div>
    </section>
  );
}
