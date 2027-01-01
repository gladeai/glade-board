//! Authoritative configuration, policy/alias/billing resolution, and TOML
//! mutation engine for machine-local `targets.toml`.
//!
//! Exposes the `glade-worker config <subcommand>` CLI surface:
//! - `config load [--config PATH] --json`
//! - `config resolve [--config PATH] --project <p> --colleague <c> [--board-policies-json <json>] --json`
//! - `config resolve-desktop [--config PATH] --project <p> --json`
//! - `config project-add [--config PATH] [--name <pattern>] [--cwd <path>] [--repo <owner/repo>]
//!     [--workspace <path>] [--publish <never|on-request>] [--allowed <work,personal>]
//!     [--prefer <work|personal>] [--personal | --work | --both] [--default-colleague <c>]
//!     [--allowed-colleague <c>...] [--json]`
//! - `config init [--config PATH] [--force] [--json]`
//! - `config set-board [--config PATH] [--name <label>] [--team <slug>] [--url <url>] [--json]`
//! - `config align [--config PATH] [--json]`

use crate::{provider_io::write_atomic, targets::default_config_path};
use chrono::{NaiveDate, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    fs,
    path::{Path, PathBuf},
    process::Command,
};
use toml::map::Map as TomlMap;

const STARTER_WORK_PATTERN: &str = "example-work/*";
const STARTER_OSS_PATTERN: &str = "example-oss/*";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum BillingDomain {
    Work,
    Personal,
}

impl BillingDomain {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Work => "work",
            Self::Personal => "personal",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "work" => Some(Self::Work),
            "personal" => Some(Self::Personal),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TargetBackend {
    Ahp,
    Claude,
    Google,
    Codex,
}

impl TargetBackend {
    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "ahp" => Some(Self::Ahp),
            "claude" => Some(Self::Claude),
            "google" => Some(Self::Google),
            "codex" => Some(Self::Codex),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum PublishPolicy {
    #[serde(rename = "never")]
    Never,
    #[serde(rename = "on-request")]
    OnRequest,
}

impl PublishPolicy {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Never => "never",
            Self::OnRequest => "on-request",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "never" => Some(Self::Never),
            "on-request" => Some(Self::OnRequest),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BoardConnectionConfig {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub team: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ObservationStatus {
    Current,
    Aging,
    ModelChanged,
    ReasoningChanged,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all(serialize = "camelCase"))]
pub struct TargetObserved {
    model: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    reasoning: Option<String>,
    #[serde(with = "observation_date")]
    at: NaiveDate,
    #[serde(skip_serializing_if = "Option::is_none")]
    best_for: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    strengths: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    cautions: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    evidence: Option<Vec<String>>,
}

mod observation_date {
    use chrono::NaiveDate;
    use serde::{Deserialize, Deserializer, Serializer, de::Error};

    pub fn deserialize<'de, D: Deserializer<'de>>(de: D) -> Result<NaiveDate, D::Error> {
        let raw = String::deserialize(de)?;
        // Chrono also accepts unpadded components; require the canonical spelling.
        raw.parse::<NaiveDate>()
            .ok()
            .filter(|date| raw.len() == 10 && date.to_string() == raw)
            .ok_or_else(|| D::Error::custom("at must be a valid YYYY-MM-DD date"))
    }

    pub fn serialize<S: Serializer>(date: &NaiveDate, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.collect_str(date)
    }
}

impl TargetObserved {
    pub(crate) fn parse(value: toml::Value) -> Result<Self, String> {
        let fields = value.as_table().ok_or("expected a table")?;
        // Check the original values before TOML deserialization can coerce dates to strings.
        for (field, item) in fields {
            let strings = match item {
                toml::Value::Array(items) => items.as_slice(),
                single => std::slice::from_ref(single),
            };
            if strings
                .iter()
                .any(|v| v.as_str().is_none_or(|s| s.trim().is_empty()))
            {
                return Err(format!("{field} must contain only non-empty strings"));
            }
        }
        value
            .try_into()
            .map_err(|e: toml::de::Error| e.message().to_owned())
    }

    fn status(
        &self,
        model: Option<&str>,
        reasoning: Option<&str>,
        today: NaiveDate,
    ) -> ObservationStatus {
        if Some(self.model.as_str()) != model {
            ObservationStatus::ModelChanged
        } else if self.reasoning.as_deref() != reasoning.filter(|s| !s.is_empty()) {
            ObservationStatus::ReasoningChanged
        } else if (today - self.at).num_days() > 90 {
            ObservationStatus::Aging
        } else {
            ObservationStatus::Current
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind")]
pub enum DelegationTarget {
    #[serde(rename = "saved_assignment", rename_all = "camelCase")]
    SavedAssignment {
        name: String,
        backend: TargetBackend,
        #[serde(skip_serializing_if = "Option::is_none")]
        domain: Option<BillingDomain>,
        #[serde(skip_serializing_if = "Option::is_none")]
        concurrency: Option<u32>,
        config_path: String,
        receipt_path: String,
    },
    #[serde(rename = "colleague", rename_all = "camelCase")]
    Colleague {
        name: String,
        backend: TargetBackend,
        #[serde(skip_serializing_if = "Option::is_none")]
        domain: Option<BillingDomain>,
        #[serde(skip_serializing_if = "Option::is_none")]
        concurrency: Option<u32>,
        #[serde(skip_serializing_if = "Option::is_none")]
        model: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        reasoning: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        observed: Option<TargetObserved>,
        #[serde(skip_serializing_if = "Option::is_none")]
        observation_status: Option<ObservationStatus>,
        #[serde(skip_serializing_if = "Option::is_none")]
        account: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        auth_method: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        codex_home: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        projects: Option<Vec<String>>,
        #[serde(skip_serializing_if = "Option::is_none")]
        profile: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        code: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        user_data_dir: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        provider: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        auto_approve: Option<String>,
    },
}

impl DelegationTarget {
    pub fn name(&self) -> &str {
        match self {
            Self::SavedAssignment { name, .. } | Self::Colleague { name, .. } => name,
        }
    }

    pub fn domain(&self) -> Option<BillingDomain> {
        match self {
            Self::SavedAssignment { domain, .. } | Self::Colleague { domain, .. } => *domain,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AliasMapping {
    pub alias: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub work: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub personal: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectPolicy {
    pub pattern: String,
    pub allowed_domains: Vec<BillingDomain>,
    pub prefer_domain: BillingDomain,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub workspace: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub publish: Option<PublishPolicy>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub repo: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub default_colleague: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub allowed_colleagues: Option<Vec<String>>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SessionShareMode {
    #[default]
    Off,
    Summaries,
    Transcripts,
}

impl SessionShareMode {
    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "off" => Some(Self::Off),
            "summaries" => Some(Self::Summaries),
            "transcripts" => Some(Self::Transcripts),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionSharingConfig {
    pub share: SessionShareMode,
    #[serde(default)]
    pub agent_reads: SessionShareMode,
}

pub const DEFAULT_DESKTOP_GRANT_TTL_SECONDS: u64 = 900;
pub const MAX_DESKTOP_GRANT_TTL_SECONDS: u64 = 86_400;
pub const DEFAULT_DESKTOP_PROFILE_ROOT: &str = "desktop-profiles";

pub const NON_GRANTABLE_SCHEMES: &[&str] = &[
    "chrome",
    "chrome-untrusted",
    "edge",
    "about",
    "chrome-extension",
    "moz-extension",
    "devtools",
    "view-source",
    "file",
    "data",
    "javascript",
    "blob",
];

pub const NON_GRANTABLE_HOSTNAMES: &[&str] = &[
    "workbench.localhost",
    "1password.com",
    "1password.eu",
    "1password.ca",
    "vault.bitwarden.com",
    "vault.bitwarden.eu",
    "passwords.google.com",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DesktopMode {
    Off,
    Browser,
    Desktop,
}

impl DesktopMode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Off => "off",
            Self::Browser => "browser",
            Self::Desktop => "desktop",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "off" => Some(Self::Off),
            "browser" => Some(Self::Browser),
            "desktop" => Some(Self::Desktop),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum DesktopConfirmationMode {
    #[serde(rename = "local-only")]
    LocalOnly,
}

impl DesktopConfirmationMode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::LocalOnly => "local-only",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "local-only" => Some(Self::LocalOnly),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum DesktopSurface {
    #[serde(rename = "browser-origin")]
    BrowserOrigin,
    #[serde(rename = "desktop")]
    Desktop,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum BrowserProfileTier {
    Dedicated,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum BrowserDownloadPolicy {
    #[serde(rename = "isolated-dir")]
    IsolatedDir,
    #[serde(rename = "disabled")]
    Disabled,
}

impl BrowserDownloadPolicy {
    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "isolated-dir" => Some(Self::IsolatedDir),
            "disabled" => Some(Self::Disabled),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopProfileRule {
    pub project: String,
    pub profile: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopStandingGrant {
    pub id: String,
    pub project: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub profile: Option<String>,
    pub surface: DesktopSurface,
    pub profile_tier: BrowserProfileTier,
    pub allowed_origins: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub handoff_origins: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub download_policy: Option<BrowserDownloadPolicy>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ttl_seconds: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopConfig {
    pub mode: DesktopMode,
    pub confirmation: DesktopConfirmationMode,
    pub default_grant_ttl_seconds: u64,
    pub profile_root: String,
    #[serde(default)]
    pub extra_denied_origins: Vec<String>,
    #[serde(default)]
    pub profile_rules: Vec<DesktopProfileRule>,
    #[serde(default)]
    pub standing_grants: Vec<DesktopStandingGrant>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlansUsageGateConfig {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_turns_per_run: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_budget_usd_per_run: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub daily_budget_usd_per_automation: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub daily_budget_usd_global: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub weekly_budget_usd_global: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_tokens_daily_global: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_repeated_tool_calls: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CredentialGrantConfig {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub probe: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reconnect_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reconnect_command: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub preserve_env: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CredentialBindingConfig {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub grant: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub probe: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reconnect_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reconnect_command: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub preserve_env: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TargetsConfig {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub board: Option<BoardConnectionConfig>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sessions: Option<SessionSharingConfig>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub desktop: Option<DesktopConfig>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub plans: Option<PlansUsageGateConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub grants: Option<std::collections::BTreeMap<String, CredentialGrantConfig>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub credentials: Option<std::collections::BTreeMap<String, CredentialBindingConfig>>,
    pub targets: Vec<DelegationTarget>,
    pub aliases: Vec<AliasMapping>,
    pub projects: Vec<ProjectPolicy>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(untagged)]
pub enum ResolvedColleagueSelection {
    Ok {
        ok: bool,
        #[serde(rename = "targetName")]
        target_name: String,
        #[serde(rename = "resolvedViaAlias")]
        resolved_via_alias: bool,
        #[serde(skip_serializing_if = "Option::is_none")]
        domain: Option<BillingDomain>,
        #[serde(skip_serializing_if = "Option::is_none")]
        policy: Option<ProjectPolicy>,
    },
    Err {
        ok: bool,
        code: String,
        message: String,
        remediation: String,
    },
}

pub fn starter_targets_toml() -> String {
    format!(
        r#"# Machine-local agent-delegation & glade-board configuration
# Generated by `glade-board init`. Edit freely or update rules with:
#   glade-board project add <org/*|org/repo> --allowed <domains> --prefer <domain> [--workspace <path>]

# --- Work targets (prefer editor AHP host) ---
[targets.work-reviewer]
backend = "ahp"
domain = "work"
model = "provider/frontier-model"
reasoning = "high"
provider = "copilotcli"

# --- Personal targets ---
[targets.personal-claude]
backend = "claude"
domain = "personal"
model = "claude-opus-4-6"

[targets.personal-gemini]
backend = "google"
domain = "personal"
model = "gemini-2.5-pro"

[targets.personal-codex]
backend = "codex"
domain = "personal"
model = "gpt-5.3-codex"

# --- Role aliases (resolved via each project's prefer_domain) ---
[aliases.reviewer]
work = "work-reviewer"
personal = "personal-claude"

# --- Project domain policies (fail-closed for unlisted repos) ---
[projects."{STARTER_WORK_PATTERN}"]
allowed_domains = ["work"]
prefer_domain = "work"

[projects."{STARTER_OSS_PATTERN}"]
allowed_domains = ["personal", "work"]
prefer_domain = "personal"
"#
    )
}

fn non_empty_str(v: Option<&toml::Value>) -> Option<String> {
    v.and_then(toml::Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
}

fn non_empty_str_array(v: Option<&toml::Value>) -> Option<Vec<String>> {
    let arr = v?.as_array()?;
    let items: Vec<String> = arr
        .iter()
        .filter_map(toml::Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .collect();
    Some(items)
}

/// Authoritative billing-domain classifier: explicit `domain` always overrides
/// `work-` / `personal-` name prefixes.
pub fn classify_target_domain(name: &str, domain: Option<BillingDomain>) -> Option<BillingDomain> {
    if let Some(explicit) = domain {
        return Some(explicit);
    }
    if name.starts_with("work-") {
        return Some(BillingDomain::Work);
    }
    if name.starts_with("personal-") {
        return Some(BillingDomain::Personal);
    }
    None
}

/// Parse full `targets.toml` configuration fail-closed.
pub fn parse_targets_config(source: &str) -> Result<TargetsConfig, String> {
    let root: toml::Value = toml::from_str(source).map_err(|e| e.message().to_owned())?;
    let Some(doc) = root.as_table() else {
        return Err("targets.toml root must be a TOML table".into());
    };

    let board = doc.get("board").and_then(toml::Value::as_table).and_then(|t| {
        let name = non_empty_str(t.get("name"))
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty());
        let team = non_empty_str(t.get("team"));
        let url = non_empty_str(t.get("url"));
        if name.is_some() || team.is_some() || url.is_some() {
            Some(BoardConnectionConfig { name, team, url })
        } else {
            None
        }
    });

    let today = Utc::now().date_naive();
    let mut targets = Vec::new();
    if let Some(targets_table) = doc.get("targets").and_then(toml::Value::as_table) {
        for (name, raw_entry) in targets_table {
            let Some(fields) = raw_entry.as_table() else {
                continue;
            };
            let observed = fields
                .get("observed")
                .cloned()
                .map(TargetObserved::parse)
                .transpose()
                .map_err(|err| format!("Invalid [targets.{name}.observed]: {err}"))?;
            if observed.is_some()
                && (fields.contains_key("assignment") || fields.contains_key("chat"))
            {
                return Err(format!(
                    "Invalid [targets.{name}.observed]: only colleagues support observations"
                ));
            }
            let Some(backend) = fields
                .get("backend")
                .and_then(toml::Value::as_str)
                .and_then(TargetBackend::parse)
            else {
                continue;
            };
            let domain = fields
                .get("domain")
                .and_then(toml::Value::as_str)
                .and_then(BillingDomain::parse);
            let concurrency = fields
                .get("concurrency")
                .and_then(toml::Value::as_integer)
                .and_then(|n| u32::try_from(n).ok())
                .map(|n| n.clamp(1, 16));

            if let Some(assignment) = fields.get("assignment").and_then(toml::Value::as_table) {
                if let (Some(config_path), Some(receipt_path)) = (
                    non_empty_str(assignment.get("config")),
                    non_empty_str(assignment.get("receipt")),
                ) {
                    targets.push(DelegationTarget::SavedAssignment {
                        name: name.clone(),
                        backend,
                        domain,
                        concurrency,
                        config_path,
                        receipt_path,
                    });
                }
                continue;
            }

            let auto_approve = non_empty_str(fields.get("auto_approve")).filter(|v| {
                matches!(v.as_str(), "default" | "assisted" | "autoApprove")
            });

            let model = non_empty_str(fields.get("model"));
            let reasoning = non_empty_str(fields.get("reasoning"));
            let observation_status = observed
                .as_ref()
                .map(|o| o.status(model.as_deref(), reasoning.as_deref(), today));
            targets.push(DelegationTarget::Colleague {
                name: name.clone(),
                backend,
                domain,
                concurrency,
                model,
                reasoning,
                observed,
                observation_status,
                account: non_empty_str(fields.get("account")),
                auth_method: non_empty_str(fields.get("auth_method")),
                codex_home: non_empty_str(fields.get("codex_home")),
                projects: non_empty_str_array(fields.get("projects")),
                profile: non_empty_str(fields.get("profile")),
                code: non_empty_str(fields.get("code")),
                user_data_dir: non_empty_str(fields.get("user_data_dir")),
                provider: non_empty_str(fields.get("provider")),
                auto_approve,
            });
        }
    }

    let mut aliases = Vec::new();
    if let Some(aliases_table) = doc.get("aliases").and_then(toml::Value::as_table) {
        for (alias, raw_entry) in aliases_table {
            let Some(fields) = raw_entry.as_table() else {
                continue;
            };
            aliases.push(AliasMapping {
                alias: alias.clone(),
                work: non_empty_str(fields.get("work")),
                personal: non_empty_str(fields.get("personal")),
            });
        }
    }

    let mut projects = Vec::new();
    if let Some(projects_table) = doc.get("projects").and_then(toml::Value::as_table) {
        for (pattern, raw_entry) in projects_table {
            let Some(fields) = raw_entry.as_table() else {
                continue;
            };
            let raw_allowed = fields.get("allowed_domains").and_then(toml::Value::as_array);
            let Some(raw_allowed) = raw_allowed.filter(|a| !a.is_empty()) else {
                return Err(format!(
                    "Invalid [projects.\"{pattern}\"]: allowed_domains must be a non-empty array of \"work\" and/or \"personal\"."
                ));
            };
            let mut allowed_domains = Vec::with_capacity(raw_allowed.len());
            for item in raw_allowed {
                let Some(d) = item.as_str().and_then(BillingDomain::parse) else {
                    return Err(format!(
                        "Invalid [projects.\"{pattern}\"]: allowed_domains may only contain \"work\" or \"personal\"."
                    ));
                };
                allowed_domains.push(d);
            }
            let prefer_domain = fields
                .get("prefer_domain")
                .and_then(toml::Value::as_str)
                .and_then(BillingDomain::parse)
                .unwrap_or(allowed_domains[0]);
            if !allowed_domains.contains(&prefer_domain) {
                return Err(format!(
                    "Invalid [projects.\"{pattern}\"]: prefer_domain \"{}\" must be included in allowed_domains.",
                    prefer_domain.as_str()
                ));
            }
            let publish = match non_empty_str(fields.get("publish")) {
                Some(raw) => match PublishPolicy::parse(&raw) {
                    Some(p) => Some(p),
                    None => {
                        return Err(format!(
                            "Invalid [projects.\"{pattern}\"]: publish must be \"never\" or \"on-request\"."
                        ));
                    }
                },
                None => None,
            };

            projects.push(ProjectPolicy {
                pattern: pattern.clone(),
                allowed_domains,
                prefer_domain,
                workspace: non_empty_str(fields.get("workspace")),
                publish,
                repo: non_empty_str(fields.get("repo")),
                default_colleague: non_empty_str(fields.get("default_colleague")),
                allowed_colleagues: non_empty_str_array(fields.get("allowed_colleagues")),
            });
        }
    }

    let sessions = match doc.get("sessions").and_then(toml::Value::as_table) {
        Some(sessions_table) => {
            let share_raw = non_empty_str(sessions_table.get("share"))
                .unwrap_or_else(|| "off".to_string());
            let Some(share) = SessionShareMode::parse(&share_raw) else {
                return Err(format!(
                    "Invalid [sessions].share \"{share_raw}\": expected \"off\", \"summaries\", or \"transcripts\"."
                ));
            };
            let agent_reads = match sessions_table.get("agent_reads") {
                Some(raw_val) => {
                    let raw_str = raw_val.as_str().map(str::trim).unwrap_or("");
                    match SessionShareMode::parse(raw_str) {
                        Some(mode) => mode,
                        None => {
                            return Err(format!(
                                "Invalid [sessions].agent_reads \"{raw_str}\": expected \"off\", \"summaries\", or \"transcripts\"."
                            ));
                        }
                    }
                }
                None => SessionShareMode::Off,
            };
            Some(SessionSharingConfig { share, agent_reads })
        }
        None => None,
    };

    let desktop = match doc.get("desktop") {
        Some(raw_desktop) => {
            let Some(desktop_table) = raw_desktop.as_table() else {
                return Err("Invalid [desktop]: expected a TOML table.".into());
            };
            Some(parse_desktop_config_from_table(desktop_table)?)
        }
        None => None,
    };

    let plans = match doc.get("plans") {
        Some(raw_plans) => {
            let Some(plans_table) = raw_plans.as_table() else {
                return Err("Invalid [plans]: expected a TOML table.".into());
            };
            Some(parse_plans_config_from_table(plans_table)?)
        }
        None => None,
    };

    let grants = match doc.get("grants") {
        Some(raw_grants) => {
            let Some(grants_table) = raw_grants.as_table() else {
                return Err("Invalid [grants]: expected a TOML table.".into());
            };
            Some(parse_grants_config_from_table(grants_table)?)
        }
        None => None,
    };

    let credentials = match doc.get("credentials") {
        Some(raw_credentials) => {
            let Some(creds_table) = raw_credentials.as_table() else {
                return Err("Invalid [credentials]: expected a TOML table.".into());
            };
            Some(parse_credentials_config_from_table(
                creds_table,
                grants.as_ref(),
            )?)
        }
        None => None,
    };

    Ok(TargetsConfig {
        board,
        sessions,
        desktop,
        plans,
        grants,
        credentials,
        targets,
        aliases,
        projects,
    })
}

fn parse_positive_u64_field(
    table: &toml::map::Map<String, toml::Value>,
    key: &str,
) -> Result<Option<u64>, String> {
    let Some(val) = table.get(key) else {
        return Ok(None);
    };
    let Some(n) = val.as_integer() else {
        return Err(format!("Invalid [plans].{key}: expected a positive integer."));
    };
    if n <= 0 {
        return Err(format!("Invalid [plans].{key}: must be greater than 0."));
    }
    Ok(Some(n as u64))
}

fn parse_positive_f64_field(
    table: &toml::map::Map<String, toml::Value>,
    key: &str,
) -> Result<Option<f64>, String> {
    let Some(val) = table.get(key) else {
        return Ok(None);
    };
    let num = match val {
        toml::Value::Float(f) => *f,
        toml::Value::Integer(n) => *n as f64,
        _ => return Err(format!("Invalid [plans].{key}: expected a positive number.")),
    };
    if !num.is_finite() || num <= 0.0 {
        return Err(format!(
            "Invalid [plans].{key}: must be a positive finite number."
        ));
    }
    Ok(Some(num))
}

pub fn parse_plans_config_from_table(
    table: &toml::map::Map<String, toml::Value>,
) -> Result<PlansUsageGateConfig, String> {
    const ALLOWED_KEYS: &[&str] = &[
        "max_turns_per_run",
        "max_budget_usd_per_run",
        "daily_budget_usd_per_automation",
        "daily_budget_usd_global",
        "weekly_budget_usd_global",
        "max_tokens_daily_global",
        "max_repeated_tool_calls",
    ];
    for key in table.keys() {
        if !ALLOWED_KEYS.contains(&key.as_str()) {
            return Err(format!("Unknown [plans] key \"{key}\"."));
        }
    }
    Ok(PlansUsageGateConfig {
        max_turns_per_run: parse_positive_u64_field(table, "max_turns_per_run")?,
        max_budget_usd_per_run: parse_positive_f64_field(table, "max_budget_usd_per_run")?,
        daily_budget_usd_per_automation: parse_positive_f64_field(
            table,
            "daily_budget_usd_per_automation",
        )?,
        daily_budget_usd_global: parse_positive_f64_field(table, "daily_budget_usd_global")?,
        weekly_budget_usd_global: parse_positive_f64_field(table, "weekly_budget_usd_global")?,
        max_tokens_daily_global: parse_positive_u64_field(table, "max_tokens_daily_global")?,
        max_repeated_tool_calls: parse_positive_u64_field(table, "max_repeated_tool_calls")?,
    })
}

fn is_valid_credential_handle(raw: &str) -> bool {
    let bytes = raw.as_bytes();
    if bytes.is_empty() || bytes.len() > 64 {
        return false;
    }
    if !bytes[0].is_ascii_lowercase() && !bytes[0].is_ascii_digit() {
        return false;
    }
    bytes
        .iter()
        .all(|&b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'-' | b'_' | b'.'))
}

fn parse_probe_argv(val: &toml::Value, label: &str) -> Result<Vec<String>, String> {
    let Some(arr) = val.as_array() else {
        return Err(format!(
            "Invalid {label}.probe: expected a non-empty string array."
        ));
    };
    if arr.is_empty() {
        return Err(format!(
            "Invalid {label}.probe: must contain at least one element."
        ));
    }
    let mut out = Vec::with_capacity(arr.len());
    for item in arr {
        let Some(s) = item.as_str() else {
            return Err(format!("Invalid {label}.probe: entries must be strings."));
        };
        if s.trim().is_empty() || has_ascii_control(s) {
            return Err(format!(
                "Invalid {label}.probe: entries must be non-empty strings without control characters."
            ));
        }
        out.push(s.to_owned());
    }
    Ok(out)
}

fn parse_reconnect_url(val: &toml::Value, label: &str) -> Result<String, String> {
    let Some(raw) = val.as_str() else {
        return Err(format!("Invalid {label}.reconnect_url: expected a string."));
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 2048 || has_ascii_control(trimmed) {
        return Err(format!(
            "Invalid {label}.reconnect_url: must be a non-empty URL without control characters."
        ));
    }
    let parsed = url::Url::parse(trimmed)
        .map_err(|_| format!("Invalid {label}.reconnect_url \"{trimmed}\": not a valid URL."))?;
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(format!(
            "Invalid {label}.reconnect_url \"{trimmed}\": must not contain embedded credentials."
        ));
    }
    let Some(host) = parsed.host_str() else {
        return Err(format!(
            "Invalid {label}.reconnect_url \"{trimmed}\": missing host."
        ));
    };
    let host_lower = host.to_ascii_lowercase();
    let is_https = parsed.scheme() == "https";
    let is_local_http = parsed.scheme() == "http"
        && matches!(host_lower.as_str(), "localhost" | "127.0.0.1" | "[::1]");
    if !is_https && !is_local_http {
        return Err(format!(
            "Invalid {label}.reconnect_url \"{trimmed}\": must use https:// (or loopback http://localhost / http://127.0.0.1 / http://[::1])."
        ));
    }
    Ok(trimmed.to_owned())
}

fn parse_reconnect_command(val: &toml::Value, label: &str) -> Result<String, String> {
    let Some(raw) = val.as_str() else {
        return Err(format!(
            "Invalid {label}.reconnect_command: expected a string."
        ));
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 512 || has_ascii_control(trimmed) {
        return Err(format!(
            "Invalid {label}.reconnect_command: must be a non-empty single-line string."
        ));
    }
    Ok(trimmed.to_owned())
}

fn parse_preserve_env(val: &toml::Value, label: &str) -> Result<Vec<String>, String> {
    let Some(arr) = val.as_array() else {
        return Err(format!(
            "Invalid {label}.preserve_env: expected a string array."
        ));
    };
    let mut out = Vec::with_capacity(arr.len());
    for item in arr {
        let Some(raw) = item.as_str() else {
            return Err(format!(
                "Invalid {label}.preserve_env: entries must be strings."
            ));
        };
        let trimmed = raw.trim();
        let valid = !trimmed.is_empty()
            && trimmed.len() <= 128
            && (trimmed.as_bytes()[0].is_ascii_alphabetic() || trimmed.as_bytes()[0] == b'_')
            && trimmed
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_');
        if !valid {
            return Err(format!(
                "Invalid {label}.preserve_env entry \"{raw}\": must be a valid environment variable name."
            ));
        }
        out.push(trimmed.to_owned());
    }
    Ok(out)
}

pub fn parse_grants_config_from_table(
    table: &toml::map::Map<String, toml::Value>,
) -> Result<std::collections::BTreeMap<String, CredentialGrantConfig>, String> {
    const ALLOWED_KEYS: &[&str] = &[
        "probe",
        "reconnect_url",
        "reconnect_command",
        "preserve_env",
    ];
    let mut out = std::collections::BTreeMap::new();
    for (name, raw_val) in table {
        if !is_valid_credential_handle(name) {
            return Err(format!(
                "Invalid [grants.{name}]: grant name must match [a-z0-9][a-z0-9._-]{{0,63}}."
            ));
        }
        let Some(entry) = raw_val.as_table() else {
            return Err(format!("Invalid [grants.{name}]: expected a TOML table."));
        };
        let label = format!("[grants.{name}]");
        for key in entry.keys() {
            if !ALLOWED_KEYS.contains(&key.as_str()) {
                return Err(format!("Unknown {label} key \"{key}\"."));
            }
        }
        let probe = entry
            .get("probe")
            .map(|v| parse_probe_argv(v, &label))
            .transpose()?;
        let reconnect_url = entry
            .get("reconnect_url")
            .map(|v| parse_reconnect_url(v, &label))
            .transpose()?;
        let reconnect_command = entry
            .get("reconnect_command")
            .map(|v| parse_reconnect_command(v, &label))
            .transpose()?;
        let preserve_env = entry
            .get("preserve_env")
            .map(|v| parse_preserve_env(v, &label))
            .transpose()?
            .unwrap_or_default();
        out.insert(
            name.clone(),
            CredentialGrantConfig {
                probe,
                reconnect_url,
                reconnect_command,
                preserve_env,
            },
        );
    }
    Ok(out)
}

pub fn parse_credentials_config_from_table(
    table: &toml::map::Map<String, toml::Value>,
    grants: Option<&std::collections::BTreeMap<String, CredentialGrantConfig>>,
) -> Result<std::collections::BTreeMap<String, CredentialBindingConfig>, String> {
    const ALLOWED_KEYS: &[&str] = &[
        "grant",
        "probe",
        "reconnect_url",
        "reconnect_command",
        "preserve_env",
    ];
    let mut out = std::collections::BTreeMap::new();
    for (name, raw_val) in table {
        if !is_valid_credential_handle(name) {
            return Err(format!(
                "Invalid [credentials.{name}]: credential name must match [a-z0-9][a-z0-9._-]{{0,63}}."
            ));
        }
        let Some(entry) = raw_val.as_table() else {
            return Err(format!(
                "Invalid [credentials.{name}]: expected a TOML table."
            ));
        };
        let label = format!("[credentials.{name}]");
        for key in entry.keys() {
            if !ALLOWED_KEYS.contains(&key.as_str()) {
                return Err(format!("Unknown {label} key \"{key}\"."));
            }
        }
        let grant = match entry.get("grant") {
            Some(v) => {
                let Some(s) = v.as_str() else {
                    return Err(format!("Invalid {label}.grant: expected a string."));
                };
                let trimmed = s.trim();
                if !is_valid_credential_handle(trimmed) {
                    return Err(format!(
                        "Invalid {label}.grant \"{trimmed}\": must match [a-z0-9][a-z0-9._-]{{0,63}}."
                    ));
                }
                let exists = grants.is_some_and(|g| g.contains_key(trimmed));
                if !exists {
                    return Err(format!(
                        "Invalid {label}.grant \"{trimmed}\": no matching [grants.{trimmed}] entry in targets.toml."
                    ));
                }
                Some(trimmed.to_owned())
            }
            None => None,
        };
        let probe = entry
            .get("probe")
            .map(|v| parse_probe_argv(v, &label))
            .transpose()?;
        let reconnect_url = entry
            .get("reconnect_url")
            .map(|v| parse_reconnect_url(v, &label))
            .transpose()?;
        let reconnect_command = entry
            .get("reconnect_command")
            .map(|v| parse_reconnect_command(v, &label))
            .transpose()?;
        let preserve_env = entry
            .get("preserve_env")
            .map(|v| parse_preserve_env(v, &label))
            .transpose()?
            .unwrap_or_default();
        if let Some(grant_name) = grant.as_deref()
            && (probe.is_some()
                || reconnect_url.is_some()
                || reconnect_command.is_some()
                || !preserve_env.is_empty())
        {
            return Err(format!(
                "Invalid {label}: when \"grant = \\\"{grant_name}\\\"\" is set, define probe, reconnect_url, reconnect_command, and preserve_env on [grants.{grant_name}] rather than overriding per capability."
            ));
        }
        out.insert(
            name.clone(),
            CredentialBindingConfig {
                grant,
                probe,
                reconnect_url,
                reconnect_command,
                preserve_env,
            },
        );
    }
    Ok(out)
}

fn has_ascii_control(raw: &str) -> bool {
    raw.bytes().any(|b| b <= 0x1f || b == 0x7f)
}

/// Validate a safe named browser persona slug (`profile`), forbidding path
/// traversal or separator characters.
pub fn is_valid_persona_slug(raw: &str) -> bool {
    let bytes = raw.as_bytes();
    if bytes.is_empty() || bytes.len() > 64 || raw.contains("..") {
        return false;
    }
    if !bytes[0].is_ascii_alphanumeric() {
        return false;
    }
    bytes
        .iter()
        .all(|&b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
}

/// Parse a strict canonical HTTP(S) origin (`scheme://host[:port]`) with no
/// trailing slash, path, query, fragment, control characters, backslashes, or
/// embedded credentials, returning the normalized lowercase origin.
pub fn parse_canonical_origin(raw: &str) -> Result<String, String> {
    if raw.is_empty() || raw != raw.trim() || has_ascii_control(raw) {
        return Err(format!(
            "Origin \"{raw}\" must be a trimmed non-empty http(s) origin without control characters."
        ));
    }
    let Some((raw_scheme, _)) = raw.split_once(':') else {
        return Err(format!("Origin \"{raw}\" must include an explicit http:// or https:// scheme."));
    };
    let scheme = raw_scheme.to_ascii_lowercase();
    if NON_GRANTABLE_SCHEMES.contains(&scheme.as_str()) {
        return Err(format!(
            "Scheme \"{scheme}:\" is permanently non-grantable."
        ));
    }
    if scheme != "http" && scheme != "https" {
        return Err(format!(
            "Origin \"{raw}\" uses unsupported scheme \"{scheme}:\"; only http:// and https:// are permitted."
        ));
    }
    let prefix = format!("{scheme}://");
    if !raw.to_ascii_lowercase().starts_with(&prefix) {
        return Err(format!(
            "Origin \"{raw}\" must use standard scheme://host[:port] authority syntax."
        ));
    }
    let authority = &raw[prefix.len()..];
    if authority.is_empty()
        || authority
            .chars()
            .any(|c| matches!(c, '/' | '?' | '#' | '@' | '\\'))
    {
        return Err(format!(
            "Origin \"{raw}\" must be a bare scheme://host[:port] without paths, queries, fragments, or credentials."
        ));
    }
    let parsed = url::Url::parse(raw)
        .map_err(|_| format!("Origin \"{raw}\" is not a valid URL."))?;
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(format!(
            "Origin \"{raw}\" must not contain embedded credentials."
        ));
    }
    if parsed.path() != "/" || parsed.query().is_some() || parsed.fragment().is_some() {
        return Err(format!(
            "Origin \"{raw}\" must not include a path, query, or fragment."
        ));
    }
    let origin = parsed.origin().ascii_serialization();
    if origin == "null" {
        return Err(format!("Origin \"{raw}\" has an opaque origin."));
    }
    Ok(origin)
}

fn matches_hostname_or_subdomain(hostname: &str, suffix: &str) -> bool {
    let host = hostname.to_ascii_lowercase();
    let host = host.trim_end_matches('.');
    let target = suffix.to_ascii_lowercase();
    host == target || host.ends_with(&format!(".{target}"))
}

/// Verify a canonical HTTP(S) origin does not hit the compiled-in permanent
/// non-grantable denylist or operator-configured `extra_denied_origins`.
pub fn check_non_grantable_origin(
    canonical_origin: &str,
    extra_denied_origins: &[String],
) -> Result<(), String> {
    let parsed = url::Url::parse(canonical_origin)
        .map_err(|_| format!("Origin \"{canonical_origin}\" is not a valid URL."))?;
    let Some(host) = parsed.host_str() else {
        return Err(format!("Origin \"{canonical_origin}\" is missing a host."));
    };
    for suffix in NON_GRANTABLE_HOSTNAMES {
        if matches_hostname_or_subdomain(host, suffix) {
            return Err(format!(
                "Origin \"{canonical_origin}\" matches permanently non-grantable target \"{suffix}\"."
            ));
        }
    }
    if extra_denied_origins.iter().any(|d| d == canonical_origin) {
        return Err(format!(
            "Origin \"{canonical_origin}\" is explicitly denied by [desktop].extra_denied_origins."
        ));
    }
    Ok(())
}

fn parse_origin_array(
    value: Option<&toml::Value>,
    label: &str,
    allow_empty: bool,
    enforce_denylist: bool,
    extra_denied: &[String],
) -> Result<Vec<String>, String> {
    let Some(raw) = value else {
        return if allow_empty {
            Ok(Vec::new())
        } else {
            Err(format!("Invalid {label}: expected a non-empty array of http(s) origins."))
        };
    };
    let Some(arr) = raw.as_array() else {
        return Err(format!("Invalid {label}: expected an array of strings."));
    };
    if !allow_empty && arr.is_empty() {
        return Err(format!("Invalid {label}: must contain at least one origin."));
    }
    if arr.len() > 64 {
        return Err(format!("Invalid {label}: may contain at most 64 origins."));
    }
    let mut out = Vec::with_capacity(arr.len());
    for item in arr {
        let Some(s) = item.as_str() else {
            return Err(format!("Invalid {label}: entries must be strings."));
        };
        let canonical = parse_canonical_origin(s)
            .map_err(|e| format!("Invalid {label}: {e}"))?;
        if enforce_denylist {
            check_non_grantable_origin(&canonical, extra_denied)
                .map_err(|e| format!("Invalid {label}: {e}"))?;
        }
        if !out.contains(&canonical) {
            out.push(canonical);
        }
    }
    Ok(out)
}

fn parse_positive_ttl_seconds(
    value: &toml::Value,
    label: &str,
) -> Result<u64, String> {
    let Some(v) = value.as_integer() else {
        return Err(format!("Invalid {label}: expected a positive integer."));
    };
    if v < 1 || (v as u64) > MAX_DESKTOP_GRANT_TTL_SECONDS {
        return Err(format!(
            "Invalid {label}: must be between 1 and {MAX_DESKTOP_GRANT_TTL_SECONDS} seconds."
        ));
    }
    Ok(v as u64)
}

fn check_allowed_table_keys(
    table: &TomlMap<String, toml::Value>,
    allowed: &[&str],
    label: &str,
) -> Result<(), String> {
    for key in table.keys() {
        if !allowed.contains(&key.as_str()) {
            return Err(format!("Invalid {label}: unknown field \"{key}\"."));
        }
    }
    Ok(())
}

/// Parse and validate `[desktop]` from a TOML table fail-closed (RFC 0008).
pub fn parse_desktop_config_from_table(
    table: &TomlMap<String, toml::Value>,
) -> Result<DesktopConfig, String> {
    check_allowed_table_keys(
        table,
        &[
            "mode",
            "confirmation",
            "default_grant_ttl_seconds",
            "profile_root",
            "extra_denied_origins",
            "profile_rules",
            "standing_grants",
        ],
        "[desktop]",
    )?;

    let mode = match table.get("mode") {
        None => DesktopMode::Off,
        Some(v) => {
            let raw = v
                .as_str()
                .ok_or_else(|| "Invalid [desktop].mode: expected a string.".to_owned())?;
            DesktopMode::parse(raw).ok_or_else(|| {
                format!("Invalid [desktop].mode \"{raw}\": expected \"off\", \"browser\", or \"desktop\".")
            })?
        }
    };

    let confirmation = match table.get("confirmation") {
        None => DesktopConfirmationMode::LocalOnly,
        Some(v) => {
            let raw = v.as_str().ok_or_else(|| {
                "Invalid [desktop].confirmation: expected a string.".to_owned()
            })?;
            DesktopConfirmationMode::parse(raw).ok_or_else(|| {
                format!(
                    "Invalid [desktop].confirmation \"{raw}\": only \"local-only\" is supported in v1."
                )
            })?
        }
    };

    let default_grant_ttl_seconds = match table.get("default_grant_ttl_seconds") {
        None => DEFAULT_DESKTOP_GRANT_TTL_SECONDS,
        Some(v) => parse_positive_ttl_seconds(v, "[desktop].default_grant_ttl_seconds")?,
    };

    let profile_root = match table.get("profile_root") {
        None => DEFAULT_DESKTOP_PROFILE_ROOT.to_owned(),
        Some(v) => {
            let raw = v.as_str().ok_or_else(|| {
                "Invalid [desktop].profile_root: expected a non-empty string.".to_owned()
            })?;
            if raw.trim().is_empty() || has_ascii_control(raw) {
                return Err(
                    "Invalid [desktop].profile_root: must be a non-empty path without control characters."
                        .into(),
                );
            }
            raw.to_owned()
        }
    };

    let extra_denied_origins = parse_origin_array(
        table.get("extra_denied_origins"),
        "[desktop].extra_denied_origins",
        true,
        false,
        &[],
    )?;

    let mut profile_rules = Vec::new();
    if let Some(raw_rules) = table.get("profile_rules") {
        let Some(arr) = raw_rules.as_array() else {
            return Err("Invalid [desktop.profile_rules]: expected an array of tables.".into());
        };
        for (idx, item) in arr.iter().enumerate() {
            let Some(rule_table) = item.as_table() else {
                return Err(format!(
                    "Invalid [desktop.profile_rules][{idx}]: expected a TOML table."
                ));
            };
            check_allowed_table_keys(
                rule_table,
                &["project", "profile"],
                &format!("[desktop.profile_rules][{idx}]"),
            )?;
            let project = rule_table
                .get("project")
                .and_then(toml::Value::as_str)
                .filter(|s| !s.trim().is_empty() && !has_ascii_control(s))
                .ok_or_else(|| {
                    format!(
                        "Invalid [desktop.profile_rules][{idx}]: non-empty string \"project\" is required."
                    )
                })?
                .to_owned();
            let profile = rule_table
                .get("profile")
                .and_then(toml::Value::as_str)
                .ok_or_else(|| {
                    format!(
                        "Invalid [desktop.profile_rules][{idx}]: string \"profile\" is required."
                    )
                })?;
            if !is_valid_persona_slug(profile) {
                return Err(format!(
                    "Invalid [desktop.profile_rules][{idx}]: profile \"{profile}\" must match [a-zA-Z0-9][a-zA-Z0-9._-]{{0,63}} without \"..\"."
                ));
            }
            profile_rules.push(DesktopProfileRule {
                project,
                profile: profile.to_owned(),
            });
        }
    }

    let mut standing_grants = Vec::new();
    let mut seen_ids = std::collections::BTreeSet::new();
    if let Some(raw_grants) = table.get("standing_grants") {
        let Some(arr) = raw_grants.as_array() else {
            return Err("Invalid [desktop.standing_grants]: expected an array of tables.".into());
        };
        for (idx, item) in arr.iter().enumerate() {
            let Some(grant_table) = item.as_table() else {
                return Err(format!(
                    "Invalid [desktop.standing_grants][{idx}]: expected a TOML table."
                ));
            };
            let label = format!("[desktop.standing_grants][{idx}]");
            if grant_table.contains_key("mode") {
                return Err(format!(
                    "Invalid {label}: foreground or native desktop modes cannot be configured in standing_grants; elevated tiers always require per-attempt human confirmation."
                ));
            }
            check_allowed_table_keys(
                grant_table,
                &[
                    "id",
                    "project",
                    "profile",
                    "surface",
                    "profile_tier",
                    "allowed_origins",
                    "handoff_origins",
                    "download_policy",
                    "ttl_seconds",
                ],
                &label,
            )?;

            let id = grant_table
                .get("id")
                .and_then(toml::Value::as_str)
                .filter(|s| !s.trim().is_empty() && s.len() <= 128 && !has_ascii_control(s))
                .ok_or_else(|| format!("Invalid {label}: non-empty string \"id\" is required."))?
                .to_owned();
            if !seen_ids.insert(id.clone()) {
                return Err(format!(
                    "Invalid {label}: duplicate standing grant id \"{id}\"."
                ));
            }

            let project = grant_table
                .get("project")
                .and_then(toml::Value::as_str)
                .filter(|s| !s.trim().is_empty() && !has_ascii_control(s))
                .ok_or_else(|| {
                    format!("Invalid [desktop.standing_grants] \"{id}\": non-empty string \"project\" is required.")
                })?
                .to_owned();

            let profile = match grant_table.get("profile") {
                None => None,
                Some(v) => {
                    let raw = v.as_str().ok_or_else(|| {
                        format!(
                            "Invalid [desktop.standing_grants] \"{id}\": profile must be a string."
                        )
                    })?;
                    if !is_valid_persona_slug(raw) {
                        return Err(format!(
                            "Invalid [desktop.standing_grants] \"{id}\": profile \"{raw}\" must match [a-zA-Z0-9][a-zA-Z0-9._-]{{0,63}} without \"..\"."
                        ));
                    }
                    Some(raw.to_owned())
                }
            };

            let surface_raw = grant_table
                .get("surface")
                .and_then(toml::Value::as_str)
                .ok_or_else(|| {
                    format!(
                        "Invalid [desktop.standing_grants] \"{id}\": string \"surface\" is required."
                    )
                })?;
            let surface = match surface_raw {
                "browser-origin" => DesktopSurface::BrowserOrigin,
                "desktop" => {
                    return Err(format!(
                        "Invalid [desktop.standing_grants] \"{id}\": surface \"desktop\" (Phase 2 native desktop) cannot be placed in standing_grants in v1."
                    ));
                }
                other => {
                    return Err(format!(
                        "Invalid [desktop.standing_grants] \"{id}\": unsupported surface \"{other}\"; expected \"browser-origin\"."
                    ));
                }
            };

            let profile_tier = match grant_table.get("profile_tier") {
                None => BrowserProfileTier::Dedicated,
                Some(v) => {
                    let raw = v.as_str().ok_or_else(|| {
                        format!(
                            "Invalid [desktop.standing_grants] \"{id}\": profile_tier must be a string."
                        )
                    })?;
                    if raw != "dedicated" {
                        return Err(format!(
                            "Invalid [desktop.standing_grants] \"{id}\": profile_tier \"{raw}\" is not permitted in standing_grants; only \"dedicated\" is supported in v1."
                        ));
                    }
                    BrowserProfileTier::Dedicated
                }
            };

            let allowed_origins = parse_origin_array(
                grant_table.get("allowed_origins"),
                &format!("[desktop.standing_grants] \"{id}\".allowed_origins"),
                false,
                true,
                &extra_denied_origins,
            )?;

            let handoff_origins = parse_origin_array(
                grant_table.get("handoff_origins"),
                &format!("[desktop.standing_grants] \"{id}\".handoff_origins"),
                true,
                true,
                &extra_denied_origins,
            )?;

            let download_policy = match grant_table.get("download_policy") {
                None => None,
                Some(v) => {
                    let raw = v.as_str().ok_or_else(|| {
                        format!(
                            "Invalid [desktop.standing_grants] \"{id}\": download_policy must be a string."
                        )
                    })?;
                    let parsed = BrowserDownloadPolicy::parse(raw).ok_or_else(|| {
                        format!(
                            "Invalid [desktop.standing_grants] \"{id}\": download_policy \"{raw}\" must be \"isolated-dir\" or \"disabled\"."
                        )
                    })?;
                    Some(parsed)
                }
            };

            let ttl_seconds = match grant_table.get("ttl_seconds") {
                None => None,
                Some(v) => Some(parse_positive_ttl_seconds(
                    v,
                    &format!("[desktop.standing_grants] \"{id}\".ttl_seconds"),
                )?),
            };

            standing_grants.push(DesktopStandingGrant {
                id,
                project,
                profile,
                surface,
                profile_tier,
                allowed_origins,
                handoff_origins,
                download_policy,
                ttl_seconds,
            });
        }
    }

    Ok(DesktopConfig {
        mode,
        confirmation,
        default_grant_ttl_seconds,
        profile_root,
        extra_denied_origins,
        profile_rules,
        standing_grants,
    })
}

/// Parse only the `[desktop]` section from raw `targets.toml` text, returning
/// `Ok(None)` when `[desktop]` is absent and `Err(...)` fail-closed on invalid
/// desktop policy syntax or denylist violations.
pub fn parse_desktop_config_from_toml(source: &str) -> Result<Option<DesktopConfig>, String> {
    let root: toml::Value = toml::from_str(source).map_err(|e| e.message().to_owned())?;
    let Some(doc) = root.as_table() else {
        return Err("targets.toml root must be a TOML table".into());
    };
    match doc.get("desktop") {
        Some(raw) => {
            let Some(table) = raw.as_table() else {
                return Err("Invalid [desktop]: expected a TOML table.".into());
            };
            parse_desktop_config_from_table(table).map(Some)
        }
        None => Ok(None),
    }
}

/// Resolve the most specific standing grant matching `project_name` (exact
/// pattern match beats wildcard `*`; longest wildcard prefix wins).
pub fn resolve_desktop_standing_grant<'a>(
    desktop: &'a DesktopConfig,
    project_name: &str,
) -> Option<&'a DesktopStandingGrant> {
    if let Some(exact) = desktop
        .standing_grants
        .iter()
        .find(|g| g.project == project_name)
    {
        return Some(exact);
    }
    desktop
        .standing_grants
        .iter()
        .filter(|g| g.project.ends_with('*') && matches_project_pattern(project_name, &g.project))
        .max_by_key(|g| g.project.len())
}

/// Resolve the named browser persona for `project_name`: an explicit `profile`
/// on the matching standing grant takes precedence over the most specific
/// `[[desktop.profile_rules]]` entry; `None` signals per-project fallback.
pub fn resolve_desktop_persona<'a>(
    desktop: &'a DesktopConfig,
    project_name: &str,
    standing_grant: Option<&'a DesktopStandingGrant>,
) -> Option<&'a str> {
    if let Some(profile) = standing_grant.and_then(|g| g.profile.as_deref()) {
        return Some(profile);
    }
    if let Some(exact) = desktop
        .profile_rules
        .iter()
        .find(|r| r.project == project_name)
    {
        return Some(exact.profile.as_str());
    }
    desktop
        .profile_rules
        .iter()
        .filter(|r| r.project.ends_with('*') && matches_project_pattern(project_name, &r.project))
        .max_by_key(|r| r.project.len())
        .map(|r| r.profile.as_str())
}

pub fn matches_project_pattern(project_name: &str, pattern: &str) -> bool {
    if pattern == project_name {
        return true;
    }
    if let Some(prefix) = pattern.strip_suffix('*') {
        return project_name.starts_with(prefix);
    }
    false
}

pub fn resolve_project_policy<'a>(
    config: &'a TargetsConfig,
    project_name: &str,
) -> Option<&'a ProjectPolicy> {
    if let Some(exact) = config.projects.iter().find(|p| p.pattern == project_name) {
        return Some(exact);
    }
    config
        .projects
        .iter()
        .filter(|p| p.pattern.ends_with('*') && matches_project_pattern(project_name, &p.pattern))
        .max_by_key(|p| p.pattern.len())
}

pub fn resolve_colleague_for_project(
    config: &TargetsConfig,
    project_name: &str,
    requested_colleague: &str,
) -> ResolvedColleagueSelection {
    let has_project_policies = !config.projects.is_empty();
    let policy = resolve_project_policy(config, project_name);
    let suggested_org = match project_name.split_once('/') {
        Some((org, _)) => format!("{org}/*"),
        None => project_name.to_owned(),
    };

    if has_project_policies && policy.is_none() {
        return ResolvedColleagueSelection::Err {
            ok: false,
            code: "unlisted_project".into(),
            message: format!(
                "Project \"{project_name}\" is not listed in targets.toml [projects.*] policy (fail-closed)."
            ),
            remediation: format!(
                "Ask the user whether \"{project_name}\" is work or personal/OSS, then run: glade-board project add \"{suggested_org}\" --allowed personal,work --prefer personal (or --allowed work --prefer work)"
            ),
        };
    }

    if let Some(alias_entry) = config.aliases.iter().find(|a| a.alias == requested_colleague) {
        let Some(policy) = policy else {
            return ResolvedColleagueSelection::Err {
                ok: false,
                code: "unlisted_project".into(),
                message: format!(
                    "Cannot resolve domain-aware alias \"{requested_colleague}\" for unclassified project \"{project_name}\" because no [projects.*] policy matches (fail-closed)."
                ),
                remediation: format!(
                    "Classify \"{project_name}\" first with: glade-board project add \"{suggested_org}\" --allowed personal,work --prefer personal (or --allowed work --prefer work), or pass an explicit target name."
                ),
            };
        };

        let preferred_candidate = match policy.prefer_domain {
            BillingDomain::Work => alias_entry.work.as_deref(),
            BillingDomain::Personal => alias_entry.personal.as_deref(),
        };
        let candidate = preferred_candidate
            .or_else(|| {
                policy
                    .allowed_domains
                    .contains(&BillingDomain::Work)
                    .then_some(alias_entry.work.as_deref())
                    .flatten()
            })
            .or_else(|| {
                policy
                    .allowed_domains
                    .contains(&BillingDomain::Personal)
                    .then_some(alias_entry.personal.as_deref())
                    .flatten()
            });

        let Some(candidate) = candidate else {
            let allowed = join_domains(&policy.allowed_domains, ", ");
            return ResolvedColleagueSelection::Err {
                ok: false,
                code: "unknown_alias".into(),
                message: format!(
                    "Alias \"{requested_colleague}\" has no target mapped for allowed domains ({allowed})."
                ),
                remediation: format!(
                    "Add a mapping under [aliases.{requested_colleague}] in targets.toml or pass an explicit target name."
                ),
            };
        };

        let domain = if alias_entry.personal.as_deref() == Some(candidate) {
            BillingDomain::Personal
        } else {
            BillingDomain::Work
        };

        if !policy.allowed_domains.contains(&domain) {
            let allowed_comma = join_domains(&policy.allowed_domains, ", ");
            let mut with_domain = policy.allowed_domains.clone();
            with_domain.push(domain);
            return ResolvedColleagueSelection::Err {
                ok: false,
                code: "domain_not_allowed".into(),
                message: format!(
                    "Target \"{candidate}\" ({}) is not authorized for project \"{project_name}\" (allowed: {allowed_comma}).",
                    domain.as_str()
                ),
                remediation: format!(
                    "Use a target in an allowed domain ({allowed_comma}) or update policy with: glade-board project add \"{}\" --allowed {} --prefer {}",
                    policy.pattern,
                    join_domains(&with_domain, ","),
                    policy.prefer_domain.as_str()
                ),
            };
        }

        if let Some(allowed_colleagues) = &policy.allowed_colleagues
            && !allowed_colleagues.is_empty()
            && !allowed_colleagues
                .iter()
                .any(|c| c == candidate || c == requested_colleague)
        {
            return ResolvedColleagueSelection::Err {
                ok: false,
                code: "domain_not_allowed".into(),
                message: format!(
                    "Target \"{candidate}\" is not in allowed_colleagues for project \"{project_name}\" (allowed: {}).",
                    allowed_colleagues.join(", ")
                ),
                remediation: format!(
                    "Use an allowed colleague ({}) or update [projects.\"{}\"].allowed_colleagues in targets.toml.",
                    allowed_colleagues.join(", "),
                    policy.pattern
                ),
            };
        }

        return ResolvedColleagueSelection::Ok {
            ok: true,
            target_name: candidate.to_owned(),
            resolved_via_alias: true,
            domain: Some(domain),
            policy: Some(policy.clone()),
        };
    }

    let direct = config.targets.iter().find(|t| t.name() == requested_colleague);
    let inferred_domain = classify_target_domain(requested_colleague, direct.and_then(|t| t.domain()));

    if let (Some(policy), Some(domain)) = (policy, inferred_domain)
        && !policy.allowed_domains.contains(&domain)
    {
        let allowed_comma = join_domains(&policy.allowed_domains, ", ");
        let allowed_slash = join_domains(&policy.allowed_domains, "/");
        let mut with_domain = policy.allowed_domains.clone();
        with_domain.push(domain);
        return ResolvedColleagueSelection::Err {
            ok: false,
            code: "domain_not_allowed".into(),
            message: format!(
                "Target \"{requested_colleague}\" (domain \"{}\") is not authorized for project \"{project_name}\" (allowed: {allowed_comma}).",
                domain.as_str()
            ),
            remediation: format!(
                "Pick a target in {allowed_slash} or update policy via: glade-board project add \"{project_name}\" --allowed {} --prefer {}",
                join_domains(&with_domain, ","),
                policy.prefer_domain.as_str()
            ),
        };
    }

    if let Some(policy) = policy
        && let Some(allowed_colleagues) = &policy.allowed_colleagues
        && !allowed_colleagues.is_empty()
        && !allowed_colleagues.iter().any(|c| c == requested_colleague)
    {
        return ResolvedColleagueSelection::Err {
            ok: false,
            code: "domain_not_allowed".into(),
            message: format!(
                "Target \"{requested_colleague}\" is not in allowed_colleagues for project \"{project_name}\" (allowed: {}).",
                allowed_colleagues.join(", ")
            ),
            remediation: format!(
                "Use an allowed colleague ({}) or update [projects.\"{}\"].allowed_colleagues in targets.toml.",
                allowed_colleagues.join(", "),
                policy.pattern
            ),
        };
    }

    ResolvedColleagueSelection::Ok {
        ok: true,
        target_name: requested_colleague.to_owned(),
        resolved_via_alias: false,
        domain: inferred_domain,
        policy: policy.cloned(),
    }
}

fn join_domains(domains: &[BillingDomain], sep: &str) -> String {
    domains
        .iter()
        .map(|d| d.as_str())
        .collect::<Vec<_>>()
        .join(sep)
}

/// Parse SSH, HTTPS, or ssh:// Git remote URLs into a normalized `org/repo` identifier.
pub fn parse_git_remote_project(remote_url: &str) -> Option<String> {
    let trimmed = remote_url.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        return None;
    }
    let path_part = if has_url_scheme(trimmed) {
        let parsed = url::Url::parse(trimmed).ok()?;
        parsed.path().trim_start_matches('/').to_owned()
    } else {
        // SCP-like syntax: git@github.com:org/repo.git
        let (host_part, rest) = trimmed.split_once(':')?;
        if host_part.contains('/') {
            return None;
        }
        rest.trim_start_matches('/').to_owned()
    };
    if path_part.is_empty() {
        return None;
    }
    let without_git = if path_part.len() >= 4
        && path_part[path_part.len() - 4..].eq_ignore_ascii_case(".git")
    {
        &path_part[..path_part.len() - 4]
    } else {
        path_part.as_str()
    };
    let segments: Vec<&str> = without_git.split('/').filter(|s| !s.is_empty()).collect();
    if segments.len() < 2 {
        return None;
    }
    Some(format!(
        "{}/{}",
        segments[segments.len() - 2],
        segments[segments.len() - 1]
    ))
}

fn has_url_scheme(s: &str) -> bool {
    let Some((scheme, _)) = s.split_once("://") else {
        return false;
    };
    let mut chars = scheme.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    first.is_ascii_alphabetic()
        && chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '-' | '.'))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DetectedGitProject {
    pub repo_root: PathBuf,
    pub project: Option<String>,
}

/// Detect the enclosing Git repository root and `org/repo` identifier from
/// `origin` (falling back to the first configured remote) for `cwd`.
pub fn detect_git_project(cwd: &Path) -> Option<DetectedGitProject> {
    let top_out = Command::new("git")
        .args(["rev-parse", "--show-toplevel"])
        .current_dir(cwd)
        .output()
        .ok()?;
    if !top_out.status.success() {
        return None;
    }
    let top_str = String::from_utf8_lossy(&top_out.stdout).trim().to_owned();
    if top_str.is_empty() {
        return None;
    }
    let repo_root = PathBuf::from(&top_str);
    let repo_root = std::path::absolute(&repo_root).unwrap_or(repo_root);

    let mut project = git_remote_url(&repo_root, "origin").and_then(|u| parse_git_remote_project(&u));
    if project.is_none()
        && let Ok(remotes_out) = Command::new("git")
            .arg("remote")
            .current_dir(&repo_root)
            .output()
        && remotes_out.status.success()
    {
        let stdout = String::from_utf8_lossy(&remotes_out.stdout);
        if let Some(first) = stdout.lines().map(str::trim).find(|l| !l.is_empty()) {
            project = git_remote_url(&repo_root, first).and_then(|u| parse_git_remote_project(&u));
        }
    }

    Some(DetectedGitProject { repo_root, project })
}

fn git_remote_url(repo_root: &Path, remote: &str) -> Option<String> {
    let out = Command::new("git")
        .args(["remote", "get-url", remote])
        .current_dir(repo_root)
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let url = String::from_utf8_lossy(&out.stdout).trim().to_owned();
    (!url.is_empty()).then_some(url)
}

fn resolve_config_path(explicit: Option<&Path>) -> Result<PathBuf, String> {
    if let Some(p) = explicit {
        return Ok(p.to_path_buf());
    }
    default_config_path().ok_or_else(|| "supply --config PATH to locate targets.toml".to_owned())
}

fn ensure_parent_dir(path: &Path) -> Result<(), String> {
    if let Some(parent) = path.parent()
        && !parent.as_os_str().is_empty()
    {
        fs::create_dir_all(parent)
            .map_err(|e| format!("cannot create {}: {e}", parent.display()))?;
    }
    Ok(())
}

fn write_toml_document(path: &Path, table: &TomlMap<String, toml::Value>) -> Result<(), String> {
    ensure_parent_dir(path)?;
    let rendered = toml::to_string_pretty(table)
        .map_err(|e| format!("failed to serialize targets.toml: {e}"))?;
    let content = if rendered.ends_with('\n') {
        rendered
    } else {
        format!("{rendered}\n")
    };
    write_atomic(path, content.as_bytes())
}

fn read_or_scaffold_table(path: &Path) -> Result<TomlMap<String, toml::Value>, String> {
    let raw = match fs::read_to_string(path) {
        Ok(s) => s,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => starter_targets_toml(),
        Err(e) => return Err(format!("cannot read {}: {e}", path.display())),
    };
    let val: toml::Value = toml::from_str(&raw)
        .map_err(|e| format!("invalid {}: {}", path.display(), e.message()))?;
    val.as_table()
        .cloned()
        .ok_or_else(|| format!("invalid {}: root must be a table", path.display()))
}

pub fn init_targets_toml(path: &Path, force: bool) -> Result<bool, String> {
    if !force && path.exists() {
        return Ok(false);
    }
    ensure_parent_dir(path)?;
    write_atomic(path, starter_targets_toml().as_bytes())?;
    Ok(true)
}

pub struct SetBoardInput {
    pub name: Option<String>,
    pub team: Option<String>,
    pub url: Option<String>,
}

pub fn set_board_connection(path: &Path, opts: &SetBoardInput) -> Result<(), String> {
    let mut doc = read_or_scaffold_table(path)?;
    let mut board = doc
        .get("board")
        .and_then(toml::Value::as_table)
        .cloned()
        .unwrap_or_default();

    // A name-only update keeps the endpoint. Supplying a new connection
    // replaces the old team/URL pair as before.
    if opts.team.is_some() || opts.url.is_some() || opts.name.is_none() {
        board.remove("team");
        board.remove("url");
        if let Some(team) = &opts.team {
            board.insert("team".into(), toml::Value::String(team.clone()));
        }
        if let Some(url) = &opts.url {
            board.insert("url".into(), toml::Value::String(url.clone()));
        }
    }
    if let Some(name) = &opts.name {
        board.insert("name".into(), toml::Value::String(name.clone()));
    }

    if board.is_empty() {
        doc.remove("board");
    } else {
        doc.insert("board".into(), toml::Value::Table(board));
    }
    write_toml_document(path, &doc)
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AlignmentRename {
    pub from: String,
    pub to: String,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AlignmentResult {
    pub changed: bool,
    pub renames: Vec<AlignmentRename>,
    pub added_aliases: Vec<String>,
}

pub fn align_targets_toml(path: &Path) -> Result<AlignmentResult, String> {
    let raw = match fs::read_to_string(path) {
        Ok(s) => s,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return Ok(AlignmentResult {
                changed: false,
                renames: Vec::new(),
                added_aliases: Vec::new(),
            });
        }
        Err(e) => return Err(format!("cannot read {}: {e}", path.display())),
    };
    let val: toml::Value = toml::from_str(&raw)
        .map_err(|e| format!("invalid {}: {}", path.display(), e.message()))?;
    let mut doc = val
        .as_table()
        .cloned()
        .ok_or_else(|| format!("invalid {}: root must be a table", path.display()))?;

    let mut targets = doc
        .get("targets")
        .and_then(toml::Value::as_table)
        .cloned()
        .unwrap_or_default();

    let mut renames = Vec::new();
    for (backend, canonical, domain) in [
        ("claude", "personal-claude", "personal"),
        ("google", "personal-gemini", "personal"),
        ("codex", "personal-astra", "personal"),
    ] {
        if targets.contains_key(canonical) {
            continue;
        }
        let candidates: Vec<String> = targets
            .iter()
            .filter_map(|(name, entry)| {
                let table = entry.as_table()?;
                let entry_backend = table.get("backend").and_then(toml::Value::as_str)?;
                (entry_backend == backend && !name.starts_with("work-") && name != canonical)
                    .then(|| name.clone())
            })
            .collect();
        if candidates.len() == 1 {
            let old_name = candidates[0].clone();
            if let Some(toml::Value::Table(mut entry)) = targets.remove(&old_name) {
                entry
                    .entry("domain".to_owned())
                    .or_insert_with(|| toml::Value::String(domain.to_owned()));
                targets.insert(canonical.to_owned(), toml::Value::Table(entry));
                renames.push(AlignmentRename {
                    from: old_name,
                    to: canonical.to_owned(),
                });
            }
        }
    }

    let mut aliases = doc
        .get("aliases")
        .and_then(toml::Value::as_table)
        .cloned()
        .unwrap_or_default();

    let mut added_aliases = Vec::new();
    for (alias, work, personal) in [
        ("astra", "work-astra", "personal-astra"),
        ("neon", "work-neon", "personal-gemini"),
        ("fable", "work-fable", "personal-claude"),
        ("claude", "work-fable", "personal-claude"),
    ] {
        if !aliases.contains_key(alias) {
            let mut m = TomlMap::new();
            m.insert("work".into(), toml::Value::String(work.into()));
            m.insert("personal".into(), toml::Value::String(personal.into()));
            aliases.insert(alias.into(), toml::Value::Table(m));
            added_aliases.push(alias.into());
        }
    }

    let changed = !renames.is_empty() || !added_aliases.is_empty();
    if changed {
        doc.insert("targets".into(), toml::Value::Table(targets));
        doc.insert("aliases".into(), toml::Value::Table(aliases));
        write_toml_document(path, &doc)?;
    }

    Ok(AlignmentResult {
        changed,
        renames,
        added_aliases,
    })
}

#[derive(Debug, Default)]
pub struct DesktopAllowInput {
    pub project: String,
    pub origins: Vec<String>,
    pub profile: Option<String>,
    pub id: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DesktopAllowResult {
    pub path: String,
    pub id: String,
    pub project: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub profile: Option<String>,
    pub allowed_origins: Vec<String>,
    pub created: bool,
}

fn derive_standing_grant_id(project: &str, existing_ids: &std::collections::BTreeSet<String>) -> String {
    let mut slug = String::new();
    let mut prev_dash = false;
    for ch in project.trim().chars() {
        let lower = ch.to_ascii_lowercase();
        if lower.is_ascii_alphanumeric() {
            slug.push(lower);
            prev_dash = false;
        } else if !prev_dash && !slug.is_empty() {
            slug.push('-');
            prev_dash = true;
        }
    }
    let trimmed = slug.trim_matches('-');
    let base_core = if trimmed.is_empty() { "project" } else { trimmed };
    let base = format!("allow-{}", &base_core[..base_core.len().min(48)]);
    if !existing_ids.contains(&base) {
        return base;
    }
    for n in 2..=9999 {
        let candidate = format!("{base}-{n}");
        if !existing_ids.contains(&candidate) {
            return candidate;
        }
    }
    format!("{base}-next")
}

/// Authoritatively add or merge canonical `browser-origin` allowed origins into
/// `[[desktop.standing_grants]]` for `input.project` in `targets.toml`.
/// Re-validates the entire `[desktop]` section fail-closed before writing.
pub fn desktop_allow_origins(
    path: &Path,
    input: DesktopAllowInput,
) -> Result<DesktopAllowResult, String> {
    let project = input.project.trim().to_owned();
    if project.is_empty() || has_ascii_control(&project) {
        return Err("Invalid --project: non-empty project name without control characters is required.".into());
    }
    if input.origins.is_empty() {
        return Err("At least one --origin is required.".into());
    }
    if let Some(ref profile) = input.profile {
        if !is_valid_persona_slug(profile) {
            return Err(format!(
                "Invalid --profile \"{profile}\": must match [a-zA-Z0-9][a-zA-Z0-9._-]{{0,63}} without \"..\"."
            ));
        }
    }
    if let Some(ref explicit_id) = input.id {
        if explicit_id.trim().is_empty() || explicit_id.len() > 128 || has_ascii_control(explicit_id) {
            return Err("Invalid --id: must be 1..128 characters without control characters.".into());
        }
    }

    let mut doc = read_or_scaffold_table(path)?;
    let mut desktop = match doc.get("desktop") {
        None => TomlMap::new(),
        Some(v) => v
            .as_table()
            .cloned()
            .ok_or_else(|| "Invalid [desktop]: expected a TOML table.".to_owned())?,
    };

    // Fail closed if existing [desktop] config is malformed, and collect
    // operator-configured `extra_denied_origins`.
    let existing_cfg = if desktop.is_empty() {
        None
    } else {
        Some(parse_desktop_config_from_table(&desktop)?)
    };
    let extra_denied = existing_cfg
        .as_ref()
        .map(|c| c.extra_denied_origins.as_slice())
        .unwrap_or(&[]);

    if !desktop.contains_key("mode") {
        desktop.insert("mode".into(), toml::Value::String("browser".into()));
    }

    let mut canonical_new = Vec::with_capacity(input.origins.len());
    for raw in &input.origins {
        let canonical = parse_canonical_origin(raw)?;
        check_non_grantable_origin(&canonical, extra_denied)?;
        if !canonical_new.contains(&canonical) {
            canonical_new.push(canonical);
        }
    }

    let mut grants_arr = match desktop.get("standing_grants") {
        None => Vec::new(),
        Some(v) => v
            .as_array()
            .cloned()
            .ok_or_else(|| "Invalid [desktop.standing_grants]: expected an array of tables.".to_owned())?,
    };

    let mut existing_ids = std::collections::BTreeSet::new();
    let mut matched_idx: Option<usize> = None;
    for (idx, item) in grants_arr.iter().enumerate() {
        if let Some(tbl) = item.as_table() {
            if let Some(id) = tbl.get("id").and_then(toml::Value::as_str) {
                existing_ids.insert(id.to_owned());
            }
            let same_project = tbl.get("project").and_then(toml::Value::as_str) == Some(project.as_str());
            let same_surface = tbl.get("surface").and_then(toml::Value::as_str) == Some("browser-origin");
            if matched_idx.is_none() && same_project && same_surface {
                matched_idx = Some(idx);
            }
        }
    }

    let (grant_id, final_origins, final_profile, created) = if let Some(idx) = matched_idx {
        let mut tbl = grants_arr[idx]
            .as_table()
            .cloned()
            .ok_or_else(|| "Invalid [desktop.standing_grants] entry.".to_owned())?;
        let id = tbl
            .get("id")
            .and_then(toml::Value::as_str)
            .ok_or_else(|| "Existing standing grant is missing id.".to_owned())?
            .to_owned();
        let mut merged: Vec<String> = tbl
            .get("allowed_origins")
            .and_then(toml::Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(|v| v.as_str().map(str::to_owned))
                    .collect()
            })
            .unwrap_or_default();
        for origin in &canonical_new {
            if !merged.contains(origin) {
                merged.push(origin.clone());
            }
        }
        if merged.len() > 64 {
            return Err(format!(
                "Standing grant \"{id}\" would exceed the maximum of 64 allowed_origins."
            ));
        }
        tbl.insert(
            "allowed_origins".into(),
            toml::Value::Array(merged.iter().cloned().map(toml::Value::String).collect()),
        );
        if let Some(profile) = &input.profile {
            tbl.insert("profile".into(), toml::Value::String(profile.clone()));
        }
        let final_profile = tbl
            .get("profile")
            .and_then(toml::Value::as_str)
            .map(str::to_owned);
        grants_arr[idx] = toml::Value::Table(tbl);
        (id, merged, final_profile, false)
    } else {
        let id = match input.id {
            Some(explicit) => {
                if existing_ids.contains(&explicit) {
                    return Err(format!("Standing grant id \"{explicit}\" already exists."));
                }
                explicit
            }
            None => derive_standing_grant_id(&project, &existing_ids),
        };
        let mut tbl = TomlMap::new();
        tbl.insert("id".into(), toml::Value::String(id.clone()));
        tbl.insert("project".into(), toml::Value::String(project.clone()));
        if let Some(ref profile) = input.profile {
            tbl.insert("profile".into(), toml::Value::String(profile.clone()));
        }
        tbl.insert("surface".into(), toml::Value::String("browser-origin".into()));
        tbl.insert("profile_tier".into(), toml::Value::String("dedicated".into()));
        tbl.insert(
            "allowed_origins".into(),
            toml::Value::Array(canonical_new.iter().cloned().map(toml::Value::String).collect()),
        );
        grants_arr.push(toml::Value::Table(tbl));
        (id, canonical_new, input.profile.clone(), true)
    };

    desktop.insert("standing_grants".into(), toml::Value::Array(grants_arr));
    // Re-validate the full updated [desktop] section fail-closed before saving.
    let _ = parse_desktop_config_from_table(&desktop)?;

    doc.insert("desktop".into(), toml::Value::Table(desktop));
    write_toml_document(path, &doc)?;

    Ok(DesktopAllowResult {
        path: path.display().to_string(),
        id: grant_id,
        project,
        profile: final_profile,
        allowed_origins: final_origins,
        created,
    })
}

// ---------------------------------------------------------------------------
// Local mode-0600 PlanTemplate approvals store (`plan-approvals.json`, RFC 0011)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanApprovalRecord {
    pub template_id: String,
    pub slug: String,
    pub source: String,
    pub enabled: bool,
    pub state: String,
    pub approved_digest: String,
    pub approved_at: String,
    pub approved_by_surface: String,
    pub state_seq: u64,
    pub updated_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub revoked_by_surface: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanApprovalsStore {
    pub schema: u32,
    pub approvals: std::collections::BTreeMap<String, PlanApprovalRecord>,
}

impl Default for PlanApprovalsStore {
    fn default() -> Self {
        Self {
            schema: 1,
            approvals: std::collections::BTreeMap::new(),
        }
    }
}

#[derive(Debug, Clone, Default)]
pub struct PlanApproveInput {
    pub template_id: String,
    pub slug: String,
    pub source: String,
    pub digest: String,
    pub surface: String,
    pub enabled: Option<bool>,
}

#[derive(Debug, Clone, Default)]
pub struct PlanToggleInput {
    pub slug: String,
    pub enabled: bool,
}

#[derive(Debug, Clone, Default)]
pub struct PlanRevokeInput {
    pub slug: String,
    pub surface: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanApprovalMutationResult {
    pub path: String,
    pub record: PlanApprovalRecord,
}

pub fn plan_approvals_path(targets_config_path: &Path) -> PathBuf {
    match targets_config_path.parent() {
        Some(parent) if !parent.as_os_str().is_empty() => parent.join("plan-approvals.json"),
        _ => PathBuf::from("plan-approvals.json"),
    }
}

fn is_valid_automation_slug(slug: &str) -> bool {
    let bytes = slug.as_bytes();
    if bytes.is_empty() || bytes.len() > 64 {
        return false;
    }
    let is_alnum = |b: u8| b.is_ascii_lowercase() || b.is_ascii_digit();
    if !is_alnum(bytes[0]) || !is_alnum(bytes[bytes.len() - 1]) {
        return false;
    }
    bytes.iter().all(|&b| is_alnum(b) || b == b'-')
}

fn is_valid_sha256_hex(digest: &str) -> bool {
    digest.len() == 64
        && digest
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn validate_plan_source(source: &str) -> Result<(), String> {
    match source {
        "local" | "repository" => Ok(()),
        other => Err(format!(
            "Invalid --source \"{other}\": must be \"local\" or \"repository\"."
        )),
    }
}

fn validate_plan_surface(surface: &str) -> Result<(), String> {
    match surface {
        "workbench-local" | "inspector-local" | "cli-local" => Ok(()),
        other => Err(format!(
            "Invalid --surface \"{other}\": must be \"workbench-local\", \"inspector-local\", or \"cli-local\"."
        )),
    }
}

pub fn load_plan_approvals(approvals_path: &Path) -> Result<PlanApprovalsStore, String> {
    if !approvals_path.exists() {
        return Ok(PlanApprovalsStore::default());
    }
    let raw = fs::read_to_string(approvals_path)
        .map_err(|e| format!("Failed to read {}: {e}", approvals_path.display()))?;
    let store: PlanApprovalsStore = serde_json::from_str(&raw)
        .map_err(|e| format!("Malformed {}: {e}", approvals_path.display()))?;
    if store.schema != 1 {
        return Err(format!(
            "Unsupported {} schema version {} (expected 1).",
            approvals_path.display(),
            store.schema
        ));
    }
    Ok(store)
}

fn save_plan_approvals(approvals_path: &Path, store: &PlanApprovalsStore) -> Result<(), String> {
    ensure_parent_dir(approvals_path)?;
    let text = serde_json::to_string_pretty(store)
        .map_err(|e| format!("Failed to serialize plan-approvals.json: {e}"))?;
    write_atomic(approvals_path, format!("{text}\n").as_bytes())
}

pub fn plan_approve(
    targets_config_path: &Path,
    input: PlanApproveInput,
) -> Result<PlanApprovalMutationResult, String> {
    if !is_valid_automation_slug(&input.slug) {
        return Err(format!(
            "Invalid --slug \"{}\": must be lowercase ASCII kebab-case (1..64 chars).",
            input.slug
        ));
    }
    if input.template_id.trim().is_empty()
        || input.template_id.len() > 256
        || has_ascii_control(&input.template_id)
    {
        return Err("Invalid --template-id: non-empty string (max 256 chars) required.".into());
    }
    validate_plan_source(&input.source)?;
    if !is_valid_sha256_hex(&input.digest) {
        return Err(
            "Invalid --digest: must be a 64-character lowercase SHA-256 hex string.".into(),
        );
    }
    validate_plan_surface(&input.surface)?;

    let path = plan_approvals_path(targets_config_path);
    let mut store = load_plan_approvals(&path)?;
    let now = crate::provider_io::now_iso();
    let prev = store.approvals.get(&input.slug);
    let next_seq = prev.map(|r| r.state_seq.saturating_add(1)).unwrap_or(1);
    let enabled = input.enabled.unwrap_or_else(|| {
        prev.filter(|r| r.state == "approved")
            .map(|r| r.enabled)
            .unwrap_or(true)
    });

    let record = PlanApprovalRecord {
        template_id: input.template_id,
        slug: input.slug.clone(),
        source: input.source,
        enabled,
        state: "approved".into(),
        approved_digest: input.digest,
        approved_at: now.clone(),
        approved_by_surface: input.surface,
        state_seq: next_seq,
        updated_at: now,
        revoked_by_surface: None,
    };
    store.approvals.insert(input.slug, record.clone());
    save_plan_approvals(&path, &store)?;
    Ok(PlanApprovalMutationResult {
        path: path.display().to_string(),
        record,
    })
}

pub fn plan_toggle(
    targets_config_path: &Path,
    input: PlanToggleInput,
) -> Result<PlanApprovalMutationResult, String> {
    if !is_valid_automation_slug(&input.slug) {
        return Err(format!(
            "Invalid --slug \"{}\": must be lowercase ASCII kebab-case (1..64 chars).",
            input.slug
        ));
    }
    let path = plan_approvals_path(targets_config_path);
    let mut store = load_plan_approvals(&path)?;
    let Some(existing) = store.approvals.get_mut(&input.slug) else {
        return Err(format!(
            "Cannot toggle \"{}\": no approved PlanTemplate record exists (approve first).",
            input.slug
        ));
    };
    if existing.state != "approved" {
        return Err(format!(
            "Cannot toggle \"{}\": template state is \"{}\" (must be \"approved\").",
            input.slug, existing.state
        ));
    }
    if existing.enabled != input.enabled {
        existing.state_seq = existing.state_seq.saturating_add(1);
    }
    existing.enabled = input.enabled;
    existing.updated_at = crate::provider_io::now_iso();
    let record = existing.clone();
    save_plan_approvals(&path, &store)?;
    Ok(PlanApprovalMutationResult {
        path: path.display().to_string(),
        record,
    })
}

pub fn plan_revoke(
    targets_config_path: &Path,
    input: PlanRevokeInput,
) -> Result<PlanApprovalMutationResult, String> {
    if !is_valid_automation_slug(&input.slug) {
        return Err(format!(
            "Invalid --slug \"{}\": must be lowercase ASCII kebab-case (1..64 chars).",
            input.slug
        ));
    }
    validate_plan_surface(&input.surface)?;
    let path = plan_approvals_path(targets_config_path);
    let mut store = load_plan_approvals(&path)?;
    let Some(existing) = store.approvals.get_mut(&input.slug) else {
        return Err(format!(
            "Cannot revoke \"{}\": no PlanTemplate approval record exists.",
            input.slug
        ));
    };
    existing.state = "revoked".into();
    existing.enabled = false;
    existing.state_seq = existing.state_seq.saturating_add(1);
    existing.updated_at = crate::provider_io::now_iso();
    existing.revoked_by_surface = Some(input.surface);
    let record = existing.clone();
    save_plan_approvals(&path, &store)?;
    Ok(PlanApprovalMutationResult {
        path: path.display().to_string(),
        record,
    })
}

#[derive(Debug, Default)]
pub struct ProjectAddInput {
    pub name: Option<String>,
    pub cwd: Option<PathBuf>,
    pub repo: Option<String>,
    pub workspace: Option<String>,
    pub publish: Option<PublishPolicy>,
    pub allowed_domains: Option<Vec<BillingDomain>>,
    pub prefer_domain: Option<BillingDomain>,
    pub default_colleague: Option<String>,
    pub allowed_colleagues: Vec<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ProjectAddResult {
    pub path: String,
    pub pattern: String,
    pub allowed_domains: Vec<BillingDomain>,
    pub prefer_domain: BillingDomain,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub workspace: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub repo: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub publish: Option<PublishPolicy>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub default_colleague: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub allowed_colleagues: Option<Vec<String>>,
}

pub fn project_add(path: &Path, input: ProjectAddInput) -> Result<ProjectAddResult, String> {
    let mut doc = read_or_scaffold_table(path)?;
    let mut projects = doc
        .get("projects")
        .and_then(toml::Value::as_table)
        .cloned()
        .unwrap_or_default();

    let detected_git = if let Some(cwd) = &input.cwd {
        detect_git_project(cwd)
    } else if input.repo.is_none() && input.name.is_none() {
        std::env::current_dir()
            .ok()
            .and_then(|d| detect_git_project(&d))
    } else {
        None
    };

    let detected_repo = input
        .repo
        .clone()
        .or_else(|| detected_git.as_ref().and_then(|g| g.project.clone()));

    let pattern = input
        .name
        .clone()
        .or_else(|| detected_repo.clone())
        .ok_or_else(|| {
            "project name/pattern could not be determined; pass --name <org/repo> or run inside a Git repository with an origin remote".to_owned()
        })?;

    let existing_table = projects
        .get(&pattern)
        .and_then(toml::Value::as_table)
        .cloned()
        .unwrap_or_default();

    // Preserve existing allowed_domains / prefer_domain if caller did not override them.
    let existing_allowed: Option<Vec<BillingDomain>> = existing_table
        .get("allowed_domains")
        .and_then(toml::Value::as_array)
        .and_then(|arr| {
            let parsed: Vec<BillingDomain> = arr
                .iter()
                .filter_map(toml::Value::as_str)
                .filter_map(BillingDomain::parse)
                .collect();
            (!parsed.is_empty() && parsed.len() == arr.len()).then_some(parsed)
        });
    let existing_prefer = existing_table
        .get("prefer_domain")
        .and_then(toml::Value::as_str)
        .and_then(BillingDomain::parse);

    let allowed_domains = match input.allowed_domains {
        Some(list) if !list.is_empty() => list,
        Some(_) => {
            return Err("allowed_domains must be a non-empty list of \"work\" and/or \"personal\"".into());
        }
        None => match existing_allowed {
            Some(existing) => existing,
            None => match input.prefer_domain {
                Some(p) => vec![p],
                None => vec![BillingDomain::Personal, BillingDomain::Work],
            },
        },
    };

    let prefer_domain = input
        .prefer_domain
        .or(existing_prefer)
        .filter(|p| allowed_domains.contains(p))
        .unwrap_or(allowed_domains[0]);

    if !allowed_domains.contains(&prefer_domain) {
        return Err(format!(
            "Invalid prefer_domain \"{}\": must be included in allowed_domains ({}).",
            prefer_domain.as_str(),
            join_domains(&allowed_domains, ",")
        ));
    }

    let mut next = existing_table;
    next.insert(
        "allowed_domains".into(),
        toml::Value::Array(
            allowed_domains
                .iter()
                .map(|d| toml::Value::String(d.as_str().into()))
                .collect(),
        ),
    );
    next.insert(
        "prefer_domain".into(),
        toml::Value::String(prefer_domain.as_str().into()),
    );

    let workspace = input.workspace.or_else(|| {
        if !pattern.ends_with('*') {
            input
                .cwd
                .as_ref()
                .map(|c| {
                    detected_git
                        .as_ref()
                        .map(|g| g.repo_root.display().to_string())
                        .unwrap_or_else(|| c.display().to_string())
                })
        } else {
            None
        }
    });
    if let Some(ws) = &workspace {
        next.insert("workspace".into(), toml::Value::String(ws.clone()));
    }

    // Store explicit `repo` when supplied or when auto-detected and distinct from the table key
    // (or preserve an existing `repo` field).
    if let Some(explicit_repo) = &input.repo {
        next.insert("repo".into(), toml::Value::String(explicit_repo.clone()));
    } else if !next.contains_key("repo")
        && let Some(auto_repo) = &detected_repo
        && auto_repo != &pattern
    {
        next.insert("repo".into(), toml::Value::String(auto_repo.clone()));
    }

    if let Some(publish) = input.publish {
        next.insert(
            "publish".into(),
            toml::Value::String(publish.as_str().into()),
        );
    }

    if let Some(default_colleague) = &input.default_colleague {
        next.insert(
            "default_colleague".into(),
            toml::Value::String(default_colleague.clone()),
        );
    }

    if !input.allowed_colleagues.is_empty() {
        next.insert(
            "allowed_colleagues".into(),
            toml::Value::Array(
                input
                    .allowed_colleagues
                    .iter()
                    .map(|c| toml::Value::String(c.clone()))
                    .collect(),
            ),
        );
    }

    let final_workspace = non_empty_str(next.get("workspace"));
    let final_repo = non_empty_str(next.get("repo")).or(detected_repo);
    let final_publish = non_empty_str(next.get("publish")).and_then(|s| PublishPolicy::parse(&s));
    let final_default_colleague = non_empty_str(next.get("default_colleague"));
    let final_allowed_colleagues = non_empty_str_array(next.get("allowed_colleagues"));

    projects.insert(pattern.clone(), toml::Value::Table(next));
    doc.insert("projects".into(), toml::Value::Table(projects));
    write_toml_document(path, &doc)?;

    Ok(ProjectAddResult {
        path: path.display().to_string(),
        pattern,
        allowed_domains,
        prefer_domain,
        workspace: final_workspace,
        repo: final_repo,
        publish: final_publish,
        default_colleague: final_default_colleague,
        allowed_colleagues: final_allowed_colleagues,
    })
}

fn parse_allowed_domains_csv(raw: &str) -> Result<Vec<BillingDomain>, String> {
    let tokens: Vec<&str> = raw
        .split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect();
    if tokens.is_empty() {
        return Err(format!(
            "Invalid --allowed \"{raw}\": must be a comma-separated list of \"work\" and/or \"personal\"."
        ));
    }
    let mut out = Vec::with_capacity(tokens.len());
    for tok in tokens {
        let Some(d) = BillingDomain::parse(tok) else {
            return Err(format!(
                "Invalid --allowed \"{raw}\": must be a comma-separated list of \"work\" and/or \"personal\"."
            ));
        };
        if !out.contains(&d) {
            out.push(d);
        }
    }
    Ok(out)
}

/// CLI entrypoint for `glade-worker [--config PATH] config <subcommand> ...`.
pub fn run(initial_config: Option<&Path>, args: &[String]) -> Result<String, String> {
    let Some((sub, rest)) = args.split_first() else {
        return Err(
            "Usage: glade-worker config <load|resolve|resolve-desktop|desktop-allow|plan-approve|plan-toggle|plan-revoke|project-add|init|set-board|align> [options]"
                .into(),
        );
    };

    match sub.as_str() {
        "load" => cmd_load(initial_config, rest),
        "resolve" => cmd_resolve(initial_config, rest),
        "resolve-desktop" => cmd_resolve_desktop(initial_config, rest),
        "desktop-allow" => cmd_desktop_allow(initial_config, rest),
        "plan-approve" => cmd_plan_approve(initial_config, rest),
        "plan-toggle" => cmd_plan_toggle(initial_config, rest),
        "plan-revoke" => cmd_plan_revoke(initial_config, rest),
        "project-add" => cmd_project_add(initial_config, rest),
        "init" => cmd_init(initial_config, rest),
        "set-board" => cmd_set_board(initial_config, rest),
        "align" => cmd_align(initial_config, rest),
        "--help" | "-h" | "help" => Ok(
            "Usage:\n\
             glade-worker config load [--config PATH] --json\n\
             glade-worker config resolve [--config PATH] --project <p> --colleague <c> [--board-policies-json <json>] --json\n\
             glade-worker config resolve-desktop [--config PATH] --project <p> --json\n\
             glade-worker config desktop-allow [--config PATH] --project <p> --origin <origin> [--origin <origin>...] [--profile <persona>] [--id <id>] [--json]\n\
             glade-worker config plan-approve [--config PATH] --slug <slug> --template-id <id> --source <local|repository> --digest <sha256> --surface <surface> [--enabled <true|false>] [--json]\n\
             glade-worker config plan-toggle [--config PATH] --slug <slug> --enabled <true|false> [--json]\n\
             glade-worker config plan-revoke [--config PATH] --slug <slug> --surface <surface> [--json]\n\
             glade-worker config project-add [--config PATH] [--name <pattern>] [--cwd <path>] [--repo <owner/repo>] [--workspace <path>] [--publish <never|on-request>] [--allowed <work,personal>] [--prefer <work|personal>] [--personal|--work|--both] [--default-colleague <c>] [--allowed-colleague <c>...] [--json]\n\
             glade-worker config init [--config PATH] [--force] [--json]\n\
             glade-worker config set-board [--config PATH] [--name <label>] [--team <slug>] [--url <url>] [--json]\n\
             glade-worker config align [--config PATH] [--json]"
                .into(),
        ),
        other => Err(format!("unknown config subcommand: {other}")),
    }
}

fn cmd_plan_approve(initial_config: Option<&Path>, args: &[String]) -> Result<String, String> {
    let mut config_override = initial_config.map(Path::to_path_buf);
    let mut input = PlanApproveInput::default();
    let mut json_output = false;
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--json" => {
                json_output = true;
                i += 1;
            }
            "--config" => {
                let val = args.get(i + 1).ok_or("--config requires a value")?;
                config_override = Some(PathBuf::from(val));
                i += 2;
            }
            "--slug" => {
                let val = args.get(i + 1).ok_or("--slug requires a value")?;
                input.slug = val.clone();
                i += 2;
            }
            "--template-id" => {
                let val = args.get(i + 1).ok_or("--template-id requires a value")?;
                input.template_id = val.clone();
                i += 2;
            }
            "--source" => {
                let val = args.get(i + 1).ok_or("--source requires a value")?;
                input.source = val.clone();
                i += 2;
            }
            "--digest" => {
                let val = args.get(i + 1).ok_or("--digest requires a value")?;
                input.digest = val.clone();
                i += 2;
            }
            "--surface" => {
                let val = args.get(i + 1).ok_or("--surface requires a value")?;
                input.surface = val.clone();
                i += 2;
            }
            "--enabled" => {
                let val = args.get(i + 1).ok_or("--enabled requires a value")?;
                input.enabled = Some(match val.as_str() {
                    "true" => true,
                    "false" => false,
                    other => {
                        return Err(format!(
                            "invalid --enabled value \"{other}\" (expected true|false)"
                        ));
                    }
                });
                i += 2;
            }
            other => return Err(format!("unknown config plan-approve argument: {other}")),
        }
    }
    let path = resolve_config_path(config_override.as_deref())?;
    let res = plan_approve(&path, input)?;
    if json_output {
        serde_json::to_string_pretty(&res)
            .map_err(|e| format!("failed to serialize plan-approve result: {e}"))
    } else {
        Ok(res.path)
    }
}

fn cmd_plan_toggle(initial_config: Option<&Path>, args: &[String]) -> Result<String, String> {
    let mut config_override = initial_config.map(Path::to_path_buf);
    let mut slug = String::new();
    let mut enabled: Option<bool> = None;
    let mut json_output = false;
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--json" => {
                json_output = true;
                i += 1;
            }
            "--config" => {
                let val = args.get(i + 1).ok_or("--config requires a value")?;
                config_override = Some(PathBuf::from(val));
                i += 2;
            }
            "--slug" => {
                let val = args.get(i + 1).ok_or("--slug requires a value")?;
                slug = val.clone();
                i += 2;
            }
            "--enabled" => {
                let val = args.get(i + 1).ok_or("--enabled requires a value")?;
                enabled = Some(match val.as_str() {
                    "true" => true,
                    "false" => false,
                    other => {
                        return Err(format!(
                            "invalid --enabled value \"{other}\" (expected true|false)"
                        ));
                    }
                });
                i += 2;
            }
            other => return Err(format!("unknown config plan-toggle argument: {other}")),
        }
    }
    let enabled = enabled.ok_or("--enabled <true|false> is required")?;
    let path = resolve_config_path(config_override.as_deref())?;
    let res = plan_toggle(&path, PlanToggleInput { slug, enabled })?;
    if json_output {
        serde_json::to_string_pretty(&res)
            .map_err(|e| format!("failed to serialize plan-toggle result: {e}"))
    } else {
        Ok(res.path)
    }
}

fn cmd_plan_revoke(initial_config: Option<&Path>, args: &[String]) -> Result<String, String> {
    let mut config_override = initial_config.map(Path::to_path_buf);
    let mut input = PlanRevokeInput::default();
    let mut json_output = false;
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--json" => {
                json_output = true;
                i += 1;
            }
            "--config" => {
                let val = args.get(i + 1).ok_or("--config requires a value")?;
                config_override = Some(PathBuf::from(val));
                i += 2;
            }
            "--slug" => {
                let val = args.get(i + 1).ok_or("--slug requires a value")?;
                input.slug = val.clone();
                i += 2;
            }
            "--surface" => {
                let val = args.get(i + 1).ok_or("--surface requires a value")?;
                input.surface = val.clone();
                i += 2;
            }
            other => return Err(format!("unknown config plan-revoke argument: {other}")),
        }
    }
    let path = resolve_config_path(config_override.as_deref())?;
    let res = plan_revoke(&path, input)?;
    if json_output {
        serde_json::to_string_pretty(&res)
            .map_err(|e| format!("failed to serialize plan-revoke result: {e}"))
    } else {
        Ok(res.path)
    }
}

fn cmd_desktop_allow(initial_config: Option<&Path>, args: &[String]) -> Result<String, String> {
    let mut config_override = initial_config.map(Path::to_path_buf);
    let mut input = DesktopAllowInput::default();
    let mut json_output = false;
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--json" => {
                json_output = true;
                i += 1;
            }
            "--config" => {
                let val = args.get(i + 1).ok_or("--config requires a value")?;
                config_override = Some(PathBuf::from(val));
                i += 2;
            }
            "--project" => {
                let val = args.get(i + 1).ok_or("--project requires a value")?;
                input.project = val.clone();
                i += 2;
            }
            "--origin" => {
                let val = args.get(i + 1).ok_or("--origin requires a value")?;
                input.origins.push(val.clone());
                i += 2;
            }
            "--profile" => {
                let val = args.get(i + 1).ok_or("--profile requires a value")?;
                input.profile = Some(val.clone());
                i += 2;
            }
            "--id" => {
                let val = args.get(i + 1).ok_or("--id requires a value")?;
                input.id = Some(val.clone());
                i += 2;
            }
            other => return Err(format!("unknown config desktop-allow argument: {other}")),
        }
    }
    if input.project.trim().is_empty() {
        return Err("--project is required".into());
    }
    let path = resolve_config_path(config_override.as_deref())?;
    let res = desktop_allow_origins(&path, input)?;
    if json_output {
        serde_json::to_string_pretty(&res)
            .map_err(|e| format!("failed to serialize desktop-allow result: {e}"))
    } else {
        Ok(res.path)
    }
}

fn cmd_load(initial_config: Option<&Path>, args: &[String]) -> Result<String, String> {
    let mut config_override = initial_config.map(Path::to_path_buf);
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--json" => i += 1,
            "--config" => {
                let val = args.get(i + 1).ok_or("--config requires a value")?;
                config_override = Some(PathBuf::from(val));
                i += 2;
            }
            other => return Err(format!("unknown config load argument: {other}")),
        }
    }
    let path = resolve_config_path(config_override.as_deref())?;
    let raw = match fs::read_to_string(&path) {
        Ok(s) => s,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return Err(format!("ENOENT: cannot read {}: {e}", path.display()));
        }
        Err(e) => return Err(format!("cannot read {}: {e}", path.display())),
    };
    let parsed = parse_targets_config(&raw)?;
    serde_json::to_string_pretty(&parsed).map_err(|e| format!("failed to serialize config: {e}"))
}

fn cmd_resolve(initial_config: Option<&Path>, args: &[String]) -> Result<String, String> {
    let mut config_override = initial_config.map(Path::to_path_buf);
    let mut project: Option<String> = None;
    let mut colleague: Option<String> = None;
    let mut board_policies_json: Option<String> = None;
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--json" => i += 1,
            "--config" => {
                let val = args.get(i + 1).ok_or("--config requires a value")?;
                config_override = Some(PathBuf::from(val));
                i += 2;
            }
            "--project" => {
                let val = args.get(i + 1).ok_or("--project requires a value")?;
                project = Some(val.clone());
                i += 2;
            }
            "--colleague" => {
                let val = args.get(i + 1).ok_or("--colleague requires a value")?;
                colleague = Some(val.clone());
                i += 2;
            }
            "--board-policies-json" => {
                let val = args
                    .get(i + 1)
                    .ok_or("--board-policies-json requires a value")?;
                board_policies_json = Some(val.clone());
                i += 2;
            }
            other => return Err(format!("unknown config resolve argument: {other}")),
        }
    }
    let project = project.ok_or("--project is required")?;
    let colleague = colleague.ok_or("--colleague is required")?;
    let path = resolve_config_path(config_override.as_deref())?;
    let raw = match fs::read_to_string(&path) {
        Ok(s) => s,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return Err(format!("ENOENT: cannot read {}: {e}", path.display()));
        }
        Err(e) => return Err(format!("cannot read {}: {e}", path.display())),
    };
    let mut config = parse_targets_config(&raw)?;

    if let Some(bp_json) = board_policies_json {
        let board_policies: Vec<ProjectPolicy> = serde_json::from_str(&bp_json)
            .map_err(|e| format!("invalid --board-policies-json: {e}"))?;
        let mut merged = board_policies;
        for local in config.projects {
            if let Some(slot) = merged.iter_mut().find(|p| p.pattern == local.pattern) {
                *slot = local;
            } else {
                merged.push(local);
            }
        }
        config.projects = merged;
    }

    let selection = resolve_colleague_for_project(&config, &project, &colleague);
    serde_json::to_string_pretty(&selection)
        .map_err(|e| format!("failed to serialize resolution: {e}"))
}

fn cmd_resolve_desktop(initial_config: Option<&Path>, args: &[String]) -> Result<String, String> {
    let mut config_override = initial_config.map(Path::to_path_buf);
    let mut project: Option<String> = None;
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--json" => i += 1,
            "--config" => {
                let val = args.get(i + 1).ok_or("--config requires a value")?;
                config_override = Some(PathBuf::from(val));
                i += 2;
            }
            "--project" => {
                let val = args.get(i + 1).ok_or("--project requires a value")?;
                project = Some(val.clone());
                i += 2;
            }
            other => return Err(format!("unknown config resolve-desktop argument: {other}")),
        }
    }
    let project = project.ok_or("--project is required")?;
    let path = resolve_config_path(config_override.as_deref())?;
    let raw = match fs::read_to_string(&path) {
        Ok(s) => s,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return Err(format!("ENOENT: cannot read {}: {e}", path.display()));
        }
        Err(e) => return Err(format!("cannot read {}: {e}", path.display())),
    };
    let config = parse_targets_config(&raw)?;
    let Some(desktop) = config.desktop.as_ref() else {
        return serde_json::to_string_pretty(&json!({
            "mode": "off",
            "confirmation": "local-only",
            "standingGrant": null,
            "persona": null,
        }))
        .map_err(|e| format!("failed to serialize resolve-desktop result: {e}"));
    };
    let grant = resolve_desktop_standing_grant(desktop, &project);
    let persona = resolve_desktop_persona(desktop, &project, grant);
    serde_json::to_string_pretty(&json!({
        "mode": desktop.mode,
        "confirmation": desktop.confirmation,
        "defaultGrantTtlSeconds": desktop.default_grant_ttl_seconds,
        "standingGrant": grant,
        "persona": persona,
    }))
    .map_err(|e| format!("failed to serialize resolve-desktop result: {e}"))
}

fn cmd_project_add(initial_config: Option<&Path>, args: &[String]) -> Result<String, String> {
    let mut config_override = initial_config.map(Path::to_path_buf);
    let mut input = ProjectAddInput::default();
    let mut json_output = false;
    let mut personal = false;
    let mut work = false;
    let mut both = false;
    let mut allowed_raw: Option<String> = None;

    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--json" => {
                json_output = true;
                i += 1;
            }
            "--personal" => {
                personal = true;
                i += 1;
            }
            "--work" => {
                work = true;
                i += 1;
            }
            "--both" => {
                both = true;
                i += 1;
            }
            "--config" => {
                let val = args.get(i + 1).ok_or("--config requires a value")?;
                config_override = Some(PathBuf::from(val));
                i += 2;
            }
            "--name" => {
                let val = args.get(i + 1).ok_or("--name requires a value")?;
                input.name = Some(val.clone());
                i += 2;
            }
            "--cwd" => {
                let val = args.get(i + 1).ok_or("--cwd requires a value")?;
                input.cwd = Some(PathBuf::from(val));
                i += 2;
            }
            "--repo" => {
                let val = args.get(i + 1).ok_or("--repo requires a value")?;
                input.repo = Some(val.clone());
                i += 2;
            }
            "--workspace" => {
                let val = args.get(i + 1).ok_or("--workspace requires a value")?;
                input.workspace = Some(val.clone());
                i += 2;
            }
            "--publish" => {
                let val = args.get(i + 1).ok_or("--publish requires a value")?;
                let parsed = PublishPolicy::parse(val).ok_or_else(|| {
                    format!("Invalid --publish \"{val}\": must be \"never\" or \"on-request\".")
                })?;
                input.publish = Some(parsed);
                i += 2;
            }
            "--allowed" => {
                let val = args.get(i + 1).ok_or("--allowed requires a value")?;
                allowed_raw = Some(val.clone());
                i += 2;
            }
            "--prefer" => {
                let val = args.get(i + 1).ok_or("--prefer requires a value")?;
                let parsed = BillingDomain::parse(val).ok_or_else(|| {
                    format!("Invalid --prefer \"{val}\": must be \"work\" or \"personal\".")
                })?;
                input.prefer_domain = Some(parsed);
                i += 2;
            }
            "--default-colleague" => {
                let val = args
                    .get(i + 1)
                    .ok_or("--default-colleague requires a value")?;
                input.default_colleague = Some(val.clone());
                i += 2;
            }
            "--allowed-colleague" => {
                let val = args
                    .get(i + 1)
                    .ok_or("--allowed-colleague requires a value")?;
                input.allowed_colleagues.push(val.clone());
                i += 2;
            }
            other => return Err(format!("unknown config project-add argument: {other}")),
        }
    }

    let shorthand_count = usize::from(personal) + usize::from(work) + usize::from(both);
    if shorthand_count > 1 {
        return Err("Pass at most one of --personal, --work, or --both.".into());
    }
    if shorthand_count == 1 && allowed_raw.is_some() {
        return Err("Combine either --personal/--work/--both or --allowed, not both.".into());
    }

    if personal {
        input.allowed_domains = Some(vec![BillingDomain::Personal]);
        if input.prefer_domain.is_none() {
            input.prefer_domain = Some(BillingDomain::Personal);
        }
    } else if work {
        input.allowed_domains = Some(vec![BillingDomain::Work]);
        if input.prefer_domain.is_none() {
            input.prefer_domain = Some(BillingDomain::Work);
        }
    } else if both {
        input.allowed_domains = Some(vec![BillingDomain::Personal, BillingDomain::Work]);
        if input.prefer_domain.is_none() {
            input.prefer_domain = Some(BillingDomain::Personal);
        }
    } else if let Some(raw) = allowed_raw {
        input.allowed_domains = Some(parse_allowed_domains_csv(&raw)?);
    }

    let path = resolve_config_path(config_override.as_deref())?;
    let res = project_add(&path, input)?;
    if json_output {
        serde_json::to_string_pretty(&res)
            .map_err(|e| format!("failed to serialize project-add result: {e}"))
    } else {
        Ok(res.path)
    }
}

fn cmd_init(initial_config: Option<&Path>, args: &[String]) -> Result<String, String> {
    let mut config_override = initial_config.map(Path::to_path_buf);
    let mut force = false;
    let mut json_output = false;
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--force" => {
                force = true;
                i += 1;
            }
            "--json" => {
                json_output = true;
                i += 1;
            }
            "--config" => {
                let val = args.get(i + 1).ok_or("--config requires a value")?;
                config_override = Some(PathBuf::from(val));
                i += 2;
            }
            other => return Err(format!("unknown config init argument: {other}")),
        }
    }
    let path = resolve_config_path(config_override.as_deref())?;
    let created = init_targets_toml(&path, force)?;
    if json_output {
        Ok(json!({
            "path": path.display().to_string(),
            "created": created,
        })
        .to_string())
    } else if created {
        Ok(format!("Created {}", path.display()))
    } else {
        Ok(format!("{} already exists", path.display()))
    }
}

fn cmd_set_board(initial_config: Option<&Path>, args: &[String]) -> Result<String, String> {
    let mut config_override = initial_config.map(Path::to_path_buf);
    let mut name: Option<String> = None;
    let mut team: Option<String> = None;
    let mut url: Option<String> = None;
    let mut json_output = false;
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--json" => {
                json_output = true;
                i += 1;
            }
            "--config" => {
                let val = args.get(i + 1).ok_or("--config requires a value")?;
                config_override = Some(PathBuf::from(val));
                i += 2;
            }
            "--name" => {
                let val = args.get(i + 1).ok_or("--name requires a value")?;
                name = Some(val.clone());
                i += 2;
            }
            "--team" => {
                let val = args.get(i + 1).ok_or("--team requires a value")?;
                team = Some(val.clone());
                i += 2;
            }
            "--url" => {
                let val = args.get(i + 1).ok_or("--url requires a value")?;
                url = Some(val.clone());
                i += 2;
            }
            other => return Err(format!("unknown config set-board argument: {other}")),
        }
    }
    let path = resolve_config_path(config_override.as_deref())?;
    set_board_connection(&path, &SetBoardInput { name, team, url })?;
    if json_output {
        Ok(json!({ "path": path.display().to_string() }).to_string())
    } else {
        Ok(path.display().to_string())
    }
}

fn cmd_align(initial_config: Option<&Path>, args: &[String]) -> Result<String, String> {
    let mut config_override = initial_config.map(Path::to_path_buf);
    let mut json_output = false;
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--json" => {
                json_output = true;
                i += 1;
            }
            "--config" => {
                let val = args.get(i + 1).ok_or("--config requires a value")?;
                config_override = Some(PathBuf::from(val));
                i += 2;
            }
            other => return Err(format!("unknown config align argument: {other}")),
        }
    }
    let path = resolve_config_path(config_override.as_deref())?;
    let res = align_targets_toml(&path)?;
    if json_output {
        serde_json::to_string_pretty(&res)
            .map_err(|e| format!("failed to serialize align result: {e}"))
    } else {
        Ok(Value::Bool(res.changed).to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn observation_status_prioritizes_model_then_reasoning_then_age() {
        let observed =
            TargetObserved::parse(toml::from_str("model = 'm'\nat = '2024-02-29'").unwrap())
                .unwrap();
        let day_90 = NaiveDate::from_ymd_opt(2024, 5, 29).unwrap();
        let day_91 = day_90.succ_opt().unwrap();
        assert_eq!(
            observed.status(Some("m"), Some(""), day_90),
            ObservationStatus::Current
        );
        assert_eq!(
            observed.status(Some("m"), None, day_91),
            ObservationStatus::Aging
        );
        assert_eq!(
            observed.status(Some("m"), Some("high"), day_91),
            ObservationStatus::ReasoningChanged
        );
        assert_eq!(
            observed.status(Some("other"), Some("high"), day_91),
            ObservationStatus::ModelChanged
        );
    }

    #[test]
    fn observations_are_optional_and_only_for_colleagues() {
        let source = "[targets.example]\nbackend = 'ahp'\nmodel = 'm'\n";
        let config = parse_targets_config(source).unwrap();
        let target = serde_json::to_value(&config.targets[0]).unwrap();
        assert!(target.get("observed").is_none());
        assert!(target.get("observationStatus").is_none());
        for extra in [
            "assignment = {config = 'a', receipt = 'b'}",
            "session = 's'\nchat = 'c'",
        ] {
            let invalid = format!(
                "{source}{extra}\n[targets.example.observed]\nmodel = 'm'\nat = '2024-02-29'"
            );
            assert!(parse_targets_config(&invalid).is_err());
        }
    }

    #[test]
    fn malformed_observations_fail_closed_with_target_context() {
        let target = "[targets.example]\nbackend = 'codex'\nmodel = 'm'\n";
        let required = "model = 'm', at = '2024-02-29'";
        for observed in [
            "false",
            "['m', '2024-02-29']",
            "{at = '2024-02-29'}",
            "{model = 'm'}",
            "{model = '  ', at = '2024-02-29'}",
            "{model = 'm', at = '2023-02-29'}",
            "{model = 'm', at = '2024-2-29'}",
            "{model = 'm', at = '2024-02-29T00:00:00Z'}",
            "{model = 'm', at = 2024-02-29}",
        ] {
            let err = parse_targets_config(&format!("{target}observed = {observed}")).unwrap_err();
            assert!(err.contains("targets.example.observed"), "{err}");
        }
        for extra in [
            "bestFor = ['unknown-key']",
            "reasoning = ''",
            "best_for = ['ok', ' ']",
            "strengths = ['']",
            "cautions = ['  ']",
            "evidence = ['ok', '']",
            "strengths = 'not an array'",
            "evidence = ['ok', 1]",
            "evidence = [2024-02-29]",
            "reasoning = ['high']",
        ] {
            let err =
                parse_targets_config(&format!("{target}observed = {{ {required}, {extra} }}"))
                    .unwrap_err();
            assert!(err.contains("targets.example.observed"), "{err}");
        }
    }

    #[test]
    fn parses_and_clamps_target_concurrency() {
        let cfg = parse_targets_config(
            r#"
[targets.default-target]
backend = "codex"
domain = "personal"

[targets.custom-target]
backend = "codex"
domain = "personal"
concurrency = 5

[targets.zero-clamped]
backend = "claude"
domain = "work"
concurrency = 0

[targets.high-clamped]
backend = "google"
domain = "personal"
concurrency = 99
"#,
        )
        .unwrap();

        let concurrency_for = |name: &str| {
            cfg.targets
                .iter()
                .find(|t| t.name() == name)
                .and_then(|t| match t {
                    DelegationTarget::Colleague { concurrency, .. }
                    | DelegationTarget::SavedAssignment { concurrency, .. } => *concurrency,
                })
        };

        assert_eq!(concurrency_for("default-target"), None);
        assert_eq!(concurrency_for("custom-target"), Some(5));
        assert_eq!(concurrency_for("zero-clamped"), Some(1));
        assert_eq!(concurrency_for("high-clamped"), Some(16));
    }

    #[test]
    fn parses_targets_aliases_projects_and_rejects_invalid_policies() {
        let cfg = parse_targets_config(
            r#"
[board]
name = "Studio"
team = "demo-team"

[targets.work-analyst]
backend = "ahp"
domain = "work"
model = "provider/gemini-2.5-pro"

[targets.personal-gemini]
backend = "google"
domain = "personal"
model = "gemini-2.5-pro"

[aliases.analyst]
work = "work-analyst"
personal = "personal-gemini"

[projects."acme-work/*"]
allowed_domains = ["work"]
prefer_domain = "work"

[projects."oss-org/*"]
allowed_domains = ["personal", "work"]
prefer_domain = "personal"
workspace = "C:\\Users\\dev\\repo"
publish = "never"
"#,
        )
        .unwrap();

        assert_eq!(cfg.board.as_ref().and_then(|b| b.name.as_deref()), Some("Studio"));
        assert_eq!(cfg.board.as_ref().and_then(|b| b.team.as_deref()), Some("demo-team"));
        assert_eq!(cfg.targets.len(), 2);
        assert_eq!(cfg.aliases.len(), 1);
        assert_eq!(cfg.projects.len(), 2);

        let oss = resolve_colleague_for_project(&cfg, "oss-org/daily", "analyst");
        match oss {
            ResolvedColleagueSelection::Ok {
                target_name,
                resolved_via_alias,
                domain,
                policy,
                ..
            } => {
                assert_eq!(target_name, "personal-gemini");
                assert!(resolved_via_alias);
                assert_eq!(domain, Some(BillingDomain::Personal));
                assert_eq!(
                    policy.as_ref().and_then(|p| p.workspace.as_deref()),
                    Some("C:\\Users\\dev\\repo")
                );
                assert_eq!(policy.as_ref().and_then(|p| p.publish), Some(PublishPolicy::Never));
            }
            other => panic!("expected Ok, got {other:?}"),
        }

        let denied = resolve_colleague_for_project(&cfg, "acme-work/app", "personal-gemini");
        match denied {
            ResolvedColleagueSelection::Err { code, .. } => {
                assert_eq!(code, "domain_not_allowed");
            }
            other => panic!("expected Err, got {other:?}"),
        }

        let unlisted = resolve_colleague_for_project(&cfg, "unknown/repo", "analyst");
        match unlisted {
            ResolvedColleagueSelection::Err { code, .. } => {
                assert_eq!(code, "unlisted_project");
            }
            other => panic!("expected Err, got {other:?}"),
        }

        assert!(
            parse_targets_config(
                r#"
[projects."bad/*"]
allowed_domains = []
"#
            )
            .is_err()
        );
    }

    #[test]
    fn explicit_domain_overrides_name_prefix_classification() {
        assert_eq!(
            classify_target_domain("work-example", Some(BillingDomain::Personal)),
            Some(BillingDomain::Personal)
        );
        assert_eq!(
            classify_target_domain("personal-example", Some(BillingDomain::Work)),
            Some(BillingDomain::Work)
        );
        assert_eq!(classify_target_domain("work-astra", None), Some(BillingDomain::Work));
        assert_eq!(
            classify_target_domain("personal-claude", None),
            Some(BillingDomain::Personal)
        );
        assert_eq!(classify_target_domain("custom-bot", None), None);
    }

    #[test]
    fn parses_git_remote_urls_across_protocols() {
        assert_eq!(
            parse_git_remote_project("git@github.com:gladeai/glade-board.git").as_deref(),
            Some("gladeai/glade-board")
        );
        assert_eq!(
            parse_git_remote_project("https://github.com/example/app.git").as_deref(),
            Some("example/app")
        );
        assert_eq!(
            parse_git_remote_project("https://github.com/example/app/").as_deref(),
            Some("example/app")
        );
        assert_eq!(
            parse_git_remote_project("ssh://git@github.com/acme/tools.git").as_deref(),
            Some("acme/tools")
        );
        assert_eq!(parse_git_remote_project("/local/bare/repo"), None);
    }

    #[test]
    fn project_add_detects_git_origin_and_preserves_existing_publish_and_fields() {
        let dir = tempdir().unwrap();
        let repo_dir = dir.path().join("demo-repo");
        fs::create_dir(&repo_dir).unwrap();
        assert!(
            Command::new("git")
                .args(["init", "-q"])
                .current_dir(&repo_dir)
                .status()
                .unwrap()
                .success()
        );
        assert!(
            Command::new("git")
                .args(["remote", "add", "origin", "git@github.com:example/app.git"])
                .current_dir(&repo_dir)
                .status()
                .unwrap()
                .success()
        );

        let config_path = dir.path().join("targets.toml");
        fs::write(
            &config_path,
            r#"[projects."example/app"]
allowed_domains = ["personal"]
prefer_domain = "personal"
publish = "never"
"#,
        )
        .unwrap();

        let res = project_add(
            &config_path,
            ProjectAddInput {
                name: None,
                cwd: Some(repo_dir.clone()),
                repo: None,
                workspace: None,
                publish: None,
                allowed_domains: Some(vec![BillingDomain::Personal]),
                prefer_domain: Some(BillingDomain::Personal),
                default_colleague: Some("personal-claude".into()),
                allowed_colleagues: vec!["personal-claude".into(), "personal-gemini".into()],
            },
        )
        .unwrap();

        assert_eq!(res.pattern, "example/app");
        assert_eq!(res.publish, Some(PublishPolicy::Never));
        assert_eq!(res.default_colleague.as_deref(), Some("personal-claude"));
        assert_eq!(
            res.allowed_colleagues,
            Some(vec!["personal-claude".into(), "personal-gemini".into()])
        );
        assert!(res.workspace.is_some());

        // Reload and verify TOML round-trips cleanly and allowed_colleagues enforces policy.
        let loaded = parse_targets_config(&fs::read_to_string(&config_path).unwrap()).unwrap();
        let proj = loaded.projects.iter().find(|p| p.pattern == "example/app").unwrap();
        assert_eq!(proj.publish, Some(PublishPolicy::Never));
        assert_eq!(proj.default_colleague.as_deref(), Some("personal-claude"));
        assert_eq!(
            proj.allowed_colleagues,
            Some(vec!["personal-claude".into(), "personal-gemini".into()])
        );

        let ok_colleague = resolve_colleague_for_project(&loaded, "example/app", "personal-claude");
        assert!(matches!(ok_colleague, ResolvedColleagueSelection::Ok { .. }));
        let denied_colleague =
            resolve_colleague_for_project(&loaded, "example/app", "personal-codex");
        assert!(matches!(
            denied_colleague,
            ResolvedColleagueSelection::Err { ref code, .. } if code == "domain_not_allowed"
        ));
    }

    #[test]
    fn init_set_board_and_align_round_trip() {
        let dir = tempdir().unwrap();
        let config_path = dir.path().join("targets.toml");

        assert!(init_targets_toml(&config_path, false).unwrap());
        assert!(!init_targets_toml(&config_path, false).unwrap());

        set_board_connection(
            &config_path,
            &SetBoardInput {
                name: Some("Office PC".into()),
                team: None,
                url: None,
            },
        )
        .unwrap();
        set_board_connection(
            &config_path,
            &SetBoardInput {
                name: None,
                team: None,
                url: Some("http://localhost:4090".into()),
            },
        )
        .unwrap();
        set_board_connection(
            &config_path,
            &SetBoardInput {
                name: Some("Desktop".into()),
                team: None,
                url: None,
            },
        )
        .unwrap();
        let cfg = parse_targets_config(&fs::read_to_string(&config_path).unwrap()).unwrap();
        assert_eq!(
            cfg.board,
            Some(BoardConnectionConfig {
                name: Some("Desktop".into()),
                team: None,
                url: Some("http://localhost:4090".into()),
            })
        );

        // Align legacy target names.
        let legacy_path = dir.path().join("legacy.toml");
        fs::write(
            &legacy_path,
            r#"[targets.legacy-claude]
backend = "claude"
model = "claude-opus-4-6"

[targets.personal-old]
backend = "google"
model = "gemini-2.5-pro"
"#,
        )
        .unwrap();
        let aligned = align_targets_toml(&legacy_path).unwrap();
        assert!(aligned.changed);
        assert_eq!(
            aligned.renames,
            vec![
                AlignmentRename {
                    from: "legacy-claude".into(),
                    to: "personal-claude".into(),
                },
                AlignmentRename {
                    from: "personal-old".into(),
                    to: "personal-gemini".into(),
                },
            ]
        );
        assert!(aligned.added_aliases.contains(&"claude".to_owned()));
    }

    #[test]
    fn parses_desktop_standing_grants_profile_rules_and_resolves_personas() {
        let cfg = parse_targets_config(
            r#"
[desktop]
mode = "browser"
confirmation = "local-only"
default_grant_ttl_seconds = 600
profile_root = "desktop-profiles"
extra_denied_origins = ["https://Admin.Internal.Example:443"]

[[desktop.profile_rules]]
project = "acme/*"
profile = "work-dev"

[[desktop.profile_rules]]
project = "acme/special"
profile = "work-special"

[[desktop.standing_grants]]
id = "acme-billing"
project = "acme/billing-ops"
profile = "billing"
surface = "browser-origin"
profile_tier = "dedicated"
allowed_origins = ["https://Billing.Example.com:443", "https://billing.example.com"]
handoff_origins = ["https://login.example.com"]
download_policy = "isolated-dir"
ttl_seconds = 300

[[desktop.standing_grants]]
id = "acme-wildcard"
project = "acme/*"
surface = "browser-origin"
profile_tier = "dedicated"
allowed_origins = ["https://docs.example.com"]
"#,
        )
        .unwrap();

        let desktop = cfg.desktop.as_ref().expect("desktop config parsed");
        assert_eq!(desktop.mode, DesktopMode::Browser);
        assert_eq!(desktop.confirmation, DesktopConfirmationMode::LocalOnly);
        assert_eq!(desktop.default_grant_ttl_seconds, 600);
        assert_eq!(desktop.profile_root, "desktop-profiles");
        assert_eq!(
            desktop.extra_denied_origins,
            vec!["https://admin.internal.example".to_owned()]
        );
        assert_eq!(desktop.standing_grants.len(), 2);
        assert_eq!(
            desktop.standing_grants[0].allowed_origins,
            vec!["https://billing.example.com".to_owned()]
        );
        assert_eq!(
            desktop.standing_grants[0].handoff_origins,
            vec!["https://login.example.com".to_owned()]
        );
        assert_eq!(
            desktop.standing_grants[0].download_policy,
            Some(BrowserDownloadPolicy::IsolatedDir)
        );
        assert_eq!(desktop.standing_grants[0].ttl_seconds, Some(300));

        // Exact grant beats wildcard; standing grant profile beats profile_rules.
        let billing_grant = resolve_desktop_standing_grant(desktop, "acme/billing-ops").unwrap();
        assert_eq!(billing_grant.id, "acme-billing");
        assert_eq!(
            resolve_desktop_persona(desktop, "acme/billing-ops", Some(billing_grant)),
            Some("billing")
        );

        // Exact profile rule beats wildcard rule; standing grant without profile inherits rule.
        let special_grant = resolve_desktop_standing_grant(desktop, "acme/special").unwrap();
        assert_eq!(special_grant.id, "acme-wildcard");
        assert_eq!(
            resolve_desktop_persona(desktop, "acme/special", Some(special_grant)),
            Some("work-special")
        );
        assert_eq!(
            resolve_desktop_persona(desktop, "acme/app", Some(special_grant)),
            Some("work-dev")
        );
        // Unmatched project falls back to None (per-project isolated dir).
        assert_eq!(resolve_desktop_persona(desktop, "other/repo", None), None);
    }

    #[test]
    fn desktop_config_rejects_denylisted_origins_elevated_tiers_and_unknown_fields() {
        for (case, toml_src) in [
            (
                "remote confirmation",
                r#"
[desktop]
mode = "browser"
confirmation = "remote"
"#,
            ),
            (
                "unknown field in [desktop]",
                r#"
[desktop]
mode = "browser"
extra_denied_origin = ["https://x.example"]
"#,
            ),
            (
                "workbench.localhost in standing grant",
                r#"
[desktop]
mode = "browser"
[[desktop.standing_grants]]
id = "bad-workbench"
project = "acme/app"
surface = "browser-origin"
profile_tier = "dedicated"
allowed_origins = ["https://sub.workbench.localhost"]
"#,
            ),
            (
                "1password in standing grant",
                r#"
[desktop]
mode = "browser"
[[desktop.standing_grants]]
id = "bad-vault"
project = "acme/app"
surface = "browser-origin"
profile_tier = "dedicated"
allowed_origins = ["https://my.1password.com"]
"#,
            ),
            (
                "chrome:// scheme in standing grant",
                r#"
[desktop]
mode = "browser"
[[desktop.standing_grants]]
id = "bad-scheme"
project = "acme/app"
surface = "browser-origin"
profile_tier = "dedicated"
allowed_origins = ["chrome://settings"]
"#,
            ),
            (
                "origin listed in extra_denied_origins",
                r#"
[desktop]
mode = "browser"
extra_denied_origins = ["https://admin.internal.example"]
[[desktop.standing_grants]]
id = "bad-extra-denied"
project = "acme/app"
surface = "browser-origin"
profile_tier = "dedicated"
allowed_origins = ["https://admin.internal.example"]
"#,
            ),
            (
                "elevated live_tab_attach profile_tier in standing grant",
                r#"
[desktop]
mode = "browser"
[[desktop.standing_grants]]
id = "bad-tier"
project = "acme/app"
surface = "browser-origin"
profile_tier = "live_tab_attach"
allowed_origins = ["https://billing.example.com"]
"#,
            ),
            (
                "Phase 2 desktop surface in standing grant",
                r#"
[desktop]
mode = "browser"
[[desktop.standing_grants]]
id = "bad-surface"
project = "acme/app"
surface = "desktop"
allowed_origins = ["https://billing.example.com"]
"#,
            ),
            (
                "foreground mode in standing grant",
                r#"
[desktop]
mode = "browser"
[[desktop.standing_grants]]
id = "bad-foreground"
project = "acme/app"
surface = "browser-origin"
mode = "foreground"
allowed_origins = ["https://billing.example.com"]
"#,
            ),
            (
                "path traversal in persona slug",
                r#"
[desktop]
mode = "browser"
[[desktop.profile_rules]]
project = "acme/*"
profile = "../escape"
"#,
            ),
            (
                "duplicate standing grant id",
                r#"
[desktop]
mode = "browser"
[[desktop.standing_grants]]
id = "dup"
project = "acme/a"
surface = "browser-origin"
allowed_origins = ["https://a.example.com"]
[[desktop.standing_grants]]
id = "dup"
project = "acme/b"
surface = "browser-origin"
allowed_origins = ["https://b.example.com"]
"#,
            ),
            (
                "origin with trailing slash or backslash",
                r#"
[desktop]
mode = "browser"
[[desktop.standing_grants]]
id = "bad-origin"
project = "acme/a"
surface = "browser-origin"
allowed_origins = ["https://a.example.com/"]
"#,
            ),
        ] {
            assert!(
                parse_targets_config(toml_src).is_err(),
                "expected failure for case: {case}"
            );
        }
    }

    #[test]
    fn desktop_allow_creates_merges_and_fails_closed_on_denylist() {
        let dir = std::env::temp_dir().join(format!(
            "glade-desktop-allow-test-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("targets.toml");
        fs::write(
            &path,
            r#"
[desktop]
mode = "browser"
extra_denied_origins = ["https://vault.internal"]
"#,
        )
        .unwrap();

        // 1. Create a new project standing grant with persona binding.
        let created = desktop_allow_origins(
            &path,
            DesktopAllowInput {
                project: "gladeai/glade-board".into(),
                origins: vec!["https://github.com".into()],
                profile: Some("personal-github".into()),
                id: None,
            },
        )
        .unwrap();
        assert!(created.created);
        assert_eq!(created.project, "gladeai/glade-board");
        assert_eq!(created.profile.as_deref(), Some("personal-github"));
        assert_eq!(created.allowed_origins, vec!["https://github.com"]);

        // 2. Merge an additional origin into the same project standing grant.
        let merged = desktop_allow_origins(
            &path,
            DesktopAllowInput {
                project: "gladeai/glade-board".into(),
                origins: vec![
                    "https://github.com".into(),
                    "https://glade-board.vercel.app".into(),
                ],
                profile: None,
                id: None,
            },
        )
        .unwrap();
        assert!(!merged.created);
        assert_eq!(merged.id, created.id);
        assert_eq!(merged.profile.as_deref(), Some("personal-github"));
        assert_eq!(
            merged.allowed_origins,
            vec!["https://github.com", "https://glade-board.vercel.app"]
        );

        // 3. Reject denylisted & extra_denied_origins fail-closed without mutating file.
        assert!(desktop_allow_origins(
            &path,
            DesktopAllowInput {
                project: "gladeai/glade-board".into(),
                origins: vec!["https://vault.internal".into()],
                profile: None,
                id: None,
            }
        )
        .is_err());
        assert!(desktop_allow_origins(
            &path,
            DesktopAllowInput {
                project: "gladeai/glade-board".into(),
                origins: vec!["https://my.1password.com".into()],
                profile: None,
                id: None,
            }
        )
        .is_err());
        assert!(desktop_allow_origins(
            &path,
            DesktopAllowInput {
                project: "gladeai/glade-board".into(),
                origins: vec!["https://example.com".into()],
                profile: Some("../escape".into()),
                id: None,
            }
        )
        .is_err());

        // Reload via authoritative parser to verify persisted TOML is clean.
        let parsed = parse_targets_config(&fs::read_to_string(&path).unwrap()).unwrap();
        let desktop = parsed.desktop.unwrap();
        assert_eq!(desktop.standing_grants.len(), 1);
        assert_eq!(
            desktop.standing_grants[0].allowed_origins,
            vec!["https://github.com", "https://glade-board.vercel.app"]
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn plan_approve_toggle_revoke_enforces_invariants_and_mode_0600() {
        let dir = std::env::temp_dir().join(format!(
            "glade-plan-approvals-test-{}",
            uuid::Uuid::new_v4()
        ));
        fs::create_dir_all(&dir).unwrap();
        let targets_path = dir.join("targets.toml");
        let digest_a = "a".repeat(64);
        let digest_b = "b".repeat(64);

        // Toggle before approval fails closed.
        assert!(
            plan_toggle(
                &targets_path,
                PlanToggleInput {
                    slug: "nightly-audit".into(),
                    enabled: true,
                }
            )
            .is_err()
        );

        // Invalid slug / digest / surface fail closed.
        assert!(
            plan_approve(
                &targets_path,
                PlanApproveInput {
                    template_id: "tpl_1".into(),
                    slug: "../escape".into(),
                    source: "repository".into(),
                    digest: digest_a.clone(),
                    surface: "cli-local".into(),
                    enabled: None,
                }
            )
            .is_err()
        );
        assert!(
            plan_approve(
                &targets_path,
                PlanApproveInput {
                    template_id: "tpl_1".into(),
                    slug: "nightly-audit".into(),
                    source: "repository".into(),
                    digest: "not-sha256".into(),
                    surface: "cli-local".into(),
                    enabled: None,
                }
            )
            .is_err()
        );

        // Initial approval persists atomically with mode 0600 and state_seq=1.
        let approved = plan_approve(
            &targets_path,
            PlanApproveInput {
                template_id: "tpl_1".into(),
                slug: "nightly-audit".into(),
                source: "repository".into(),
                digest: digest_a.clone(),
                surface: "workbench-local".into(),
                enabled: None,
            },
        )
        .unwrap();
        assert_eq!(approved.record.state, "approved");
        assert!(approved.record.enabled);
        assert_eq!(approved.record.state_seq, 1);

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(&approved.path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }

        // Toggle pauses without changing approved_digest, incrementing state_seq for idempotency.
        let paused = plan_toggle(
            &targets_path,
            PlanToggleInput {
                slug: "nightly-audit".into(),
                enabled: false,
            },
        )
        .unwrap();
        assert!(!paused.record.enabled);
        assert_eq!(paused.record.approved_digest, digest_a);
        assert_eq!(paused.record.state_seq, 2);

        // Revoke disables and increments state_seq; toggle fails closed while revoked.
        let revoked = plan_revoke(
            &targets_path,
            PlanRevokeInput {
                slug: "nightly-audit".into(),
                surface: "cli-local".into(),
            },
        )
        .unwrap();
        assert_eq!(revoked.record.state, "revoked");
        assert!(!revoked.record.enabled);
        assert_eq!(revoked.record.state_seq, 3);
        assert!(
            plan_toggle(
                &targets_path,
                PlanToggleInput {
                    slug: "nightly-audit".into(),
                    enabled: true,
                }
            )
            .is_err()
        );

        // Re-approving after revoke without explicit --enabled defaults enabled=true and increments state_seq.
        let reapproved = plan_approve(
            &targets_path,
            PlanApproveInput {
                template_id: "tpl_1".into(),
                slug: "nightly-audit".into(),
                source: "repository".into(),
                digest: digest_b.clone(),
                surface: "cli-local".into(),
                enabled: None,
            },
        )
        .unwrap();
        assert_eq!(reapproved.record.state, "approved");
        assert_eq!(reapproved.record.approved_digest, digest_b);
        assert_eq!(reapproved.record.state_seq, 4);
        assert!(reapproved.record.enabled);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn plans_config_parses_usage_gate_and_fails_closed() {
        let cfg = parse_targets_config(
            r#"
[plans]
max_turns_per_run = 16
max_budget_usd_per_run = 2.5
daily_budget_usd_per_automation = 5.0
daily_budget_usd_global = 15.0
weekly_budget_usd_global = 50
max_tokens_daily_global = 500000
max_repeated_tool_calls = 4
"#,
        )
        .unwrap();
        let plans = cfg.plans.expect("expected [plans] config");
        assert_eq!(plans.max_turns_per_run, Some(16));
        assert_eq!(plans.max_budget_usd_per_run, Some(2.5));
        assert_eq!(plans.daily_budget_usd_per_automation, Some(5.0));
        assert_eq!(plans.daily_budget_usd_global, Some(15.0));
        assert_eq!(plans.weekly_budget_usd_global, Some(50.0));
        assert_eq!(plans.max_tokens_daily_global, Some(500_000));
        assert_eq!(plans.max_repeated_tool_calls, Some(4));

        assert!(parse_targets_config("[plans]\nunknown_key = 1\n").is_err());
        assert!(parse_targets_config("[plans]\nmax_turns_per_run = 0\n").is_err());
        assert!(parse_targets_config("[plans]\nmax_budget_usd_per_run = -1.0\n").is_err());
    }

    #[test]
    fn grants_and_credentials_parse_shared_backing_grants_and_fail_closed() {
        let cfg = parse_targets_config(
            r#"
[grants.daily-google-personal]
probe = ["node", "app/scripts/daily-store.ts", "gmail", "list", "--max", "1", "--json"]
reconnect_url = "https://daily.localhost/api/connect/google-personal"
preserve_env = ["VERCEL_OIDC_TOKEN"]

[credentials.personal-gmail-readonly]
grant = "daily-google-personal"

[credentials.personal-calendar-readonly]
grant = "daily-google-personal"

[credentials.work-kit]
probe = ["kit", "call", "gmail", "gmail_users_getProfile", "{}"]
reconnect_command = "kit login"
"#,
        )
        .unwrap();
        let grants = cfg.grants.expect("expected [grants]");
        assert_eq!(grants.len(), 1);
        assert_eq!(
            grants["daily-google-personal"].reconnect_url.as_deref(),
            Some("https://daily.localhost/api/connect/google-personal")
        );
        assert_eq!(
            grants["daily-google-personal"].preserve_env,
            vec!["VERCEL_OIDC_TOKEN"]
        );

        let creds = cfg.credentials.expect("expected [credentials]");
        assert_eq!(creds.len(), 3);
        assert_eq!(
            creds["personal-gmail-readonly"].grant.as_deref(),
            Some("daily-google-personal")
        );
        assert_eq!(
            creds["personal-calendar-readonly"].grant.as_deref(),
            Some("daily-google-personal")
        );
        assert_eq!(
            creds["work-kit"].reconnect_command.as_deref(),
            Some("kit login")
        );

        // Missing grant target fails closed
        assert!(parse_targets_config("[credentials.foo]\ngrant = \"nonexistent\"\n").is_err());
        // Unsafe reconnect_url schemes or userinfo smuggling fail closed
        assert!(
            parse_targets_config("[grants.bad]\nreconnect_url = \"javascript:alert(1)\"\n")
                .is_err()
        );
        assert!(
            parse_targets_config(
                "[grants.bad]\nreconnect_url = \"http://localhost:5173@evil.example/connect\"\n"
            )
            .is_err()
        );
        // Per-capability overrides alongside `grant = "..."` fail closed so grant probes stay canonical
        assert!(
            parse_targets_config(
                "[grants.g]\nprobe = [\"true\"]\n[credentials.c]\ngrant = \"g\"\nprobe = [\"false\"]\n"
            )
            .is_err()
        );
        // Unknown key fails closed
        assert!(parse_targets_config("[credentials.foo]\nsecret = \"nope\"\n").is_err());
        // Invalid env var name fails closed
        assert!(
            parse_targets_config("[credentials.foo]\npreserve_env = [\"BAD-NAME\"]\n").is_err()
        );
    }
}
