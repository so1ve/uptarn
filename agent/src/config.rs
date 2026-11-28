use std::fs;
use std::path::Path;
use std::str::FromStr;

use anyhow::{Context, Result, ensure};
use serde::Deserialize;

use crate::protocol::{InfoSnapshot, MonitorProbeFrom, MonitorProbeType};

pub const EXEC_TIMEOUT_MS: u64 = 5000;
pub const PROBE_TIMEOUT_MS: u64 = 2000;

const fn default_u64<const V: u64>() -> u64 {
    V
}
const fn default_f64<const V: u32>() -> f64 {
    V as f64
}
const fn default_auto_format() -> ExecOutputFormat {
    ExecOutputFormat::Auto
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AgentConfig {
    #[serde(default)]
    pub hub_url: String,
    #[serde(default)]
    pub node_id: String,
    pub label: Option<String>,
    pub token: Option<String>,
    pub token_file: Option<String>,
    pub enroll_token: Option<String>,
    pub enroll_token_file: Option<String>,
    #[serde(default = "default_u64::<60>")]
    pub interval_secs: u64,
    #[serde(default = "default_u64::<3>")]
    pub live_interval_secs: u64,
    pub grace_secs: Option<u64>,
    pub is_public: Option<bool>,
    #[serde(default)]
    pub system: SystemCollectConfig,
    #[serde(default)]
    pub mounts: Vec<MountConfig>,
    #[serde(default)]
    pub collectors: Vec<CollectorConfig>,
    #[serde(default)]
    pub collector_dirs: Vec<CollectorDirConfig>,
    #[serde(default)]
    pub info: Vec<InfoSnapshot>,
    pub monitors: Option<Vec<MonitorConfig>>,
}

#[expect(
    clippy::struct_excessive_bools,
    reason = "Independent per-metric TOML switches in [system]"
)]
#[derive(Debug, Clone, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct SystemCollectConfig {
    pub enabled: bool,
    pub cpu: bool,
    pub memory: bool,
    pub load: bool,
    pub network: bool,
    pub temperature: bool,
    pub os_info: bool,
    pub interfaces: Vec<String>,
    pub cpu_warn_pct: Option<f64>,
    pub cpu_fail_pct: Option<f64>,
    pub mem_warn_pct: Option<f64>,
    pub mem_fail_pct: Option<f64>,
    pub load_warn: Option<f64>,
    pub load_fail: Option<f64>,
}

impl Default for SystemCollectConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            cpu: true,
            memory: true,
            load: true,
            network: true,
            temperature: true,
            os_info: true,
            interfaces: Vec::new(),
            cpu_warn_pct: None,
            cpu_fail_pct: None,
            mem_warn_pct: None,
            mem_fail_pct: None,
            load_warn: None,
            load_fail: None,
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct MountConfig {
    #[serde(default)]
    pub path: String,
    pub label: Option<String>,
    #[serde(default = "default_f64::<85>")]
    pub warn_pct: f64,
    #[serde(default = "default_f64::<92>")]
    pub fail_pct: f64,
    #[serde(default = "default_u64::<3000>")]
    pub timeout_ms: u64,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CollectorKind {
    #[default]
    Exec,
    Tls,
    Tcp,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ExecOutputFormat {
    #[default]
    Exit,
    Json,
    Auto,
}

impl FromStr for ExecOutputFormat {
    type Err = ();

    fn from_str(s: &str) -> std::result::Result<Self, Self::Err> {
        match s.trim().to_ascii_lowercase().as_str() {
            "exit" => Ok(Self::Exit),
            "json" => Ok(Self::Json),
            "auto" => Ok(Self::Auto),
            _ => Err(()),
        }
    }
}

#[derive(Debug, Clone)]
pub struct ExecCollectorConfig {
    pub key: String,
    pub label: String,
    pub group: Option<String>,
    pub program: String,
    pub args: Vec<String>,
    pub format: ExecOutputFormat,
    pub warn_exit_code: Option<i32>,
    pub timeout_ms: u64,
}

#[derive(Debug, Clone)]
pub struct TcpProbeConfig {
    pub key: String,
    pub label: String,
    pub group: Option<String>,
    pub target: String,
    pub count: u32,
    pub timeout_ms: u64,
    pub warn_ms: f64,
    pub fail_ms: f64,
    pub warn_loss_pct: f64,
    pub fail_loss_pct: f64,
}

#[derive(Debug, Clone)]
pub enum TlsSource {
    File(String),
    Connect { addr: String, server_name: String },
}

#[derive(Debug, Clone)]
pub struct TlsCertConfig {
    pub key: String,
    pub label: String,
    pub group: Option<String>,
    pub source: TlsSource,
    pub warn_days: i64,
    pub fail_days: i64,
    pub timeout_ms: u64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(try_from = "RawCollectorConfig")]
pub enum CollectorConfig {
    Exec(ExecCollectorConfig),
    Tls(TlsCertConfig),
    Tcp(TcpProbeConfig),
}

#[derive(Debug, Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RawCollectorConfig {
    #[serde(rename = "type", default)]
    pub kind: CollectorKind,
    pub key: Option<String>,
    pub label: Option<String>,
    pub group: Option<String>,
    pub timeout_ms: Option<u64>,
    // exec fields
    #[serde(default)]
    pub command: Vec<String>,
    pub format: Option<ExecOutputFormat>,
    pub warn_exit_code: Option<i32>,
    // tls fields
    pub path: Option<String>,
    pub connect: Option<String>,
    pub server_name: Option<String>,
    pub warn_days: Option<i64>,
    pub fail_days: Option<i64>,
    // tcp fields
    pub target: Option<String>,
    pub count: Option<u32>,
    pub warn_ms: Option<f64>,
    pub fail_ms: Option<f64>,
    pub warn_loss_pct: Option<f64>,
    pub fail_loss_pct: Option<f64>,
}

fn split_command(command: Vec<String>) -> Option<(String, Vec<String>)> {
    let mut iter = command.into_iter();
    let program = iter.next()?;
    non_empty(&program)?;

    Some((program, iter.collect()))
}

fn default_sni_host(connect_addr: &str) -> Option<&str> {
    connect_addr
        .strip_prefix('[')
        .and_then(|rest| rest.split(']').next())
        .or_else(|| connect_addr.rsplit_once(':').map(|(host, _)| host))
        .and_then(non_empty)
}

impl RawCollectorConfig {
    const fn has_exec_fields(&self) -> bool {
        !self.command.is_empty() || self.format.is_some() || self.warn_exit_code.is_some()
    }

    const fn has_tls_fields(&self) -> bool {
        self.path.is_some()
            || self.connect.is_some()
            || self.server_name.is_some()
            || self.warn_days.is_some()
            || self.fail_days.is_some()
    }

    const fn has_tcp_fields(&self) -> bool {
        self.target.is_some()
            || self.count.is_some()
            || self.warn_ms.is_some()
            || self.fail_ms.is_some()
            || self.warn_loss_pct.is_some()
            || self.fail_loss_pct.is_some()
    }

    pub fn into_collector(
        self,
        key: String,
        label: String,
        group: Option<String>,
        defaults: CollectorDirDefaults<'_>,
    ) -> std::result::Result<CollectorConfig, String> {
        match self.kind {
            CollectorKind::Exec => {
                if self.has_tls_fields() || self.has_tcp_fields() {
                    return Err("exec collector cannot set tls or tcp fields".to_string());
                }
                let Some((program, args)) = split_command(self.command) else {
                    return Err("exec collector requires non-empty command".to_string());
                };

                Ok(CollectorConfig::Exec(ExecCollectorConfig {
                    key,
                    label,
                    group,
                    program,
                    args,
                    format: self.format.unwrap_or(defaults.format),
                    warn_exit_code: self.warn_exit_code.or(defaults.warn_exit_code),
                    timeout_ms: self.timeout_ms.unwrap_or(defaults.timeout_ms),
                }))
            }
            CollectorKind::Tls => {
                if self.has_exec_fields() || self.has_tcp_fields() {
                    return Err("tls collector cannot set exec or tcp fields".to_string());
                }
                let source = if let Some(path) = self.path.as_deref().and_then(non_empty) {
                    TlsSource::File(path.to_string())
                } else if let Some(addr) = self.connect.as_deref().and_then(non_empty) {
                    let server_name = self
                        .server_name
                        .as_deref()
                        .and_then(non_empty)
                        .or_else(|| default_sni_host(addr))
                        .ok_or_else(|| "missing server_name for TLS check".to_string())?
                        .to_string();

                    TlsSource::Connect {
                        addr: addr.to_string(),
                        server_name,
                    }
                } else {
                    return Err("tls collector requires either path or connect".to_string());
                };

                Ok(CollectorConfig::Tls(TlsCertConfig {
                    key,
                    label,
                    group,
                    source,
                    warn_days: self.warn_days.unwrap_or(14),
                    fail_days: self.fail_days.unwrap_or(5),
                    timeout_ms: self.timeout_ms.unwrap_or(PROBE_TIMEOUT_MS),
                }))
            }
            CollectorKind::Tcp => {
                if self.has_exec_fields() || self.has_tls_fields() {
                    return Err("tcp collector cannot set exec or tls fields".to_string());
                }
                let Some(target) = self
                    .target
                    .as_deref()
                    .and_then(non_empty)
                    .map(str::to_string)
                else {
                    return Err("tcp collector requires target".to_string());
                };

                Ok(CollectorConfig::Tcp(TcpProbeConfig {
                    key,
                    label,
                    group,
                    target,
                    count: self.count.unwrap_or(4),
                    timeout_ms: self.timeout_ms.unwrap_or(PROBE_TIMEOUT_MS),
                    warn_ms: self.warn_ms.unwrap_or(250.0),
                    fail_ms: self.fail_ms.unwrap_or(800.0),
                    warn_loss_pct: self.warn_loss_pct.unwrap_or(20.0),
                    fail_loss_pct: self.fail_loss_pct.unwrap_or(50.0),
                }))
            }
        }
    }
}

impl TryFrom<RawCollectorConfig> for CollectorConfig {
    type Error = String;

    fn try_from(raw: RawCollectorConfig) -> std::result::Result<Self, Self::Error> {
        let Some(key) = raw.key.as_deref().and_then(non_empty).map(str::to_string) else {
            return Err("collectors[] requires key".to_string());
        };
        let label = raw
            .label
            .as_deref()
            .and_then(non_empty)
            .unwrap_or(&key)
            .to_string();
        let group = raw.group.as_deref().and_then(non_empty).map(str::to_string);

        raw.into_collector(
            key,
            label,
            group,
            CollectorDirDefaults {
                group: None,
                format: ExecOutputFormat::Exit,
                warn_exit_code: None,
                timeout_ms: EXEC_TIMEOUT_MS,
            },
        )
    }
}

#[derive(Debug, Clone, Copy)]
pub struct CollectorDirDefaults<'a> {
    pub group: Option<&'a str>,
    pub format: ExecOutputFormat,
    pub warn_exit_code: Option<i32>,
    pub timeout_ms: u64,
}

impl Default for CollectorDirDefaults<'_> {
    fn default() -> Self {
        Self {
            group: None,
            format: ExecOutputFormat::Auto,
            warn_exit_code: None,
            timeout_ms: EXEC_TIMEOUT_MS,
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(untagged)]
pub enum CollectorDirConfig {
    Path(String),
    Detailed {
        path: String,
        group: Option<String>,
        #[serde(default = "default_auto_format")]
        format: ExecOutputFormat,
        warn_exit_code: Option<i32>,
        #[serde(default = "default_u64::<EXEC_TIMEOUT_MS>")]
        timeout_ms: u64,
    },
}

impl CollectorDirConfig {
    pub fn parts(&self) -> (&str, CollectorDirDefaults<'_>) {
        match self {
            Self::Path(path) => (path.as_str(), CollectorDirDefaults::default()),
            Self::Detailed {
                path,
                group,
                format,
                warn_exit_code,
                timeout_ms,
            } => (
                path.as_str(),
                CollectorDirDefaults {
                    group: group.as_deref(),
                    format: *format,
                    warn_exit_code: *warn_exit_code,
                    timeout_ms: *timeout_ms,
                },
            ),
        }
    }
}

#[derive(Debug, Clone)]
pub enum MonitorTarget {
    HubHttp {
        url: String,
        method: Option<String>,
        expected_status_min: Option<u16>,
        expected_status_max: Option<u16>,
        expected_body: Option<String>,
        timeout_ms: Option<u64>,
    },
    AgentHttp {
        url: String,
        method: String,
        expected_status_min: u16,
        expected_status_max: u16,
        expected_body: Option<String>,
        timeout_ms: u64,
    },
    AgentTcp {
        target: String,
        timeout_ms: u64,
    },
    AgentExec {
        program: String,
        args: Vec<String>,
        target: Option<String>,
        timeout_ms: u64,
    },
}

#[derive(Debug, Clone, Deserialize)]
#[serde(try_from = "RawMonitorConfig")]
pub struct MonitorConfig {
    pub key: String,
    pub name: String,
    pub public_url: Option<String>,
    pub interval_secs: Option<u64>,
    pub grace_secs: Option<u64>,
    pub enabled: Option<bool>,
    pub is_public: Option<bool>,
    pub target: MonitorTarget,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct RawMonitorConfig {
    #[serde(default)]
    key: String,
    #[serde(default)]
    name: String,
    #[serde(rename = "type", default)]
    probe_type: MonitorProbeType,
    #[serde(rename = "from")]
    probe_from: Option<MonitorProbeFrom>,
    url: Option<String>,
    target: Option<String>,
    #[serde(default)]
    command: Vec<String>,
    public_url: Option<String>,
    method: Option<String>,
    expected_status_min: Option<u16>,
    expected_status_max: Option<u16>,
    expected_body: Option<String>,
    timeout_ms: Option<u64>,
    interval_secs: Option<u64>,
    grace_secs: Option<u64>,
    enabled: Option<bool>,
    is_public: Option<bool>,
}

impl TryFrom<RawMonitorConfig> for MonitorConfig {
    type Error = String;

    fn try_from(raw: RawMonitorConfig) -> std::result::Result<Self, Self::Error> {
        let Some(key) = non_empty(&raw.key).map(str::to_string) else {
            return Err("monitors[] requires key and name".to_string());
        };
        let Some(name) = non_empty(&raw.name).map(str::to_string) else {
            return Err("monitors[] requires key and name".to_string());
        };
        let from = raw.probe_from.unwrap_or(match raw.probe_type {
            MonitorProbeType::Http => MonitorProbeFrom::Hub,
            MonitorProbeType::Tcp | MonitorProbeType::Exec => MonitorProbeFrom::Agent,
        });
        if from == MonitorProbeFrom::Hub && raw.probe_type != MonitorProbeType::Http {
            return Err(format!(
                "monitors[{key}]: hub-probed monitors only support type = \"http\""
            ));
        }

        let target = match raw.probe_type {
            MonitorProbeType::Http => {
                let Some(url) = raw.url.as_deref().and_then(non_empty) else {
                    return Err(format!("monitors[{key}]: http monitor requires url"));
                };
                if !url.starts_with("http://") && !url.starts_with("https://") {
                    return Err(format!(
                        "monitors[{key}]: url must start with http:// or https://"
                    ));
                }
                if !raw.command.is_empty() || raw.target.is_some() {
                    return Err(format!(
                        "monitors[{key}]: http monitor cannot set target or command"
                    ));
                }
                let method = match raw.method.as_deref().and_then(non_empty) {
                    Some(m) => {
                        let upper = m.to_ascii_uppercase();
                        if !matches!(upper.as_str(), "GET" | "HEAD" | "POST") {
                            return Err(format!(
                                "monitors[{key}]: method must be GET, HEAD, or POST"
                            ));
                        }
                        Some(upper)
                    }
                    None => None,
                };
                let expected_body = raw
                    .expected_body
                    .as_deref()
                    .and_then(non_empty)
                    .map(str::to_string);

                if from == MonitorProbeFrom::Hub {
                    MonitorTarget::HubHttp {
                        url: url.to_string(),
                        method,
                        expected_status_min: raw.expected_status_min,
                        expected_status_max: raw.expected_status_max,
                        expected_body,
                        timeout_ms: raw.timeout_ms,
                    }
                } else {
                    let min_status = raw.expected_status_min.unwrap_or(200);
                    let max_status = raw
                        .expected_status_max
                        .unwrap_or_else(|| min_status.max(299));

                    MonitorTarget::AgentHttp {
                        url: url.to_string(),
                        method: method.unwrap_or_else(|| "GET".to_string()),
                        expected_status_min: min_status,
                        expected_status_max: max_status,
                        expected_body,
                        timeout_ms: raw.timeout_ms.unwrap_or(8000),
                    }
                }
            }
            MonitorProbeType::Tcp => {
                if raw.url.is_some() || !raw.command.is_empty() {
                    return Err(format!(
                        "monitors[{key}]: tcp monitor cannot set url or command"
                    ));
                }
                let Some(target) = raw
                    .target
                    .as_deref()
                    .and_then(non_empty)
                    .map(str::to_string)
                else {
                    return Err(format!("monitors[{key}]: tcp monitor requires target"));
                };

                MonitorTarget::AgentTcp {
                    target,
                    timeout_ms: raw.timeout_ms.unwrap_or(3000),
                }
            }
            MonitorProbeType::Exec => {
                if raw.url.is_some() {
                    return Err(format!("monitors[{key}]: exec monitor cannot set url"));
                }
                let Some((program, args)) = split_command(raw.command) else {
                    return Err(format!(
                        "monitors[{key}]: exec monitor requires non-empty command"
                    ));
                };

                MonitorTarget::AgentExec {
                    program,
                    args,
                    target: raw
                        .target
                        .as_deref()
                        .and_then(non_empty)
                        .map(str::to_string),
                    timeout_ms: raw.timeout_ms.unwrap_or(EXEC_TIMEOUT_MS),
                }
            }
        };

        Ok(Self {
            key,
            name,
            public_url: raw.public_url,
            interval_secs: raw.interval_secs,
            grace_secs: raw.grace_secs,
            enabled: raw.enabled,
            is_public: raw.is_public,
            target,
        })
    }
}

pub fn non_empty(value: &str) -> Option<&str> {
    let trimmed = value.trim();

    (!trimmed.is_empty()).then_some(trimmed)
}

fn resolve_secret(
    inline: Option<&str>,
    file: Option<&str>,
    env_var: &str,
) -> Result<Option<String>> {
    if let Some(val) = inline.and_then(non_empty) {
        return Ok(Some(val.to_string()));
    }
    if let Some(path) = file {
        let content = fs::read_to_string(path).with_context(|| format!("failed to read {path}"))?;
        if let Some(val) = non_empty(&content) {
            return Ok(Some(val.to_string()));
        }
    }
    if let Ok(env_val) = std::env::var(env_var)
        && let Some(val) = non_empty(&env_val)
    {
        return Ok(Some(val.to_string()));
    }

    Ok(None)
}

fn validate_thresholds(
    name: &str,
    warn: Option<f64>,
    fail: Option<f64>,
    max: Option<f64>,
) -> Result<()> {
    for (kind, value) in [("warn", warn), ("fail", fail)] {
        if let Some(v) = value {
            ensure!(
                v.is_finite() && v > 0.0 && max.is_none_or(|limit| v <= limit),
                "{name}_{kind} must be a positive finite number{}",
                max.map(|limit| format!(" <= {limit}")).unwrap_or_default()
            );
        }
    }
    if let (Some(w), Some(f)) = (warn, fail) {
        ensure!(w <= f, "{name}_warn must be <= {name}_fail");
    }

    Ok(())
}

impl AgentConfig {
    pub fn load(path: &Path) -> Result<Self> {
        let raw = fs::read_to_string(path)
            .with_context(|| format!("failed to read config {}", path.display()))?;
        let mut cfg: Self = toml::from_str(&raw)
            .with_context(|| format!("failed to parse TOML config {}", path.display()))?;
        cfg.hub_url = cfg.hub_url.trim().trim_end_matches('/').to_string();
        ensure!(!cfg.hub_url.is_empty(), "hub_url cannot be empty");
        validate_thresholds(
            "system.cpu",
            cfg.system.cpu_warn_pct,
            cfg.system.cpu_fail_pct,
            Some(100.0),
        )?;
        validate_thresholds(
            "system.mem",
            cfg.system.mem_warn_pct,
            cfg.system.mem_fail_pct,
            Some(100.0),
        )?;
        validate_thresholds(
            "system.load",
            cfg.system.load_warn,
            cfg.system.load_fail,
            None,
        )?;
        for m in &cfg.mounts {
            ensure!(!m.path.trim().is_empty(), "mounts[].path cannot be empty");
        }

        cfg.node_id = non_empty(&cfg.node_id)
            .map(str::to_string)
            .or_else(|| {
                non_empty(&rustix::system::uname().nodename().to_string_lossy()).map(str::to_string)
            })
            .context("node_id is unset and system hostname could not be determined")?;

        Ok(cfg)
    }

    pub fn resolved_token(&self) -> Result<String> {
        resolve_secret(
            self.token.as_deref(),
            self.token_file.as_deref(),
            "UPTARN_TOKEN",
        )?
        .context("Bearer token is required (set token, token_file, or UPTARN_TOKEN)")
    }

    pub fn resolved_enroll_token(&self) -> Result<Option<String>> {
        resolve_secret(
            self.enroll_token.as_deref(),
            self.enroll_token_file.as_deref(),
            "UPTARN_ENROLL_TOKEN",
        )
    }
}

#[cfg(test)]
mod tests {
    use super::validate_thresholds;

    #[test]
    fn validates_system_threshold_bounds_and_order() {
        assert!(validate_thresholds("system.cpu", Some(80.0), Some(95.0), Some(100.0)).is_ok());
        assert!(validate_thresholds("system.cpu", Some(95.0), Some(80.0), Some(100.0)).is_err());
        assert!(validate_thresholds("system.cpu", None, Some(105.0), Some(100.0)).is_err());
        assert!(validate_thresholds("system.load", Some(0.0), None, None).is_err());
        assert!(validate_thresholds("system.load", Some(2.5), Some(6.0), None).is_ok());
    }
}
