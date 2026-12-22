//! 统一错误模型：稳定错误码、简短原因、有限脱敏诊断与字段路径。
use serde::{Deserialize, Serialize};

const MAX_MESSAGE_CHARS: usize = 500;
const MAX_DETAILS_CHARS: usize = 16_000;

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
pub struct ErrorField {
    pub path: Vec<String>,
    pub code: String,
    pub message: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
pub struct ErrorInfo {
    pub code: String,
    pub message: String,
    pub details: Option<String>,
    pub fields: Vec<ErrorField>,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
pub struct ErrorEnvelope {
    pub error: ErrorInfo,
}

impl ErrorInfo {
    pub fn new(code: &str, message: &str) -> Self {
        let details = safe_text(message);
        let summary: String = details
            .lines()
            .next()
            .filter(|line| !line.is_empty())
            .unwrap_or(code)
            .chars()
            .take(MAX_MESSAGE_CHARS)
            .collect();
        Self {
            code: code.into(),
            details: (!details.is_empty() && details != summary).then_some(details),
            message: summary,
            fields: vec![],
        }
    }

    pub fn from_status(status: u16, message: &str) -> Self {
        let code = status_code_name(status);
        let trimmed = message.trim();
        let effective = if trimmed.is_empty() {
            default_status_message(status)
        } else {
            trimmed
        };
        Self::new(code, effective)
    }

    pub fn from_error(error: &anyhow::Error, code: &str) -> Self {
        let failure = error.downcast_ref::<RequestFailure>();
        let mut info = failure
            .map(|value| &value.error)
            .or_else(|| error.downcast_ref::<Self>())
            .cloned()
            .unwrap_or_else(|| Self::new(code, &error.to_string()));
        info.message = Self::new(&info.code, &error.to_string()).message;
        let status = failure
            .and_then(|value| value.status)
            .map(|status| format!("HTTP {status}\n"))
            .unwrap_or_default();
        let chain = format!("{error:#}");
        let extra = info.details.as_deref().unwrap_or_default();
        let details = if extra.is_empty() {
            format!("{status}{chain}")
        } else if extra.starts_with(&chain) {
            format!("{status}{extra}")
        } else {
            format!("{status}{chain}\n{extra}")
        };
        let sanitized = safe_text(&details);
        info.details = (!sanitized.is_empty() && sanitized != info.message).then_some(sanitized);
        info
    }

    pub fn validation(fields: Vec<ErrorField>) -> Self {
        let fields = fields
            .into_iter()
            .take(100)
            .map(|mut field| {
                field.message = safe_text(&field.message)
                    .chars()
                    .take(MAX_MESSAGE_CHARS)
                    .collect();
                field
            })
            .collect();
        Self {
            fields,
            ..Self::new("validation_error", "输入校验失败，请检查填写内容")
        }
    }

    pub fn with_details(mut self, details: &str) -> Self {
        let sanitized = safe_text(details);
        self.details = (!sanitized.is_empty() && sanitized != self.message).then_some(sanitized);
        self
    }

    pub fn envelope(self) -> ErrorEnvelope {
        ErrorEnvelope { error: self }
    }
}

impl std::fmt::Display for ErrorInfo {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}", self.message)
    }
}

impl std::error::Error for ErrorInfo {}

impl From<String> for ErrorInfo {
    fn from(message: String) -> Self {
        Self::new("desktop_error", &message)
    }
}

impl From<&str> for ErrorInfo {
    fn from(message: &str) -> Self {
        Self::new("desktop_error", message)
    }
}

impl From<anyhow::Error> for ErrorInfo {
    fn from(error: anyhow::Error) -> Self {
        Self::from_error(&error, "desktop_error")
    }
}

/// 非 HTTP 失败不伪造业务状态码；可跨 Tauri 保留原始 HTTP 业务错误。
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
pub struct RequestFailure {
    pub error: ErrorInfo,
    pub status: Option<u16>,
}

impl RequestFailure {
    pub fn from_error(error: anyhow::Error) -> Self {
        if let Some(failure) = error.downcast_ref::<Self>() {
            return failure.clone();
        }
        Self {
            error: ErrorInfo::from_error(&error, "transport_error"),
            status: None,
        }
    }
}

impl std::fmt::Display for RequestFailure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}", self.error)
    }
}

impl std::error::Error for RequestFailure {}

pub fn status_code_name(status: u16) -> &'static str {
    match status {
        400 => "invalid_request",
        401 => "unauthorized",
        403 => "forbidden",
        404 => "not_found",
        405 => "method_not_allowed",
        409 => "conflict",
        413 => "payload_too_large",
        421 => "misdirected_request",
        422 => "validation_error",
        429 => "rate_limited",
        502 => "bad_gateway",
        503 => "unavailable",
        504 => "gateway_timeout",
        500..=599 => "internal_error",
        _ => "request_error",
    }
}

pub fn default_status_message(status: u16) -> &'static str {
    match status {
        400 => "请求无效",
        401 => "配对会话已失效",
        403 => "不接受此来源的请求",
        404 => "请求的接口不存在",
        405 => "不支持此请求方法",
        409 => "当前状态冲突，请确认后重试",
        413 => "请求内容过大",
        421 => "分享地址不匹配",
        422 => "输入校验失败，请检查填写内容",
        429 => "尝试次数过多，请稍后重试",
        502 => "无法连接业务后台，请重试",
        503 => "服务暂不可用",
        504 => "服务响应超时",
        500..=599 => "服务内部错误",
        _ => "请求失败",
    }
}

/// 展示、传输和复制共用脱敏结果，先脱敏再按字符上限截断。
pub fn safe_text(text: &str) -> String {
    let text = redact_url_credentials(text);
    let text = redact_auth_schemes(&text);
    let text = redact_key_values(&text);
    let text = redact_known_tokens(&text);
    text.chars()
        .take(MAX_DETAILS_CHARS)
        .collect::<String>()
        .trim()
        .to_owned()
}

fn redact_url_credentials(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut cursor = 0;
    while cursor < input.len() {
        let rest = &input[cursor..];
        let lower_prefix = rest.as_bytes();
        let scheme_len = if starts_with_ignore_ascii_case(lower_prefix, b"https://") {
            8
        } else if starts_with_ignore_ascii_case(lower_prefix, b"http://") {
            7
        } else {
            let ch = rest.chars().next().unwrap();
            out.push(ch);
            cursor += ch.len_utf8();
            continue;
        };
        let authority_start = cursor + scheme_len;
        let authority_end = input[authority_start..]
            .find(|ch: char| ch.is_whitespace() || ch == '/' || ch == '?' || ch == '#')
            .map(|offset| authority_start + offset)
            .unwrap_or(input.len());
        let authority = &input[authority_start..authority_end];
        if let Some(at_pos) = authority.rfind('@') {
            if authority[..at_pos].contains(':') {
                out.push_str(&input[cursor..authority_start]);
                out.push_str("[redacted]@");
                out.push_str(&authority[at_pos + 1..]);
                cursor = authority_end;
                continue;
            }
        }
        out.push_str(&input[cursor..authority_start]);
        cursor = authority_start;
    }
    out
}

fn redact_auth_schemes(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0;
    while i < bytes.len() {
        let boundary = i == 0 || !is_word_byte(bytes[i - 1]);
        let scheme = if boundary && starts_with_ignore_ascii_case(&bytes[i..], b"Bearer") {
            Some((6, "Bearer"))
        } else if boundary && starts_with_ignore_ascii_case(&bytes[i..], b"Basic") {
            Some((5, "Basic"))
        } else {
            None
        };
        if let Some((len, label)) = scheme {
            let mut j = i + len;
            let mut ws = 0;
            while j < bytes.len() && bytes[j].is_ascii_whitespace() {
                j += 1;
                ws += 1;
            }
            if ws > 0 && j < bytes.len() {
                let mut end = j;
                while end < bytes.len()
                    && !bytes[end].is_ascii_whitespace()
                    && !matches!(bytes[end], b'"' | b'\'' | b',' | b';' | b')' | b'}')
                {
                    end += 1;
                }
                if end > j {
                    out.push_str(label);
                    out.push_str(" [redacted]");
                    i = end;
                    continue;
                }
            }
        }
        let ch = input[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

fn redact_key_values(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0;
    while i < bytes.len() {
        if is_key_byte(bytes[i]) {
            let start = i;
            while i < bytes.len() && is_key_byte(bytes[i]) {
                i += 1;
            }
            let key = &input[start..i];
            if is_sensitive_key(key) {
                let mut j = i;
                if j < bytes.len() && matches!(bytes[j], b'"' | b'\'') {
                    j += 1;
                }
                while j < bytes.len() && matches!(bytes[j], b' ' | b'\t') {
                    j += 1;
                }
                if j < bytes.len() && matches!(bytes[j], b':' | b'=') {
                    j += 1;
                    while j < bytes.len() && matches!(bytes[j], b' ' | b'\t') {
                        j += 1;
                    }
                    if j < bytes.len() {
                        // Preserve already-redacted `Bearer [redacted]` / `Basic [redacted]` auth headers.
                        if starts_with_ignore_ascii_case(&bytes[j..], b"Bearer [redacted]") {
                            let end = j + b"Bearer [redacted]".len();
                            out.push_str(&input[start..end]);
                            i = end;
                            continue;
                        }
                        if starts_with_ignore_ascii_case(&bytes[j..], b"Basic [redacted]") {
                            let end = j + b"Basic [redacted]".len();
                            out.push_str(&input[start..end]);
                            i = end;
                            continue;
                        }
                        let value_end = if matches!(bytes[j], b'"' | b'\'') {
                            let quote = bytes[j];
                            let mut k = j + 1;
                            let mut escaped = false;
                            while k < bytes.len() {
                                if escaped {
                                    escaped = false;
                                } else if bytes[k] == b'\\' {
                                    escaped = true;
                                } else if bytes[k] == quote {
                                    k += 1;
                                    break;
                                }
                                k += 1;
                            }
                            k
                        } else {
                            let mut k = j;
                            while k < bytes.len()
                                && !bytes[k].is_ascii_whitespace()
                                && !matches!(bytes[k], b'"' | b'\'' | b'&' | b',' | b';' | b'}')
                            {
                                k += 1;
                            }
                            k
                        };
                        if value_end > j {
                            out.push_str(&input[start..j]);
                            out.push_str("[redacted]");
                            i = value_end;
                            continue;
                        }
                    }
                }
            }
            out.push_str(key);
            continue;
        }
        let ch = input[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

fn redact_known_tokens(input: &str) -> String {
    const PREFIXES: &[(&[u8], usize)] = &[
        (b"sk-ant-", 8),
        (b"sk-proj-", 8),
        (b"sk-", 8),
        (b"xai-", 8),
        (b"gsk_", 8),
        (b"AIza", 20),
    ];
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0;
    while i < bytes.len() {
        let boundary = i == 0 || !is_word_byte(bytes[i - 1]);
        if boundary {
            let mut matched_end = None;
            for &(prefix, min_tail) in PREFIXES {
                if bytes[i..].starts_with(prefix) {
                    let mut end = i + prefix.len();
                    while end < bytes.len() && is_token_byte(bytes[end]) {
                        end += 1;
                    }
                    let tail_len = end - (i + prefix.len());
                    let after_boundary = end == bytes.len() || !is_word_byte(bytes[end]);
                    if tail_len >= min_tail && after_boundary {
                        matched_end = Some(end);
                        break;
                    }
                }
            }
            if let Some(end) = matched_end {
                out.push_str("[redacted]");
                i = end;
                continue;
            }
        }
        let ch = input[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

fn starts_with_ignore_ascii_case(haystack: &[u8], needle: &[u8]) -> bool {
    haystack.len() >= needle.len() && haystack[..needle.len()].eq_ignore_ascii_case(needle)
}

fn is_word_byte(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || byte == b'_'
}

fn is_key_byte(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-'
}

fn is_token_byte(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-'
}

fn is_sensitive_key(key: &str) -> bool {
    let lower = key.to_ascii_lowercase();
    lower.ends_with("token")
        || lower.ends_with("password")
        || lower.ends_with("secret")
        || lower == "authorization"
        || lower == "api_key"
        || lower == "api-key"
        || lower == "apikey"
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn redacts_credentials_before_truncation() {
        let text = safe_text(
            "Authorization: Bearer hidden-jwt\npassword=\"two words\"\nobfs_password=secret123\napi_key: sk-proj-1234567890\nhttps://alice:hunter2@example.com/path",
        );
        for secret in [
            "hidden-jwt",
            "two words",
            "secret123",
            "1234567890",
            "alice:hunter2",
        ] {
            assert!(
                !text.contains(secret),
                "leaked secret `{secret}` in `{text}`"
            );
        }
        assert!(text.contains("Bearer [redacted]"));
        assert!(text.contains("https://[redacted]@example.com/path"));
    }

    #[test]
    fn preserves_domain_code_fields_and_http_status() {
        let info = ErrorInfo::validation(vec![ErrorField {
            path: vec!["password".into()],
            code: "required".into(),
            message: "必填".into(),
        }]);
        let error = anyhow::Error::new(info).context("保存失败");
        let restored = ErrorInfo::from_error(&error, "internal_error");
        assert_eq!(restored.code, "validation_error");
        assert_eq!(restored.message, "保存失败");
        assert_eq!(restored.fields[0].path, ["password"]);
        assert!(restored.details.unwrap().contains("输入校验失败"));

        let failure = RequestFailure {
            error: ErrorInfo::new("conflict", "端口冲突"),
            status: Some(409),
        };
        let restored = ErrorInfo::from_error(
            &anyhow::Error::new(failure).context("恢复网关失败"),
            "desktop_error",
        );
        assert_eq!(restored.code, "conflict");
        assert_eq!(restored.message, "恢复网关失败");
        assert!(restored.details.unwrap().contains("HTTP 409"));
    }

    #[test]
    fn status_helper_provides_stable_codes_and_default_messages() {
        let unauthorized = ErrorInfo::from_status(401, "");
        assert_eq!(unauthorized.code, "unauthorized");
        assert_eq!(unauthorized.message, "配对会话已失效");
        assert_eq!(unauthorized.details, None);

        let custom = ErrorInfo::from_status(409, "第一行摘要\n第二行详情");
        assert_eq!(custom.code, "conflict");
        assert_eq!(custom.message, "第一行摘要");
        assert_eq!(custom.details.as_deref(), Some("第一行摘要\n第二行详情"));
    }
}
