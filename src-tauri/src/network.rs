use std::collections::HashMap;
use std::time::{Duration, Instant};
use reqwest::Method;
use serde_json::Value;

const CHECK_URL: &str = "https://x.com/";
const CHECK_TIMEOUT_SECS: u64 = 10;

#[derive(Default, serde::Serialize)]
pub struct Response {
  status: u16,
  headers: HashMap<String, Vec<String>>,
  body: Value,
}

pub(crate) fn build_client(
  enable_proxy: bool,
  proxy_url: &str,
  timeout_secs: Option<u64>,
) -> Result<reqwest::Client, String> {
  let mut builder = reqwest::Client::builder();

  if let Some(secs) = timeout_secs {
    builder = builder.timeout(Duration::from_secs(secs));
  }

  // Auto set proxy settings
  if enable_proxy {
    if proxy_url.len() != 0 {
      // Use custom proxy url
      let proxy_http = reqwest::Proxy::http(proxy_url.to_string())
        .or(Err("Failed to set proxy url".to_string()))?;
      let proxy_https = reqwest::Proxy::https(proxy_url.to_string())
        .or(Err("Failed to set proxy url".to_string()))?;
      builder = builder.proxy(proxy_http).proxy(proxy_https);
    }
  } else {
    // No proxy
    builder = builder.no_proxy();
  }

  builder
    .build()
    .or(Err("Failed to build reqwest client".to_string()))
}

pub(crate) fn format_reqwest_error(err: &reqwest::Error) -> String {
  let mut message = err.to_string();
  let mut source = std::error::Error::source(err);
  while let Some(cause) = source {
    let cause_text = cause.to_string();
    if !message.contains(&cause_text) {
      message.push_str(": ");
      message.push_str(&cause_text);
    }
    source = cause.source();
  }
  message
}

#[tauri::command]
pub async fn network_fetch(
  method: String,
  url: String,
  body: String,
  enable_proxy: bool,
  proxy_url: String,
  response_type: String,
  headers: HashMap<String, String>,
) -> Result<Response, String> {
  let map_reqwest_err = |err: reqwest::Error| err.to_string();
  // Convert method string into Method
  let method: Method = match method.to_uppercase().as_str() {
    "GET" => Ok(Method::GET),
    "POST" => Ok(Method::POST),
    "PATCH" => Ok(Method::PATCH),
    "PUT" => Ok(Method::PUT),
    "DELETE" => Ok(Method::DELETE),
    "HEAD" => Ok(Method::HEAD),
    _ => Err("Invalid method".to_string()),
  }?;

  // Build client
  let client = build_client(enable_proxy, &proxy_url, None)?;

  // Build request
  let request = {
    let mut req = client.request(method.clone(), url);
    for (k, v) in headers {
      req = req.header(k, v);
    }

    if !matches!(method.clone(), Method::GET) {
      req = req.body(body);
    }

    req
  };

  // Send request
  let response = request.send().await.map_err(map_reqwest_err)?;

  // Extract some info
  let status = response.status().as_u16();
  let resp_headers = {
    let reqwest_headers = response.headers();
    let mut h: HashMap<String, Vec<String>> = HashMap::with_capacity(reqwest_headers.len());

    for (k, v) in reqwest_headers {
      let v = v.to_str();
      if let Err(_) = v {
        continue;
      }

      let v = v.unwrap().to_string();
      h.entry(k.to_string()).and_modify(|arr: &mut Vec<String>| arr.push(v.clone()))
        .or_insert_with(|| vec![v]);
    }

    h
  };

  // Load response body
  let body: Value = {
    match response_type.as_str() {
      "json" => response.json().await.map_err(map_reqwest_err).map(|res| Value::Object(res)),
      "text" => response.text().await.map_err(map_reqwest_err).map(|res| Value::String(res)),
      "binary" => {
        let bytes = response.bytes().await.map_err(map_reqwest_err)?;
        serde_json::to_value(bytes.to_vec()).map_err(|err| err.to_string())
      },
      _ => Err("Unsupported response type".to_string())
    }
  }?;

  return Ok(Response {
    status,
    body,
    headers: resp_headers })
}

#[tauri::command]
pub async fn network_get_system_proxy_url() -> Result<HashMap<String, String>, ()> {
  let mut mapped_proxies = HashMap::new();

  // Official reqwest keeps system-proxy discovery internal, so expose the
  // standard proxy environment variables for the existing UI command.
  let http_proxy = std::env::var("HTTP_PROXY")
    .or_else(|_| std::env::var("http_proxy"))
    .ok();
  let https_proxy = std::env::var("HTTPS_PROXY")
    .or_else(|_| std::env::var("https_proxy"))
    .ok();
  let all_proxy = std::env::var("ALL_PROXY")
    .or_else(|_| std::env::var("all_proxy"))
    .ok();

  if let Some(proxy) = http_proxy.or_else(|| all_proxy.clone()) {
    mapped_proxies.insert("http".to_string(), proxy);
  }

  if let Some(proxy) = https_proxy.or(all_proxy) {
    mapped_proxies.insert("https".to_string(), proxy);
  }

  Ok(mapped_proxies)
}

#[derive(Default, serde::Serialize)]
pub struct ConnectionCheckResult {
  status: u16,
  latency_ms: u64,
}

#[tauri::command]
pub async fn network_check_connection(
  enable_proxy: bool,
  proxy_url: String,
) -> Result<ConnectionCheckResult, String> {
  let client = build_client(enable_proxy, &proxy_url, Some(CHECK_TIMEOUT_SECS))?;
  let started_at = Instant::now();
  let response = client
    .get(CHECK_URL)
    .send()
    .await
    .map_err(|err| format_reqwest_error(&err))?;

  Ok(ConnectionCheckResult {
    status: response.status().as_u16(),
    latency_ms: started_at.elapsed().as_millis() as u64,
  })
}
