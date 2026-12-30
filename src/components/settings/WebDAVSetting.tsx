/* eslint-disable react/prop-types */
import { CheckCircleFilled, CloseCircleFilled } from '@ant-design/icons';
import { App, Button, Input } from 'antd';
import dayjs from 'dayjs';
import Joi from 'joi';
import React, { useEffect, useState } from 'react';
import {
  restoreDownloadRecordsFromWebdav,
  testWebdavConnection,
  uploadDownloadRecordsToWebdav,
  webdavFileExists,
  WebdavConnection,
} from '../../ipc/webdav';
import { useSettingsStore } from '../../stores/settings';
import { Item } from './Item';

type BusyAction = 'test' | 'upload' | 'restore';

interface WebdavResult {
  ok: boolean;
  message: string;
}

export const WebDAVSetting: React.FC = () => {
  const webdav = useSettingsStore((state) => state.webdav);
  const proxy = useSettingsStore((state) => state.proxy);
  const { modal } = App.useApp();
  const [busyAction, setBusyAction] = useState<BusyAction | null>(null);
  const [result, setResult] = useState<WebdavResult | null>(null);

  useEffect(() => {
    setResult(null);
  }, [webdav, proxy]);

  const getConnection = (): WebdavConnection => ({
    url: webdav.url.trim(),
    username: webdav.username,
    password: webdav.password,
    remotePath: webdav.remotePath.trim(),
    enableProxy: proxy.enable,
    proxyUrl: proxy.useSystem ? '' : proxy.url,
  });

  const validateConnection = (conn: WebdavConnection) => {
    if (!conn.url) {
      setResult({ ok: false, message: '请先填写 WebDAV 服务地址' });
      return false;
    }
    if (!conn.remotePath) {
      setResult({ ok: false, message: '请先填写远端文件路径' });
      return false;
    }
    return true;
  };

  const confirmOverwrite = () =>
    new Promise<boolean>((resolve) => {
      modal.confirm({
        title: '覆盖云端备份',
        centered: true,
        content:
          '云端已有备份文件，继续上传会用本地记录覆盖它。若云端有本机没有的记录，请先点「从云端恢复」合并后再上传。',
        okText: '继续上传',
        cancelText: '取消',
        onOk: () => resolve(true),
        onCancel: () => resolve(false),
      });
    });

  const onTest = async () => {
    const conn = getConnection();
    if (!validateConnection(conn)) return;
    setBusyAction('test');
    setResult(null);
    try {
      const { latency_ms } = await testWebdavConnection(conn);
      setResult({ ok: true, message: `连接正常（耗时 ${latency_ms} ms）` });
    } catch (err) {
      log.error(err);
      setResult({ ok: false, message: String(err) });
    } finally {
      setBusyAction(null);
    }
  };

  const onUpload = async () => {
    const conn = getConnection();
    if (!validateConnection(conn)) return;
    setBusyAction('upload');
    setResult(null);
    try {
      if (await webdavFileExists(conn)) {
        const confirmed = await confirmOverwrite();
        if (!confirmed) return;
      }
      const count = await uploadDownloadRecordsToWebdav(
        conn,
        dayjs().toISOString(),
      );
      setResult({ ok: true, message: `已上传 ${count} 条下载记录到云端` });
    } catch (err) {
      log.error(err);
      setResult({ ok: false, message: String(err) });
    } finally {
      setBusyAction(null);
    }
  };

  const onRestore = async () => {
    const conn = getConnection();
    if (!validateConnection(conn)) return;
    setBusyAction('restore');
    setResult(null);
    try {
      const imported = await restoreDownloadRecordsFromWebdav(conn);
      setResult({
        ok: true,
        message: `恢复完成：新增 ${imported.inserted} 条，更新 ${imported.updated} 条`,
      });
    } catch (err) {
      log.error(err);
      setResult({ ok: false, message: String(err) });
    } finally {
      setBusyAction(null);
    }
  };

  return (
    <div className="mt-5">
      <h3 className="mb-3 text-base font-bold">WebDAV 备份</h3>
      <div className="ml-1 border-l border-ant-color-border pl-4">
        <div className="grid grid-cols-2 gap-x-4">
          <div className="col-span-2">
            <Item
              label="服务地址"
              settingKey="url"
              validator={(value) =>
                Joi.string()
                  .allow('')
                  .uri({ scheme: ['http', 'https'] })
                  .message(
                    'WebDAV 地址格式不正确，示例：“https://dav.jianguoyun.com/dav/”',
                  )
                  .validate(value).error?.message
              }
            >
              <Input placeholder="例如：https://dav.jianguoyun.com/dav/" />
            </Item>
          </div>
          <Item label="用户名" settingKey="username">
            <Input autoComplete="off" />
          </Item>
          <Item label="密码" settingKey="password">
            <Input.Password autoComplete="off" />
          </Item>
          <div className="col-span-2">
            <Item
              label="远端文件路径"
              settingKey="remotePath"
              validator={(value) =>
                Joi.string()
                  .trim()
                  .messages({ 'string.empty': '请填写远端文件路径' })
                  .validate(value).error?.message
              }
            >
              <Input placeholder="/x-spider/download_records.json" />
            </Item>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <div className="flex items-center gap-2">
            <Button
              loading={busyAction === 'test'}
              disabled={busyAction !== null}
              onClick={onTest}
            >
              检测连接
            </Button>
            <Button
              loading={busyAction === 'upload'}
              disabled={busyAction !== null}
              onClick={onUpload}
            >
              上传到云端
            </Button>
            <Button
              loading={busyAction === 'restore'}
              disabled={busyAction !== null}
              onClick={onRestore}
            >
              从云端恢复
            </Button>
          </div>
          {result && (
            <div
              className={`flex min-w-0 items-start text-sm ${
                result.ok ? 'text-ant-color-success' : 'text-ant-color-error'
              }`}
            >
              {result.ok ? (
                <CheckCircleFilled className="mr-1 mt-0.5 shrink-0" />
              ) : (
                <CloseCircleFilled className="mr-1 mt-0.5 shrink-0" />
              )}
              <span>{result.message}</span>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
