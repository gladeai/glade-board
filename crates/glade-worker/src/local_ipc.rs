//! Minimal HTTP/1.1-over-local-IPC client for `glade-board`'s mode-`0600`
//! Unix domain sockets (`control.sock`, `shim.sock`) and Windows named pipes.
//!
//! Used by the native Rust stdio MCP edges (`glade-board mcp` / `desktop-mcp`)
//! and by cooperative supervisor drain during `glade-board update` / `service restart`.

use crate::service::{self, ServicePlatform};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    env,
    io::{ErrorKind, Read, Write},
    path::Path,
    time::Duration,
};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};

/// Compute the canonical local `control.sock` / Windows named pipe path,
/// matching `resolveDesktopControlSocketPath()` in `desktop-ipc.ts`.
pub fn resolve_control_socket_path(
    explicit_root: Option<&Path>,
    explicit_socket: Option<&str>,
) -> String {
    if let Some(sock) = explicit_socket.map(str::trim).filter(|s| !s.is_empty()) {
        return sock.to_string();
    }
    if let Ok(env_sock) = env::var("GLADE_DESKTOP_CONTROL_SOCKET") {
        let trimmed = env_sock.trim();
        if !trimmed.is_empty() {
            return trimmed.to_string();
        }
    }

    let home = service::user_home_dir();
    let (root_dir, _) =
        service::resolve_glade_board_home(explicit_root, ServicePlatform::current(), &home);
    let root_str = root_dir.to_string_lossy().to_string();

    if cfg!(windows) {
        let hash = sha256_hex_16(&root_str);
        return format!(r"\\.\pipe\glade-board-desktop-{hash}");
    }

    let candidate = root_dir.join("desktop").join("control.sock");
    let candidate_str = candidate.to_string_lossy().to_string();
    if candidate_str.len() <= 96 {
        return candidate_str;
    }
    let hash = sha256_hex_16(&root_str);
    env::temp_dir()
        .join(format!("glade-desktop-{hash}.sock"))
        .to_string_lossy()
        .to_string()
}

fn sha256_hex_16(input: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(input.as_bytes());
    let digest = hasher.finalize();
    let mut out = String::with_capacity(16);
    for byte in &digest[..8] {
        out.push_str(&format!("{byte:02x}"));
    }
    out
}

#[derive(Debug, Clone)]
pub enum LocalIpcError {
    /// Failed before transmitting any request bytes (safe to retry during a brief restart).
    ConnectUnavailable(String),
    /// Failed after request bytes were written (never blindly replay side-effecting calls).
    TransportAfterSend(String),
    /// Server responded with a non-2xx HTTP status.
    HttpStatus {
        status: u16,
        code: Option<String>,
        message: String,
    },
    /// Malformed HTTP or JSON payload.
    InvalidResponse(String),
}

impl std::fmt::Display for LocalIpcError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::ConnectUnavailable(msg) => write!(f, "{msg}"),
            Self::TransportAfterSend(msg) => write!(f, "{msg}"),
            Self::HttpStatus { message, .. } => write!(f, "{message}"),
            Self::InvalidResponse(msg) => write!(f, "{msg}"),
        }
    }
}

fn build_http_request(
    method: &str,
    path: &str,
    body: Option<&[u8]>,
    bearer_token: Option<&str>,
) -> Vec<u8> {
    let mut buf = Vec::with_capacity(256 + body.map_or(0, <[u8]>::len));
    let _ = write!(
        buf,
        "{method} {path} HTTP/1.1\r\nHost: desktop-ipc.local\r\nAccept: application/json\r\nConnection: close\r\n"
    );
    if let Some(token) = bearer_token {
        let _ = write!(buf, "Authorization: Bearer {token}\r\n");
    }
    if let Some(bytes) = body {
        let _ = write!(
            buf,
            "Content-Type: application/json; charset=utf-8\r\nContent-Length: {}\r\n",
            bytes.len()
        );
    }
    buf.extend_from_slice(b"\r\n");
    if let Some(bytes) = body {
        buf.extend_from_slice(bytes);
    }
    buf
}

fn decode_chunked_body(raw: &[u8]) -> Result<Vec<u8>, LocalIpcError> {
    let mut out = Vec::new();
    let mut pos = 0;
    while pos < raw.len() {
        let Some(rel_crlf) = raw[pos..].windows(2).position(|w| w == b"\r\n") else {
            return Err(LocalIpcError::InvalidResponse(
                "truncated chunked HTTP body".to_string(),
            ));
        };
        let size_line = std::str::from_utf8(&raw[pos..pos + rel_crlf])
            .map_err(|_| LocalIpcError::InvalidResponse("invalid chunk size UTF-8".to_string()))?;
        let hex_part = size_line.split(';').next().unwrap_or("").trim();
        let chunk_len = usize::from_str_radix(hex_part, 16)
            .map_err(|_| LocalIpcError::InvalidResponse("invalid chunk size hex".to_string()))?;
        pos += rel_crlf + 2;
        if chunk_len == 0 {
            break;
        }
        if pos + chunk_len + 2 > raw.len() {
            return Err(LocalIpcError::InvalidResponse(
                "truncated chunk payload".to_string(),
            ));
        }
        out.extend_from_slice(&raw[pos..pos + chunk_len]);
        pos += chunk_len + 2;
    }
    Ok(out)
}

fn parse_http_json_response(raw: &[u8]) -> Result<Value, LocalIpcError> {
    let Some(header_end) = raw.windows(4).position(|w| w == b"\r\n\r\n") else {
        return Err(LocalIpcError::InvalidResponse(
            "incomplete HTTP response headers".to_string(),
        ));
    };
    let header_str = std::str::from_utf8(&raw[..header_end])
        .map_err(|_| LocalIpcError::InvalidResponse("non-UTF-8 HTTP headers".to_string()))?;
    let mut lines = header_str.split("\r\n");
    let status_line = lines.next().unwrap_or("");
    let status: u16 = status_line
        .split_whitespace()
        .nth(1)
        .and_then(|s| s.parse().ok())
        .ok_or_else(|| {
            LocalIpcError::InvalidResponse(format!("malformed HTTP status line: {status_line}"))
        })?;

    let mut is_chunked = false;
    for line in lines {
        if let Some((k, v)) = line.split_once(':')
            && k.trim().eq_ignore_ascii_case("transfer-encoding")
            && v.to_ascii_lowercase().contains("chunked")
        {
            is_chunked = true;
        }
    }

    let body_slice = &raw[header_end + 4..];
    let body_bytes = if is_chunked {
        decode_chunked_body(body_slice)?
    } else {
        body_slice.to_vec()
    };

    let parsed: Value = if body_bytes.iter().all(|b| b.is_ascii_whitespace()) {
        Value::Object(serde_json::Map::new())
    } else {
        serde_json::from_slice(&body_bytes).map_err(|err| {
            LocalIpcError::InvalidResponse(format!("invalid JSON response ({status}): {err}"))
        })?
    };

    if (200..300).contains(&status) {
        return Ok(parsed);
    }

    let err_obj = parsed.get("error").and_then(Value::as_object);
    let code = err_obj
        .and_then(|o| o.get("code"))
        .and_then(Value::as_str)
        .map(str::to_string);
    let message = err_obj
        .and_then(|o| o.get("message"))
        .and_then(Value::as_str)
        .map(str::to_string)
        .unwrap_or_else(|| format!("IPC request failed with HTTP {status}"));
    Err(LocalIpcError::HttpStatus {
        status,
        code,
        message,
    })
}

async fn exchange_async<S>(
    mut stream: S,
    request_bytes: &[u8],
    timeout_dur: Duration,
) -> Result<Value, LocalIpcError>
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    tokio::time::timeout(timeout_dur, async {
        stream
            .write_all(request_bytes)
            .await
            .map_err(|e| LocalIpcError::TransportAfterSend(format!("IPC write failed: {e}")))?;
        let _ = stream.flush().await;
        let mut resp = Vec::with_capacity(4096);
        stream
            .read_to_end(&mut resp)
            .await
            .map_err(|e| LocalIpcError::TransportAfterSend(format!("IPC read failed: {e}")))?;
        parse_http_json_response(&resp)
    })
    .await
    .map_err(|_| LocalIpcError::TransportAfterSend("IPC request timed out".to_string()))?
}

/// Async JSON HTTP request over a local Unix socket or Windows named pipe.
pub async fn send_local_http_json(
    socket_path: &str,
    method: &str,
    path: &str,
    body: Option<&Value>,
    bearer_token: Option<&str>,
    timeout_dur: Duration,
) -> Result<Value, LocalIpcError> {
    let body_bytes = match body {
        Some(v) => Some(
            serde_json::to_vec(v)
                .map_err(|e| LocalIpcError::InvalidResponse(format!("JSON encode failed: {e}")))?,
        ),
        None => None,
    };
    let request_bytes = build_http_request(method, path, body_bytes.as_deref(), bearer_token);

    #[cfg(unix)]
    {
        let stream = tokio::net::UnixStream::connect(socket_path)
            .await
            .map_err(|e| {
                LocalIpcError::ConnectUnavailable(format!(
                    "could not connect to local socket {socket_path}: {e}"
                ))
            })?;
        exchange_async(stream, &request_bytes, timeout_dur).await
    }

    #[cfg(windows)]
    {
        use tokio::net::windows::named_pipe::ClientOptions;
        let stream = ClientOptions::new().open(socket_path).map_err(|e| {
            LocalIpcError::ConnectUnavailable(format!(
                "could not connect to named pipe {socket_path}: {e}"
            ))
        })?;
        exchange_async(stream, &request_bytes, timeout_dur).await
    }
}

/// Blocking JSON HTTP request over local IPC (safe to call from sync CLI /
/// service restart paths without nesting Tokio runtimes).
pub fn send_local_http_json_blocking(
    socket_path: &str,
    method: &str,
    path: &str,
    body: Option<&Value>,
    bearer_token: Option<&str>,
    timeout_dur: Duration,
) -> Result<Value, LocalIpcError> {
    let body_bytes = match body {
        Some(v) => Some(
            serde_json::to_vec(v)
                .map_err(|e| LocalIpcError::InvalidResponse(format!("JSON encode failed: {e}")))?,
        ),
        None => None,
    };
    let request_bytes = build_http_request(method, path, body_bytes.as_deref(), bearer_token);

    #[cfg(unix)]
    {
        use std::os::unix::net::UnixStream;
        let mut stream = UnixStream::connect(socket_path).map_err(|e| {
            LocalIpcError::ConnectUnavailable(format!(
                "could not connect to local socket {socket_path}: {e}"
            ))
        })?;
        let _ = stream.set_read_timeout(Some(timeout_dur));
        let _ = stream.set_write_timeout(Some(timeout_dur));
        stream
            .write_all(&request_bytes)
            .map_err(|e| LocalIpcError::TransportAfterSend(format!("IPC write failed: {e}")))?;
        let _ = stream.flush();
        let mut resp = Vec::with_capacity(4096);
        stream.read_to_end(&mut resp).map_err(|e| {
            if e.kind() == ErrorKind::WouldBlock || e.kind() == ErrorKind::TimedOut {
                LocalIpcError::TransportAfterSend("IPC request timed out".to_string())
            } else {
                LocalIpcError::TransportAfterSend(format!("IPC read failed: {e}"))
            }
        })?;
        parse_http_json_response(&resp)
    }

    #[cfg(windows)]
    {
        use std::fs::OpenOptions;
        let mut pipe = OpenOptions::new()
            .read(true)
            .write(true)
            .open(socket_path)
            .map_err(|e| {
                LocalIpcError::ConnectUnavailable(format!(
                    "could not connect to named pipe {socket_path}: {e}"
                ))
            })?;
        pipe.write_all(&request_bytes)
            .map_err(|e| LocalIpcError::TransportAfterSend(format!("IPC write failed: {e}")))?;
        let _ = pipe.flush();
        let mut resp = Vec::with_capacity(4096);
        pipe.read_to_end(&mut resp)
            .map_err(|e| LocalIpcError::TransportAfterSend(format!("IPC read failed: {e}")))?;
        parse_http_json_response(&resp)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decodes_chunked_and_content_length_http_json() {
        let plain = b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 11\r\n\r\n{\"ok\":true}";
        assert_eq!(
            parse_http_json_response(plain).unwrap(),
            serde_json::json!({"ok": true})
        );

        let chunked = b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n5\r\n{\"ok\"\r\n6\r\n:true}\r\n0\r\n\r\n";
        assert_eq!(
            parse_http_json_response(chunked).unwrap(),
            serde_json::json!({"ok": true})
        );
    }

    #[test]
    fn parses_error_envelope_into_http_status_error() {
        let raw = b"HTTP/1.1 503 Service Unavailable\r\nContent-Type: application/json\r\n\r\n{\"error\":{\"code\":\"desktop_disabled\",\"message\":\"disabled\"}}";
        match parse_http_json_response(raw) {
            Err(LocalIpcError::HttpStatus {
                status: 503,
                code,
                message,
            }) => {
                assert_eq!(code.as_deref(), Some("desktop_disabled"));
                assert_eq!(message, "disabled");
            }
            other => panic!("unexpected result: {other:?}"),
        }
    }

    #[test]
    fn resolves_control_socket_path_short_and_long() {
        let short = resolve_control_socket_path(Some(Path::new("/tmp/gb-short")), None);
        #[cfg(not(windows))]
        assert!(short.ends_with("/desktop/control.sock"));

        let long_root = std::path::PathBuf::from(format!("/tmp/{}", "a".repeat(120)));
        let long = resolve_control_socket_path(Some(&long_root), None);
        #[cfg(not(windows))]
        {
            assert!(long.len() <= 96);
            assert!(long.contains("glade-desktop-"));
        }
    }
}
