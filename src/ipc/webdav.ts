import { invoke } from '@tauri-apps/api';
import { DownloadRecordImportResult } from '../utils/download-record';

export interface WebdavConnection {
  url: string;
  username: string;
  password: string;
  remotePath: string;
  enableProxy: boolean;
  proxyUrl: string;
}

export interface WebdavTestResult {
  latency_ms: number;
}

export async function testWebdavConnection(
  config: Omit<WebdavConnection, 'remotePath'>,
): Promise<WebdavTestResult> {
  return await invoke<WebdavTestResult>('webdav_test', {
    url: config.url,
    username: config.username,
    password: config.password,
    enableProxy: config.enableProxy,
    proxyUrl: config.proxyUrl,
  });
}

export async function webdavFileExists(
  config: WebdavConnection,
): Promise<boolean> {
  return await invoke<boolean>('webdav_file_exists', { ...config });
}

export async function uploadDownloadRecordsToWebdav(
  config: WebdavConnection,
  exportedAt: string,
): Promise<number> {
  return await invoke<number>('webdav_upload', { ...config, exportedAt });
}

export async function restoreDownloadRecordsFromWebdav(
  config: WebdavConnection,
): Promise<DownloadRecordImportResult> {
  return await invoke<DownloadRecordImportResult>('webdav_download', {
    ...config,
  });
}
