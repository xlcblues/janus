//! M28 学习数据云同步：WebDAV / 自定义 REST 端点上的 JSON 快照推送与拉取。
//!
//! 同步协议（v1）：
//! - 快照文件地址：`{base_url}/janus/snapshot.json`
//! - 请求头：`Authorization: Bearer <token>`
//! - 拉取：GET 快照文件（404 视为首次同步、远端无数据）
//! - 推送：PUT 快照文件（合并后的最新快照）
//!
//! 合并规则：
//! - 状态表（word_states / sentence_states / vocabulary）：按行 LWW，
//!   取 `updated_at` 较新的一方；内容相同则不写；`updated_at` 相同保留本地。
//! - 日志表（study_events / dictation_attempts / speaking_attempts）：
//!   按内容去重合并（同一记录只保留一份），避免跨设备自增 id 冲突。
//! - 状态行引用的内容（单词/句子/片段）在本地缺失时跳过并计数（v1 不同步内容表）。

use crate::db::{self, AppError};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::path::Path;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

pub const SNAPSHOT_VERSION: i64 = 1;

// ---------------------------------------------------------------------------
// 设置
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct SyncSettings {
    pub enabled: bool,
    /// "webdav" | "rest"；两者均为「GET / PUT 一个 JSON 快照文件」，仅作展示区分。
    pub provider: String,
    /// WebDAV 或 REST 服务根地址，快照文件固定为 `{base_url}/janus/snapshot.json`。
    pub base_url: String,
    /// 访问令牌（WebDAV 密码 / REST API Key），仅保存在本地 SQLite。
    pub token: String,
    /// 自动同步开关（v1 提供开关与说明，实际同步由用户点击触发）。
    pub auto_sync: bool,
    /// 本机设备标识（首次保存时自动生成，用于快照归属与日志记录）。
    pub device_id: String,
}

impl Default for SyncSettings {
    fn default() -> Self {
        SyncSettings {
            enabled: false,
            provider: "webdav".to_string(),
            base_url: String::new(),
            token: String::new(),
            auto_sync: false,
            device_id: String::new(),
        }
    }
}

const SYNC_SETTINGS_KEY: &str = "sync_settings";

pub fn read_sync_settings(conn: &Connection) -> Result<SyncSettings, AppError> {
    db::read_setting(conn, SYNC_SETTINGS_KEY)
}

pub fn save_sync_settings(
    conn: &Connection,
    settings: &SyncSettings,
) -> Result<SyncSettings, AppError> {
    let mut next = settings.clone();
    next.base_url = next.base_url.trim().to_string();
    next.token = next.token.trim().to_string();
    if next.device_id.is_empty() {
        next.device_id = generate_device_id();
    }
    db::write_setting(conn, SYNC_SETTINGS_KEY, &next)?;
    Ok(next)
}

fn generate_device_id() -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos() as u64;
    let mut seed = nanos ^ 0x9e37_79b9_7f4a_7c15;
    seed ^= seed << 13;
    seed ^= seed >> 7;
    seed ^= seed << 17;
    format!("{:08x}", seed & 0xffff_ffff)
}

// ---------------------------------------------------------------------------
// 快照行
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WordStateRow {
    pub word_id: i64,
    pub stage: String,
    pub interval_days: i64,
    pub ease: f64,
    pub repetitions: i64,
    pub lapses: i64,
    pub due_at: i64,
    pub last_reviewed_at: Option<i64>,
    pub created_at: i64,
    pub difficulty: f64,
    pub introduced_at: Option<i64>,
    pub mastered_at: Option<i64>,
    pub known_streak: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SentenceStateRow {
    pub sentence_id: i64,
    pub status: String,
    pub attempts: i64,
    pub correct_count: i64,
    pub last_result: Option<i64>,
    pub last_attempted_at: Option<i64>,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VocabularyRow {
    pub word_id: i64,
    pub added_at: i64,
    pub note: String,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StudyEventRow {
    pub id: i64,
    pub kind: String,
    pub ref_id: i64,
    pub result: i64,
    pub rating: Option<i64>,
    pub duration_ms: i64,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DictationAttemptRow {
    pub id: i64,
    pub clip_id: i64,
    pub segment_id: i64,
    pub expected: String,
    pub submitted: String,
    pub correct: i64,
    pub duration_ms: i64,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SpeakingAttemptRow {
    pub id: i64,
    pub clip_id: i64,
    pub segment_id: i64,
    pub expected: String,
    pub transcribed: String,
    pub word_matches: i64,
    pub word_total: i64,
    pub accuracy_percent: i64,
    pub confidence: f64,
    pub low_confidence: i64,
    pub duration_ms: i64,
    pub created_at: i64,
    pub pronunciation_percent: i64,
    pub speech_rate_wpm: f64,
    pub phoneme_detail: String,
    pub phoneme_percent: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SyncSnapshot {
    pub version: i64,
    pub schema_version: i64,
    pub device_id: String,
    pub synced_at: i64,
    pub word_states: Vec<WordStateRow>,
    pub sentence_states: Vec<SentenceStateRow>,
    pub vocabulary: Vec<VocabularyRow>,
    pub study_events: Vec<StudyEventRow>,
    pub dictation_attempts: Vec<DictationAttemptRow>,
    pub speaking_attempts: Vec<SpeakingAttemptRow>,
}
// ---------------------------------------------------------------------------
// 快照构建
// ---------------------------------------------------------------------------

fn query_word_states(conn: &Connection) -> Result<Vec<WordStateRow>, AppError> {
    let mut stmt = conn.prepare(
        "SELECT word_id, stage, interval_days, ease, repetitions, lapses, due_at,
                last_reviewed_at, created_at, difficulty, introduced_at, mastered_at, known_streak,
                MAX(COALESCE(last_reviewed_at, 0), COALESCE(introduced_at, 0),
                    COALESCE(mastered_at, 0), created_at) AS updated_at
         FROM word_states",
    )?;
    let rows = stmt
        .query_map([], |row| {
            Ok(WordStateRow {
                word_id: row.get(0)?,
                stage: row.get(1)?,
                interval_days: row.get(2)?,
                ease: row.get(3)?,
                repetitions: row.get(4)?,
                lapses: row.get(5)?,
                due_at: row.get(6)?,
                last_reviewed_at: row.get(7)?,
                created_at: row.get(8)?,
                difficulty: row.get(9)?,
                introduced_at: row.get(10)?,
                mastered_at: row.get(11)?,
                known_streak: row.get(12)?,
                updated_at: row.get(13)?,
            })
        })?;
        let rows = rows.collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

fn query_sentence_states(conn: &Connection) -> Result<Vec<SentenceStateRow>, AppError> {
    let mut stmt = conn.prepare(
        "SELECT sentence_id, status, attempts, correct_count, last_result, last_attempted_at,
                created_at, MAX(COALESCE(last_attempted_at, 0), created_at) AS updated_at
         FROM sentence_states",
    )?;
    let rows = stmt
        .query_map([], |row| {
            Ok(SentenceStateRow {
                sentence_id: row.get(0)?,
                status: row.get(1)?,
                attempts: row.get(2)?,
                correct_count: row.get(3)?,
                last_result: row.get(4)?,
                last_attempted_at: row.get(5)?,
                created_at: row.get(6)?,
                updated_at: row.get(7)?,
            })
        })?;
        let rows = rows.collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

fn query_vocabulary(conn: &Connection) -> Result<Vec<VocabularyRow>, AppError> {
    let mut stmt = conn.prepare(
        "SELECT word_id, added_at, note, added_at AS updated_at FROM vocabulary",
    )?;
    let rows = stmt
        .query_map([], |row| {
            Ok(VocabularyRow {
                word_id: row.get(0)?,
                added_at: row.get(1)?,
                note: row.get(2)?,
                updated_at: row.get(3)?,
            })
        })?;
        let rows = rows.collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

fn query_study_events(conn: &Connection) -> Result<Vec<StudyEventRow>, AppError> {
    let mut stmt = conn.prepare(
        "SELECT id, kind, ref_id, result, rating, duration_ms, created_at,
                created_at AS updated_at FROM study_events",
    )?;
    let rows = stmt
        .query_map([], |row| {
            Ok(StudyEventRow {
                id: row.get(0)?,
                kind: row.get(1)?,
                ref_id: row.get(2)?,
                result: row.get(3)?,
                rating: row.get(4)?,
                duration_ms: row.get(5)?,
                created_at: row.get(6)?,
                updated_at: row.get(7)?,
            })
        })?;
        let rows = rows.collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

fn query_dictation_attempts(conn: &Connection) -> Result<Vec<DictationAttemptRow>, AppError> {
    let mut stmt = conn.prepare(
        "SELECT id, clip_id, segment_id, expected, submitted, correct, duration_ms, created_at,
                created_at AS updated_at FROM dictation_attempts",
    )?;
    let rows = stmt
        .query_map([], |row| {
            Ok(DictationAttemptRow {
                id: row.get(0)?,
                clip_id: row.get(1)?,
                segment_id: row.get(2)?,
                expected: row.get(3)?,
                submitted: row.get(4)?,
                correct: row.get(5)?,
                duration_ms: row.get(6)?,
                created_at: row.get(7)?,
                updated_at: row.get(8)?,
            })
        })?;
        let rows = rows.collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

fn query_speaking_attempts(conn: &Connection) -> Result<Vec<SpeakingAttemptRow>, AppError> {
    let mut stmt = conn.prepare(
        "SELECT id, clip_id, segment_id, expected, transcribed, word_matches, word_total,
                accuracy_percent, confidence, low_confidence, duration_ms, created_at,
                pronunciation_percent, speech_rate_wpm, phoneme_detail, phoneme_percent,
                created_at AS updated_at FROM speaking_attempts",
    )?;
    let rows = stmt
        .query_map([], |row| {
            Ok(SpeakingAttemptRow {
                id: row.get(0)?,
                clip_id: row.get(1)?,
                segment_id: row.get(2)?,
                expected: row.get(3)?,
                transcribed: row.get(4)?,
                word_matches: row.get(5)?,
                word_total: row.get(6)?,
                accuracy_percent: row.get(7)?,
                confidence: row.get(8)?,
                low_confidence: row.get(9)?,
                duration_ms: row.get(10)?,
                created_at: row.get(11)?,
                pronunciation_percent: row.get(12)?,
                speech_rate_wpm: row.get(13)?,
                phoneme_detail: row.get(14)?,
                phoneme_percent: row.get(15)?,
                updated_at: row.get(16)?,
            })
        })?;
        let rows = rows.collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

/// 构建当前本地库的完整学习数据快照。
pub fn build_snapshot(conn: &Connection, device_id: &str) -> Result<SyncSnapshot, AppError> {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs() as i64;
    Ok(SyncSnapshot {
        version: SNAPSHOT_VERSION,
        schema_version: db::SCHEMA_VERSION,
        device_id: device_id.to_string(),
        synced_at: now,
        word_states: query_word_states(conn)?,
        sentence_states: query_sentence_states(conn)?,
        vocabulary: query_vocabulary(conn)?,
        study_events: query_study_events(conn)?,
        dictation_attempts: query_dictation_attempts(conn)?,
        speaking_attempts: query_speaking_attempts(conn)?,
    })
}

// ---------------------------------------------------------------------------
// 合并
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Action {
    Insert,
    Replace,
    Keep,
    SkipMissing,
}

#[derive(Debug)]
struct Planned<T> {
    action: Action,
    row: Option<T>,
}

#[derive(Debug, Clone, Serialize, Default)]
pub struct MergeReport {
    pub inserted: i64,
    pub replaced: i64,
    pub kept: i64,
    pub skipped_missing_content: i64,
    pub backup_path: Option<String>,
}

/// 内容比较：去掉 `updated_at` 时间戳后逐字段比较。
fn content_same<T: Serialize>(local: &T, remote: &T) -> bool {
    let strip = |value: &serde_json::Value| {
        let mut value = value.clone();
        if let Some(object) = value.as_object_mut() {
            object.remove("updated_at");
        }
        value
    };
    let left = strip(&serde_json::to_value(local).unwrap_or_default());
    let right = strip(&serde_json::to_value(remote).unwrap_or_default());
    left == right
}

fn word_exists(conn: &Connection, word_id: i64) -> Result<bool, AppError> {
    let count: i64 =
        conn.query_row("SELECT COUNT(*) FROM words WHERE id = ?1", [word_id], |row| row.get(0))?;
    Ok(count > 0)
}

fn sentence_exists(conn: &Connection, sentence_id: i64) -> Result<bool, AppError> {
    let count: i64 = conn.query_row(
        "SELECT COUNT(*) FROM sentences WHERE id = ?1",
        [sentence_id],
        |row| row.get(0),
    )?;
    Ok(count > 0)
}

fn segment_exists(conn: &Connection, segment_id: i64) -> Result<bool, AppError> {
    let count: i64 = conn.query_row(
        "SELECT COUNT(*) FROM listening_segments WHERE id = ?1",
        [segment_id],
        |row| row.get(0),
    )?;
    Ok(count > 0)
}

fn fetch_word_state(conn: &Connection, word_id: i64) -> Result<Option<WordStateRow>, AppError> {
    conn.query_row(
        "SELECT word_id, stage, interval_days, ease, repetitions, lapses, due_at,
                last_reviewed_at, created_at, difficulty, introduced_at, mastered_at, known_streak,
                MAX(COALESCE(last_reviewed_at, 0), COALESCE(introduced_at, 0),
                    COALESCE(mastered_at, 0), created_at) AS updated_at
         FROM word_states WHERE word_id = ?1",
        [word_id],
        |row| {
            Ok(WordStateRow {
                word_id: row.get(0)?,
                stage: row.get(1)?,
                interval_days: row.get(2)?,
                ease: row.get(3)?,
                repetitions: row.get(4)?,
                lapses: row.get(5)?,
                due_at: row.get(6)?,
                last_reviewed_at: row.get(7)?,
                created_at: row.get(8)?,
                difficulty: row.get(9)?,
                introduced_at: row.get(10)?,
                mastered_at: row.get(11)?,
                known_streak: row.get(12)?,
                updated_at: row.get(13)?,
            })
        },
    )
    .optional()
    .map_err(AppError::from)
}

fn fetch_sentence_state(
    conn: &Connection,
    sentence_id: i64,
) -> Result<Option<SentenceStateRow>, AppError> {
    conn.query_row(
        "SELECT sentence_id, status, attempts, correct_count, last_result, last_attempted_at,
                created_at, MAX(COALESCE(last_attempted_at, 0), created_at) AS updated_at
         FROM sentence_states WHERE sentence_id = ?1",
        [sentence_id],
        |row| {
            Ok(SentenceStateRow {
                sentence_id: row.get(0)?,
                status: row.get(1)?,
                attempts: row.get(2)?,
                correct_count: row.get(3)?,
                last_result: row.get(4)?,
                last_attempted_at: row.get(5)?,
                created_at: row.get(6)?,
                updated_at: row.get(7)?,
            })
        },
    )
    .optional()
    .map_err(AppError::from)
}

fn fetch_vocabulary(conn: &Connection, word_id: i64) -> Result<Option<VocabularyRow>, AppError> {
    conn.query_row(
        "SELECT word_id, added_at, note, added_at AS updated_at FROM vocabulary WHERE word_id = ?1",
        [word_id],
        |row| {
            Ok(VocabularyRow {
                word_id: row.get(0)?,
                added_at: row.get(1)?,
                note: row.get(2)?,
                updated_at: row.get(3)?,
            })
        },
    )
    .optional()
    .map_err(AppError::from)
}

fn plan_word_states(
    conn: &Connection,
    remote: &[WordStateRow],
) -> Result<Vec<Planned<WordStateRow>>, AppError> {
    let mut plans = Vec::with_capacity(remote.len());
    for row in remote {
        if !word_exists(conn, row.word_id)? {
            plans.push(Planned { action: Action::SkipMissing, row: None });
            continue;
        }
        match fetch_word_state(conn, row.word_id)? {
            None => plans.push(Planned { action: Action::Insert, row: Some(row.clone()) }),
            Some(local) => {
                let action = if content_same(&local, row) {
                    Action::Keep
                } else if row.updated_at > local.updated_at {
                    Action::Replace
                } else {
                    Action::Keep
                };
                plans.push(Planned { action, row: (action == Action::Replace).then(|| row.clone()) });
            }
        }
    }
    Ok(plans)
}

fn plan_sentence_states(
    conn: &Connection,
    remote: &[SentenceStateRow],
) -> Result<Vec<Planned<SentenceStateRow>>, AppError> {
    let mut plans = Vec::with_capacity(remote.len());
    for row in remote {
        if !sentence_exists(conn, row.sentence_id)? {
            plans.push(Planned { action: Action::SkipMissing, row: None });
            continue;
        }
        match fetch_sentence_state(conn, row.sentence_id)? {
            None => plans.push(Planned { action: Action::Insert, row: Some(row.clone()) }),
            Some(local) => {
                let action = if content_same(&local, row) {
                    Action::Keep
                } else if row.updated_at > local.updated_at {
                    Action::Replace
                } else {
                    Action::Keep
                };
                plans.push(Planned { action, row: (action == Action::Replace).then(|| row.clone()) });
            }
        }
    }
    Ok(plans)
}

fn plan_vocabulary(
    conn: &Connection,
    remote: &[VocabularyRow],
) -> Result<Vec<Planned<VocabularyRow>>, AppError> {
    let mut plans = Vec::with_capacity(remote.len());
    for row in remote {
        if !word_exists(conn, row.word_id)? {
            plans.push(Planned { action: Action::SkipMissing, row: None });
            continue;
        }
        match fetch_vocabulary(conn, row.word_id)? {
            None => plans.push(Planned { action: Action::Insert, row: Some(row.clone()) }),
            Some(local) => {
                let action = if content_same(&local, row) {
                    Action::Keep
                } else if row.updated_at > local.updated_at {
                    Action::Replace
                } else {
                    Action::Keep
                };
                plans.push(Planned { action, row: (action == Action::Replace).then(|| row.clone()) });
            }
        }
    }
    Ok(plans)
}

// ---------------------------------------------------------------------------
// 日志表：按内容签名去重合并
// ---------------------------------------------------------------------------

fn event_signature(row: &StudyEventRow) -> String {
    event_sig(&row.kind, row.ref_id, row.result, row.rating, row.duration_ms, row.created_at)
}

fn event_sig(
    kind: &str,
    ref_id: i64,
    result: i64,
    rating: Option<i64>,
    duration_ms: i64,
    created_at: i64,
) -> String {
    serde_json::json!({
        "kind": kind,
        "ref_id": ref_id,
        "result": result,
        "rating": rating,
        "duration_ms": duration_ms,
        "created_at": created_at,
    })
    .to_string()
}

fn dictation_signature(row: &DictationAttemptRow) -> String {
    serde_json::json!({
        "clip_id": row.clip_id,
        "segment_id": row.segment_id,
        "expected": row.expected,
        "submitted": row.submitted,
        "correct": row.correct,
        "duration_ms": row.duration_ms,
        "created_at": row.created_at,
    })
    .to_string()
}

fn speaking_signature(row: &SpeakingAttemptRow) -> String {
    serde_json::json!({
        "clip_id": row.clip_id,
        "segment_id": row.segment_id,
        "expected": row.expected,
        "transcribed": row.transcribed,
        "word_matches": row.word_matches,
        "word_total": row.word_total,
        "accuracy_percent": row.accuracy_percent,
        "confidence": row.confidence,
        "low_confidence": row.low_confidence,
        "duration_ms": row.duration_ms,
        "created_at": row.created_at,
        "pronunciation_percent": row.pronunciation_percent,
        "speech_rate_wpm": row.speech_rate_wpm,
        "phoneme_detail": row.phoneme_detail,
        "phoneme_percent": row.phoneme_percent,
    })
    .to_string()
}

fn local_event_signatures(conn: &Connection) -> Result<HashSet<String>, AppError> {
    let mut stmt = conn.prepare(
        "SELECT kind, ref_id, result, rating, duration_ms, created_at FROM study_events",
    )?;
    let mut out = HashSet::new();
    let mut rows = stmt.query([])?;
    while let Some(row) = rows.next()? {
        out.insert(event_sig(
            &row.get::<_, String>(0)?,
            row.get(1)?,
            row.get(2)?,
            row.get(3)?,
            row.get(4)?,
            row.get(5)?,
        ));
    }
    Ok(out)
}

fn local_dictation_signatures(conn: &Connection) -> Result<HashSet<String>, AppError> {
    let mut stmt = conn.prepare(
        "SELECT clip_id, segment_id, expected, submitted, correct, duration_ms, created_at
         FROM dictation_attempts",
    )?;
    let mut out = HashSet::new();
    let mut rows = stmt.query([])?;
    while let Some(row) = rows.next()? {
        out.insert(serde_json::json!({
            "clip_id": row.get::<_, i64>(0)?,
            "segment_id": row.get::<_, i64>(1)?,
            "expected": row.get::<_, String>(2)?,
            "submitted": row.get::<_, String>(3)?,
            "correct": row.get::<_, i64>(4)?,
            "duration_ms": row.get::<_, i64>(5)?,
            "created_at": row.get::<_, i64>(6)?,
        })
        .to_string());
    }
    Ok(out)
}

fn local_speaking_signatures(conn: &Connection) -> Result<HashSet<String>, AppError> {
    let mut stmt = conn.prepare(
        "SELECT clip_id, segment_id, expected, transcribed, word_matches, word_total,
                accuracy_percent, confidence, low_confidence, duration_ms, created_at,
                pronunciation_percent, speech_rate_wpm, phoneme_detail, phoneme_percent
         FROM speaking_attempts",
    )?;
    let mut out = HashSet::new();
    let mut rows = stmt.query([])?;
    while let Some(row) = rows.next()? {
        out.insert(serde_json::json!({
            "clip_id": row.get::<_, i64>(0)?,
            "segment_id": row.get::<_, i64>(1)?,
            "expected": row.get::<_, String>(2)?,
            "transcribed": row.get::<_, String>(3)?,
            "word_matches": row.get::<_, i64>(4)?,
            "word_total": row.get::<_, i64>(5)?,
            "accuracy_percent": row.get::<_, i64>(6)?,
            "confidence": row.get::<_, f64>(7)?,
            "low_confidence": row.get::<_, i64>(8)?,
            "duration_ms": row.get::<_, i64>(9)?,
            "created_at": row.get::<_, i64>(10)?,
            "pronunciation_percent": row.get::<_, i64>(11)?,
            "speech_rate_wpm": row.get::<_, f64>(12)?,
            "phoneme_detail": row.get::<_, String>(13)?,
            "phoneme_percent": row.get::<_, i64>(14)?,
        })
        .to_string());
    }
    Ok(out)
}

fn plan_events(
    conn: &Connection,
    remote: &[StudyEventRow],
) -> Result<Vec<Planned<StudyEventRow>>, AppError> {
    let local = local_event_signatures(conn)?;
    let mut seen = HashSet::new();
    let mut plans = Vec::new();
    for row in remote {
        let signature = event_signature(row);
        if local.contains(&signature) || !seen.insert(signature) {
            continue;
        }
        plans.push(Planned { action: Action::Insert, row: Some(row.clone()) });
    }
    Ok(plans)
}

fn plan_dictation(
    conn: &Connection,
    remote: &[DictationAttemptRow],
) -> Result<Vec<Planned<DictationAttemptRow>>, AppError> {
    let local = local_dictation_signatures(conn)?;
    let mut seen = HashSet::new();
    let mut plans = Vec::new();
    for row in remote {
        let signature = dictation_signature(row);
        if local.contains(&signature) || !seen.insert(signature) {
            continue;
        }
        if !segment_exists(conn, row.segment_id)? {
            plans.push(Planned { action: Action::SkipMissing, row: None });
            continue;
        }
        plans.push(Planned { action: Action::Insert, row: Some(row.clone()) });
    }
    Ok(plans)
}

fn plan_speaking(
    conn: &Connection,
    remote: &[SpeakingAttemptRow],
) -> Result<Vec<Planned<SpeakingAttemptRow>>, AppError> {
    let local = local_speaking_signatures(conn)?;
    let mut seen = HashSet::new();
    let mut plans = Vec::new();
    for row in remote {
        let signature = speaking_signature(row);
        if local.contains(&signature) || !seen.insert(signature) {
            continue;
        }
        if !segment_exists(conn, row.segment_id)? {
            plans.push(Planned { action: Action::SkipMissing, row: None });
            continue;
        }
        plans.push(Planned { action: Action::Insert, row: Some(row.clone()) });
    }
    Ok(plans)
}

// ---------------------------------------------------------------------------
// 应用与合并入口
// ---------------------------------------------------------------------------

/// 发生 Replace 时先备份整个本地库，防止云端数据覆盖造成不可恢复的丢失。
fn create_backup(conn: &Connection, backup_dir: &Path) -> Result<String, AppError> {
    std::fs::create_dir_all(backup_dir)?;
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();
    let path = backup_dir.join(format!("janus-sync-conflict-{stamp}.db"));
    let mut destination = rusqlite::Connection::open(&path)?;
    let backup = rusqlite::backup::Backup::new(conn, &mut destination)?;
    backup.run_to_completion(32, Duration::from_millis(10), None)?;
    Ok(path.to_string_lossy().to_string())
}

fn apply_word_states(
    conn: &Connection,
    plans: &[Planned<WordStateRow>],
    report: &mut MergeReport,
) -> Result<(), AppError> {
    for plan in plans {
        match plan.action {
            Action::Insert => {
                if let Some(row) = &plan.row {
                    conn.execute(
                        "INSERT OR IGNORE INTO word_states
                         (word_id, stage, interval_days, ease, repetitions, lapses, due_at,
                          last_reviewed_at, created_at, difficulty, introduced_at, mastered_at,
                          known_streak)
                         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)",
                        params![
                            row.word_id, row.stage, row.interval_days, row.ease, row.repetitions,
                            row.lapses, row.due_at, row.last_reviewed_at, row.created_at,
                            row.difficulty, row.introduced_at, row.mastered_at, row.known_streak
                        ],
                    )?;
                    report.inserted += 1;
                }
            }
            Action::Replace => {
                if let Some(row) = &plan.row {
                    conn.execute(
                        "UPDATE word_states SET stage = ?2, interval_days = ?3, ease = ?4,
                         repetitions = ?5, lapses = ?6, due_at = ?7, last_reviewed_at = ?8,
                         created_at = ?9, difficulty = ?10, introduced_at = ?11,
                         mastered_at = ?12, known_streak = ?13 WHERE word_id = ?1",
                        params![
                            row.word_id, row.stage, row.interval_days, row.ease, row.repetitions,
                            row.lapses, row.due_at, row.last_reviewed_at, row.created_at,
                            row.difficulty, row.introduced_at, row.mastered_at, row.known_streak
                        ],
                    )?;
                    report.replaced += 1;
                }
            }
            Action::Keep => report.kept += 1,
            Action::SkipMissing => report.skipped_missing_content += 1,
        }
    }
    Ok(())
}

fn apply_sentence_states(
    conn: &Connection,
    plans: &[Planned<SentenceStateRow>],
    report: &mut MergeReport,
) -> Result<(), AppError> {
    for plan in plans {
        match plan.action {
            Action::Insert => {
                if let Some(row) = &plan.row {
                    conn.execute(
                        "INSERT OR IGNORE INTO sentence_states
                         (sentence_id, status, attempts, correct_count, last_result,
                          last_attempted_at, created_at)
                         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                        params![
                            row.sentence_id, row.status, row.attempts, row.correct_count,
                            row.last_result, row.last_attempted_at, row.created_at
                        ],
                    )?;
                    report.inserted += 1;
                }
            }
            Action::Replace => {
                if let Some(row) = &plan.row {
                    conn.execute(
                        "UPDATE sentence_states SET status = ?2, attempts = ?3,
                         correct_count = ?4, last_result = ?5, last_attempted_at = ?6,
                         created_at = ?7 WHERE sentence_id = ?1",
                        params![
                            row.sentence_id, row.status, row.attempts, row.correct_count,
                            row.last_result, row.last_attempted_at, row.created_at
                        ],
                    )?;
                    report.replaced += 1;
                }
            }
            Action::Keep => report.kept += 1,
            Action::SkipMissing => report.skipped_missing_content += 1,
        }
    }
    Ok(())
}

fn apply_vocabulary(
    conn: &Connection,
    plans: &[Planned<VocabularyRow>],
    report: &mut MergeReport,
) -> Result<(), AppError> {
    for plan in plans {
        match plan.action {
            Action::Insert => {
                if let Some(row) = &plan.row {
                    conn.execute(
                        "INSERT OR IGNORE INTO vocabulary (word_id, added_at, note)
                         VALUES (?1, ?2, ?3)",
                        params![row.word_id, row.added_at, row.note],
                    )?;
                    report.inserted += 1;
                }
            }
            Action::Replace => {
                if let Some(row) = &plan.row {
                    conn.execute(
                        "UPDATE vocabulary SET added_at = ?2, note = ?3 WHERE word_id = ?1",
                        params![row.word_id, row.added_at, row.note],
                    )?;
                    report.replaced += 1;
                }
            }
            Action::Keep => report.kept += 1,
            Action::SkipMissing => report.skipped_missing_content += 1,
        }
    }
    Ok(())
}

fn apply_events(
    conn: &Connection,
    plans: &[Planned<StudyEventRow>],
    report: &mut MergeReport,
) -> Result<(), AppError> {
    for plan in plans {
        if let Some(row) = &plan.row {
            conn.execute(
                "INSERT INTO study_events (kind, ref_id, result, rating, duration_ms, created_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                params![row.kind, row.ref_id, row.result, row.rating, row.duration_ms, row.created_at],
            )?;
            report.inserted += 1;
        }
    }
    Ok(())
}

fn apply_dictation(
    conn: &Connection,
    plans: &[Planned<DictationAttemptRow>],
    report: &mut MergeReport,
) -> Result<(), AppError> {
    for plan in plans {
        if plan.action == Action::SkipMissing {
            report.skipped_missing_content += 1;
        }
        if let Some(row) = &plan.row {
            conn.execute(
                "INSERT INTO dictation_attempts
                 (clip_id, segment_id, expected, submitted, correct, duration_ms, created_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                params![
                    row.clip_id, row.segment_id, row.expected, row.submitted, row.correct,
                    row.duration_ms, row.created_at
                ],
            )?;
            report.inserted += 1;
        }
    }
    Ok(())
}

fn apply_speaking(
    conn: &Connection,
    plans: &[Planned<SpeakingAttemptRow>],
    report: &mut MergeReport,
) -> Result<(), AppError> {
    for plan in plans {
        if plan.action == Action::SkipMissing {
            report.skipped_missing_content += 1;
        }
        if let Some(row) = &plan.row {
            conn.execute(
                "INSERT INTO speaking_attempts
                 (clip_id, segment_id, expected, transcribed, word_matches, word_total,
                  accuracy_percent, confidence, low_confidence, duration_ms, created_at,
                  pronunciation_percent, speech_rate_wpm, phoneme_detail, phoneme_percent)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)",
                params![
                    row.clip_id, row.segment_id, row.expected, row.transcribed, row.word_matches,
                    row.word_total, row.accuracy_percent, row.confidence, row.low_confidence,
                    row.duration_ms, row.created_at, row.pronunciation_percent, row.speech_rate_wpm,
                    row.phoneme_detail, row.phoneme_percent
                ],
            )?;
            report.inserted += 1;
        }
    }
    Ok(())
}

/// 将远端快照合并进本地库，返回逐类行数报告。所有决策先规划、再统一事务应用；
/// 若存在 Replace，会先把本地库完整备份到 `backup_dir`。
pub fn merge_snapshot(
    conn: &mut Connection,
    remote: SyncSnapshot,
    backup_dir: &Path,
) -> Result<MergeReport, AppError> {
    let mut report = MergeReport::default();

    let word_plans = plan_word_states(conn, &remote.word_states)?;
    let sentence_plans = plan_sentence_states(conn, &remote.sentence_states)?;
    let vocab_plans = plan_vocabulary(conn, &remote.vocabulary)?;
    let event_plans = plan_events(conn, &remote.study_events)?;
    let dictation_plans = plan_dictation(conn, &remote.dictation_attempts)?;
    let speaking_plans = plan_speaking(conn, &remote.speaking_attempts)?;

    let has_replace = word_plans.iter().any(|plan| plan.action == Action::Replace)
        || sentence_plans.iter().any(|plan| plan.action == Action::Replace)
        || vocab_plans.iter().any(|plan| plan.action == Action::Replace);
    if has_replace {
        report.backup_path = Some(create_backup(conn, backup_dir)?);
    }

    let tx = conn.transaction()?;
    apply_word_states(&tx, &word_plans, &mut report)?;
    apply_sentence_states(&tx, &sentence_plans, &mut report)?;
    apply_vocabulary(&tx, &vocab_plans, &mut report)?;
    apply_events(&tx, &event_plans, &mut report)?;
    apply_dictation(&tx, &dictation_plans, &mut report)?;
    apply_speaking(&tx, &speaking_plans, &mut report)?;
    tx.commit()?;
    Ok(report)
}

// ---------------------------------------------------------------------------
// HTTP 传输
// ---------------------------------------------------------------------------

const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const READ_TIMEOUT: Duration = Duration::from_secs(45);

fn build_agent() -> ureq::Agent {
    ureq::AgentBuilder::new()
        .timeout_connect(CONNECT_TIMEOUT)
        .timeout_read(READ_TIMEOUT)
        .timeout_write(READ_TIMEOUT)
        .build()
}

fn snapshot_url(base_url: &str) -> String {
    let base = base_url.trim().trim_end_matches('/');
    format!("{base}/janus/snapshot.json")
}

fn bearer(token: &str) -> String {
    format!("Bearer {}", token.trim())
}

#[derive(Debug, Clone, Serialize)]
pub struct SyncReport {
    pub device_id: String,
    pub merge: MergeReport,
    pub pushed: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct SyncTestResult {
    pub ok: bool,
    pub latency_ms: i64,
    pub message: String,
}

/// 拉取远端快照；404 表示首次同步、远端尚无数据，返回 None。
pub fn pull_snapshot(settings: &SyncSettings) -> Result<Option<SyncSnapshot>, String> {
    let agent = build_agent();
    let url = snapshot_url(&settings.base_url);
    let request = agent.get(&url).set("Authorization", &bearer(&settings.token));
    match request.call() {
        Ok(response) => {
            let body = response
                .into_string()
                .map_err(|error| format!("读取同步数据失败。（{error}）"))?;
            serde_json::from_str(&body)
                .map(Some)
                .map_err(|error| format!("远端快照格式不正确。（{error}）"))
        }
        Err(ureq::Error::Status(404, _)) => Ok(None),
        Err(ureq::Error::Status(code, response)) => {
            let detail = response.into_string().unwrap_or_default();
            Err(map_sync_http_error(code, &detail))
        }
        Err(ureq::Error::Transport(transport)) => Err(format!(
            "网络连接失败，请检查地址与网络后重试。（{transport}）"
        )),
    }
}

/// 推送合并后的最新快照到远端（PUT 创建或覆盖快照文件）。
pub fn push_snapshot(settings: &SyncSettings, snapshot: &SyncSnapshot) -> Result<(), String> {
    let agent = build_agent();
    let url = snapshot_url(&settings.base_url);
    let body = serde_json::to_string(snapshot)
        .map_err(|error| format!("生成同步快照失败。（{error}）"))?;
    let request = agent
        .put(&url)
        .set("Authorization", &bearer(&settings.token))
        .set("Content-Type", "application/json");
    match request.send_string(&body) {
        Ok(_) => Ok(()),
        Err(ureq::Error::Status(code, response)) => {
            let detail = response.into_string().unwrap_or_default();
            Err(map_sync_http_error(code, &detail))
        }
        Err(ureq::Error::Transport(transport)) => Err(format!(
            "网络连接失败，请检查地址与网络后重试。（{transport}）"
        )),
    }
}

/// 连接探测：拉取一次快照（允许 404），成功即可读写。
pub fn test_sync_connection(settings: &SyncSettings) -> SyncTestResult {
    let started = Instant::now();
    match pull_snapshot(settings) {
        Ok(_) => SyncTestResult {
            ok: true,
            latency_ms: started.elapsed().as_millis() as i64,
            message: "连接成功，可以正常读写快照。".to_string(),
        },
        Err(message) => SyncTestResult {
            ok: false,
            latency_ms: started.elapsed().as_millis() as i64,
            message,
        },
    }
}

fn map_sync_http_error(code: u16, detail: &str) -> String {
    let detail = if detail.trim().is_empty() {
        String::new()
    } else {
        format!(
            "（{}）",
            detail.chars().take(120).collect::<String>()
        )
    };
    match code {
        401 | 403 => format!("认证失败，请检查访问令牌。{detail}"),
        404 => format!("远端未找到快照文件，请检查同步地址是否正确。{detail}"),
        405 => format!("服务器不允许写入，请确认端点支持 WebDAV/REST 上传。{detail}"),
        408 | 429 => format!("请求过于频繁或超时，请稍后重试。{detail}"),
        500..=599 => format!("服务器错误，请稍后重试。{detail}"),
        _ => format!("同步请求失败（HTTP {code}）。{detail}"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::{TcpListener, TcpStream};
    use std::sync::{Arc, Mutex};
    use std::thread;

    fn open_db() -> Connection {
        db::open_in_memory().unwrap()
    }

    fn insert_sentence(conn: &Connection, id: i64) {
        conn.execute(
            "INSERT INTO sentences (id, en, zh) VALUES (?1, 'Hello.', '你好。')",
            [id],
        )
        .unwrap();
    }

    fn insert_word(conn: &Connection, id: i64) {
        conn.execute(
            "INSERT INTO words (id, word, phonetic, meaning, example_en, example_zh, level)
             VALUES (?1, ?2, '/f/', '新的', 'A fresh start.', '新的开始。', 'a1')",
            params![id, format!("fresh-{id}")],
        )
        .unwrap();
    }

    fn insert_clip_and_segment(conn: &Connection, clip_id: i64, segment_id: i64) {
        conn.execute(
            "INSERT INTO listening_clips (title, lang, source, file_name, duration_ms,
                                          segment_count, created_at)
             VALUES ('clip', 'en', 'import', '', 1000, 1, 1)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO listening_segments (id, clip_id, seq, text_en, text_zh, start_ms, end_ms)
             VALUES (?1, ?2, 1, 'Hello.', '', 0, 1000)",
            params![segment_id, clip_id],
        )
        .unwrap();
    }

    fn ws_row(word_id: i64, updated_at: i64) -> WordStateRow {
        WordStateRow {
            word_id,
            stage: "review".to_string(),
            interval_days: 1,
            ease: 2.5,
            repetitions: 1,
            lapses: 0,
            due_at: 100,
            last_reviewed_at: Some(updated_at),
            created_at: updated_at,
            difficulty: 1.0,
            introduced_at: Some(updated_at),
            mastered_at: None,
            known_streak: 1,
            updated_at,
        }
    }

    fn insert_ws(conn: &Connection, row: &WordStateRow) {
        conn.execute(
            "INSERT OR REPLACE INTO word_states
             (word_id, stage, interval_days, ease, repetitions, lapses, due_at,
              last_reviewed_at, created_at, difficulty, introduced_at, mastered_at, known_streak)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)",
            params![
                row.word_id, row.stage, row.interval_days, row.ease, row.repetitions, row.lapses,
                row.due_at, row.last_reviewed_at, row.created_at, row.difficulty, row.introduced_at,
                row.mastered_at, row.known_streak
            ],
        )
        .unwrap();
    }

    fn settings(base_url: &str) -> SyncSettings {
        SyncSettings {
            enabled: true,
            provider: "webdav".to_string(),
            base_url: base_url.to_string(),
            token: "tok".to_string(),
            auto_sync: false,
            device_id: "dev-1".to_string(),
        }
    }

    fn empty_snapshot() -> SyncSnapshot {
        SyncSnapshot {
            version: SNAPSHOT_VERSION,
            schema_version: db::SCHEMA_VERSION,
            device_id: "dev-remote".to_string(),
            synced_at: 1,
            word_states: vec![],
            sentence_states: vec![],
            vocabulary: vec![],
            study_events: vec![],
            dictation_attempts: vec![],
            speaking_attempts: vec![],
        }
    }

    fn snapshot_json() -> String {
        serde_json::to_string(&empty_snapshot()).unwrap()
    }

    fn temp_dir(name: &str) -> std::path::PathBuf {
        std::env::temp_dir().join(format!("janus-sync-test-{}-{}", std::process::id(), name))
    }

    /// Minimal mock sync server. Each accepted connection pops one response
    /// from the queue; the final response is reused for any extra connections.
    fn spawn_mock(responses: Vec<(u16, String)>) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let base_url = format!("http://127.0.0.1:{}", addr.port());
        let queue = Arc::new(Mutex::new(responses));
        thread::spawn(move || {
            for stream in listener.incoming() {
                if let Ok(mut stream) = stream {
                    let _ = read_full_request(&mut stream);
                    let mut queue = queue.lock().unwrap();
                    let (status, body) = if queue.is_empty() {
                        (500, String::from("{}"))
                    } else if queue.len() == 1 {
                        queue[0].clone()
                    } else {
                        queue.remove(0)
                    };
                    let reason = if status == 200 { "OK" } else { "Error" };
                    let header = format!(
                        "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        body.len()
                    );
                    let _ = stream.write_all(header.as_bytes());
                    let _ = stream.write_all(body.as_bytes());
                }
            }
        });
        base_url
    }

    /// Like `spawn_mock`, but also records each request for assertions.
    fn spawn_mock_capture(responses: Vec<(u16, String)>) -> (String, Arc<Mutex<String>>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let base_url = format!("http://127.0.0.1:{}", addr.port());
        let queue = Arc::new(Mutex::new(responses));
        let captured = Arc::new(Mutex::new(String::new()));
        let captured_for_thread = captured.clone();
        thread::spawn(move || {
            for stream in listener.incoming() {
                if let Ok(mut stream) = stream {
                    let request = read_full_request(&mut stream);
                    *captured_for_thread.lock().unwrap() = request;
                    let mut queue = queue.lock().unwrap();
                    let (status, body) = if queue.is_empty() {
                        (500, String::from("{}"))
                    } else if queue.len() == 1 {
                        queue[0].clone()
                    } else {
                        queue.remove(0)
                    };
                    let reason = if status == 200 { "OK" } else { "Error" };
                    let header = format!(
                        "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        body.len()
                    );
                    let _ = stream.write_all(header.as_bytes());
                    let _ = stream.write_all(body.as_bytes());
                }
            }
        });
        (base_url, captured)
    }

    /// Read until the full HTTP request (headers + Content-Length body) is
    /// consumed so the connection is not closed with unread data.
    fn read_full_request(stream: &mut TcpStream) -> String {
        let mut data = Vec::new();
        let mut buffer = [0u8; 4096];
        loop {
            match stream.read(&mut buffer) {
                Ok(0) => break,
                Ok(n) => data.extend_from_slice(&buffer[..n]),
                Err(_) => break,
            }
            let text = String::from_utf8_lossy(&data);
            if let Some(end) = text.find("\r\n\r\n") {
                let head = &text[..end];
                let mut length = None;
                for line in head.split("\r\n") {
                    let lower = line.to_ascii_lowercase();
                    if let Some(rest) = lower.strip_prefix("content-length:") {
                        length = rest.trim().parse::<usize>().ok();
                    }
                }
                if let Some(len) = length {
                    if data.len() >= end + 4 + len {
                        break;
                    }
                } else {
                    break;
                }
            }
        }
        String::from_utf8_lossy(&data).to_string()
    }

    #[test]
    fn settings_roundtrip_generates_device_id() {
        let conn = open_db();
        let saved = save_sync_settings(&conn, &SyncSettings::default()).unwrap();
        assert!(!saved.device_id.is_empty(), "device_id should be auto-generated");
        let read = read_sync_settings(&conn).unwrap();
        assert_eq!(read.device_id, saved.device_id);
        assert_eq!(read.base_url, "");
    }

    #[test]
    fn build_snapshot_reads_learning_tables() {
        let conn = open_db();
        insert_ws(&conn, &ws_row(1, 200));
        insert_sentence(&conn, 100);
        conn.execute(
            "INSERT INTO sentence_states (sentence_id, status, attempts, correct_count,
                                          last_result, last_attempted_at, created_at)
             VALUES (100, 'learning', 2, 1, 1, 300, 300)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO vocabulary (word_id, added_at, note) VALUES (1, 400, 'note')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO study_events (kind, ref_id, result, rating, duration_ms, created_at)
             VALUES ('word', 1, 3, 3, 5000, 500)",
            [],
        )
        .unwrap();
        insert_clip_and_segment(&conn, 1, 1);
        conn.execute(
            "INSERT INTO dictation_attempts (clip_id, segment_id, expected, submitted, correct,
                                             duration_ms, created_at)
             VALUES (1, 1, 'Hello.', 'hello', 0, 6000, 600)",
            [],
        )
        .unwrap();

        let snap = build_snapshot(&conn, "dev").unwrap();
        assert_eq!(snap.device_id, "dev");
        assert_eq!(snap.version, SNAPSHOT_VERSION);
        assert!(snap.word_states.iter().any(|w| w.word_id == 1 && w.updated_at == 200));
        assert!(snap.sentence_states.iter().any(|s| s.sentence_id == 100 && s.updated_at == 300));
        assert!(snap.vocabulary.iter().any(|v| v.word_id == 1 && v.note == "note"));
        assert_eq!(snap.study_events.len(), 1);
        assert_eq!(snap.dictation_attempts.len(), 1);
        assert!(snap.dictation_attempts[0].expected.contains("Hello"));
    }

    #[test]
    fn merge_word_states_lww_replace_and_backup() {
        let dir = temp_dir("replace");
        let mut conn = open_db();
        insert_ws(&conn, &ws_row(1, 100));
        let mut snap = empty_snapshot();
        let mut remote = ws_row(1, 200);
        remote.stage = "mastered".to_string();
        remote.mastered_at = Some(200);
        snap.word_states.push(remote);

        let report = merge_snapshot(&mut conn, snap, &dir).unwrap();
        assert_eq!(report.replaced, 1);
        assert!(report.backup_path.is_some(), "replace should trigger a backup");
        let backup = report.backup_path.as_ref().unwrap();
        assert!(Path::new(backup).exists(), "backup file should exist");

        let stage: String =
            conn.query_row("SELECT stage FROM word_states WHERE word_id = 1", [], |row| row.get(0))
                .unwrap();
        assert_eq!(stage, "mastered");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn merge_keeps_newer_local() {
        let dir = temp_dir("keep");
        let mut conn = open_db();
        insert_ws(&conn, &ws_row(1, 300));
        let mut snap = empty_snapshot();
        snap.word_states.push(ws_row(1, 200));

        let report = merge_snapshot(&mut conn, snap, &dir).unwrap();
        assert_eq!(report.kept, 1);
        assert_eq!(report.replaced, 0);
        assert!(report.backup_path.is_none());
        let interval: i64 = conn
            .query_row("SELECT interval_days FROM word_states WHERE word_id = 1", [], |row| row.get(0))
            .unwrap();
        assert_eq!(interval, 1);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn merge_inserts_new_word_state() {
        let dir = temp_dir("insert");
        let mut conn = open_db();
        insert_word(&conn, 9_999_999);
        let mut snap = empty_snapshot();
        snap.word_states.push(ws_row(9_999_999, 200));

        let report = merge_snapshot(&mut conn, snap, &dir).unwrap();
        assert_eq!(report.inserted, 1);
        assert_eq!(report.replaced, 0);
        let count: i64 = conn
            .query_row("SELECT COUNT(*) FROM word_states WHERE word_id = 9999999", [], |row| row.get(0))
            .unwrap();
        assert_eq!(count, 1);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn merge_skips_missing_word() {
        let dir = temp_dir("skip");
        let mut conn = open_db();
        let mut snap = empty_snapshot();
        snap.word_states.push(ws_row(999_999, 200));

        let report = merge_snapshot(&mut conn, snap, &dir).unwrap();
        assert_eq!(report.skipped_missing_content, 1);
        assert_eq!(report.inserted, 0);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn merge_events_dedupes_by_content() {
        let dir = temp_dir("events");
        let mut conn = open_db();
        conn.execute(
            "INSERT INTO study_events (kind, ref_id, result, rating, duration_ms, created_at)
             VALUES ('word', 1, 3, 3, 5000, 500)",
            [],
        )
        .unwrap();

        let mut snap = empty_snapshot();
        let first = StudyEventRow {
            id: 999,
            kind: "word".to_string(),
            ref_id: 1,
            result: 3,
            rating: Some(3),
            duration_ms: 5000,
            created_at: 500,
            updated_at: 500,
        };
        let mut second = first.clone();
        second.id = 1000;
        second.created_at = 501;
        second.updated_at = 501;
        snap.study_events.push(first);
        snap.study_events.push(second);

        let report = merge_snapshot(&mut conn, snap, &dir).unwrap();
        assert_eq!(report.inserted, 1, "only the unseen event should be inserted");
        let count: i64 = conn
            .query_row("SELECT COUNT(*) FROM study_events", [], |row| row.get(0))
            .unwrap();
        assert_eq!(count, 2);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn merge_skips_dictation_with_missing_segment() {
        let dir = temp_dir("dict");
        let mut conn = open_db();
        let mut snap = empty_snapshot();
        snap.dictation_attempts.push(DictationAttemptRow {
            id: 1,
            clip_id: 1,
            segment_id: 999_999,
            expected: "Hello.".to_string(),
            submitted: "hello".to_string(),
            correct: 0,
            duration_ms: 1000,
            created_at: 10,
            updated_at: 10,
        });

        let report = merge_snapshot(&mut conn, snap, &dir).unwrap();
        assert_eq!(report.skipped_missing_content, 1);
        assert_eq!(report.inserted, 0);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn merge_inserts_speaking_when_segment_exists() {
        let dir = temp_dir("speak");
        let mut conn = open_db();
        insert_clip_and_segment(&conn, 1, 1);
        let mut snap = empty_snapshot();
        snap.speaking_attempts.push(SpeakingAttemptRow {
            id: 1,
            clip_id: 1,
            segment_id: 1,
            expected: "Hello.".to_string(),
            transcribed: "hello".to_string(),
            word_matches: 1,
            word_total: 1,
            accuracy_percent: 100,
            confidence: 0.9,
            low_confidence: 0,
            duration_ms: 1000,
            created_at: 10,
            pronunciation_percent: 90,
            speech_rate_wpm: 120.0,
            phoneme_detail: "[]".to_string(),
            phoneme_percent: 85,
            updated_at: 10,
        });

        let report = merge_snapshot(&mut conn, snap, &dir).unwrap();
        assert_eq!(report.inserted, 1);
        let count: i64 = conn
            .query_row("SELECT COUNT(*) FROM speaking_attempts", [], |row| row.get(0))
            .unwrap();
        assert_eq!(count, 1);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn pull_parses_snapshot() {
        let base = spawn_mock(vec![(200, snapshot_json())]);
        let snapshot = pull_snapshot(&settings(&base)).unwrap().unwrap();
        assert_eq!(snapshot.device_id, "dev-remote");
        assert_eq!(snapshot.version, SNAPSHOT_VERSION);
    }

    #[test]
    fn pull_returns_none_on_first_sync() {
        let base = spawn_mock(vec![(404, String::new())]);
        assert!(pull_snapshot(&settings(&base)).unwrap().is_none());
    }

    #[test]
    fn pull_maps_401_to_auth_error() {
        let base = spawn_mock(vec![(401, r#"{"error":"bad token"}"#.to_string())]);
        let error = pull_snapshot(&settings(&base)).unwrap_err();
        assert!(error.contains("认证失败"), "unexpected error: {error}");
    }

    #[test]
    fn push_sends_put_with_auth_and_body() {
        let (base, captured) = spawn_mock_capture(vec![(200, String::from("ok"))]);
        push_snapshot(&settings(&base), &empty_snapshot()).unwrap();
        let request = captured.lock().unwrap().clone();
        assert!(request.starts_with("PUT "), "should be a PUT request");
        assert!(request.contains("/janus/snapshot.json"), "URL should point at snapshot");
        assert!(request.contains("Authorization: Bearer tok"), "auth header missing");
        assert!(request.contains("\"device_id\":\"dev-remote\""), "body should carry snapshot");
    }

    #[test]
    fn test_connection_reports_ok() {
        let base = spawn_mock(vec![(200, snapshot_json())]);
        let result = test_sync_connection(&settings(&base));
        assert!(result.ok, "unexpected result: {result:?}");
        assert!(result.message.contains("连接成功"));
    }
}
