/* eslint-disable react/prop-types */
import {
  DeleteOutlined,
  ExportOutlined,
  ImportOutlined,
  QuestionCircleOutlined,
  SearchOutlined,
} from '@ant-design/icons';
import { dialog, path } from '@tauri-apps/api';
import {
  App,
  Button,
  Input,
  Modal,
  Select,
  Switch,
  Table,
  Tooltip,
} from 'antd';
import type { ColumnsType } from 'antd/es/table';
import dayjs from 'dayjs';
import React, { useState } from 'react';
import { DownloadRecordMode } from '../../interfaces/Settings';
import { useSettingsStore } from '../../stores/settings';
import {
  deleteDownloadRecords,
  DownloadRecord,
  exportDownloadRecords,
  importDownloadRecords,
  searchDownloadRecords,
} from '../../utils/download-record';

const TOOLTIP_PROPS = {
  getPopupContainer: () => document.body,
};

const getRowKey = (record: DownloadRecord) =>
  `${record.account_id}\u0000${record.media_id}`;

export const DownloadRecordSetting: React.FC = () => {
  const recordEnabled = useSettingsStore(
    (state) => state.download.recordEnabled,
  );
  const recordMode = useSettingsStore(
    (state) => state.download.recordMode || 'database',
  );
  const updateOne = useSettingsStore((state) => state.updateOne);
  const { message, modal } = App.useApp();
  const [searchOpen, setSearchOpen] = useState(false);
  const [searching, setSearching] = useState(false);
  const [records, setRecords] = useState<DownloadRecord[]>([]);
  const [selectedRowKeys, setSelectedRowKeys] = useState<React.Key[]>([]);
  const [keyword, setKeyword] = useState('');
  const [exporting, setExporting] = useState(false);
  const [importing, setImporting] = useState(false);

  const onSearch = async (value: string = keyword) => {
    setSearching(true);
    try {
      const result = await searchDownloadRecords({
        keyword: value.trim() || undefined,
      });
      setRecords(result);
      setSelectedRowKeys([]);
    } catch (err) {
      log.error(err);
      message.error('搜索下载记录失败');
    } finally {
      setSearching(false);
    }
  };

  const onClear = () => {
    setKeyword('');
    onSearch('');
  };

  const onKeywordKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key !== 'Enter') return;
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    e.preventDefault();
    onSearch();
  };

  const onDelete = (targets: DownloadRecord[]) => {
    if (targets.length === 0) return;

    modal.confirm({
      title: '删除下载记录',
      centered: true,
      content: `确定删除 ${targets.length} 条记录吗？只删除记录，不会删除磁盘上的文件。`,
      okText: '删除',
      okButtonProps: { danger: true },
      cancelText: '取消',
      onOk: async () => {
        try {
          await deleteDownloadRecords(
            targets.map((record) => ({
              account_id: record.account_id,
              media_id: record.media_id,
            })),
          );
          message.success('删除成功');
          await onSearch();
        } catch (err) {
          log.error(err);
          message.error('删除下载记录失败');
        }
      },
    });
  };

  const onExport = async () => {
    try {
      const defaultPath = await path.join(
        await path.downloadDir(),
        `x-spider-download-records-${dayjs().format('YYYYMMDD-HHmmss')}.json`,
      );
      const targetPath = await dialog.save({
        title: '导出下载记录',
        defaultPath,
        filters: [{ name: 'JSON 文件', extensions: ['json'] }],
      });
      if (!targetPath) return;

      setExporting(true);
      const count = await exportDownloadRecords(
        targetPath,
        dayjs().toISOString(),
      );
      message.success(`已导出 ${count} 条下载记录`);
    } catch (err) {
      log.error(err);
      message.error(`导出下载记录失败：${String(err)}`);
    } finally {
      setExporting(false);
    }
  };

  const onImport = async () => {
    try {
      const selected = await dialog.open({
        title: '导入下载记录',
        multiple: false,
        filters: [{ name: 'JSON 文件', extensions: ['json'] }],
      });
      const filePath = Array.isArray(selected) ? selected[0] : selected;
      if (!filePath) return;

      setImporting(true);
      const result = await importDownloadRecords(filePath);
      message.success(
        `导入完成：新增 ${result.inserted} 条，更新 ${result.updated} 条`,
      );
    } catch (err) {
      log.error(err);
      message.error(`导入下载记录失败：${String(err)}`);
    } finally {
      setImporting(false);
    }
  };

  const selectedRecords = records.filter((record) =>
    selectedRowKeys.includes(getRowKey(record)),
  );

  const columns: ColumnsType<DownloadRecord> = [
    {
      title: '账号名',
      dataIndex: 'account_name',
      width: 100,
      ellipsis: true,
    },
    {
      title: '账号 id',
      dataIndex: 'account_id',
      width: 165,
      ellipsis: true,
    },
    {
      title: '推文 id',
      dataIndex: 'post_id',
      width: 175,
      ellipsis: true,
    },
    {
      title: '媒体文件 id',
      dataIndex: 'media_id',
      width: 175,
      ellipsis: true,
    },
    {
      title: '文件名',
      dataIndex: 'file_name',
      width: 180,
      ellipsis: true,
    },
    {
      title: '操作',
      width: 60,
      render: (_, record) => (
        <Button
          type="link"
          danger
          size="small"
          onClick={() => onDelete([record])}
        >
          删除
        </Button>
      ),
    },
  ];

  return (
    <div className="flex flex-col gap-3">
      <section>
        <div className="flex min-h-8 items-center">
          <span className="text-sm font-bold leading-8">下载记录</span>
          <Tooltip
            title="开启后会记住下过的文件，下次自动跳过；关闭后只按目标文件夹里的同名文件判断。"
            placement="top"
            {...TOOLTIP_PROPS}
          >
            <QuestionCircleOutlined
              className="ml-1 flex h-8 items-center text-ant-color-primary"
              style={{ cursor: 'default' }}
              aria-hidden
            />
          </Tooltip>
          <div className="ml-auto flex h-8 items-center gap-2">
            <Switch
              checked={recordEnabled}
              onChange={(checked) => {
                updateOne('download', 'recordEnabled', checked);
              }}
            />
            <Tooltip
              title="查找和删除下载记录。"
              placement="bottom"
              {...TOOLTIP_PROPS}
            >
              <Button
                icon={<SearchOutlined />}
                aria-label="搜索记录"
                onClick={() => setSearchOpen(true)}
              />
            </Tooltip>
            <Tooltip
              title="将全部下载记录导出为 JSON 文件，用于备份或迁移。"
              placement="bottom"
              {...TOOLTIP_PROPS}
            >
              <Button
                icon={<ExportOutlined />}
                aria-label="导出下载记录"
                loading={exporting}
                onClick={onExport}
              />
            </Tooltip>
            <Tooltip
              title="从导出的 JSON 文件导入下载记录，与现有记录合并；相同账号和媒体文件的记录会更新，不会删除现有记录。"
              placement="bottom"
              {...TOOLTIP_PROPS}
            >
              <Button
                icon={<ImportOutlined />}
                aria-label="导入下载记录"
                loading={importing}
                onClick={onImport}
              />
            </Tooltip>
          </div>
        </div>
      </section>
      {recordEnabled && (
        <section>
          <div className="flex min-h-8 items-center">
            <span className="text-sm font-bold leading-8">判重模式</span>
            <div className="ml-auto flex h-8 items-center">
              <Tooltip
                title="单一判重只看下载记录；混合判重是下载记录和目标文件夹里的同名文件，任一个命中就跳过。"
                placement="left"
                {...TOOLTIP_PROPS}
              >
                <Select<DownloadRecordMode>
                  value={recordMode}
                  className="xspider-record-mode-select w-32"
                  popupClassName="xspider-record-mode-dropdown"
                  onChange={(value) => {
                    updateOne('download', 'recordMode', value);
                  }}
                  options={[
                    { label: '单一判重', value: 'database', title: '' },
                    {
                      label: '混合判重',
                      value: 'database_and_file',
                      title: '',
                    },
                  ]}
                />
              </Tooltip>
            </div>
          </div>
        </section>
      )}
      <Modal
        open={searchOpen}
        title="搜索下载记录"
        footer={null}
        width={1000}
        centered
        destroyOnClose
        onCancel={() => setSearchOpen(false)}
      >
        <div className="flex items-center gap-2">
          <Input
            value={keyword}
            onChange={(e) => setKeyword(e.target.value)}
            onKeyDown={onKeywordKeyDown}
            placeholder="账户名 / 账号 id / 推文 id / 媒体文件 id / 文件名"
            allowClear
          />
          <Button type="primary" loading={searching} onClick={() => onSearch()}>
            搜索
          </Button>
          <Button onClick={onClear}>清空</Button>
        </div>
        <div className="mt-3 flex items-center justify-between">
          <span className="text-sm text-ant-color-text-secondary">
            共 {records.length} 条记录
          </span>
          <Tooltip title="删除选中" placement="left" {...TOOLTIP_PROPS}>
            <span>
              <Button
                danger
                icon={<DeleteOutlined />}
                aria-label="删除选中"
                disabled={selectedRowKeys.length === 0}
                onClick={() => onDelete(selectedRecords)}
              />
            </span>
          </Tooltip>
        </div>
        <Table<DownloadRecord>
          className="mt-2"
          size="small"
          rowKey={getRowKey}
          columns={columns}
          dataSource={records}
          loading={searching}
          rowSelection={{
            selectedRowKeys,
            onChange: setSelectedRowKeys,
          }}
          pagination={{ pageSize: 10, showSizeChanger: false }}
          scroll={{ y: 360 }}
        />
      </Modal>
    </div>
  );
};
