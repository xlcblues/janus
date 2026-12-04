import { useCallback, useEffect, useRef, useState } from "react";
import { Bookmark, BookmarkCheck, BookOpen, RotateCcw, Trash2 } from "lucide-react";
import { api, PREVIEW_MESSAGE, toUserMessage } from "../lib/api";
import type { DailyQueue, LearningConfig, WordCard, Wordbook } from "../lib/api";
import type { NavId } from "../data/navigation";

type RatingOption = {
  rating: 1 | 2 | 3 | 4;
  label: string;
  hint: string;
  tone: "danger" | "warning" | "accent" | "success";
};

/** 评分按钮提示：由后端返回的 preview 字段给出预测复习间隔，前端不伪造。 */
function ratingOptions(card: WordCard): RatingOption[] {
  const fuzzyHint = card.preview.fuzzy_days > 0 ? `${card.preview.fuzzy_days} 天后复习` : "隔几个单词再见";
  let knownHint: string;
  if (card.preview.known_days === -1) {
    knownHint = "完成后进入熟词本";
  } else if (card.preview.known_days > 0) {
    knownHint = `${card.preview.known_days} 天后复习`;
  } else {
    knownHint = "隔几个单词再见";
  }
  if (card.preview.known_needs_again) {
    knownHint += "（还需再认识一次）";
  }
  return [
    { rating: 1, label: "重来", hint: "10 分钟后", tone: "danger" },
    { rating: 2, label: "模糊", hint: fuzzyHint, tone: "warning" },
    { rating: 3, label: "认识", hint: knownHint, tone: "accent" },
    { rating: 4, label: "熟悉", hint: "加入熟词本", tone: "success" },
  ];
}

interface WordsPageProps {
  onNavigate: (id: NavId) => void;
  onNotify: (message: string) => void;
}

function stageLabel(stage: string): string {
  if (stage === "mastered") return "已掌握";
  if (stage === "learning") return "学习中";
  if (stage === "reviewing") return "复习中";
  return "新词";
}

function nextReviewText(card: WordCard): string {
  if (card.mastered_at) return "已加入熟词本";
  if (card.interval_days <= 0) return "今天内复习";
  return `${card.interval_days} 天后复习`;
}

type WordSense = { pos: string; meaning: string; example_en: string; example_zh: string };

/** 解析后端返回的额外义项 JSON（含词性/释义/例句）。 */
function parseSenses(json: string): WordSense[] {
  if (!json) return [];
  try {
    const data: unknown = JSON.parse(json);
    if (!Array.isArray(data)) return [];
    return data.filter(
      (item): item is WordSense =>
        typeof item === "object" &&
        item !== null &&
        typeof (item as WordSense).meaning === "string",
    );
  } catch {
    return [];
  }
}

/** 归一化释义：去首尾空白与分号、统一小写，用于义项重叠判断。 */
function normalizeMeaning(text: string): string {
  return text.trim().replace(/^[；\s]+|[；\s]+$/g, "").toLowerCase();
}

/** 判断额外义项是否与主释义冗余（同词性且释义重叠，应跳过）。 */
function isRedundantSense(sense: WordSense, pos: string, meaning: string): boolean {
  if (!pos || !sense.pos || sense.pos !== pos) return false;
  const a = normalizeMeaning(meaning);
  const b = normalizeMeaning(sense.meaning);
  if (!a || !b) return false;
  if (a.includes(b) || b.includes(a)) return true;
  const firstA = a.split("；")[0];
  const firstB = b.split("；")[0];
  if (firstA && firstB && (a.includes(firstB) || b.includes(firstA))) return true;
  return false;
}

type SenseGroup = { pos: string; items: WordSense[] };

/** 按词性合并额外义项：与主释义同词性的并入主释义行，其余按词性分组，
 *  确保每个词性标签只显示一次（同一词性下多个义项用分号连接）。 */
function groupSenses(json: string, pos: string, meaning: string): {
  mainExtras: WordSense[];
  groups: SenseGroup[];
} {
  const mainExtras: WordSense[] = [];
  const byPos = new Map<string, WordSense[]>();
  for (const sense of parseSenses(json)) {
    if (isRedundantSense(sense, pos, meaning)) continue;
    if (sense.pos && sense.pos === pos) {
      mainExtras.push(sense);
    } else {
      const key = sense.pos || "";
      const list = byPos.get(key) ?? [];
      list.push(sense);
      byPos.set(key, list);
    }
  }
  return { mainExtras, groups: [...byPos.entries()].map(([p, items]) => ({ pos: p, items })) };
}


export function WordsPage({ onNotify }: WordsPageProps) {
  const [dailyQueue, setDailyQueue] = useState<DailyQueue | null>(null);
  const [wordbooks, setWordbooks] = useState<Wordbook[]>([]);
  const [learningConfig, setLearningConfig] = useState<LearningConfig | null>(null);
  const [queue, setQueue] = useState<WordCard[]>([]);
  const [done, setDone] = useState(0); // 本次会话已完成（非重学）的卡片数
  const [flipped, setFlipped] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);
  const startedAt = useRef(Date.now());

  const refresh = useCallback(async () => {
    try {
      const [nextBooks, nextConfig] = await Promise.all([
        api.getWordbooks(),
        api.getLearningConfig(),
      ]);
      setWordbooks(nextBooks);
      setLearningConfig(nextConfig);
      // 每日队列按「每日学习总量」一次性加载本日计划，避免每次只出固定 10 个。
      const nextQueue = await api.getDailyQueue(nextConfig.daily_total);
      setDailyQueue(nextQueue);
      setQueue(nextQueue.cards);
      setDone(0);
      setFlipped(false);
      setNotice(null);
    } catch (error) {
      setNotice(toUserMessage(error));
      setQueue([]);
      setDailyQueue(null);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const current = queue[0] ?? null;
  const senseGroups = current ? groupSenses(current.senses, current.pos, current.meaning) : null;

  const handleRating = async (rating: number) => {
    if (!current || busy) return;
    setBusy(true);
    setFeedback(null);
    const durationMs = Date.now() - startedAt.current;
    try {
      const updated = await api.answerWord(current.id, rating, durationMs);
      const label = ratingOptions(current)[rating - 1].label;
      // 是否「隔几个单词」当次内重学：重来、记忆不稳定的模糊（fuzzy_days === 0），
      // 以及重来后第一次「认识」（known_needs_again，还需再认识一次才算真记住）。
      const requeue =
        rating === 1 ||
        (rating === 2 && current.preview.fuzzy_days === 0) ||
        (rating === 3 && current.preview.known_needs_again);
      const firstKnownConfirm = rating === 3 && current.preview.known_needs_again;
      if (rating === 4) {
        setFeedback(`已记录「${label}」→ 已加入熟词本，不再安排复习，难度系数 ${updated.difficulty.toFixed(2)}`);
      } else if (requeue) {
        if (firstKnownConfirm) {
          setFeedback(`已记录「${label}」→ 第 1 次确认，隔几个单词后再认识一次才算真正记住`);
        } else {
          setFeedback(`已记录「${label}」→ ${stageLabel(updated.stage)}，隔几个单词后再见，难度系数 ${updated.difficulty.toFixed(2)}`);
        }
      } else if (rating === 2) {
        // 模糊但后端判定为短间隔复习（N 天后）：移出当前队列，按计划到期再复习。
        setFeedback(`已记录「${label}」→ ${stageLabel(updated.stage)}，${nextReviewText(updated)}，难度系数 ${updated.difficulty.toFixed(2)}`);
      }
      // 认识（rating === 3）且非恢复期确认：不显示已记录提示，按钮下方的 preview 已给出复习预测。
      startedAt.current = Date.now();
      if (requeue) {
        // 重来 / 模糊(隔几个) / 恢复期第 1 次认识：移出队首，插到「隔几个单词」的位置（队首之后第 3 张），当次稍后重学。
        setQueue((items) => {
          const rest = items.filter((item) => item.id !== current.id);
          const insertAt = Math.min(3, rest.length);
          return [...rest.slice(0, insertAt), { ...updated }, ...rest.slice(insertAt)];
        });
        // 已完成数不变：该卡稍后还会再次出现。
        setFlipped(false);
      } else {
        // 认识 / 模糊(短间隔) / 熟悉：立即移出队列，队首指向下一张；队列清空时显示完成状态。
        setQueue((items) => items.filter((item) => item.id !== current.id));
        setDone((value) => value + 1);
        setFlipped(false);
      }
      try {
        const nextQueue = await api.getDailyQueue(learningConfig?.daily_total ?? 30);
        setDailyQueue((prev) => (prev ? { ...prev, completed_today: nextQueue.completed_today } : nextQueue));
      } catch {
        /* 完成数刷新失败不阻断复习流程 */
      }
    } catch (error) {
      setNotice(toUserMessage(error));
    } finally {
      setBusy(false);
    }
  };

  const handleBookmark = async () => {
    if (!current || busy) return;
    setBusy(true);
    try {
      if (current.in_vocabulary) {
        await api.removeFromVocabulary(current.id);
        onNotify("已移出生词本。");
      } else {
        await api.addToVocabulary(current.id);
        onNotify("已加入生词本。");
      }
      setQueue((items) =>
        items.map((item) => (item.id === current.id ? { ...item, in_vocabulary: !item.in_vocabulary } : item)),
      );
    } catch (error) {
      setNotice(toUserMessage(error));
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteRecord = async () => {
    if (!current || busy) return;
    const word = current.word;
    if (!window.confirm(`确定删除「${word}」的学习记录吗？该词将重置为新词，复习历史与生词本记录会被清除。`)) return;
    setBusy(true);
    try {
      await api.deleteLearningRecords(current.id);
      onNotify(`已删除「${word}」的学习记录，该词已重置为新词。`);
      setQueue((items) => items.filter((item) => item.id !== current.id));
      setFlipped(false);
      try {
        const nextQueue = await api.getDailyQueue(learningConfig?.daily_total ?? 30);
        setDailyQueue((prev) => (prev ? { ...prev, completed_today: nextQueue.completed_today } : nextQueue));
      } catch {
        /* 完成数刷新失败不阻断删除流程 */
      }
    } catch (error) {
      setNotice(toUserMessage(error));
    } finally {
      setBusy(false);
    }
  };

  // 剩余需复习 / 需新学：直接从当前队列实时统计，答完一张（非重学）自动减少。
  const remainingReview = queue.filter((card) => card.stage !== "new").length;
  const remainingNew = queue.filter((card) => card.stage === "new").length;

  const progress = { total: done + queue.length, current: Math.min(done + 1, done + queue.length) };
  const progressPercent = progress.total > 0 ? (progress.current / progress.total) * 100 : 0;

  return (
    <div className="learning-page">
      <section className="page-heading learning-heading">
        <div>
          <p className="eyebrow">单词 · M10</p>
          <h1>单词复习</h1>
          <p>间隔重复、词义与语境。按真实记忆反馈推进，不伪造评分。</p>
        </div>
        <div className="learning-heading-stats">
          {learningConfig ? (
            <span><b>{learningConfig.daily_total}</b> 每日学习</span>
          ) : null}
          {dailyQueue ? (
            <span><b>{remainingReview}</b> 需复习</span>
          ) : null}
          {dailyQueue ? (
            <span><b>{remainingNew}</b> 需新学</span>
          ) : null}
          {dailyQueue ? (
            <span><b>{dailyQueue.completed_today}</b> 已完成</span>
          ) : null}
        </div>
      </section>

      {learningConfig && wordbooks.length > 0 ? (
        <section className="daily-plan-bar" aria-label="今日词书计划">
          <span className="daily-plan-label">今日词书</span>
          {wordbooks
            .filter((book) => learningConfig.book_codes.includes(book.code))
            .map((book) => (
              <span key={book.code} className="book-chip">{book.title}</span>
            ))}
          <span className="daily-plan-meta">
            每日学习 {learningConfig.daily_total} ·{" "}
            {learningConfig.selection_mode === "custom" ? "自定义选词" : "随机选词"}
          </span>
        </section>
      ) : null}

      {notice ? <div className="notice-bar">{notice}</div> : null}

      {queue.length === 0 ? (
        <section className="panel learning-empty">
          <BookOpen size={22} />
          <h3>复习队列已清空</h3>
          <p>{notice ? "数据暂不可用。" : "所有单词都已到期排期，先去学习新词或稍后再来。"}</p>
          <button type="button" className="button-secondary" onClick={() => void refresh()}>
            <RotateCcw size={14} /> 重新加载
          </button>
        </section>
      ) : current ? (
        <>
          <section className="learning-progress" aria-label="复习进度">
            <i style={{ width: `${progressPercent}%` }} />
            <span>{progress.current} / {progress.total}</span>
          </section>

          <section className="word-stage" aria-label="单词卡片">
            <button
              type="button"
              className={`word-card ${flipped ? "is-flipped" : ""}`}
              onClick={() => setFlipped((value) => !value)}
              disabled={busy}
              aria-label={flipped ? "显示正面" : "显示背面"}
            >
              <span className="word-card-inner">
                <span className="word-face word-front">
                  <span className="word-flag">{stageLabel(current.stage)} · {nextReviewText(current)}</span>
                  <span className="word-term">{current.word}</span>
                  <span className="word-phonetic">{current.phonetic}</span>
                  <span className="word-hint">点击查看释义</span>
                </span>
                <span className="word-face word-back">
                  <span className="word-flag">释义与例句</span>
                  <span className="word-sense">
                    {current.pos ? <em className="word-pos">{current.pos}</em> : null}
                    <span className="word-sense-meaning">
                      {[current.meaning, ...(senseGroups?.mainExtras ?? []).map((sense) => sense.meaning)]
                        .filter(Boolean)
                        .join("；")}
                    </span>
                  </span>
                  {(senseGroups?.groups ?? []).map((group, index) => (
                    <span className="word-sense" key={`${group.pos}-${index}`}>
                      {group.pos ? <em className="word-pos">{group.pos}</em> : null}
                      <span className="word-sense-meaning">
                        {group.items.map((sense) => sense.meaning).filter(Boolean).join("；")}
                      </span>
                      {(() => {
                        const example = group.items.find((sense) => sense.example_en);
                        return example ? (
                          <span className="word-sense-example">
                            <b>{example.example_en}</b>
                            <span>{example.example_zh}</span>
                          </span>
                        ) : null;
                      })()}
                    </span>
                  ))}
                  <span className="word-example">
                    <b>{current.example_en}</b>
                    <span>{current.example_zh}</span>
                  </span>
                  <span className="word-hint">点击回到正面</span>
                </span>
              </span>
            </button>

            <div className="word-actions">
              <button
                type="button"
                className={`bookmark-toggle ${current.in_vocabulary ? "is-active" : ""}`}
                onClick={() => void handleBookmark()}
                disabled={busy}
              >
                {current.in_vocabulary ? <BookmarkCheck size={16} /> : <Bookmark size={16} />}
                {current.in_vocabulary ? "已在生词本" : "加入生词本"}
              </button>
              <button
                type="button"
                className="icon-button record-delete"
                onClick={() => void handleDeleteRecord()}
                disabled={busy}
                aria-label={`删除 ${current.word} 的学习记录`}
                title="删除学习记录"
              >
                <Trash2 size={16} />
              </button>
            </div>
          </section>

          {feedback ? <div className="feedback-line">{feedback}</div> : null}

          <section className="rating-grid" aria-label="复习评分">
            {ratingOptions(current).map((option) => (
              <button
                type="button"
                key={option.rating}
                className={`rating-button ${option.tone}`}
                onClick={() => void handleRating(option.rating)}
                disabled={busy}
              >
                <b>{option.label}</b>
                <span>{option.hint}</span>
              </button>
            ))}
          </section>
        </>
      ) : null}
    </div>
  );
}
