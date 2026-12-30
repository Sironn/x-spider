/* eslint-disable react/prop-types */
import React, { useEffect, useState } from 'react';
import { PageHeader } from '../components/PageHeader';
import {
  Section,
  SectionContextProvider,
} from '../components/settings/Section';
import { Item } from '../components/settings/Item';
import {
  CheckCircleFilled,
  CloseCircleFilled,
  CloudOutlined,
  DownloadOutlined,
  GlobalOutlined,
} from '@ant-design/icons';
import Joi from 'joi';
import { SavePathSelector } from '../components/settings/SavePathSelector';
import { DownloadRecordSetting } from '../components/settings/DownloadRecordSetting';
import { WebDAVSetting } from '../components/settings/WebDAVSetting';
import { Button, Input, Switch } from 'antd';
import { FileNameTemplateInput } from '../components/settings/FileNameTemplateInput';
import { VariablePicker } from '../components/settings/VariablePicker';
import { showInFolder } from '../utils/shell';
import { path } from '@tauri-apps/api';
import { checkConnection } from '../ipc/network';
import { useSettingsStore } from '../stores/settings';

interface ConnectionCheckState {
  ok: boolean;
  message: string;
}

export const Settings: React.FC = () => {
  const proxyConfig = useSettingsStore((state) => state.proxy);
  const [checkingConnection, setCheckingConnection] = useState(false);
  const [connectionCheck, setConnectionCheck] =
    useState<ConnectionCheckState | null>(null);

  useEffect(() => {
    setConnectionCheck(null);
  }, [proxyConfig]);

  const onCheckConnection = async () => {
    setCheckingConnection(true);
    setConnectionCheck(null);
    try {
      const result = await checkConnection(
        proxyConfig.enable,
        proxyConfig.useSystem ? '' : proxyConfig.url,
      );
      if (result.status >= 200 && result.status < 400) {
        setConnectionCheck({
          ok: true,
          message: `连接正常（耗时 ${result.latency_ms} ms）`,
        });
      } else {
        setConnectionCheck({
          ok: false,
          message: `已连到 x.com，但返回 HTTP ${result.status}`,
        });
      }
    } catch (err) {
      log.error(err);
      setConnectionCheck({ ok: false, message: `连接失败：${String(err)}` });
    } finally {
      setCheckingConnection(false);
    }
  };

  return (
    <>
      <PageHeader />
      <Section
        title="下载"
        name="download"
        titleIcon={<DownloadOutlined />}
        className="pb-[16px]"
      >
        <Item
          validator={(value) => {
            return Joi.string()
              .messages({
                'string.empty': '请填写保存路径模板',
              })
              .validate(value).error?.message;
          }}
          label="保存路径"
          settingKey="saveDirBase"
        >
          <SavePathSelector required />
        </Item>
        <Item
          validator={(value) => {
            return Joi.string()
              .pattern(
                // eslint-disable-next-line
                /^[^\\/:\*\"<>\|?]+$/,
              )
              .message(
                '文件夹名有误，请检查文件夹名是否正确，文件夹名不能包含以下字符：? * / \\ < > : " |',
              )
              .$.pattern(/^\s+$/, { invert: true })
              .message('文件夹名不能为纯空格！')
              .allow('')
              .validate(value).error?.message;
          }}
          label="文件夹模板"
          settingKey="dirTemplate"
          description="为空时下载的文件直接保存在上方的“保存路径”里面"
        >
          <FileNameTemplateInput />
        </Item>
        <Item
          settingKey="fileNameTemplate"
          label="文件名模板"
          validator={(value) => {
            return Joi.string()
              .pattern(
                // eslint-disable-next-line
                /^[^\\/:\*\"<>\|?]+$/,
              )
              .message(
                '文件名有误，请检查文件名是否正确，文件名不能包含以下字符：? * / \\ < > : " |',
              )
              .$.pattern(/^\s+$/, { invert: true })
              .message('文件名不能为纯空格！')
              .messages({
                'string.empty': '请填写保存文件名模板',
              })
              .validate(value).error?.message;
          }}
        >
          <FileNameTemplateInput />
        </Item>
        <VariablePicker />
      </Section>
      <Section
        title="下载记录设置"
        name="download"
        titleIcon={<CloudOutlined />}
        className="pb-[16px]"
      >
        <DownloadRecordSetting />
        <SectionContextProvider value={{ name: 'webdav' }}>
          <WebDAVSetting />
        </SectionContextProvider>
      </Section>
      <Section title="代理" name="proxy" titleIcon={<GlobalOutlined />}>
        <Item label="启用代理" settingKey="enable" valuePropName="checked">
          <Switch />
        </Item>
        <Item
          label="使用系统代理"
          settingKey="useSystem"
          valuePropName="checked"
          description="自动使用系统代理，如果代理未生效，可能是你的代理软件没有自动设置系统代理，此时请手动配置代理地址。"
        >
          <Switch />
        </Item>
        <Item
          label="代理地址"
          settingKey="url"
          validator={(val) => {
            return Joi.string()
              .uri({
                scheme: ['http'],
              })
              .message('代理地址格式不正确，示例：“http://127.0.0.1:7890”')
              .validate(val).error?.message;
          }}
        >
          <Input placeholder="代理地址，例如：“http://127.0.0.1:7890”" />
        </Item>
        <div className="flex min-h-8 items-center gap-3">
          <Button loading={checkingConnection} onClick={onCheckConnection}>
            检测连接
          </Button>
          {connectionCheck && (
            <span
              className={`flex items-center text-sm ${
                connectionCheck.ok
                  ? 'text-ant-color-success'
                  : 'text-ant-color-error'
              }`}
            >
              {connectionCheck.ok ? (
                <CheckCircleFilled className="mr-1" />
              ) : (
                <CloseCircleFilled className="mr-1" />
              )}
              {connectionCheck.message}
            </span>
          )}
        </div>
      </Section>
      <Section title="应用" name="app">
        <Item
          label="记录日志文件"
          description="日志文件可能体积较大，建议软件运行出问题需要上报时再开启，开启后请重启软件。"
          settingKey="writeLogs"
          valuePropName="checked"
        >
          <Switch />
        </Item>
        <Button
          onClick={async () => {
            await showInFolder(await path.appLogDir());
          }}
        >
          打开日志文件夹
        </Button>
      </Section>
    </>
  );
};
