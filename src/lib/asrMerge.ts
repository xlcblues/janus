/**
 * 流式 ASR 实时回显的增量合并（M26）。
 *
 * Whisper 本身不是增量模型：录音过程中前端每隔约 800ms 把最新整段音频送
 * 给 `transcribe_partial`，得到的是「截止当前」的累计文本。两次轮询之间通
 * 常只有尾部变化，这里取「上一轮文本的最长后缀 ∩ 本轮文本的最长前缀」作为
 * 重叠部分去重，只把新增词追加到已显示的回显上，避免同一句话重复出现。
 *
 * 与后端 `asr.rs::merge_partial_text` 保持同一算法（后端单测已覆盖）。
 */
export function mergePartialTranscript(previous: string, next: string): string {
  const prev = previous.trim();
  const nxt = next.trim();
  if (!nxt) return prev;
  if (!prev) return nxt;

  const prevWords = prev.split(/\s+/);
  const nextWords = nxt.split(/\s+/);
  const max = Math.min(prevWords.length, nextWords.length);

  let overlap = 0;
  for (let candidate = max; candidate >= 1; candidate -= 1) {
    let matches = true;
    for (let index = 0; index < candidate; index += 1) {
      if (prevWords[prevWords.length - candidate + index] !== nextWords[index]) {
        matches = false;
        break;
      }
    }
    if (matches) {
      overlap = candidate;
      break;
    }
  }

  if (overlap === 0) return nxt; // 识别器改口：以最新文本替换
  if (overlap === nextWords.length) return prev; // 没有新词，保持现状
  return `${prev} ${nextWords.slice(overlap).join(" ")}`;
}
