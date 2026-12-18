//! Authoritative configuration, policy/alias/billing resolution, and TOML
//! mutation engine for machine-local `targets.toml`.
//!
//! Exposes the `glade-worker config <subcommand>` CLI surface:
//! - `config load [--config PATH] --json`
//! - `config resolve [--config PATH] --project <p> --colleague <c> [--board-policies-json <json>] --json`
//! - `config project-add [--config PATH] [--name <pattern>] [--cwd <path>] [--repo <owner/repo>]
//!     [--workspace <path>] [--publish <never|on-request>] [--allowed <work,personal>]
//!     [--prefer <work|personal>] [--personal | --work | --both] [--default-colleague <c>]
//!     [--allowed-colleague <c>...] [--json]`
//! - `config init [--config PATH] [--force] [--json]`
//! - `config set-board [--config PATH] [--name <label>] [--team <slug>] [--url <url>] [--json]`
//! - `config align [--config PATH] [--json]`

use crate::{provider_io::write_atomic, targets::default_config_path};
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

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind")]
pub enum DelegationTarget {
    #[serde(rename = "saved_assignment", rename_all = "camelCase")]
    SavedAssignment {
        name: String,
        backend: TargetBackend,
        #[serde(skip_serializing_if = "Option::is_none")]
        domain: Option<BillingDomain>,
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
        model: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        reasoning: Option<String>,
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

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SessionShareMode {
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
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TargetsConfig {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub board: Option<BoardConnectionConfig>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sessions: Option<SessionSharingConfig>,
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

    let mut targets = Vec::new();
    if let Some(targets_table) = doc.get("targets").and_then(toml::Value::as_table) {
        for (name, raw_entry) in targets_table {
            let Some(fields) = raw_entry.as_table() else {
                continue;
            };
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

            if let Some(assignment) = fields.get("assignment").and_then(toml::Value::as_table) {
                if let (Some(config_path), Some(receipt_path)) = (
                    non_empty_str(assignment.get("config")),
                    non_empty_str(assignment.get("receipt")),
                ) {
                    targets.push(DelegationTarget::SavedAssignment {
                        name: name.clone(),
                        backend,
                        domain,
                        config_path,
                        receipt_path,
                    });
                }
                continue;
            }

            let auto_approve = non_empty_str(fields.get("auto_approve")).filter(|v| {
                matches!(v.as_str(), "default" | "assisted" | "autoApprove")
            });

            targets.push(DelegationTarget::Colleague {
                name: name.clone(),
                backend,
                domain,
                model: non_empty_str(fields.get("model")),
                reasoning: non_empty_str(fields.get("reasoning")),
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
            Some(SessionSharingConfig { share })
        }
        None => None,
    };

    Ok(TargetsConfig {
        board,
        sessions,
        targets,
        aliases,
        projects,
    })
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
            "Usage: glade-worker config <load|resolve|project-add|init|set-board|align> [options]"
                .into(),
        );
    };

    match sub.as_str() {
        "load" => cmd_load(initial_config, rest),
        "resolve" => cmd_resolve(initial_config, rest),
        "project-add" => cmd_project_add(initial_config, rest),
        "init" => cmd_init(initial_config, rest),
        "set-board" => cmd_set_board(initial_config, rest),
        "align" => cmd_align(initial_config, rest),
        "--help" | "-h" | "help" => Ok(
            "Usage:\n\
             glade-worker config load [--config PATH] --json\n\
             glade-worker config resolve [--config PATH] --project <p> --colleague <c> [--board-policies-json <json>] --json\n\
             glade-worker config project-add [--config PATH] [--name <pattern>] [--cwd <path>] [--repo <owner/repo>] [--workspace <path>] [--publish <never|on-request>] [--allowed <work,personal>] [--prefer <work|personal>] [--personal|--work|--both] [--default-colleague <c>] [--allowed-colleague <c>...] [--json]\n\
             glade-worker config init [--config PATH] [--force] [--json]\n\
             glade-worker config set-board [--config PATH] [--name <label>] [--team <slug>] [--url <url>] [--json]\n\
             glade-worker config align [--config PATH] [--json]"
                .into(),
        ),
        other => Err(format!("unknown config subcommand: {other}")),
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
}
