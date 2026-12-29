use super::{
    scrub::scrub_text,
    types::{
        BlockerKind, EndingEvidence, EndingSource, PendingPromptProjection, SessionActivity,
        SessionBlocker, SessionEndingProjection, SessionStatus, TurnOutcome, is_safe_id,
        normalize_whitespace, parse_sqlite_iso, truncate_with_ellipsis,
    },
};
use regex::Regex;
use std::sync::LazyLock;

fn safe_id(id: &str) -> bool {
    is_safe_id(id, true) && scrub_text(id) == id
}

fn display_text(text: &str, limit: usize) -> String {
    static PATH: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
            r#"(?i)(?:^|[\s`'"(=:\[])(?:file:/{1,3}|[a-z]:[/\\]|\\\\|(?:~|\.{1,2})?/)[^\s`'"<>]+"#,
        )
        .unwrap()
    });
    let scrubbed = scrub_text(text);
    let clean = normalize_whitespace(&PATH.replace_all(&scrubbed, " [path]"));
    // The wire budget counts UTF-16 code units, not UTF-8 bytes or scalar values.
    let mut units = 0;
    clean
        .chars()
        .take_while(|c| {
            units += c.len_utf16();
            units <= limit
        })
        .collect()
}

impl SessionEndingProjection {
    pub(super) fn new(
        source: EndingSource,
        recorded_at: String,
        turn_id: Option<String>,
        activity: SessionActivity,
        last_turn_outcome: TurnOutcome,
    ) -> Self {
        Self {
            activity,
            last_turn_outcome,
            pending_prompt: None,
            blocker: None,
            evidence: EndingEvidence {
                source,
                turn_id: turn_id.filter(|id| safe_id(id)),
                recorded_at: parse_sqlite_iso(&recorded_at),
                supersedes_prior_turns: true,
            },
        }
    }

    pub(super) fn with_prompt(mut self, mut prompt: PendingPromptProjection) -> Self {
        prompt.tool_call_id = prompt.tool_call_id.filter(|id| safe_id(id));
        prompt.raised_at = parse_sqlite_iso(&prompt.raised_at);
        prompt.title = display_text(&prompt.title, 512);
        if prompt.title.is_empty() {
            prompt.title = "Waiting for your input".into();
        }
        if let Some(options) = &mut prompt.options {
            options.truncate(32);
            for option in options.iter_mut() {
                *option = display_text(option, 160);
            }
            options.retain(|s| !s.is_empty());
            if options.is_empty() {
                prompt.options = None;
            }
        }
        self.blocker = Some(SessionBlocker {
            kind: BlockerKind::Prompt,
            summary: prompt.title.clone(),
            retry_count: None,
        });
        self.pending_prompt = Some(prompt);
        self
    }

    pub(super) fn with_error(mut self, message: &str) -> Self {
        let summary = display_text(message, 512);
        self.blocker = Some(SessionBlocker {
            kind: BlockerKind::Error,
            summary: if summary.is_empty() {
                "Turn failed".into()
            } else {
                summary
            },
            retry_count: None,
        });
        self
    }

    pub(super) fn status(&self) -> SessionStatus {
        if self.pending_prompt.is_some() {
            SessionStatus::AwaitingInput
        } else if matches!(
            self.last_turn_outcome,
            TurnOutcome::Failed | TurnOutcome::TimedOut
        ) {
            SessionStatus::Failed
        } else if self.activity == SessionActivity::Running {
            SessionStatus::Running
        } else {
            SessionStatus::Idle
        }
    }

    pub(super) fn status_detail(&self) -> Option<String> {
        self.pending_prompt
            .as_ref()
            .map(|p| truncate_with_ellipsis(&p.title, 80))
    }
}
