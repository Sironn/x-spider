use rusqlite::{params, params_from_iter, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::PathBuf;
use std::sync::Mutex;
use tauri::{AppHandle, State};

const DB_FILE_NAME: &str = "download_record.sqlite";
const SCHEMA_VERSION: &str = "3";
const EXPORT_APP: &str = "x-spider";
const EXPORT_KIND: &str = "download_records";
const EXPORT_VERSION: u32 = 1;
const UPSERT_RECORD_SQL: &str = "INSERT INTO download_record (account_id, account_name, media_id, post_id, file_name)
         VALUES (?1, ?2, ?3, ?4, ?5)
         ON CONFLICT(account_id, media_id) DO UPDATE SET
           account_name = excluded.account_name,
           post_id = excluded.post_id,
           file_name = excluded.file_name";

pub struct DownloadRecordState {
  connection: Mutex<Option<Connection>>,
}

impl DownloadRecordState {
  pub fn new() -> Self {
    Self {
      connection: Mutex::new(None),
    }
  }
}

#[derive(Debug, Serialize, Deserialize)]
pub struct DownloadRecord {
  pub account_id: String,
  pub account_name: String,
  pub media_id: String,
  pub post_id: String,
  pub file_name: String,
}

#[derive(Debug, Deserialize)]
pub struct DownloadRecordKey {
  pub account_id: String,
  pub media_id: String,
}

#[derive(Serialize, Deserialize)]
struct DownloadRecordExportFile {
  app: String,
  kind: String,
  version: u32,
  exported_at: String,
  records: Vec<DownloadRecord>,
}

#[derive(Serialize)]
pub struct DownloadRecordImportResult {
  total: usize,
  inserted: usize,
  updated: usize,
}

fn map_record(row: &rusqlite::Row) -> rusqlite::Result<DownloadRecord> {
  Ok(DownloadRecord {
    account_id: row.get(0)?,
    account_name: row.get(1)?,
    media_id: row.get(2)?,
    post_id: row.get(3)?,
    file_name: row.get(4)?,
  })
}

fn record_exists(
  conn: &Connection,
  account_id: &str,
  media_id: &str,
) -> Result<bool, String> {
  conn
    .query_row(
      "SELECT 1 FROM download_record WHERE account_id = ?1 AND media_id = ?2",
      params![account_id, media_id],
      |_| Ok(()),
    )
    .optional()
    .map(|row| row.is_some())
    .map_err(|err| err.to_string())
}

fn upsert_record(conn: &Connection, record: &DownloadRecord) -> Result<(), String> {
  conn
    .execute(
      UPSERT_RECORD_SQL,
      params![
        record.account_id,
        record.account_name,
        record.media_id,
        record.post_id,
        record.file_name
      ],
    )
    .map_err(|err| err.to_string())?;
  Ok(())
}

fn get_db_path(app: &AppHandle) -> Result<PathBuf, String> {
  app
    .path_resolver()
    .app_data_dir()
    .map(|dir| dir.join(DB_FILE_NAME))
    .ok_or_else(|| "无法获取应用数据目录".to_string())
}

fn open_connection(app: &AppHandle) -> Result<Connection, String> {
  let path = get_db_path(app)?;
  if let Some(parent) = path.parent() {
    fs::create_dir_all(parent).map_err(|err| format!("创建数据库目录失败：{err}"))?;
  }

  let conn = Connection::open(&path).map_err(|err| format!("打开下载记录数据库失败：{err}"))?;

  conn
    .execute_batch(&format!(
      "PRAGMA journal_mode = DELETE;
       CREATE TABLE IF NOT EXISTS download_record (
         account_id TEXT NOT NULL,
         account_name TEXT NOT NULL,
         media_id TEXT NOT NULL,
         post_id TEXT NOT NULL,
         file_name TEXT NOT NULL,
         PRIMARY KEY (account_id, media_id)
       );
       CREATE INDEX IF NOT EXISTS idx_download_record_file_name ON download_record(file_name);
       CREATE TABLE IF NOT EXISTS meta (
         key TEXT PRIMARY KEY,
         value TEXT NOT NULL
       );
       INSERT OR IGNORE INTO meta (key, value) VALUES ('schema_version', '{SCHEMA_VERSION}');"
    ))
    .map_err(|err| format!("初始化下载记录数据库失败：{err}"))?;

  Ok(conn)
}

fn with_db<T>(
  app: &AppHandle,
  state: &DownloadRecordState,
  f: impl FnOnce(&mut Connection) -> Result<T, String>,
) -> Result<T, String> {
  let mut guard = state
    .connection
    .lock()
    .map_err(|_| "下载记录数据库锁定失败".to_string())?;

  if guard.is_none() {
    *guard = Some(open_connection(app)?);
  }

  f(
    guard
      .as_mut()
      .ok_or_else(|| "下载记录数据库未初始化".to_string())?,
  )
}

#[tauri::command]
pub fn download_record_exists(
  app: AppHandle,
  state: State<'_, DownloadRecordState>,
  account_id: String,
  media_id: String,
) -> Result<bool, String> {
  with_db(&app, &state, |conn| {
    record_exists(conn, &account_id, &media_id)
  })
}

#[tauri::command]
pub fn download_record_upsert(
  app: AppHandle,
  state: State<'_, DownloadRecordState>,
  account_id: String,
  account_name: String,
  media_id: String,
  post_id: String,
  file_name: String,
) -> Result<(), String> {
  with_db(&app, &state, |conn| {
    let record = DownloadRecord {
      account_id,
      account_name,
      media_id,
      post_id,
      file_name,
    };
    let tx = conn.transaction().map_err(|err| err.to_string())?;
    upsert_record(&tx, &record)?;
    tx.commit().map_err(|err| err.to_string())?;

    Ok(())
  })
}

fn escape_like(value: &str) -> String {
  value
    .replace('\\', "\\\\")
    .replace('%', "\\%")
    .replace('_', "\\_")
}

#[tauri::command]
pub fn download_record_search(
  app: AppHandle,
  state: State<'_, DownloadRecordState>,
  keyword: Option<String>,
) -> Result<Vec<DownloadRecord>, String> {
  with_db(&app, &state, |conn| {
    let mut sql = String::from(
      "SELECT account_id, account_name, media_id, post_id, file_name FROM download_record WHERE 1 = 1",
    );
    let mut values: Vec<String> = Vec::new();

    if let Some(keyword) = keyword {
      let keyword = keyword.trim().to_string();
      if !keyword.is_empty() {
        let pattern = format!("%{}%", escape_like(&keyword));
        sql.push_str(
          " AND (account_name LIKE ? ESCAPE '\\' OR account_id LIKE ? ESCAPE '\\' OR post_id LIKE ? ESCAPE '\\' OR media_id LIKE ? ESCAPE '\\' OR file_name LIKE ? ESCAPE '\\')",
        );
        for _ in 0..5 {
          values.push(pattern.clone());
        }
      }
    }
    sql.push_str(" ORDER BY account_id, media_id");

    let mut stmt = conn.prepare(&sql).map_err(|err| err.to_string())?;
    let rows = stmt
      .query_map(
        params_from_iter(values.iter().map(|value| value.as_str())),
        map_record,
      )
      .map_err(|err| err.to_string())?;

    rows
      .collect::<Result<Vec<_>, _>>()
      .map_err(|err| err.to_string())
  })
}

#[tauri::command]
pub fn download_record_delete(
  app: AppHandle,
  state: State<'_, DownloadRecordState>,
  records: Vec<DownloadRecordKey>,
) -> Result<usize, String> {
  with_db(&app, &state, |conn| {
    let tx = conn.transaction().map_err(|err| err.to_string())?;
    let mut deleted = 0usize;

    {
      let mut stmt = tx
        .prepare("DELETE FROM download_record WHERE account_id = ?1 AND media_id = ?2")
        .map_err(|err| err.to_string())?;

      for record in records {
        deleted += stmt
          .execute(params![record.account_id, record.media_id])
          .map_err(|err| err.to_string())?;
      }
    }

    tx.commit().map_err(|err| err.to_string())?;

    Ok(deleted)
  })
}

pub(crate) fn export_content(
  app: &AppHandle,
  state: &DownloadRecordState,
  exported_at: String,
) -> Result<(usize, String), String> {
  with_db(app, state, |conn| {
    let mut stmt = conn
      .prepare(
        "SELECT account_id, account_name, media_id, post_id, file_name
         FROM download_record ORDER BY account_id, media_id",
      )
      .map_err(|err| err.to_string())?;
    let records = stmt
      .query_map([], map_record)
      .map_err(|err| err.to_string())?
      .collect::<Result<Vec<_>, _>>()
      .map_err(|err| err.to_string())?;

    let total = records.len();
    let export_file = DownloadRecordExportFile {
      app: EXPORT_APP.to_string(),
      kind: EXPORT_KIND.to_string(),
      version: EXPORT_VERSION,
      exported_at,
      records,
    };
    let content = serde_json::to_string_pretty(&export_file)
      .map_err(|err| format!("生成导出内容失败：{err}"))?;

    Ok((total, content))
  })
}

pub(crate) fn import_content(
  app: &AppHandle,
  state: &DownloadRecordState,
  content: &str,
) -> Result<DownloadRecordImportResult, String> {
  let export_file: DownloadRecordExportFile = serde_json::from_str(content)
    .map_err(|_| "导入文件格式不正确，请选择由 X-Spider 导出的下载记录文件".to_string())?;

  if export_file.app != EXPORT_APP || export_file.kind != EXPORT_KIND {
    return Err("导入文件不是 X-Spider 下载记录文件".to_string());
  }
  if export_file.version != EXPORT_VERSION {
    return Err(format!(
      "不支持的下载记录文件版本：{}",
      export_file.version
    ));
  }
  for (index, record) in export_file.records.iter().enumerate() {
    if record.account_id.trim().is_empty() || record.media_id.trim().is_empty() {
      return Err(format!(
        "第 {} 条记录缺少账号 id 或媒体文件 id",
        index + 1
      ));
    }
  }

  with_db(app, state, |conn| {
    let tx = conn.transaction().map_err(|err| err.to_string())?;
    let mut inserted = 0usize;
    let mut updated = 0usize;

    for record in &export_file.records {
      if record_exists(&tx, &record.account_id, &record.media_id)? {
        updated += 1;
      } else {
        inserted += 1;
      }
      upsert_record(&tx, record)?;
    }

    tx.commit().map_err(|err| err.to_string())?;

    Ok(DownloadRecordImportResult {
      total: export_file.records.len(),
      inserted,
      updated,
    })
  })
}

#[tauri::command]
pub fn download_record_export(
  app: AppHandle,
  state: State<'_, DownloadRecordState>,
  path: String,
  exported_at: String,
) -> Result<usize, String> {
  let (total, content) = export_content(&app, &state, exported_at)?;
  fs::write(&path, content).map_err(|err| format!("写入导出文件失败：{err}"))?;
  Ok(total)
}

#[tauri::command]
pub fn download_record_import(
  app: AppHandle,
  state: State<'_, DownloadRecordState>,
  path: String,
) -> Result<DownloadRecordImportResult, String> {
  let content =
    fs::read_to_string(&path).map_err(|err| format!("读取导入文件失败：{err}"))?;
  import_content(&app, &state, &content)
}
