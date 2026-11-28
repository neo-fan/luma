//! Local HTTP reverse proxy (spec 7.5 / T-08).
//!
//! Binds exactly `127.0.0.1:<default_port()>` — stable 9978 / beta 9977 / dev
//! 9979, so channels running side by side never steal each other's fixed port
//! and a spider defaulting to one of them never points at the wrong instance.
//!
//! **No fallback to an ephemeral port.** A silent fallback leaves every py/js
//! adapter that hardcodes the fixed port talking to another instance or to
//! nothing, and the only trace is one `warn!` line nobody reads. If the fixed
//! port is taken we fail the bind instead, and `start()`'s caller turns that
//! into a startup error with an actionable message.
//! Only loopback is bound. Targets are validated against a whitelist that
//! rejects loopback / private / link-local / multicast addresses, unless
//! `LUMA_PROXY_ALLOW_LOCAL=1` is set (development and stub tests only).

use crate::error::{code, AppError};
use axum::body::{Body, Bytes};
use axum::extract::{RawQuery, State};
use axum::http::{HeaderMap, HeaderName, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::Router;
use futures_util::{stream, StreamExt};
use reqwest_middleware::ClientWithMiddleware;
use serde::{Deserialize, Serialize};
use std::net::IpAddr;
use std::sync::atomic::{AtomicU16, Ordering};
use std::sync::Arc;
use std::time::Duration;
use url::Url;

mod playlist_cache;

// Channel-scoped fixed port; see `infra::channel`.
fn default_port() -> u16 {
    crate::channel::current().proxy_port()
}
/// 建连预算：DNS + TCP + TLS。
const UPSTREAM_CONNECT_TIMEOUT: Duration = Duration::from_secs(10);

// 读空闲预算：连续这么久一个字节都没到，才判定这条上游流已经死了。分两档，与
// 播放器自己的两档对齐（`src/lib/hlsBudget.ts`）。
//
// **不能用 `ClientBuilder::timeout`**：那是整个请求的截止时间（含读完 body），慢
// CDN 上一个 9MB 分片读到第 21 秒就被硬掐断，播放器收到半截分片 →
// `fragLoadError` → 永久转圈（2026-11-20 meilinvps 实测）。一次请求该下多久由带宽
// 决定，「还活着吗」由两个字节之间隔了多久决定。
//
// 两个数字由 `upstream_read_budgets_track_player_hls_budget` 跨文件核对。

/// 清单：与 hls.js 的 `manifestLoadingTimeOut` 同为 20s，反代更晚放手没有意义。
const MANIFEST_READ_TIMEOUT: Duration = Duration::from_secs(20);
/// 分片：与 `VOD_FRAG_TIMEOUT_MS` 同为 45s，**不得早于播放器**——反代先回 504 会让
/// hls.js 从零重试，已下的字节白费（2026-11-28 日志：同一 `.ts` 相隔 22s 被重拉）。
const MEDIA_READ_TIMEOUT: Duration = Duration::from_secs(45);
// The fallback UA and the "fill in defaults" helper live in `netrules` so the
// resolver and the proxy cannot drift apart. Some CDNs answer garbage (or a
// 403 body that hls.js reports as `fragParsingError`) when no UA is present.

/// Headers copied from the browser to the upstream request.
const PASSTHROUGH: [&str; 5] = [
    "range",
    "if-range",
    "accept",
    "accept-language",
    "if-modified-since",
];

/// Headers copied from the upstream response back to the client.
const DOWNSTREAM: [&str; 10] = [
    "content-type",
    "content-length",
    "content-range",
    "accept-ranges",
    "cache-control",
    "last-modified",
    "etag",
    "content-disposition",
    "date",
    "expires",
];

pub struct ProxyState {
    port: AtomicU16,
    allow_local: bool,
    /// 清单客户端：原样搬运（禁自动解压），带每跳重定向守卫与已审查 IP 钉住的
    /// DNS resolver（见 guard）；读空闲见 `MANIFEST_READ_TIMEOUT`。
    client: reqwest::Client,
    /// 分片客户端：除读空闲按 `MEDIA_READ_TIMEOUT` 外，与 `client` 完全一致。
    media_client: reqwest::Client,
    /// 封面专用：带 HTTP 缓存中间件（cacache 磁盘后端），守卫同上。
    image_client: Arc<ClientWithMiddleware>,
}

/// 「原样搬运」的流式客户端构造。绝不能打开 gzip/brotli 自动解码：
/// reqwest 在客户端解码、但 `content-length` / `range` 仍是我们透传上游
/// 头，长度对不上会让播放器截断分片。压缩只开在 `infra/http.rs` 的取数
/// 客户端上（配置 / CMS / 豆瓣）。
fn streaming_builder(allow_local: bool, read_timeout: Duration) -> reqwest::ClientBuilder {
    reqwest::Client::builder()
        // 只限制「建连」与「两次读到数据之间的间隔」，不限制整个请求的墙钟时长：
        // 分片该下多久由带宽决定，卡住则由读超时兜住（见常量注释）。
        .connect_timeout(UPSTREAM_CONNECT_TIMEOUT)
        .read_timeout(read_timeout)
        .pool_idle_timeout(Duration::from_secs(60))
        .redirect(guard::redirect_guard(allow_local))
        .dns_resolver(guard::pinned_resolver())
        .no_gzip()
        .no_brotli()
        .no_zstd()
}

fn wrap_image(base: reqwest::Client, dir: &std::path::Path) -> ClientWithMiddleware {
    reqwest_middleware::ClientBuilder::new(base)
        .with(http_cache_reqwest::Cache(http_cache_reqwest::HttpCache {
            mode: http_cache_reqwest::CacheMode::Default,
            manager: http_cache_reqwest::CACacheManager::new(dir.to_path_buf(), false),
            options: http_cache_reqwest::HttpCacheOptions::default(),
        }))
        .build()
}

/// Port the proxy bound. Sidecars need it to build
/// `getProxyUrl()` / `proxy?do=…` URLs; it always equals `default_port()`
/// because binding is fail-fast (see the module doc). `0` only means "not
/// started yet", which is why the getter still falls back to the channel port.
static ACTIVE_PORT: AtomicU16 = AtomicU16::new(0);

pub fn active_port() -> u16 {
    match ACTIVE_PORT.load(Ordering::Relaxed) {
        0 => default_port(),
        port => port,
    }
}

impl ProxyState {
    /// 测试入口：独立构建一个带守卫与钉住 resolver 的封面客户端，
    /// 让用例能指向临时缓存目录而不共享进程级单例。
    #[cfg(test)]
    fn image_client_in(dir: &std::path::Path) -> ClientWithMiddleware {
        let base = reqwest::Client::builder()
            .pool_idle_timeout(Duration::from_secs(60))
            .redirect(guard::redirect_guard(false))
            .dns_resolver(guard::pinned_resolver())
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());
        wrap_image(base, dir)
    }

    pub fn port(&self) -> u16 {
        self.port.load(Ordering::Relaxed)
    }

    pub fn allow_local(&self) -> bool {
        self.allow_local
    }
}

#[derive(Debug, Deserialize)]
struct ProxyQuery {
    url: String,
    ua: Option<String>,
    referer: Option<String>,
    cookie: Option<String>,
    /// Base64 payload of extra headers as a JSON object, used by py/js/jar
    /// runtimes that need more than ua/referer/cookie.
    h: Option<String>,
}

#[derive(Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ProxyStatus {
    pub port: u16,
    pub base_url: String,
    pub allow_local: bool,
}

/// Start the proxy on the Tauri runtime; failures are surfaced to the caller.
pub fn start() -> Result<Arc<ProxyState>, AppError> {
    let allow_local = crate::env::is_enabled("PROXY_ALLOW_LOCAL");

    let listener = bind_listener()?;
    let port = listener
        .local_addr()
        .map_err(|err| {
            AppError::new(code::INTERNAL, "proxy local_addr failed").with_cause(err.to_string())
        })?
        .port();

    let image_dir = crate::store::data_dir().join("cache").join("http-images");
    let image_base = reqwest::Client::builder()
        .pool_idle_timeout(Duration::from_secs(60))
        .redirect(guard::redirect_guard(allow_local))
        .dns_resolver(guard::pinned_resolver())
        .build()
        .unwrap_or_else(|_| reqwest::Client::new());
    let state = Arc::new(ProxyState {
        port: AtomicU16::new(port),
        allow_local,
        client: streaming_builder(allow_local, MANIFEST_READ_TIMEOUT)
            .build()
            .unwrap_or_else(|_| reqwest::Client::new()),
        media_client: streaming_builder(allow_local, MEDIA_READ_TIMEOUT)
            .build()
            .unwrap_or_else(|_| reqwest::Client::new()),
        image_client: Arc::new(wrap_image(image_base, &image_dir)),
    });
    ACTIVE_PORT.store(port, Ordering::Relaxed);
    // The Python adapter builds `getProxyUrl()` from `LUMA_PROXY_PORT` (base/
    // spider.py), which it inherits from the host env; without this it falls
    // back to 0 and py play URLs point at no proxy. Publishing the *bound*
    // port here means lazily-spawned py children match release/debug split.
    std::env::set_var("LUMA_PROXY_PORT", port.to_string());

    let shared = state.clone();
    // `setup` runs outside the Tokio context, so the std listener is handed to
    // the async task and adopted there.
    tauri::async_runtime::spawn(async move {
        let listener = match tokio::net::TcpListener::from_std(listener) {
            Ok(listener) => listener,
            Err(err) => {
                tracing::error!(error = %err, "proxy could not adopt listener");
                return;
            }
        };
        let router = Router::new()
            .route("/proxy", get(handle_proxy).options(handle_options))
            .route("/image", get(handle_image).options(handle_options))
            .route("/health", get(handle_health))
            // 播放器 HUD 的吞吐读数；只读、无副作用，和 /health 一样不设鉴权。
            .route("/meter", get(handle_meter))
            .with_state(shared.clone());
        if let Err(err) = axum::serve(listener, router).await {
            tracing::error!(error = %err, "local proxy stopped");
        }
    });

    tracing::info!(port, allow_local, "local proxy listening on 127.0.0.1");
    Ok(state)
}

fn bind_listener() -> Result<std::net::TcpListener, AppError> {
    let port = default_port();
    let addr = format!("127.0.0.1:{port}");
    let listener = std::net::TcpListener::bind(&addr).map_err(|err| {
        // A completed connect means a real listener owns the port (almost
        // certainly another instance of this channel); a refused connect means
        // something else transient holds it. The two need different fixes, so
        // say which one it is instead of a bare "address in use".
        let hint = if std::net::TcpStream::connect(&addr).is_ok() {
            "同通道可能已有实例在运行，先关闭它再启动"
        } else {
            "端口被其它进程临时占用，稍后重试"
        };
        AppError::new(
            code::INTERNAL,
            format!("本地反代端口 {port} 绑定失败：{hint}"),
        )
        .with_cause(err.to_string())
    })?;
    listener
        .set_nonblocking(true)
        .map_err(|err| {
            AppError::new(code::INTERNAL, "proxy set_nonblocking failed")
                .with_cause(err.to_string())
        })?;
    Ok(listener)
}

/// Build the player-facing proxy URL for one playable item (spec 7.5).
///
/// 拼接只有一处：`playlist::wrap_url`。清单重写与这里必须产出同一种串，
/// 否则同一个参数会在两条路径上各丢一次（例如新增透传头时只改了一边）。
pub fn build_proxy_url(
    port: u16,
    url: &str,
    ua: Option<&str>,
    referer: Option<&str>,
    cookie: Option<&str>,
) -> String {
    let fwd = playlist::Fwd {
        ua: ua.filter(|value| !value.is_empty()).map(str::to_string),
        referer: referer.filter(|value| !value.is_empty()).map(str::to_string),
        cookie: cookie.filter(|value| !value.is_empty()).map(str::to_string),
        extra: None,
    };
    playlist::wrap_url(port, url, &fwd)
}

fn urlencode(input: &str) -> String {
    // 唯一实现在 `infra::pct`（与 CMS 查询串、豆瓣内联头共用同一套转义口径）。
    crate::pct::percent_encode(input)
}

#[tauri::command]
pub fn proxy_status(state: tauri::State<'_, Arc<ProxyState>>) -> ProxyStatus {
    let port = state.port();
    ProxyStatus {
        port,
        base_url: format!("http://127.0.0.1:{port}"),
        allow_local: state.allow_local(),
    }
}

// ---- 子模块 ---------------------------------------------------------------
// 命令层留在本文件（Tauri 的 `generate_handler!` 需要宏在同一模块作用域，
// 跨模块 re-export 会把 `__cmd__*` 宏漏掉）；子模块只放实现与 DTO。
mod guard;
mod handlers;
mod playlist;
mod speed;

use guard::*;
pub(crate) use handlers::base64_decode;
use handlers::*;
use playlist::*;

/// 清单体判定唯一实现：反代校验与点播探测共用（`crate::play` 也走这条）。
pub(crate) use playlist::looks_like_playlist;

#[cfg(test)]
mod tests;
