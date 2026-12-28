import { invoke } from '@tauri-apps/api';

export interface DownloadRecord {
  account_id: string;
  account_name: string;
  media_id: string;
  post_id: string;
  file_name: string;
}

export interface DownloadRecordKey {
  account_id: string;
  media_id: string;
}

export interface DownloadRecordSearchParams {
  keyword?: string;
}

export interface DownloadRecordImportResult {
  total: number;
  inserted: number;
  updated: number;
}

export async function downloadRecordExists(
  accountId: string,
  mediaId: string,
): Promise<boolean> {
  return await invoke<boolean>('download_record_exists', {
    accountId,
    mediaId,
  });
}

export async function upsertDownloadRecord(
  record: DownloadRecord,
): Promise<void> {
  await invoke('download_record_upsert', {
    accountId: record.account_id,
    accountName: record.account_name,
    mediaId: record.media_id,
    postId: record.post_id,
    fileName: record.file_name,
  });
}

export async function searchDownloadRecords(
  params: DownloadRecordSearchParams,
): Promise<DownloadRecord[]> {
  return await invoke<DownloadRecord[]>('download_record_search', {
    keyword: params.keyword,
  });
}

export async function deleteDownloadRecords(
  records: DownloadRecordKey[],
): Promise<number> {
  return await invoke<number>('download_record_delete', { records });
}

export async function exportDownloadRecords(
  path: string,
  exportedAt: string,
): Promise<number> {
  return await invoke<number>('download_record_export', {
    path,
    exportedAt,
  });
}

export async function importDownloadRecords(
  path: string,
): Promise<DownloadRecordImportResult> {
  return await invoke<DownloadRecordImportResult>('download_record_import', {
    path,
  });
}
