use reqwest::{Method, Url};
use serde::Serialize;
use std::time::Instant;
use tauri::{AppHandle, State};

use crate::download_record::{
  export_content, import_content, DownloadRecordImportResult, DownloadRecordState,
};
use crate::network::{build_client, format_reqwest_error};

const WEBDAV_TIMEOUT_SECS: u64 = 20;

#[derive(Default, Serialize)]
pub struct WebdavTestResult {
  latency_ms: u64,
}

fn normalize_base_url(url: &str) -> Result<Url, String> {
  let trimmed = url.trim();
  if trimmed.is_empty() {
    return Err("WebDAV 服务地址不能为空".to_string());
  }

  let mut base = Url::parse(trimmed).map_err(|_| "WebDAV 服务地址格式不正确".to_string())?;
  if !matches!(base.scheme(), "http" | "https") {
    return Err("WebDAV 服务地址只支持 http 或 https".to_string());
  }
  if base.cannot_be_a_base() {
    return Err("WebDAV 服务地址格式不正确".to_string());
  }

  if !base.path().ends_with('/') {
    let mut path_segments = base
      .path_segments_mut()
      .map_err(|_| "WebDAV 服务地址格式不正确".to_string())?;
    path_segments.push("");
  }

  Ok(base)
}

fn normalize_remote_segments(remote_path: &str) -> Result<Vec<String>, String> {
  let segments: Vec<String> = remote_path
    .split('/')
    .filter(|segment| !segment.is_empty())
    .map(|segment| segment.to_string())
    .collect();

  if segments.is_empty() {
    return Err("远端文件路径不能为空".to_string());
  }
  if segments
    .iter()
    .any(|segment| segment == "." || segment == "..")
  {
    return Err("远端文件路径不能包含 . 或 ..".to_string());
  }

  Ok(segments)
}

fn build_url(base: &Url, segments: &[String], trailing_slash: bool) -> Result<Url, String> {
  let mut url = base.clone();
  {
    let mut path_segments = url
      .path_segments_mut()
      .map_err(|_| "WebDAV 服务地址格式不正确".to_string())?;
    path_segments.pop_if_empty();
    for segment in segments {
      path_segments.push(segment);
    }
    if trailing_slash {
      path_segments.push("");
    }
  }
  Ok(url)
}

fn with_auth(
  builder: reqwest::RequestBuilder,
  username: &str,
  password: &str,
) -> reqwest::RequestBuilder {
  if username.is_empty() {
    builder
  } else {
    builder.basic_auth(username, Some(password))
  }
}

fn webdav_status_error(action: &str, status: u16) -> String {
  match status {
    401 | 403 => format!("{action}失败：账号或密码不正确，或没有权限（HTTP {status}）"),
    404 => format!("{action}失败：服务器上找不到该地址（HTTP 404），请检查服务地址和远端路径"),
    409 => format!("{action}失败：远端目录不存在或写入冲突（HTTP 409）"),
    _ => format!("{action}失败：服务器返回 HTTP {status}"),
  }
}

async fn send_request(
  builder: reqwest::RequestBuilder,
) -> Result<reqwest::Response, String> {
  builder
    .send()
    .await
    .map_err(|err| format_reqwest_error(&err))
}

#[tauri::command]
pub async fn webdav_test(
  url: String,
  username: String,
  password: String,
  enable_proxy: bool,
  proxy_url: String,
) -> Result<WebdavTestResult, String> {
  let base = normalize_base_url(&url)?;
  let client = build_client(enable_proxy, &proxy_url, Some(WEBDAV_TIMEOUT_SECS))?;
  let method =
    Method::from_bytes(b"PROPFIND").map_err(|_| "不支持的 WebDAV 请求方法".to_string())?;

  let started_at = Instant::now();
  let response = send_request(
    with_auth(client.request(method, base), &username, &password).header("Depth", "0"),
  )
  .await?;
  let status = response.status().as_u16();
  if !response.status().is_success() {
    return Err(webdav_status_error("连接 WebDAV", status));
  }

  Ok(WebdavTestResult {
    latency_ms: started_at.elapsed().as_millis() as u64,
  })
}

#[tauri::command]
pub async fn webdav_file_exists(
  url: String,
  username: String,
  password: String,
  remote_path: String,
  enable_proxy: bool,
  proxy_url: String,
) -> Result<bool, String> {
  let base = normalize_base_url(&url)?;
  let segments = normalize_remote_segments(&remote_path)?;
  let file_url = build_url(&base, &segments, false)?;
  let client = build_client(enable_proxy, &proxy_url, Some(WEBDAV_TIMEOUT_SECS))?;
  let propfind =
    Method::from_bytes(b"PROPFIND").map_err(|_| "不支持的 WebDAV 请求方法".to_string())?;

  let response = send_request(
    with_auth(client.request(propfind, file_url.clone()), &username, &password)
      .header("Depth", "0"),
  )
  .await?;
  let status = response.status().as_u16();

  match status {
    200 | 207 => Ok(true),
    404 | 409 => Ok(false),
    405 | 501 => {
      let fallback = send_request(with_auth(client.get(file_url), &username, &password)).await?;
      let fallback_status = fallback.status().as_u16();
      match fallback_status {
        200 => Ok(true),
        404 | 409 => Ok(false),
        _ => Err(webdav_status_error("检查云端备份", fallback_status)),
      }
    }
    _ => Err(webdav_status_error("检查云端备份", status)),
  }
}

async fn put_content(
  client: &reqwest::Client,
  file_url: &Url,
  username: &str,
  password: &str,
  content: &str,
) -> Result<reqwest::Response, String> {
  send_request(
    with_auth(client.put(file_url.clone()), username, password)
      .header(reqwest::header::CONTENT_TYPE, "application/json")
      .body(content.to_string()),
  )
  .await
}

#[tauri::command]
pub async fn webdav_upload(
  app: AppHandle,
  state: State<'_, DownloadRecordState>,
  url: String,
  username: String,
  password: String,
  remote_path: String,
  enable_proxy: bool,
  proxy_url: String,
  exported_at: String,
) -> Result<usize, String> {
  let base = normalize_base_url(&url)?;
  let segments = normalize_remote_segments(&remote_path)?;
  let file_url = build_url(&base, &segments, false)?;
  let (total, content) = export_content(&app, &state, exported_at)?;
  let client = build_client(enable_proxy, &proxy_url, Some(WEBDAV_TIMEOUT_SECS))?;

  let response = put_content(&client, &file_url, &username, &password, &content).await?;
  let status = response.status().as_u16();
  if response.status().is_success() {
    return Ok(total);
  }
  if status != 404 && status != 409 {
    return Err(webdav_status_error("上传备份", status));
  }

  let mkcol =
    Method::from_bytes(b"MKCOL").map_err(|_| "不支持的 WebDAV 请求方法".to_string())?;
  for dir_len in 1..segments.len() {
    let dir_url = build_url(&base, &segments[..dir_len], true)?;
    let dir_response =
      send_request(with_auth(client.request(mkcol.clone(), dir_url), &username, &password))
        .await?;
    let dir_status = dir_response.status().as_u16();
    if !dir_response.status().is_success() && dir_status != 405 {
      return Err(webdav_status_error("创建远端目录", dir_status));
    }
  }

  let retry = put_content(&client, &file_url, &username, &password, &content).await?;
  if retry.status().is_success() {
    Ok(total)
  } else {
    Err(webdav_status_error("上传备份", retry.status().as_u16()))
  }
}

#[tauri::command]
pub async fn webdav_download(
  app: AppHandle,
  state: State<'_, DownloadRecordState>,
  url: String,
  username: String,
  password: String,
  remote_path: String,
  enable_proxy: bool,
  proxy_url: String,
) -> Result<DownloadRecordImportResult, String> {
  let base = normalize_base_url(&url)?;
  let segments = normalize_remote_segments(&remote_path)?;
  let file_url = build_url(&base, &segments, false)?;
  let client = build_client(enable_proxy, &proxy_url, Some(WEBDAV_TIMEOUT_SECS))?;

  let response = send_request(with_auth(client.get(file_url), &username, &password)).await?;
  let status = response.status().as_u16();
  if status == 404 || status == 409 {
    return Err("云端还没有备份文件".to_string());
  }
  if !response.status().is_success() {
    return Err(webdav_status_error("从云端恢复", status));
  }

  let content = response
    .text()
    .await
    .map_err(|err| format_reqwest_error(&err))?;
  import_content(&app, &state, &content)
}
