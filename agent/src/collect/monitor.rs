use std::sync::LazyLock;
use std::time::{Duration, Instant};

use reqwest::Method;
use tokio::net::TcpStream;
use tokio::time::timeout;

use super::exec::run_command_output;
use crate::config::{MonitorConfig, MonitorTarget};
use crate::hub::build_http_client;
use crate::protocol::{MonitorProbeReport, MonitorProbeType, MonitorSpec};

const MAX_BODY_BYTES: usize = 65_536;
const MAX_ERROR_CHARS: usize = 240;
const MAX_TARGET_CHARS: usize = 120;

static HTTP_PROBE_CLIENT: LazyLock<reqwest::Client> = LazyLock::new(|| {
    build_http_client(
        concat!("uptarn-agent-probe/", env!("CARGO_PKG_VERSION")),
        None,
        false,
    )
    .expect("build HTTP probe client")
});

fn round1(value: f64) -> f64 {
    (value * 10.0).round() / 10.0
}

fn truncate_chars(text: &str, max_chars: usize) -> String {
    let trimmed = text.trim();
    if trimmed.chars().count() <= max_chars {
        return trimmed.to_string();
    }

    trimmed.chars().take(max_chars).collect()
}

fn timeout_label(timeout_ms: u64) -> String {
    if timeout_ms >= 1000 && timeout_ms.is_multiple_of(1000) {
        format!("{}s", timeout_ms / 1000)
    } else {
        format!("{timeout_ms}ms")
    }
}

fn format_command_preview(program: &str, args: &[String]) -> String {
    let mut joined = program.to_string();
    for arg in args {
        joined.push(' ');
        joined.push_str(arg);
    }

    truncate_chars(&joined, MAX_TARGET_CHARS)
}

async fn read_bounded_text(
    mut response: reqwest::Response,
    max_bytes: usize,
) -> Result<String, reqwest::Error> {
    let mut buf = Vec::new();
    while buf.len() < max_bytes
        && let Some(chunk) = response.chunk().await?
    {
        let take = chunk.len().min(max_bytes - buf.len());
        buf.extend_from_slice(&chunk[..take]);
    }

    Ok(String::from_utf8_lossy(&buf).into_owned())
}

async fn probe_http(
    url: &str,
    method: &str,
    min_status: u16,
    max_status: u16,
    expected_body: Option<&str>,
    timeout_ms: u64,
) -> MonitorProbeReport {
    let method = Method::from_bytes(method.as_bytes()).unwrap();
    let started = Instant::now();
    let response = match HTTP_PROBE_CLIENT
        .request(method, url)
        .timeout(Duration::from_millis(timeout_ms))
        .send()
        .await
    {
        Ok(resp) => resp,
        Err(err) => {
            let latency_ms = Some(round1(started.elapsed().as_secs_f64() * 1000.0));
            let error = if err.is_timeout() {
                format!("Timed out after {}", timeout_label(timeout_ms))
            } else {
                truncate_chars(&err.to_string(), MAX_ERROR_CHARS)
            };

            return MonitorProbeReport {
                ok: false,
                latency_ms,
                http_status: None,
                error: Some(error),
            };
        }
    };

    let status = response.status().as_u16();
    let latency_ms = Some(round1(started.elapsed().as_secs_f64() * 1000.0));
    if status < min_status || status > max_status {
        return MonitorProbeReport {
            ok: false,
            latency_ms,
            http_status: Some(status),
            error: Some(format!("HTTP {status}")),
        };
    }

    if let Some(expected) = expected_body {
        match read_bounded_text(response, MAX_BODY_BYTES).await {
            Ok(body) if !body.contains(expected) => {
                let preview = truncate_chars(expected, 48);

                return MonitorProbeReport {
                    ok: false,
                    latency_ms,
                    http_status: Some(status),
                    error: Some(format!("Body missing \"{preview}\"")),
                };
            }
            Ok(_) => {}
            Err(err) => {
                let error = if err.is_timeout() {
                    format!("Timed out after {}", timeout_label(timeout_ms))
                } else {
                    truncate_chars(&err.to_string(), MAX_ERROR_CHARS)
                };

                return MonitorProbeReport {
                    ok: false,
                    latency_ms,
                    http_status: Some(status),
                    error: Some(error),
                };
            }
        }
    }

    MonitorProbeReport {
        ok: true,
        latency_ms,
        http_status: Some(status),
        error: None,
    }
}

async fn probe_tcp(target: &str, timeout_ms: u64) -> MonitorProbeReport {
    let started = Instant::now();

    match timeout(
        Duration::from_millis(timeout_ms),
        TcpStream::connect(target),
    )
    .await
    {
        Ok(Ok(_stream)) => MonitorProbeReport {
            ok: true,
            latency_ms: Some(round1(started.elapsed().as_secs_f64() * 1000.0)),
            http_status: None,
            error: None,
        },
        Ok(Err(err)) => MonitorProbeReport {
            ok: false,
            latency_ms: Some(round1(started.elapsed().as_secs_f64() * 1000.0)),
            http_status: None,
            error: Some(truncate_chars(&err.to_string(), MAX_ERROR_CHARS)),
        },
        Err(_) => MonitorProbeReport {
            ok: false,
            latency_ms: Some(round1(started.elapsed().as_secs_f64() * 1000.0)),
            http_status: None,
            error: Some(format!("Timed out after {}", timeout_label(timeout_ms))),
        },
    }
}

async fn probe_exec(program: &str, args: &[String], timeout_ms: u64) -> MonitorProbeReport {
    let output = match run_command_output(program, args, timeout_ms).await {
        Ok(Ok(out)) => out,
        Ok(Err(err)) => {
            return MonitorProbeReport {
                ok: false,
                latency_ms: None,
                http_status: None,
                error: Some(truncate_chars(
                    &format!("spawn failed: {err}"),
                    MAX_ERROR_CHARS,
                )),
            };
        }
        Err(_) => {
            return MonitorProbeReport {
                ok: false,
                latency_ms: None,
                http_status: None,
                error: Some(format!("Timed out after {}", timeout_label(timeout_ms))),
            };
        }
    };

    if output.status.success() {
        return MonitorProbeReport {
            ok: true,
            latency_ms: None,
            http_status: None,
            error: None,
        };
    }

    let stderr = String::from_utf8_lossy(&output.stderr);
    let stdout = String::from_utf8_lossy(&output.stdout);
    let first_line = stderr
        .lines()
        .chain(stdout.lines())
        .map(str::trim)
        .find(|line| !line.is_empty())
        .map(|line| truncate_chars(line, MAX_ERROR_CHARS))
        .unwrap_or_else(|| format!("exit {}", output.status.code().unwrap_or(-1)));

    MonitorProbeReport {
        ok: false,
        latency_ms: None,
        http_status: None,
        error: Some(first_line),
    }
}

pub async fn collect_monitor(
    cfg: &MonitorConfig,
    node_interval_secs: u64,
    node_grace_secs: Option<u64>,
) -> MonitorSpec {
    let enabled = cfg.enabled.unwrap_or(true);

    let (probe_type, target, result) = match &cfg.target {
        MonitorTarget::HubHttp {
            url,
            method,
            expected_status_min,
            expected_status_max,
            expected_body,
            timeout_ms,
        } => {
            return MonitorSpec::Hub {
                key: cfg.key.clone(),
                name: cfg.name.clone(),
                url: url.clone(),
                public_url: cfg.public_url.clone(),
                method: method.clone(),
                expected_status_min: *expected_status_min,
                expected_status_max: *expected_status_max,
                expected_body: expected_body.clone(),
                timeout_ms: *timeout_ms,
                interval_secs: cfg.interval_secs,
                enabled: cfg.enabled,
                is_public: cfg.is_public,
            };
        }
        MonitorTarget::AgentHttp {
            url,
            method,
            expected_status_min,
            expected_status_max,
            expected_body,
            timeout_ms,
        } => (
            MonitorProbeType::Http,
            Some(url.clone()),
            if enabled {
                Some(
                    probe_http(
                        url,
                        method,
                        *expected_status_min,
                        *expected_status_max,
                        expected_body.as_deref(),
                        *timeout_ms,
                    )
                    .await,
                )
            } else {
                None
            },
        ),
        MonitorTarget::AgentTcp { target, timeout_ms } => (
            MonitorProbeType::Tcp,
            Some(target.clone()),
            if enabled {
                Some(probe_tcp(target, *timeout_ms).await)
            } else {
                None
            },
        ),
        MonitorTarget::AgentExec {
            program,
            args,
            target,
            timeout_ms,
        } => (
            MonitorProbeType::Exec,
            Some(
                target
                    .clone()
                    .unwrap_or_else(|| format_command_preview(program, args)),
            ),
            if enabled {
                Some(probe_exec(program, args, *timeout_ms).await)
            } else {
                None
            },
        ),
    };

    MonitorSpec::Agent {
        key: cfg.key.clone(),
        name: cfg.name.clone(),
        probe_type,
        target,
        public_url: cfg.public_url.clone(),
        interval_secs: cfg.interval_secs.or(Some(node_interval_secs)),
        grace_secs: cfg.grace_secs.or(node_grace_secs),
        enabled: cfg.enabled,
        is_public: cfg.is_public,
        result,
    }
}
