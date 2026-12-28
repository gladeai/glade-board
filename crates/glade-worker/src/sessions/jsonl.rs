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
    io::{self, BufRead, BufReader, Read, Seek, SeekFrom},
    path::{Path, PathBuf},
};

pub const DEFAULT_INITIAL_TAIL_BYTES: u64 = 1024 * 1024; // 1 MiB
pub const FULL_READ_THRESHOLD_BYTES: u64 = 1536 * 1024; // <= 1.5 MiB: read from byte 0
pub const MAX_FULL_READ_BYTES: u64 = 64 * 1024 * 1024; // 64 MiB hard cap on single-window reads
pub const PREFIX_HASH_BYTES: usize = 4096;
const MAX_CACHE_ENTRIES: usize = 24;
const STREAM_BUF_BYTES: usize = 64 * 1024;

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

fn too_large() -> io::Error {
    io::Error::new(io::ErrorKind::FileTooLarge, "too_large")
}

#[derive(Debug, Clone)]
pub struct IndexedTurn {
    pub byte_offset: u64,
    pub turn: TranscriptTurn,
}

/// Read a top-level string field (e.g. `"type"`) from a JSON object line without
/// allocating or being spoofed by nested keys or prose strings. Returns `None` if
/// the field is absent, non-string, escaped, or the JSON prefix is non-standard.
pub(crate) fn top_level_json_string_field<'a>(raw: &'a [u8], target_key: &[u8]) -> Option<&'a [u8]> {
    let bytes = raw.trim_ascii_start();
    if bytes.first().copied() != Some(b'{') {
        return None;
    }
    let mut i = 1usize;
    let mut depth = 1usize;
    while i < bytes.len() {
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= bytes.len() {
            return None;
        }
        if depth == 1 && bytes[i] == b'"' {
            let key_start = i + 1;
            i += 1;
            let mut has_escape = false;
            while i < bytes.len() && bytes[i] != b'"' {
                if bytes[i] == b'\\' {
                    has_escape = true;
                    i += 2;
                } else {
                    i += 1;
                }
            }
            if i >= bytes.len() {
                return None;
            }
            let key = &bytes[key_start..i];
            i += 1; // closing '"'
            while i < bytes.len() && bytes[i].is_ascii_whitespace() {
                i += 1;
            }
            if bytes.get(i).copied() != Some(b':') {
                return None;
            }
            i += 1;
            while i < bytes.len() && bytes[i].is_ascii_whitespace() {
                i += 1;
            }
            if !has_escape && key == target_key {
                if bytes.get(i).copied() != Some(b'"') {
                    return None;
                }
                let val_start = i + 1;
                i += 1;
                while i < bytes.len() && bytes[i] != b'"' {
                    if bytes[i] == b'\\' {
                        return None;
                    }
                    i += 1;
                }
                return (i < bytes.len()).then(|| &bytes[val_start..i]);
            }
            // Skip value cleanly by continuing loop (handles strings, nested objects/arrays).
            continue;
        }
        match bytes[i] {
            b'"' => {
                i += 1;
                while i < bytes.len() && bytes[i] != b'"' {
                    if bytes[i] == b'\\' {
                        i += 2;
                    } else {
                        i += 1;
                    }
                }
                if i < bytes.len() {
                    i += 1;
                }
            }
            b'{' | b'[' => {
                depth += 1;
                i += 1;
            }
            b'}' | b']' => {
                depth = depth.saturating_sub(1);
                if depth == 0 {
                    return None;
                }
                i += 1;
            }
            _ => {
                i += 1;
            }
        }
    }
    None
}

pub trait IncrementalParser {
    type State;

    fn create_state(&self) -> Self::State;
    fn feed_line(&self, state: &mut Self::State, line: &str, byte_offset: u64);
    fn snapshot(&self, state: &Self::State, is_running: bool) -> Vec<IndexedTurn>;

    /// Cheap pre-filter over the raw (ASCII-trimmed, possibly non-UTF-8) line bytes,
    /// run before UTF-8 decoding and `feed_line`. Return `false` only for lines
    /// `feed_line` would ignore anyway (e.g. large binary or hook events).
    fn should_parse_line(&self, _raw: &[u8]) -> bool {
        true
    }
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

fn feed_line_bytes<P: IncrementalParser>(
    parser: &P,
    state: &mut P::State,
    line: &[u8],
    byte_offset: u64,
) {
    let raw = line.trim_ascii();
    if raw.is_empty() || !parser.should_parse_line(raw) {
        return;
    }
    let text = String::from_utf8_lossy(raw);
    let trimmed = text.trim();
    if !trimmed.is_empty() {
        parser.feed_line(state, trimmed, byte_offset);
    }
}

/// Stream the `\n`-terminated lines in `[start, end)` into `parser` one line at a
/// time, so memory stays bounded by a single line rather than the window size.
/// A trailing partial line is never consumed. Lines longer than `max_line_bytes`
/// are dropped without being buffered.
///
/// With `skip_first_partial_line`, a line that began before `start` is skipped
/// (a `start` that already sits on a line boundary loses nothing). Returns
/// `(first_line_start, consumed_up_to)`, or `None` when skipping and no line
/// begins inside the window (i.e. a single line spans all of it).
fn stream_lines<P: IncrementalParser>(
    parser: &P,
    state: &mut P::State,
    file: &mut File,
    start: u64,
    end: u64,
    skip_first_partial_line: bool,
    max_line_bytes: u64,
) -> io::Result<Option<(u64, u64)>> {
    let skip = skip_first_partial_line && start > 0;
    // Reading from `start - 1` lets a preceding `\n` mark `start` as a line start.
    let read_from = if skip { start - 1 } else { start };
    let mut first_line_start = (!skip).then_some(start);
    let mut consumed_up_to = start;

    if end > read_from {
        file.seek(SeekFrom::Start(read_from))?;
        let mut reader =
            BufReader::with_capacity(STREAM_BUF_BYTES, file.by_ref().take(end - read_from));
        let mut line: Vec<u8> = Vec::new();
        let mut pos = read_from;
        let mut line_start = read_from;
        let mut discarding = skip;
        loop {
            let chunk = reader.fill_buf()?;
            if chunk.is_empty() {
                break;
            }
            let nl = chunk.iter().position(|&b| b == b'\n');
            let take = nl.map_or(chunk.len(), |i| i + 1);
            if !discarding {
                let content = &chunk[..nl.unwrap_or(chunk.len())];
                if (line.len() + content.len()) as u64 > max_line_bytes {
                    discarding = true;
                    line = Vec::new();
                } else {
                    line.extend_from_slice(content);
                }
            }
            reader.consume(take);
            pos += take as u64;
            if nl.is_some() {
                if first_line_start.is_none() {
                    first_line_start = Some(pos);
                } else if !discarding {
                    feed_line_bytes(parser, state, &line, line_start);
                }
                discarding = false;
                line.clear();
                line_start = pos;
                consumed_up_to = pos;
            }
        }
    }

    Ok(first_line_start
        .filter(|&first| !skip || first < end)
        .map(|first| (first, consumed_up_to)))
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
    load_start_byte: u64,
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
        ident: &str,
        file_size: u64,
        start_byte: u64,
    ) -> io::Result<()> {
        if file_size.saturating_sub(start_byte) > self.max_full_read_bytes {
            return Err(too_large());
        }
        let mut state = self.parser.create_state();
        let (window_start_byte, end_byte) = stream_lines(
            &self.parser,
            &mut state,
            file,
            start_byte,
            file_size,
            true,
            self.max_full_read_bytes,
        )?
        .ok_or_else(too_large)?;
        let (prefix_len, prefix_hash) = compute_prefix_hash(file, end_byte as usize)?;

        self.evict_if_needed();
        self.cache.insert(
            path.to_path_buf(),
            CacheEntry {
                file_identity: ident.to_string(),
                prefix_len,
                prefix_hash,
                load_start_byte: start_byte,
                window_start_byte,
                end_byte,
                state,
                last_accessed_at: now_ms(),
            },
        );
        Ok(())
    }

    /// Load a tail window of `span` bytes into the cache, growing it ×4 (never past
    /// `max_full_read_bytes`) until it holds `min_turns` turns or reaches byte 0.
    /// On files larger than the cap the window stops at the cap; older turns are
    /// reached through bounded `before` windows.
    #[allow(clippy::too_many_arguments)]
    fn load_tail_window(
        &mut self,
        path: &Path,
        file: &mut File,
        ident: &str,
        file_size: u64,
        span: u64,
        min_turns: usize,
        is_running: bool,
        omit_work: bool,
    ) -> io::Result<()> {
        let mut span = span.max(1);
        loop {
            let window = span.min(file_size).min(self.max_full_read_bytes);
            let start = file_size - window;
            let can_grow = start > 0 && window < self.max_full_read_bytes;
            match self.load_window(path, file, ident, file_size, start) {
                Ok(()) => {
                    let enough = start == 0
                        || self.cache.get(path).is_some_and(|entry| {
                            filter_indexed_turns(
                                self.parser.snapshot(&entry.state, is_running),
                                omit_work,
                            )
                            .len()
                                >= min_turns
                        });
                    if enough || !can_grow {
                        return Ok(());
                    }
                }
                Err(e) if e.kind() == io::ErrorKind::FileTooLarge && can_grow => {}
                Err(e) => return Err(e),
            }
            span = window.saturating_mul(4);
        }
    }

    /// Parse a bounded window ending at `end` (exclusive) without touching the
    /// cache, growing it ×4 (never past `max_full_read_bytes`) until it holds
    /// `min_turns` turns before `end` or reaches byte 0. Returns
    /// `(window_start_byte, end_byte, turns)`.
    fn read_backward_window(
        &self,
        file: &mut File,
        end: u64,
        min_turns: usize,
        omit_work: bool,
    ) -> io::Result<(u64, u64, Vec<IndexedTurn>)> {
        let mut span = self.initial_tail_bytes.max(1);
        loop {
            let window = span.min(end).min(self.max_full_read_bytes);
            let start = end - window;
            let can_grow = start > 0 && window < self.max_full_read_bytes;
            let mut state = self.parser.create_state();
            match stream_lines(
                &self.parser,
                &mut state,
                file,
                start,
                end,
                true,
                self.max_full_read_bytes,
            )? {
                Some((window_start_byte, end_byte)) => {
                    let turns: Vec<IndexedTurn> =
                        filter_indexed_turns(self.parser.snapshot(&state, false), omit_work)
                            .into_iter()
                            .filter(|t| t.byte_offset < end)
                            .collect();
                    if turns.len() >= min_turns || !can_grow {
                        return Ok((window_start_byte, end_byte, turns));
                    }
                }
                None if can_grow => {}
                None => return Err(too_large()),
            }
            span = window.saturating_mul(4);
        }
    }

    fn refresh_incremental(
        &mut self,
        path: &Path,
        file: &mut File,
        file_size: u64,
    ) -> io::Result<()> {
        let max_line_bytes = self.max_full_read_bytes;
        let Some(entry) = self.cache.get_mut(path) else {
            return Ok(());
        };
        if file_size <= entry.end_byte {
            entry.last_accessed_at = now_ms();
            return Ok(());
        }
        if let Some((_, end_byte)) = stream_lines(
            &self.parser,
            &mut entry.state,
            file,
            entry.end_byte,
            file_size,
            false,
            max_line_bytes,
        )? {
            entry.end_byte = end_byte;
        }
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

        let effective_start = if file_size.saturating_sub(start_byte) > self.max_full_read_bytes {
            file_size.saturating_sub(self.max_full_read_bytes)
        } else {
            start_byte
        };
        let skip_first = effective_start > start_byte;
        let mut state = self.parser.create_state();
        let (_, end_byte) = stream_lines(
            &self.parser,
            &mut state,
            &mut file,
            effective_start,
            file_size,
            skip_first,
            self.max_full_read_bytes,
        )?
        .ok_or_else(too_large)?;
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

        // A cached window is reused only while the appended span stays within the
        // single-window cap; larger jumps reload a fresh bounded tail window.
        let cache_valid = match self.cache.get(path) {
            Some(entry)
                if entry.file_identity == ident
                    && file_size >= entry.end_byte
                    && file_size - entry.end_byte <= self.max_full_read_bytes =>
            {
                match compute_prefix_hash(&mut file, entry.prefix_len) {
                    Ok((len, hash)) => len == entry.prefix_len && hash == entry.prefix_hash,
                    Err(_) => false,
                }
            }
            _ => false,
        };

        let omit_work = options.omit_work;
        let initial_page = before_cursor.is_none() && after_cursor.is_none();
        let min_turns = if initial_page { limit } else { 0 };
        let load_res = if !cache_valid {
            // Small files are read whole, but a file over the single-window cap is
            // never "small": it starts from the tail and grows ×4 toward the cap.
            let span = if file_size <= FULL_READ_THRESHOLD_BYTES.min(self.max_full_read_bytes) {
                file_size
            } else {
                self.initial_tail_bytes
            };
            self.load_tail_window(
                path,
                &mut file,
                &ident,
                file_size,
                span,
                min_turns,
                is_running,
                omit_work,
            )
        } else {
            self.refresh_incremental(path, &mut file, file_size)
                .and_then(|()| {
                    // A window cached by a cursor read may hold too few turns for an
                    // initial page; keep growing it toward the cap.
                    let grow_from = self.cache.get(path).and_then(|entry| {
                        let span = file_size - entry.load_start_byte;
                        (initial_page
                            && entry.load_start_byte > 0
                            && span < self.max_full_read_bytes
                            && filter_indexed_turns(
                                self.parser.snapshot(&entry.state, is_running),
                                omit_work,
                            )
                            .len()
                                < limit)
                            .then_some(span)
                    });
                    match grow_from {
                        Some(span) => self.load_tail_window(
                            path,
                            &mut file,
                            &ident,
                            file_size,
                            span.saturating_mul(4),
                            min_turns,
                            is_running,
                            omit_work,
                        ),
                        None => Ok(()),
                    }
                })
        };
        if let Err(e) = load_res {
            return TranscriptResult::Error {
                reason: format_read_error("failed to read transcript", e),
            };
        }

        let (mut window_start_byte, mut end_byte, mut indexed) = match self.cache.get(path) {
            Some(entry) => (
                entry.window_start_byte,
                entry.end_byte,
                filter_indexed_turns(self.parser.snapshot(&entry.state, is_running), omit_work),
            ),
            None => return TranscriptResult::NotFound,
        };
        let updated_at = indexed
            .last()
            .map(|t| t.turn.at.clone())
            .unwrap_or_else(|| epoch_ms_to_iso(mtime_ms));
        let mut window_is_tail = true;

        let needs_older_for_before = before_cursor.is_some_and(|bc| {
            window_start_byte > 0
                && match bc {
                    ParsedCursor::Idx(_) => true,
                    ParsedCursor::Byte(val) => {
                        indexed.iter().filter(|t| t.byte_offset < val).count() < limit
                    }
                }
        });
        if needs_older_for_before {
            if file_size <= self.max_full_read_bytes {
                if let Err(e) = self.load_window(path, &mut file, &ident, file_size, 0) {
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
            } else {
                // Files over the cap page backward through bounded windows ending at
                // the cursor; `idx:` cursors need a full read and stay `too_large`.
                let Some(ParsedCursor::Byte(val)) = before_cursor else {
                    return TranscriptResult::Error {
                        reason: "too_large".to_string(),
                    };
                };
                match self.read_backward_window(&mut file, val.min(file_size), limit, omit_work) {
                    Ok((ws, eb, turns)) => {
                        window_start_byte = ws;
                        end_byte = eb;
                        indexed = turns;
                        window_is_tail = false;
                    }
                    Err(e) => {
                        return TranscriptResult::Error {
                            reason: format_read_error("failed to read earlier transcript", e),
                        };
                    }
                }
            }
        }

        let total_turns = if window_is_tail && window_start_byte == 0 {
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

        // `feed_line` panics on `pad` lines, so every padded test also proves the
        // pre-filter runs before parsing.
        fn should_parse_line(&self, raw: &[u8]) -> bool {
            !raw.starts_with(b"{\"pad\"")
        }
    }

    fn pad_line(len: usize) -> String {
        let line = format!("{{\"pad\":\"{}\"}}\n", "x".repeat(len - 11));
        assert_eq!(line.len(), len);
        line
    }

    /// Six `{"n":k}` turns (8 bytes), each followed by a 200-byte ignored `pad`
    /// line: 208-byte records, 1248 bytes total.
    fn write_padded_fixture(path: &Path) {
        let mut content = String::new();
        for n in 1..=6 {
            content.push_str(&format!("{{\"n\":{n}}}\n"));
            content.push_str(&pad_line(200));
        }
        assert_eq!(content.len(), 1248);
        fs::write(path, content).unwrap();
    }

    fn padded_store() -> IncrementalJsonlStore<CountingParser> {
        IncrementalJsonlStore::with_initial_tail_bytes(CountingParser { fed: Cell::new(0) }, 64)
            .with_max_full_read_bytes(512)
    }

    fn read_ok(
        store: &mut IncrementalJsonlStore<CountingParser>,
        path: &Path,
        options: ReadTranscriptOptions,
    ) -> LocalTranscriptPage {
        match store.read_page(path, "copilot", "big-1", false, &options) {
            TranscriptResult::Ok { page } => page,
            other => panic!("expected ok, got {other:?}"),
        }
    }

    fn texts(page: &LocalTranscriptPage) -> Vec<&str> {
        page.turns.iter().map(|t| t.text.as_str()).collect()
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
        // `idx:` cursors index from byte 0, so they still require a full read and
        // keep failing with `too_large` on files over the cap.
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

    #[test]
    fn single_line_larger_than_cap_returns_too_large_error() {
        let dir = tempdir().unwrap();
        let file_path = dir.path().join("one-huge-line.jsonl");
        fs::write(&file_path, format!("{{\"n\":1}}\n{}", pad_line(600))).unwrap();

        let mut store = padded_store();
        let res = store.read_page(
            &file_path,
            "copilot",
            "big-1",
            false,
            &ReadTranscriptOptions::default(),
        );
        assert_eq!(
            res,
            TranscriptResult::Error {
                reason: "too_large".to_string()
            }
        );
    }

    #[test]
    fn initial_tail_read_over_cap_returns_bounded_window_instead_of_too_large() {
        let dir = tempdir().unwrap();
        let file_path = dir.path().join("padded.jsonl");
        write_padded_fixture(&file_path);

        let mut store = padded_store();
        let page = read_ok(
            &mut store,
            &file_path,
            ReadTranscriptOptions {
                limit: Some(3),
                ..Default::default()
            },
        );
        // Tail grows 64 -> 256 -> 512 bytes (the cap) and stops with two turns.
        assert_eq!(texts(&page), vec!["msg 5", "msg 6"]);
        assert!(page.has_more);
        assert_eq!(page.total_turns, None);
        assert_eq!(page.next_cursor.as_deref(), Some("byte:832"));
        assert_eq!(page.tail_cursor.as_deref(), Some("byte:1040"));
        // Only real turns reach `feed_line` (64 B: none, 256 B: n6, 512 B: n5+n6).
        assert_eq!(store.parser.fed.get(), 3);

        // A second initial read reuses the capped cached window without re-parsing.
        let again = read_ok(
            &mut store,
            &file_path,
            ReadTranscriptOptions {
                limit: Some(3),
                ..Default::default()
            },
        );
        assert_eq!(texts(&again), vec!["msg 5", "msg 6"]);
        assert_eq!(store.parser.fed.get(), 3);
    }

    #[test]
    fn before_cursor_pages_backward_over_cap_without_too_large() {
        let dir = tempdir().unwrap();
        let file_path = dir.path().join("padded.jsonl");
        write_padded_fixture(&file_path);

        let mut store = padded_store();
        let opts = |before: Option<String>| ReadTranscriptOptions {
            limit: Some(3),
            before,
            ..Default::default()
        };

        let mut cursor = read_ok(&mut store, &file_path, opts(None)).next_cursor;
        let mut pages = Vec::new();
        while let Some(before) = cursor.take() {
            assert!(pages.len() < 6, "pagination must make progress");
            let page = read_ok(&mut store, &file_path, opts(Some(before)));
            assert_eq!(page.total_turns, None);
            pages.push((texts(&page).join(","), page.has_more));
            cursor = page.next_cursor;
        }
        assert_eq!(
            pages,
            vec![
                ("msg 3,msg 4".to_string(), true),
                ("msg 1,msg 2".to_string(), false),
            ]
        );
    }
}
