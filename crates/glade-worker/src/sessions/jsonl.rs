use super::{
    scrub::{scrub_transcript_page, scrub_transcript_turn},
    types::{
        DEFAULT_READ_LIMIT, LocalTranscriptPage, ReadTranscriptOptions, TranscriptResult,
        TranscriptTurn, TranscriptTurnRole, epoch_ms_to_iso, now_ms, system_time_to_ms,
    },
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    fs::{self, File},
    io::{self, Read, Seek, SeekFrom},
    path::{Path, PathBuf},
};

pub const DEFAULT_INITIAL_TAIL_BYTES: u64 = 1024 * 1024; // 1 MiB
pub const FULL_READ_THRESHOLD_BYTES: u64 = 1536 * 1024; // <= 1.5 MiB: read from byte 0
pub const MAX_FULL_READ_BYTES: u64 = 64 * 1024 * 1024; // 64 MiB hard cap on single-window reads
pub const PREFIX_HASH_BYTES: usize = 4096;
const MAX_CACHE_ENTRIES: usize = 24;

fn format_read_error(context: &str, err: io::Error) -> String {
    if err.kind() == io::ErrorKind::FileTooLarge {
        "too_large".to_string()
    } else {
        format!("{context}: {err}")
    }
}

fn filter_indexed_turns(indexed: Vec<IndexedTurn>, omit_work: bool) -> Vec<IndexedTurn> {
    if !omit_work {
        return indexed;
    }
    indexed
        .into_iter()
        .filter(|item| {
            !matches!(
                item.turn.role,
                TranscriptTurnRole::Work | TranscriptTurnRole::Activity
            )
        })
        .map(|mut item| {
            item.turn.work = None;
            item.turn.meta = None;
            item
        })
        .collect()
}

#[derive(Debug, Clone)]
pub struct IndexedTurn {
    pub byte_offset: u64,
    pub turn: TranscriptTurn,
}

pub trait IncrementalParser {
    type State;

    fn create_state(&self) -> Self::State;
    fn feed_line(&self, state: &mut Self::State, line: &str, byte_offset: u64);
    fn snapshot(&self, state: &Self::State, is_running: bool) -> Vec<IndexedTurn>;
}

/// Persistent incremental file watermark for JSONL transcripts:
/// `(file_identity, byte_offset, prefix_len, prefix_hash)`.
/// When `file_identity` matches, `file_size >= byte_offset`, and hashing the
/// exact `prefix_len` bytes at offset 0 matches `prefix_hash`, the reader seeks
/// directly to `byte_offset` without re-reading prior bytes. Any rotation,
/// truncation, or in-place rewrite triggers a clean full-read fallback.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct JsonlCursor {
    pub file_identity: String,
    pub byte_offset: u64,
    #[serde(default)]
    pub prefix_len: usize,
    pub prefix_hash: String,
}

#[derive(Debug, Clone)]
pub struct JsonlDelta {
    pub turns: Vec<TranscriptTurn>,
    pub cursor: JsonlCursor,
    pub truncated: bool,
}

pub fn file_identity(path: &Path, meta: &fs::Metadata) -> String {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let _ = path;
        format!("{}:{}", meta.dev(), meta.ino())
    }
    #[cfg(windows)]
    {
        let created_ns = meta
            .created()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let mut hasher = Sha256::new();
        hasher.update(path.to_string_lossy().to_ascii_lowercase().as_bytes());
        let digest = hex_prefix(&hasher.finalize(), 8);
        format!("win:{created_ns}:{digest}")
    }
}

pub fn hex_encode(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

#[cfg(windows)]
fn hex_prefix(bytes: &[u8], count: usize) -> String {
    hex_encode(&bytes[..bytes.len().min(count)])
}

pub fn compute_prefix_hash(file: &mut File, len_to_hash: usize) -> io::Result<(usize, String)> {
    let to_read = len_to_hash.min(PREFIX_HASH_BYTES);
    let mut buf = vec![0u8; to_read];
    file.seek(SeekFrom::Start(0))?;
    let mut read_total = 0usize;
    while read_total < to_read {
        let n = file.read(&mut buf[read_total..])?;
        if n == 0 {
            break;
        }
        read_total += n;
    }
    let mut hasher = Sha256::new();
    hasher.update(&buf[..read_total]);
    Ok((read_total, hex_encode(&hasher.finalize())))
}

pub fn read_byte_range(path: &Path, start: u64, length: u64) -> io::Result<Vec<u8>> {
    if length == 0 {
        return Ok(Vec::new());
    }
    let mut file = File::open(path)?;
    read_byte_range_from_file(&mut file, start, length)
}

fn read_byte_range_from_file(file: &mut File, start: u64, length: u64) -> io::Result<Vec<u8>> {
    if length == 0 {
        return Ok(Vec::new());
    }
    let len = usize::try_from(length).unwrap_or(usize::MAX);
    let mut buf = vec![0u8; len];
    file.seek(SeekFrom::Start(start))?;
    let mut total = 0usize;
    while total < len {
        let n = file.read(&mut buf[total..])?;
        if n == 0 {
            break;
        }
        total += n;
    }
    buf.truncate(total);
    Ok(buf)
}

fn feed_complete_lines<P: IncrementalParser>(
    buf: &[u8],
    base_byte_offset: u64,
    parser: &P,
    state: &mut P::State,
    skip_first_partial_line: bool,
) -> u64 {
    let mut pos = 0usize;
    if skip_first_partial_line {
        let Some(first_nl) = buf.iter().position(|&b| b == b'\n') else {
            return base_byte_offset;
        };
        pos = first_nl + 1;
    }

    let mut consumed_up_to = base_byte_offset + pos as u64;
    while pos < buf.len() {
        let Some(rel_nl) = buf[pos..].iter().position(|&b| b == b'\n') else {
            break;
        };
        let nl = pos + rel_nl;
        let line = String::from_utf8_lossy(&buf[pos..nl]);
        let trimmed = line.trim();
        if !trimmed.is_empty() {
            parser.feed_line(state, trimmed, base_byte_offset + pos as u64);
        }
        pos = nl + 1;
        consumed_up_to = base_byte_offset + pos as u64;
    }
    consumed_up_to
}

/// Capture an EOF cursor (positioned at the last complete `\n`-terminated line)
/// without parsing the entire transcript.
pub fn probe_eof_cursor(path: &Path) -> io::Result<JsonlCursor> {
    let mut file = File::open(path)?;
    let meta = file.metadata()?;
    let size = meta.len();
    let ident = file_identity(path, &meta);

    // Walk backward from EOF in small chunks to find the last newline so partial
    // in-flight lines are never skipped on the next incremental read.
    let mut end_offset = 0u64;
    let mut pos = size;
    while pos > 0 {
        let chunk_len = pos.min(4096);
        let start = pos - chunk_len;
        let buf = read_byte_range_from_file(&mut file, start, chunk_len)?;
        if let Some(last_nl) = buf.iter().rposition(|&b| b == b'\n') {
            end_offset = start + last_nl as u64 + 1;
            break;
        }
        pos = start;
    }

    let (prefix_len, prefix_hash) = compute_prefix_hash(&mut file, end_offset as usize)?;

    Ok(JsonlCursor {
        file_identity: ident,
        byte_offset: end_offset,
        prefix_len,
        prefix_hash,
    })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ParsedCursor {
    Byte(u64),
    Idx(usize),
}

fn parse_cursor(cursor: &str) -> Option<ParsedCursor> {
    if let Some(rest) = cursor.strip_prefix("byte:") {
        return rest.parse::<u64>().ok().map(ParsedCursor::Byte);
    }
    if let Some(rest) = cursor.strip_prefix("idx:") {
        return rest.parse::<usize>().ok().map(ParsedCursor::Idx);
    }
    None
}

struct CacheEntry<S> {
    file_identity: String,
    prefix_len: usize,
    prefix_hash: String,
    window_start_byte: u64,
    end_byte: u64,
    state: S,
    last_accessed_at: i64,
}

pub struct IncrementalJsonlStore<P: IncrementalParser> {
    parser: P,
    initial_tail_bytes: u64,
    max_full_read_bytes: u64,
    cache: HashMap<PathBuf, CacheEntry<P::State>>,
}

impl<P: IncrementalParser> IncrementalJsonlStore<P> {
    pub fn new(parser: P) -> Self {
        Self::with_initial_tail_bytes(parser, DEFAULT_INITIAL_TAIL_BYTES)
    }

    pub fn with_initial_tail_bytes(parser: P, initial_tail_bytes: u64) -> Self {
        Self {
            parser,
            initial_tail_bytes,
            max_full_read_bytes: MAX_FULL_READ_BYTES,
            cache: HashMap::new(),
        }
    }

    #[cfg(test)]
    pub fn with_max_full_read_bytes(mut self, max_full_read_bytes: u64) -> Self {
        self.max_full_read_bytes = max_full_read_bytes;
        self
    }

    fn evict_if_needed(&mut self) {
        if self.cache.len() < MAX_CACHE_ENTRIES {
            return;
        }
        let oldest_key = self
            .cache
            .iter()
            .min_by_key(|(_, entry)| entry.last_accessed_at)
            .map(|(k, _)| k.clone());
        if let Some(key) = oldest_key {
            self.cache.remove(&key);
        }
    }

    fn load_window(
        &mut self,
        path: &Path,
        file: &mut File,
        ident: String,
        file_size: u64,
        start_byte: u64,
    ) -> io::Result<()> {
        let span = file_size.saturating_sub(start_byte);
        if span > self.max_full_read_bytes {
            return Err(io::Error::new(io::ErrorKind::FileTooLarge, "too_large"));
        }
        let skip_first = start_byte > 0;
        let buf = read_byte_range_from_file(file, start_byte, span)?;
        let mut state = self.parser.create_state();
        let window_start_byte = if skip_first {
            match buf.iter().position(|&b| b == b'\n') {
                Some(nl) => start_byte + nl as u64 + 1,
                None => file_size,
            }
        } else {
            0
        };
        let end_byte =
            feed_complete_lines(&buf, start_byte, &self.parser, &mut state, skip_first);
        let (prefix_len, prefix_hash) = compute_prefix_hash(file, end_byte as usize)?;

        self.evict_if_needed();
        self.cache.insert(
            path.to_path_buf(),
            CacheEntry {
                file_identity: ident,
                prefix_len,
                prefix_hash,
                window_start_byte,
                end_byte,
                state,
                last_accessed_at: now_ms(),
            },
        );
        Ok(())
    }

    fn refresh_incremental(
        &mut self,
        path: &Path,
        file: &mut File,
        file_size: u64,
    ) -> io::Result<()> {
        let Some(entry) = self.cache.get_mut(path) else {
            return Ok(());
        };
        if file_size <= entry.end_byte {
            entry.last_accessed_at = now_ms();
            return Ok(());
        }
        let span = file_size - entry.end_byte;
        if span > self.max_full_read_bytes {
            return Err(io::Error::new(io::ErrorKind::FileTooLarge, "too_large"));
        }
        let delta = read_byte_range_from_file(file, entry.end_byte, span)?;
        entry.end_byte =
            feed_complete_lines(&delta, entry.end_byte, &self.parser, &mut entry.state, false);
        if entry.prefix_len < PREFIX_HASH_BYTES {
            let (new_len, new_hash) = compute_prefix_hash(file, entry.end_byte as usize)?;
            entry.prefix_len = new_len;
            entry.prefix_hash = new_hash;
        }
        entry.last_accessed_at = now_ms();
        Ok(())
    }

    /// Incrementally read newly appended turns from `path` relative to `prev_cursor`.
    /// Seeks directly to `prev_cursor.byte_offset` when `(file_identity, prefix_hash)` match
    /// over `prev_cursor.prefix_len` bytes and `file_size >= prev_cursor.byte_offset`;
    /// otherwise falls back to a full read from byte 0 and marks `truncated = true`.
    pub fn read_delta(
        &self,
        path: &Path,
        prev_cursor: Option<&JsonlCursor>,
        is_running: bool,
    ) -> io::Result<JsonlDelta> {
        let mut file = File::open(path)?;
        let meta = file.metadata()?;
        let file_size = meta.len();
        let ident = file_identity(path, &meta);

        let (start_byte, truncated) = match prev_cursor {
            Some(prev) if prev.file_identity == ident && file_size >= prev.byte_offset => {
                let (actual_len, actual_hash) = compute_prefix_hash(&mut file, prev.prefix_len)?;
                if actual_len == prev.prefix_len && actual_hash == prev.prefix_hash {
                    if file_size == prev.byte_offset {
                        return Ok(JsonlDelta {
                            turns: Vec::new(),
                            cursor: prev.clone(),
                            truncated: false,
                        });
                    }
                    (prev.byte_offset, false)
                } else {
                    (0, true)
                }
            }
            Some(_) => (0, true),
            None => (0, false),
        };

        let effective_start = if file_size.saturating_sub(start_byte) > MAX_FULL_READ_BYTES {
            file_size.saturating_sub(MAX_FULL_READ_BYTES)
        } else {
            start_byte
        };
        let skip_first = effective_start > start_byte;
        let buf = read_byte_range_from_file(
            &mut file,
            effective_start,
            file_size.saturating_sub(effective_start),
        )?;
        let mut state = self.parser.create_state();
        let end_byte =
            feed_complete_lines(&buf, effective_start, &self.parser, &mut state, skip_first);
        let turns = self
            .parser
            .snapshot(&state, is_running)
            .into_iter()
            .map(|mut item| {
                scrub_transcript_turn(&mut item.turn);
                item.turn
            })
            .collect();
        let (prefix_len, prefix_hash) = compute_prefix_hash(&mut file, end_byte as usize)?;

        Ok(JsonlDelta {
            turns,
            cursor: JsonlCursor {
                file_identity: ident,
                byte_offset: end_byte,
                prefix_len,
                prefix_hash,
            },
            truncated: truncated || skip_first,
        })
    }

    pub fn read_page(
        &mut self,
        path: &Path,
        host: &str,
        native_id: &str,
        is_running: bool,
        options: &ReadTranscriptOptions,
    ) -> TranscriptResult<LocalTranscriptPage> {
        let limit = options.limit.unwrap_or(DEFAULT_READ_LIMIT).clamp(1, 100);

        let before_cursor = match options.before.as_deref() {
            Some(raw) => match parse_cursor(raw) {
                Some(c) => Some(c),
                None => {
                    return TranscriptResult::Error {
                        reason: "Invalid \"before\" cursor.".to_string(),
                    };
                }
            },
            None => None,
        };
        let after_cursor = match options.after.as_deref() {
            Some(raw) => match parse_cursor(raw) {
                Some(c) => Some(c),
                None => {
                    return TranscriptResult::Error {
                        reason: "Invalid \"after\" cursor.".to_string(),
                    };
                }
            },
            None => None,
        };

        let mut file = match File::open(path) {
            Ok(f) => f,
            Err(_) => return TranscriptResult::NotFound,
        };
        let meta = match file.metadata() {
            Ok(m) if m.is_file() => m,
            _ => return TranscriptResult::NotFound,
        };
        let file_size = meta.len();
        let mtime_ms = meta.modified().map(system_time_to_ms).unwrap_or(0);
        let ident = file_identity(path, &meta);

        let cache_valid = match self.cache.get(path) {
            Some(entry) if entry.file_identity == ident && file_size >= entry.end_byte => {
                match compute_prefix_hash(&mut file, entry.prefix_len) {
                    Ok((len, hash)) => len == entry.prefix_len && hash == entry.prefix_hash,
                    Err(_) => false,
                }
            }
            _ => false,
        };

        let load_res = if !cache_valid {
            let start_byte = if file_size <= FULL_READ_THRESHOLD_BYTES {
                0
            } else {
                file_size.saturating_sub(self.initial_tail_bytes)
            };
            self.load_window(path, &mut file, ident.clone(), file_size, start_byte)
        } else {
            self.refresh_incremental(path, &mut file, file_size)
        };
        if let Err(e) = load_res {
            return TranscriptResult::Error {
                reason: format_read_error("failed to read transcript", e),
            };
        }

        let omit_work = options.omit_work;
        let (mut window_start_byte, mut end_byte, mut indexed) = match self.cache.get(path) {
            Some(entry) => (
                entry.window_start_byte,
                entry.end_byte,
                filter_indexed_turns(self.parser.snapshot(&entry.state, is_running), omit_work),
            ),
            None => return TranscriptResult::NotFound,
        };

        let needs_full_for_before = before_cursor.is_some_and(|bc| {
            window_start_byte > 0
                && match bc {
                    ParsedCursor::Idx(_) => true,
                    ParsedCursor::Byte(val) => {
                        indexed.iter().filter(|t| t.byte_offset < val).count() < limit
                    }
                }
        });
        let needs_more_for_initial = before_cursor.is_none()
            && after_cursor.is_none()
            && window_start_byte > 0
            && indexed.len() < limit;

        if needs_full_for_before || needs_more_for_initial {
            let next_start = if needs_full_for_before
                || window_start_byte <= self.initial_tail_bytes.saturating_mul(4)
            {
                0
            } else {
                file_size.saturating_sub(self.initial_tail_bytes.saturating_mul(4))
            };
            if let Err(e) = self.load_window(path, &mut file, ident.clone(), file_size, next_start)
            {
                return TranscriptResult::Error {
                    reason: format_read_error("failed to expand transcript window", e),
                };
            }
            if let Some(entry) = self.cache.get(path) {
                window_start_byte = entry.window_start_byte;
                end_byte = entry.end_byte;
                indexed =
                    filter_indexed_turns(self.parser.snapshot(&entry.state, is_running), omit_work);
            }

            if before_cursor.is_none()
                && after_cursor.is_none()
                && window_start_byte > 0
                && indexed.len() < limit
            {
                if let Err(e) = self.load_window(path, &mut file, ident, file_size, 0) {
                    return TranscriptResult::Error {
                        reason: format_read_error("failed to full-read transcript", e),
                    };
                }
                if let Some(entry) = self.cache.get(path) {
                    window_start_byte = entry.window_start_byte;
                    end_byte = entry.end_byte;
                    indexed = filter_indexed_turns(
                        self.parser.snapshot(&entry.state, is_running),
                        omit_work,
                    );
                }
            }
        }

        let updated_at = indexed
            .last()
            .map(|t| t.turn.at.clone())
            .unwrap_or_else(|| epoch_ms_to_iso(mtime_ms));
        let total_turns = if window_start_byte == 0 {
            Some(indexed.len())
        } else {
            None
        };

        if let Some(ac) = after_cursor {
            let start_idx = match ac {
                ParsedCursor::Byte(val) => indexed
                    .iter()
                    .position(|t| t.byte_offset > val)
                    .unwrap_or(indexed.len()),
                ParsedCursor::Idx(val) => val.min(indexed.len()),
            };
            let end_idx = (start_idx + limit).min(indexed.len());
            let slice = &indexed[start_idx..end_idx];
            let tail_cursor = match slice.last() {
                Some(last) => format!("byte:{}", last.byte_offset),
                None => match ac {
                    ParsedCursor::Byte(val) => format!("byte:{val}"),
                    ParsedCursor::Idx(_) => format!("byte:{end_byte}"),
                },
            };
            let has_more = window_start_byte > 0 || start_idx > 0;
            let next_cursor = if has_more {
                slice.first().map(|first| format!("byte:{}", first.byte_offset))
            } else {
                None
            };
            let mut page = LocalTranscriptPage {
                host: host.to_string(),
                native_id: native_id.to_string(),
                turns: slice.iter().map(|s| s.turn.clone()).collect(),
                total_turns,
                has_more,
                next_cursor,
                tail_cursor: Some(tail_cursor),
                updated_at,
            };
            scrub_transcript_page(&mut page);
            return TranscriptResult::Ok { page };
        }

        let end_idx = match before_cursor {
            Some(ParsedCursor::Byte(val)) => indexed
                .iter()
                .position(|t| t.byte_offset >= val)
                .unwrap_or(indexed.len()),
            Some(ParsedCursor::Idx(val)) => val.min(indexed.len()),
            None => indexed.len(),
        };
        let start_idx = end_idx.saturating_sub(limit);
        let slice = &indexed[start_idx..end_idx];
        let has_more = start_idx > 0 || window_start_byte > 0;
        let next_cursor = if has_more {
            Some(match slice.first() {
                Some(first) => format!("byte:{}", first.byte_offset),
                None => format!("byte:{window_start_byte}"),
            })
        } else {
            None
        };
        let tail_cursor = Some(match slice.last() {
            Some(last) => format!("byte:{}", last.byte_offset),
            None => format!("byte:{end_byte}"),
        });

        let mut page = LocalTranscriptPage {
            host: host.to_string(),
            native_id: native_id.to_string(),
            turns: slice.iter().map(|s| s.turn.clone()).collect(),
            total_turns,
            has_more,
            next_cursor,
            tail_cursor,
            updated_at,
        };
        scrub_transcript_page(&mut page);
        TranscriptResult::Ok { page }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sessions::types::TranscriptTurnRole;
    use std::cell::Cell;
    use std::io::Write;
    use tempfile::tempdir;

    struct CountingParser {
        fed: Cell<usize>,
    }

    impl IncrementalParser for CountingParser {
        type State = Vec<IndexedTurn>;

        fn create_state(&self) -> Self::State {
            Vec::new()
        }

        fn feed_line(&self, state: &mut Self::State, line: &str, byte_offset: u64) {
            self.fed.set(self.fed.get() + 1);
            let val: serde_json::Value = serde_json::from_str(line).unwrap();
            let n = val["n"].as_u64().unwrap();
            state.push(IndexedTurn {
                byte_offset,
                turn: TranscriptTurn {
                    id: format!("b-{byte_offset}"),
                    role: TranscriptTurnRole::Assistant,
                    author: "Test".into(),
                    at: format!("2026-12-16T20:00:{n:02}Z"),
                    text: format!("msg {n}"),
                    status: None,
                    work: None,
                    question: None,
                    segments: None,
                    meta: None,
                },
            });
        }

        fn snapshot(&self, state: &Self::State, _is_running: bool) -> Vec<IndexedTurn> {
            state.clone()
        }
    }

    #[test]
    fn incremental_store_tails_without_reparsing_and_recovers_on_truncation_and_rotation() {
        let dir = tempdir().unwrap();
        let file_path = dir.path().join("transcript.jsonl");
        let mut store =
            IncrementalJsonlStore::with_initial_tail_bytes(CountingParser { fed: Cell::new(0) }, 120);

        fs::write(&file_path, "{\"n\":1}\n{\"n\":2}\n{\"n\":3}\n").unwrap();

        let p1 = store.read_page(
            &file_path,
            "antigravity",
            "c1",
            true,
            &ReadTranscriptOptions {
                limit: Some(2),
                ..Default::default()
            },
        );
        let TranscriptResult::Ok { page: page1 } = p1 else {
            panic!("expected ok");
        };
        assert_eq!(
            page1.turns.iter().map(|t| t.text.as_str()).collect::<Vec<_>>(),
            vec!["msg 2", "msg 3"]
        );
        assert!(page1.has_more);
        assert_eq!(store.parser.fed.get(), 3);

        // Partial line without newline is NOT consumed
        {
            let mut f = fs::OpenOptions::new().append(true).open(&file_path).unwrap();
            f.write_all(b"{\"n\":4").unwrap();
        }
        let _ = store.read_page(
            &file_path,
            "antigravity",
            "c1",
            true,
            &ReadTranscriptOptions {
                limit: Some(2),
                ..Default::default()
            },
        );
        assert_eq!(store.parser.fed.get(), 3);

        // Complete the line -> feeds ONLY line 4
        {
            let mut f = fs::OpenOptions::new().append(true).open(&file_path).unwrap();
            f.write_all(b"}\n").unwrap();
        }
        let p2 = store.read_page(
            &file_path,
            "antigravity",
            "c1",
            true,
            &ReadTranscriptOptions {
                limit: Some(2),
                ..Default::default()
            },
        );
        let TranscriptResult::Ok { page: page2 } = p2 else {
            panic!("expected ok");
        };
        assert_eq!(
            page2.turns.iter().map(|t| t.text.as_str()).collect::<Vec<_>>(),
            vec!["msg 3", "msg 4"]
        );
        assert_eq!(store.parser.fed.get(), 4);

        // Delta catch-up from cursor reads ONLY newly appended line
        let c0 = probe_eof_cursor(&file_path).unwrap();
        {
            let mut f = fs::OpenOptions::new().append(true).open(&file_path).unwrap();
            f.write_all(b"{\"n\":5}\n").unwrap();
        }
        let delta = store.read_delta(&file_path, Some(&c0), true).unwrap();
        assert!(!delta.truncated);
        assert_eq!(delta.turns.len(), 1);
        assert_eq!(delta.turns[0].text, "msg 5");

        // Truncate & rewrite same file -> prefix_hash / size mismatch triggers full read fallback
        fs::write(&file_path, "{\"n\":9}\n").unwrap();
        let delta_trunc = store
            .read_delta(&file_path, Some(&delta.cursor), true)
            .unwrap();
        assert!(delta_trunc.truncated);
        assert_eq!(delta_trunc.turns.len(), 1);
        assert_eq!(delta_trunc.turns[0].text, "msg 9");

        // Rotate via atomic rename (new inode on Unix, different prefix) -> full read fallback
        let rotated = dir.path().join("transcript.jsonl.new");
        fs::write(&rotated, "{\"n\":10}\n{\"n\":11}\n").unwrap();
        fs::rename(&rotated, &file_path).unwrap();
        let delta_rot = store
            .read_delta(&file_path, Some(&delta_trunc.cursor), true)
            .unwrap();
        assert!(delta_rot.truncated);
        assert_eq!(delta_rot.turns.len(), 2);
        assert_eq!(delta_rot.turns[0].text, "msg 10");
        assert_eq!(delta_rot.turns[1].text, "msg 11");
    }

    #[test]
    fn full_read_cap_returns_too_large_error() {
        let dir = tempdir().unwrap();
        let file_path = dir.path().join("huge.jsonl");
        let content = "{\"n\":1}\n".repeat(40); // 320 bytes
        fs::write(&file_path, content).unwrap();

        let mut store =
            IncrementalJsonlStore::with_initial_tail_bytes(CountingParser { fed: Cell::new(0) }, 64)
                .with_max_full_read_bytes(128);
        let res = store.read_page(
            &file_path,
            "claude-code",
            "huge-1",
            false,
            &ReadTranscriptOptions {
                before: Some("idx:1".to_string()),
                limit: Some(5),
                ..Default::default()
            },
        );
        assert_eq!(
            res,
            TranscriptResult::Error {
                reason: "too_large".to_string()
            }
        );
    }
}
