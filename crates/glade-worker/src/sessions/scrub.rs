use super::types::{
    LocalSessionSummary, LocalTranscriptPage, TranscriptTurn, truncate_chars,
    truncate_with_ellipsis,
};

pub const MAX_SCRUB_INPUT_BYTES: usize = 256 * 1024;
const MAX_PEM_BODY_BYTES: usize = 16_384;
const REDACTED: &str = "[REDACTED]";
const REDACTED_PRIVATE_KEY: &str = "[REDACTED_PRIVATE_KEY]";

fn floor_char_boundary(s: &str, max_bytes: usize) -> usize {
    if max_bytes >= s.len() {
        return s.len();
    }
    let mut i = max_bytes;
    while i > 0 && !s.is_char_boundary(i) {
        i -= 1;
    }
    i
}

#[inline]
fn is_word_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

#[inline]
fn is_word_boundary_before(bytes: &[u8], pos: usize) -> bool {
    pos == 0 || !is_word_byte(bytes[pos - 1])
}

#[inline]
fn is_word_boundary_after(bytes: &[u8], pos: usize) -> bool {
    pos >= bytes.len() || !is_word_byte(bytes[pos])
}

#[inline]
fn is_token_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_' || b == b'-'
}

#[inline]
fn is_base64_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'+' || b == b'/' || b == b'='
}

#[inline]
fn is_value_char(b: u8) -> bool {
    !b.is_ascii_whitespace() && !matches!(b, b'"' | b'\'' | b'`')
}

fn match_pem_header_end(bytes: &[u8], pos: usize, marker: &[u8]) -> Option<usize> {
    if !bytes[pos..].starts_with(marker) {
        return None;
    }
    let mut cur = pos + marker.len();
    let max_label_end = (cur + 64).min(bytes.len());
    // Optional space-separated uppercase/digit label words before "PRIVATE KEY-----"
    let suffix = b"PRIVATE KEY-----";
    while cur <= max_label_end {
        if bytes[cur..].starts_with(suffix) {
            return Some(cur + suffix.len());
        }
        let word_start = cur;
        while cur < max_label_end && (bytes[cur].is_ascii_uppercase() || bytes[cur].is_ascii_digit())
        {
            cur += 1;
        }
        if cur > word_start && cur < max_label_end && bytes[cur] == b' ' {
            cur += 1;
        } else {
            return None;
        }
    }
    None
}

fn try_match_pem(bytes: &[u8], pos: usize) -> Option<usize> {
    let body_start = match_pem_header_end(bytes, pos, b"-----BEGIN ")?;
    let scan_end = (body_start + MAX_PEM_BODY_BYTES).min(bytes.len());
    let mut cur = body_start;
    while cur < scan_end {
        if bytes[cur] == b'-'
            && let Some(end_pos) = match_pem_header_end(bytes, cur, b"-----END ")
        {
            return Some(end_pos);
        }
        cur += 1;
    }
    // Unterminated / truncated PEM key: redact to the end of the bounded span (or EOF).
    Some(scan_end)
}

fn try_match_url_basic_auth(bytes: &[u8], pos: usize) -> Option<(usize, usize)> {
    if !is_word_boundary_before(bytes, pos) || !bytes[pos].is_ascii_alphabetic() {
        return None;
    }
    let mut cur = pos + 1;
    while cur < bytes.len()
        && cur - pos < 24
        && (bytes[cur].is_ascii_alphanumeric() || matches!(bytes[cur], b'+' | b'.' | b'-'))
    {
        cur += 1;
    }
    if !bytes[cur..].starts_with(b"://") {
        return None;
    }
    cur += 3;
    let user_start = cur;
    while cur < bytes.len()
        && !bytes[cur].is_ascii_whitespace()
        && !matches!(bytes[cur], b':' | b'/' | b'@' | b'"' | b'\'' | b'`')
    {
        cur += 1;
    }
    if cur == user_start || cur >= bytes.len() || bytes[cur] != b':' {
        return None;
    }
    let pass_start = cur + 1;
    let mut pass_end = pass_start;
    while pass_end < bytes.len()
        && !bytes[pass_end].is_ascii_whitespace()
        && !matches!(bytes[pass_end], b'/' | b'@' | b'"' | b'\'' | b'`')
    {
        pass_end += 1;
    }
    if pass_end == pass_start || pass_end >= bytes.len() || bytes[pass_end] != b'@' {
        return None;
    }
    if &bytes[pass_start..pass_end] == REDACTED.as_bytes() {
        return None;
    }
    Some((pass_start, pass_end))
}

fn match_ascii_ci(bytes: &[u8], pos: usize, needle: &[u8]) -> Option<usize> {
    let end = pos + needle.len();
    if end > bytes.len() {
        return None;
    }
    if bytes[pos..end].eq_ignore_ascii_case(needle) {
        Some(end)
    } else {
        None
    }
}

fn skip_key_sep(bytes: &[u8], mut cur: usize) -> Option<usize> {
    if cur < bytes.len() && matches!(bytes[cur], b'"' | b'\'') {
        cur += 1;
    }
    while cur < bytes.len() && bytes[cur].is_ascii_whitespace() {
        cur += 1;
    }
    if cur >= bytes.len() || !matches!(bytes[cur], b':' | b'=') {
        return None;
    }
    cur += 1;
    while cur < bytes.len() && bytes[cur].is_ascii_whitespace() {
        cur += 1;
    }
    if cur < bytes.len() && matches!(bytes[cur], b'"' | b'\'') {
        cur += 1;
    }
    Some(cur)
}

fn try_match_auth_header(bytes: &[u8], pos: usize) -> Option<(usize, usize)> {
    if !is_word_boundary_before(bytes, pos) {
        return None;
    }
    let after_key = match_ascii_ci(bytes, pos, b"authorization")?;
    let mut cur = skip_key_sep(bytes, after_key)?;
    let scheme_end = match_ascii_ci(bytes, cur, b"bearer")
        .or_else(|| match_ascii_ci(bytes, cur, b"basic"))
        .or_else(|| match_ascii_ci(bytes, cur, b"token"))?;
    cur = scheme_end;
    if cur >= bytes.len() || !bytes[cur].is_ascii_whitespace() {
        return None;
    }
    while cur < bytes.len() && matches!(bytes[cur], b' ' | b'\t') {
        cur += 1;
    }
    let val_start = cur;
    while cur < bytes.len() && is_value_char(bytes[cur]) {
        cur += 1;
    }
    if cur == val_start || &bytes[val_start..cur] == REDACTED.as_bytes() {
        return None;
    }
    Some((val_start, cur))
}

fn try_match_standalone_bearer(bytes: &[u8], pos: usize) -> Option<(usize, usize)> {
    if !is_word_boundary_before(bytes, pos) {
        return None;
    }
    let mut cur = match_ascii_ci(bytes, pos, b"bearer")?;
    if cur >= bytes.len() || !matches!(bytes[cur], b' ' | b'\t') {
        return None;
    }
    while cur < bytes.len() && matches!(bytes[cur], b' ' | b'\t') {
        cur += 1;
    }
    let val_start = cur;
    while cur < bytes.len()
        && (bytes[cur].is_ascii_alphanumeric()
            || matches!(bytes[cur], b'.' | b'_' | b'-' | b'+' | b'/' | b'='))
    {
        cur += 1;
    }
    if cur - val_start < 16 || &bytes[val_start..cur] == REDACTED.as_bytes() {
        return None;
    }
    Some((val_start, cur))
}

fn try_match_aws_secret(bytes: &[u8], pos: usize) -> Option<(usize, usize)> {
    if !is_word_boundary_before(bytes, pos) {
        return None;
    }
    let after_key = match_ascii_ci(bytes, pos, b"aws_secret_access_key")?;
    let val_start = skip_key_sep(bytes, after_key)?;
    let mut cur = val_start;
    while cur < bytes.len() && is_base64_char(bytes[cur]) {
        cur += 1;
    }
    if cur - val_start < 40 {
        return None;
    }
    Some((val_start, cur))
}

fn try_match_azure_account_key(bytes: &[u8], pos: usize) -> Option<(usize, usize)> {
    if !is_word_boundary_before(bytes, pos) {
        return None;
    }
    let after = match_ascii_ci(bytes, pos, b"accountkey=")?;
    let mut cur = after;
    while cur < bytes.len() && is_base64_char(bytes[cur]) {
        cur += 1;
    }
    if cur - after < 40 {
        return None;
    }
    Some((after, cur))
}

fn try_match_azure_sas_sig(bytes: &[u8], pos: usize) -> Option<(usize, usize)> {
    if !matches!(bytes[pos], b'?' | b'&') {
        return None;
    }
    let after = match_ascii_ci(bytes, pos + 1, b"sig=")?;
    let mut cur = after;
    while cur < bytes.len()
        && (is_base64_char(bytes[cur]) || bytes[cur] == b'%' || bytes[cur] == b'-' || bytes[cur] == b'_')
    {
        cur += 1;
    }
    if cur - after < 20 {
        return None;
    }
    Some((after, cur))
}

fn try_match_slack_webhook(bytes: &[u8], pos: usize) -> Option<usize> {
    let after = match_ascii_ci(bytes, pos, b"hooks.slack.com/services/")?;
    let mut cur = after;
    while cur < bytes.len() && (bytes[cur].is_ascii_alphanumeric() || matches!(bytes[cur], b'/' | b'_' | b'-')) {
        cur += 1;
    }
    if cur - after >= 16 {
        Some(cur)
    } else {
        None
    }
}

fn try_match_jwt(bytes: &[u8], pos: usize) -> Option<usize> {
    if !is_word_boundary_before(bytes, pos) || !bytes[pos..].starts_with(b"eyJ") {
        return None;
    }
    let mut cur = pos;
    let mut seg = 0usize;
    loop {
        let start = cur;
        while cur < bytes.len() && is_token_char(bytes[cur]) {
            cur += 1;
        }
        let len = cur - start;
        if len < 8 {
            return None;
        }
        if seg == 1 && !bytes[start..cur].starts_with(b"eyJ") {
            return None;
        }
        if seg == 2 {
            return Some(cur);
        }
        if cur >= bytes.len() || bytes[cur] != b'.' {
            return None;
        }
        cur += 1;
        seg += 1;
    }
}

fn try_match_prefixed_token(bytes: &[u8], pos: usize) -> Option<usize> {
    if !is_word_boundary_before(bytes, pos) {
        return None;
    }
    let rest = &bytes[pos..];

    // AWS access key ID: AKIA / ASIA + 16 uppercase alphanumerics
    if (rest.starts_with(b"AKIA") || rest.starts_with(b"ASIA")) && rest.len() >= 20 {
        let end = pos + 20;
        if bytes[pos + 4..end]
            .iter()
            .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit())
            && is_word_boundary_after(bytes, end)
        {
            return Some(end);
        }
    }

    // GCP API key: AIza + 35 base64url chars
    if rest.starts_with(b"AIza") && rest.len() >= 39 {
        let end = pos + 39;
        if bytes[pos + 4..end].iter().all(|&b| is_token_char(b))
            && is_word_boundary_after(bytes, end)
        {
            return Some(end);
        }
    }

    // Google OAuth token: ya29.<20+ token chars>
    if rest.starts_with(b"ya29.") {
        let mut cur = pos + 5;
        while cur < bytes.len() && (is_token_char(bytes[cur]) || bytes[cur] == b'.') {
            cur += 1;
        }
        if cur - (pos + 5) >= 20 {
            return Some(cur);
        }
    }

    // GitHub fine-grained PAT: github_pat_<40+ alnum/_>
    if rest.starts_with(b"github_pat_") {
        let mut cur = pos + 11;
        while cur < bytes.len() && (bytes[cur].is_ascii_alphanumeric() || bytes[cur] == b'_') {
            cur += 1;
        }
        if cur - (pos + 11) >= 40 {
            return Some(cur);
        }
    }

    // GitHub classic tokens: gh[pousr]_<20+ alnum>
    if rest.len() >= 24
        && rest.starts_with(b"gh")
        && matches!(rest[2], b'p' | b'o' | b'u' | b's' | b'r')
        && rest[3] == b'_'
    {
        let mut cur = pos + 4;
        while cur < bytes.len() && bytes[cur].is_ascii_alphanumeric() {
            cur += 1;
        }
        if cur - (pos + 4) >= 20 {
            return Some(cur);
        }
    }

    // GitLab PAT: glpat-<20+ token chars>
    if rest.starts_with(b"glpat-") {
        let mut cur = pos + 6;
        while cur < bytes.len() && is_token_char(bytes[cur]) {
            cur += 1;
        }
        if cur - (pos + 6) >= 20 {
            return Some(cur);
        }
    }

    // npm token: npm_<36 alnum>
    if rest.starts_with(b"npm_") && rest.len() >= 40 {
        let end = pos + 40;
        if bytes[pos + 4..end].iter().all(u8::is_ascii_alphanumeric)
            && is_word_boundary_after(bytes, end)
        {
            return Some(end);
        }
    }

    // Hugging Face token: hf_<30+ alnum>
    if rest.starts_with(b"hf_") {
        let mut cur = pos + 3;
        while cur < bytes.len() && bytes[cur].is_ascii_alphanumeric() {
            cur += 1;
        }
        if cur - (pos + 3) >= 30 {
            return Some(cur);
        }
    }

    // Vercel token: vck_<20+ token chars>
    if rest.starts_with(b"vck_") {
        let mut cur = pos + 4;
        while cur < bytes.len() && is_token_char(bytes[cur]) {
            cur += 1;
        }
        if cur - (pos + 4) >= 20 {
            return Some(cur);
        }
    }

    // OpenAI / Anthropic keys: sk-(proj-|ant-|live-|test-)?<20+ token chars>
    if rest.starts_with(b"sk-") {
        let mut cur = pos + 3;
        for sub in [b"proj-".as_slice(), b"ant-", b"live-", b"test-"] {
            if bytes[cur..].starts_with(sub) {
                cur += sub.len();
                break;
            }
        }
        let body_start = cur;
        while cur < bytes.len() && is_token_char(bytes[cur]) {
            cur += 1;
        }
        if cur - body_start >= 20 {
            return Some(cur);
        }
    }

    // Stripe secret/restricted keys: [sr]k_(live|test)_<16+ alnum>
    if rest.starts_with(b"sk_live_")
        || rest.starts_with(b"sk_test_")
        || rest.starts_with(b"rk_live_")
        || rest.starts_with(b"rk_test_")
    {
        let body_start = pos + 8;
        let mut cur = body_start;
        while cur < bytes.len() && bytes[cur].is_ascii_alphanumeric() {
            cur += 1;
        }
        if cur - body_start >= 16 {
            return Some(cur);
        }
    }

    // Slack tokens: xox[baprs]-<10+ alnum/-> or xapp-<10+ alnum/->
    if rest.len() >= 15
        && rest.starts_with(b"xox")
        && matches!(rest[3], b'b' | b'a' | b'p' | b'r' | b's')
        && rest[4] == b'-'
    {
        let mut cur = pos + 5;
        while cur < bytes.len() && (bytes[cur].is_ascii_alphanumeric() || bytes[cur] == b'-') {
            cur += 1;
        }
        if cur - (pos + 5) >= 10 {
            return Some(cur);
        }
    }
    if rest.starts_with(b"xapp-") {
        let mut cur = pos + 5;
        while cur < bytes.len() && (bytes[cur].is_ascii_alphanumeric() || bytes[cur] == b'-') {
            cur += 1;
        }
        if cur - (pos + 5) >= 10 {
            return Some(cur);
        }
    }

    None
}

fn try_match_labeled_generic_secret(bytes: &[u8], pos: usize) -> Option<(usize, usize)> {
    if !is_word_boundary_before(bytes, pos) {
        return None;
    }
    let labels: &[&[u8]] = &[
        b"api_key",
        b"api-key",
        b"apikey",
        b"password",
        b"passwd",
        b"secret",
        b"token",
    ];
    let mut after_key = None;
    for label in labels {
        if let Some(end) = match_ascii_ci(bytes, pos, label) {
            after_key = Some(end);
            break;
        }
    }
    let after_key = after_key?;
    let val_start = skip_key_sep(bytes, after_key)?;
    let mut cur = val_start;
    while cur < bytes.len() && is_value_char(bytes[cur]) {
        cur += 1;
    }
    // Strip trailing punctuation often found in JSON/code (e.g. `,`, `;`, `}`, `)`).
    while cur > val_start && matches!(bytes[cur - 1], b',' | b';' | b'}' | b')') {
        cur -= 1;
    }
    if cur - val_start < 12 {
        return None;
    }
    let val = &bytes[val_start..cur];
    if val == REDACTED.as_bytes() || val == REDACTED_PRIVATE_KEY.as_bytes() {
        return None;
    }
    // Avoid flagging obvious code calls like `token = getTokenFromStore()`
    if val.contains(&b'(') || val.contains(&b')') {
        return None;
    }
    Some((val_start, cur))
}

/// Scrub high-value secret patterns from `input` in strictly linear time,
/// capping inputs at `MAX_SCRUB_INPUT_BYTES` (256 KiB) before scanning.
pub fn scrub_text(input: &str) -> String {
    scrub_text_with_limit(input, MAX_SCRUB_INPUT_BYTES).0
}

/// Scrub high-value secret patterns from `input` in strictly linear time up to
/// `max_bytes`, returning `(scrubbed, truncated_at_cap)`.
pub fn scrub_text_with_limit(input: &str, max_bytes: usize) -> (String, bool) {
    if input.is_empty() {
        return (String::new(), false);
    }
    let (working, truncated_cap) = if input.len() > max_bytes {
        let cut = floor_char_boundary(input, max_bytes);
        (&input[..cut], true)
    } else {
        (input, false)
    };

    let bytes = working.as_bytes();
    let mut out = String::with_capacity(working.len() + if truncated_cap { 12 } else { 0 });
    let mut last_copied = 0usize;
    let mut i = 0usize;

    while i < bytes.len() {
        let b = bytes[i];

        // 1. PEM private keys (PKCS#8, RSA, EC, OPENSSH, ENCRYPTED, and truncated keys)
        if b == b'-'
            && let Some(end) = try_match_pem(bytes, i)
        {
            out.push_str(&working[last_copied..i]);
            out.push_str(REDACTED_PRIVATE_KEY);
            last_copied = end;
            i = end;
            continue;
        }

        // 2. Authorization headers (HTTP and JSON: Bearer / Basic / Token)
        if matches!(b, b'a' | b'A')
            && let Some((val_start, val_end)) = try_match_auth_header(bytes, i)
        {
            out.push_str(&working[last_copied..val_start]);
            out.push_str(REDACTED);
            last_copied = val_end;
            i = val_end;
            continue;
        }

        // 3. Standalone Bearer <token>
        if matches!(b, b'b' | b'B')
            && let Some((val_start, val_end)) = try_match_standalone_bearer(bytes, i)
        {
            out.push_str(&working[last_copied..val_start]);
            out.push_str(REDACTED);
            last_copied = val_end;
            i = val_end;
            continue;
        }

        // 4. AWS secret access key (labeled)
        if matches!(b, b'a' | b'A')
            && let Some((val_start, val_end)) = try_match_aws_secret(bytes, i)
        {
            out.push_str(&working[last_copied..val_start]);
            out.push_str(REDACTED);
            last_copied = val_end;
            i = val_end;
            continue;
        }

        // 5. Azure storage AccountKey= and SAS ?sig= / &sig=
        if matches!(b, b'a' | b'A')
            && let Some((val_start, val_end)) = try_match_azure_account_key(bytes, i)
        {
            out.push_str(&working[last_copied..val_start]);
            out.push_str(REDACTED);
            last_copied = val_end;
            i = val_end;
            continue;
        }
        if matches!(b, b'?' | b'&')
            && let Some((val_start, val_end)) = try_match_azure_sas_sig(bytes, i)
        {
            out.push_str(&working[last_copied..val_start]);
            out.push_str(REDACTED);
            last_copied = val_end;
            i = val_end;
            continue;
        }

        // 6. Slack webhook URLs
        if matches!(b, b'h' | b'H')
            && let Some(end) = try_match_slack_webhook(bytes, i)
        {
            out.push_str(&working[last_copied..i]);
            out.push_str(REDACTED);
            last_copied = end;
            i = end;
            continue;
        }

        // 7. URL basic-auth credentials (scheme://user:password@host)
        if b.is_ascii_alphabetic()
            && let Some((pass_start, pass_end)) = try_match_url_basic_auth(bytes, i)
        {
            out.push_str(&working[last_copied..pass_start]);
            out.push_str(REDACTED);
            last_copied = pass_end;
            i = pass_end + 1; // step past '@'
            continue;
        }

        // 8. JWTs (eyJ...eyJ...sig)
        if b == b'e'
            && let Some(end) = try_match_jwt(bytes, i)
        {
            out.push_str(&working[last_copied..i]);
            out.push_str(REDACTED);
            last_copied = end;
            i = end;
            continue;
        }

        // 9. Distinctively prefixed tokens (AWS, GCP, Google OAuth, GitHub, GitLab, npm, HF, Vercel, OpenAI/Anthropic, Stripe, Slack)
        if matches!(
            b,
            b'A' | b'y' | b'g' | b'n' | b'h' | b'v' | b's' | b'r' | b'x'
        ) && let Some(end) = try_match_prefixed_token(bytes, i)
        {
            out.push_str(&working[last_copied..i]);
            out.push_str(REDACTED);
            last_copied = end;
            i = end;
            continue;
        }

        // 10. Labeled generic secrets (api_key, secret, token, password)
        if matches!(b, b'a' | b'A' | b'p' | b'P' | b's' | b'S' | b't' | b'T')
            && let Some((val_start, val_end)) = try_match_labeled_generic_secret(bytes, i)
        {
            out.push_str(&working[last_copied..val_start]);
            out.push_str(REDACTED);
            last_copied = val_end;
            i = val_end;
            continue;
        }

        // Advance to next UTF-8 character boundary safely.
        i += 1;
        while i < bytes.len() && !working.is_char_boundary(i) {
            i += 1;
        }
    }

    if last_copied == 0 && !truncated_cap {
        return (input.to_string(), false);
    }
    out.push_str(&working[last_copied..]);
    if truncated_cap {
        out.push_str(" [TRUNCATED]");
    }
    (out, truncated_cap)
}

/// Scrub secrets BEFORE truncating so closing markers and minimum-length token
/// rules match the full value instead of leaking truncated prefixes.
pub fn scrub_and_truncate_chars(input: &str, max_chars: usize) -> String {
    let scrubbed = scrub_text(input);
    truncate_chars(&scrubbed, max_chars)
}

/// Scrub secrets BEFORE truncating with an ellipsis.
pub fn scrub_and_truncate_with_ellipsis(input: &str, max_chars: usize) -> String {
    let scrubbed = scrub_text(input);
    truncate_with_ellipsis(&scrubbed, max_chars)
}

pub fn scrub_transcript_turn(turn: &mut TranscriptTurn) {
    turn.text = scrub_text(&turn.text);
    if let Some(work) = &mut turn.work {
        work.headline = scrub_text(&work.headline);
        for step in &mut work.steps {
            step.label = scrub_text(&step.label);
            if let Some(detail) = &mut step.detail {
                *detail = scrub_text(detail);
            }
        }
        if let Some(checklist) = &mut work.checklist {
            for item in checklist {
                item.title = scrub_text(&item.title);
            }
        }
    }
    if let Some(question) = &mut turn.question {
        for item in &mut question.items {
            item.question = scrub_text(&item.question);
            for opt in &mut item.options {
                *opt = scrub_text(opt);
            }
            if let Some(ans) = &mut item.answer {
                *ans = scrub_text(ans);
            }
        }
    }
    if let Some(segments) = &mut turn.segments {
        for seg in segments {
            if let Some(quote) = &mut seg.quote {
                *quote = scrub_text(quote);
            }
            seg.text = scrub_text(&seg.text);
        }
    }
    if let Some(meta) = &mut turn.meta
        && let Some(cmd) = &mut meta.command
    {
        *cmd = scrub_text(cmd);
    }
}

pub fn scrub_transcript_page(page: &mut LocalTranscriptPage) {
    for turn in &mut page.turns {
        scrub_transcript_turn(turn);
    }
}

pub fn scrub_session_summary(summary: &mut LocalSessionSummary) {
    summary.title = scrub_text(&summary.title);
    if let Some(s) = &mut summary.summary {
        *s = scrub_text(s);
    }
    if let Some(d) = &mut summary.status_detail {
        *d = scrub_text(d);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sessions::types::{
        ChecklistStep, ChecklistStepStatus, QuestionBlockMeta, QuestionPromptItem,
        TranscriptTurnMeta, TranscriptTurnRole, UserQuoteSegment, WorkBlockMeta, WorkStepKind,
        WorkStepSummary,
    };

    #[test]
    fn scrubs_pkcs8_rsa_and_unterminated_pem_keys() {
        let pkcs8 = "before -----BEGIN PRIVATE KEY-----\nMIIEvgIBADANBgkqhkiG9w0\n-----END PRIVATE KEY----- after";
        assert_eq!(scrub_text(pkcs8), "before [REDACTED_PRIVATE_KEY] after");

        let rsa = "-----BEGIN RSA PRIVATE KEY-----\nABC123\n-----END RSA PRIVATE KEY-----";
        assert_eq!(scrub_text(rsa), "[REDACTED_PRIVATE_KEY]");

        let unterminated = "key=-----BEGIN PRIVATE KEY-----\nMIIEvgIBADANBgkqhkiG9w0truncated";
        assert_eq!(scrub_text(unterminated), "key=[REDACTED_PRIVATE_KEY]");
    }

    #[test]
    fn scrubs_cloud_and_provider_token_formats() {
        let slack_hook = format!(
            "hook=https://hooks.slack.com/{}/{}/{}/{}",
            "services", "T00000000", "B00000000", "XXXXXXXXXXXXXXXXXXXXXXXX"
        );
        let sample = [
            "aws=AKIAIOSFODNN7EXAMPLE",
            "aws_secret_access_key=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
            "gcp=AIzaSyDaGmWKa4JsXZ-HjGw7ISLn_3namBGqeQe",
            "oauth=ya29.a0AfH6SMBxYz1234567890abcdef",
            "AccountKey=dGhpcyBpcyBhIHZlcnkgbG9uZyBhcnJheSBvZiBiYXNlNjQgY2hhcnM9PQ==",
            "https://acct.blob.core.windows.net/c?sv=2024&sig=abc123%2Fdef456%2Bghi789%3D",
            "postgres://admin:supersecretpass@db.example.com:5432/app",
            "jwt=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3OCJ9.SflKxwRJSMeKKF2QT4fwpMeJf36P",
            "gh=ghp_1234567890abcdef1234567890abcdef1234",
            "ghpat=github_pat_11ABCDEFG0123456789_abcdefghijklmnopqrstuvwxyz0123456789",
            "gl=glpat-abcdefghijklmnopqrstuvwx",
            "npm=npm_1234567890abcdef1234567890abcdef1234",
            "hf=hf_1234567890abcdefghijklmnopqrstuvwxyz",
            "vc=vck_1234567890abcdef1234567890",
            "oai=sk-proj-1234567890abcdef1234567890",
            "stripe=sk_live_51H7xYz1234567890abcdef",
            "slack=xoxb-1234567890-abcdef",
            "slackapp=xapp-1-A1234567890-abcdef",
            slack_hook.as_str(),
            "{\"authorization\": \"Bearer my-super-secret-bearer-token-9999\"}",
            "Authorization: Basic dXNlcjpwYXNzd29yZA==",
            "api_key=\"live-secret-value-123456\"",
        ]
        .join("\n");

        let scrubbed = scrub_text(&sample);
        assert!(!scrubbed.contains("AKIAIOSFODNN7EXAMPLE"));
        assert!(!scrubbed.contains("wJalrXUtnFEMI"));
        assert!(!scrubbed.contains("AIzaSyDaGmWKa4JsXZ"));
        assert!(!scrubbed.contains("ya29.a0AfH6"));
        assert!(!scrubbed.contains("dGhpcyBpcyBh"));
        assert!(!scrubbed.contains("abc123%2Fdef456"));
        assert!(scrubbed.contains("postgres://admin:[REDACTED]@db.example.com:5432/app"));
        assert!(!scrubbed.contains("supersecretpass"));
        assert!(!scrubbed.contains("eyJhbGci"));
        assert!(!scrubbed.contains("ghp_1234"));
        assert!(!scrubbed.contains("github_pat_11"));
        assert!(!scrubbed.contains("glpat-abc"));
        assert!(!scrubbed.contains("npm_1234"));
        assert!(!scrubbed.contains("hf_1234"));
        assert!(!scrubbed.contains("vck_1234"));
        assert!(!scrubbed.contains("sk-proj-1234"));
        assert!(!scrubbed.contains("sk_live_51H7"));
        assert!(!scrubbed.contains("xoxb-1234"));
        assert!(!scrubbed.contains("xapp-1-A123"));
        assert!(!scrubbed.contains("T00000000"));
        assert!(!scrubbed.contains("my-super-secret-bearer-token-9999"));
        assert!(!scrubbed.contains("dXNlcjpwYXNzd29yZA=="));
        assert!(!scrubbed.contains("live-secret-value-123456"));
        assert!(scrubbed.contains("api_key=\"[REDACTED]\""));
        // Idempotent on second pass
        assert_eq!(scrub_text(&scrubbed), scrubbed);
    }

    #[test]
    fn avoids_false_positives_on_ordinary_code() {
        let code = "const task = 'task-123456789012345678901234'; const token = getToken(); const risk = 'risk-abcdef123456789012345678';";
        assert_eq!(scrub_text(code), code);
    }

    #[test]
    fn scrubs_before_truncation_so_prefixes_do_not_leak() {
        let cmd = format!(
            "curl -H 'Authorization: Bearer {}' https://api.example.com/v1/items",
            "A".repeat(80)
        );
        let clipped = scrub_and_truncate_chars(&cmd, 72);
        assert!(clipped.contains("[REDACTED]"));
        assert!(!clipped.contains("AAAA"));
    }

    #[test]
    fn caps_oversized_fields_at_256kib() {
        let huge = format!("{} sk-proj-{}", "x".repeat(MAX_SCRUB_INPUT_BYTES + 100), "Z".repeat(32));
        let scrubbed = scrub_text(&huge);
        assert!(scrubbed.ends_with(" [TRUNCATED]"));
        assert!(scrubbed.len() <= MAX_SCRUB_INPUT_BYTES + 32);
    }

    #[test]
    fn scrubs_all_turn_nested_fields() {
        let mut turn = TranscriptTurn {
            id: "t1".to_string(),
            role: TranscriptTurnRole::Work,
            author: "Claude".to_string(),
            at: "2026-12-24T00:00:00.000Z".to_string(),
            text: "token=ghp_1234567890abcdef1234567890abcdef1234".to_string(),
            status: None,
            work: Some(WorkBlockMeta {
                headline: "Using sk-proj-1234567890abcdef1234567890".to_string(),
                started_at: "2026-12-24T00:00:00.000Z".to_string(),
                ended_at: None,
                step_count: 1,
                steps: vec![WorkStepSummary {
                    id: "s1".to_string(),
                    kind: WorkStepKind::Command,
                    label: "Ran curl AKIAIOSFODNN7EXAMPLE".to_string(),
                    detail: Some("postgres://u:secretpass@host/db".to_string()),
                    at: "2026-12-24T00:00:00.000Z".to_string(),
                }],
                checklist: Some(vec![ChecklistStep {
                    title: "Rotate vck_1234567890abcdef1234567890".to_string(),
                    status: ChecklistStepStatus::Pending,
                }]),
            }),
            question: Some(QuestionBlockMeta {
                pending: false,
                items: vec![QuestionPromptItem {
                    question: "Use key AIzaSyDaGmWKa4JsXZ-HjGw7ISLn_3namBGqeQe?".to_string(),
                    options: vec!["xoxb-1234567890-abcdef".to_string()],
                    multi_select: None,
                    answer: Some("glpat-abcdefghijklmnopqrstuvwx".to_string()),
                }],
            }),
            segments: Some(vec![UserQuoteSegment {
                quote: Some("sk_live_51H7xYz1234567890abcdef".to_string()),
                text: "hf_1234567890abcdefghijklmnopqrstuvwxyz".to_string(),
            }]),
            meta: Some(TranscriptTurnMeta {
                command: Some("export api_key=supersecretvalue1234".to_string()),
                exit_code: Some(0),
                thread_id: None,
                colleague: None,
            }),
        };

        scrub_transcript_turn(&mut turn);
        let serialized = serde_json::to_string(&turn).unwrap();
        for leaked in [
            "ghp_1234",
            "sk-proj-1234",
            "AKIAIOSFODNN7EXAMPLE",
            "secretpass",
            "vck_1234",
            "AIzaSyDaGmWKa4JsXZ",
            "xoxb-1234",
            "glpat-abc",
            "sk_live_51H7",
            "hf_1234",
            "supersecretvalue1234",
        ] {
            assert!(!serialized.contains(leaked), "leaked {leaked} in {serialized}");
        }
    }
}
