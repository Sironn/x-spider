import { fs, path } from '@tauri-apps/api';
import { nanoid } from 'nanoid';
import * as R from 'ramda';
import { create } from 'zustand';
import { CreationTask } from '../interfaces/CreationTask';
import { DownloadFilter } from '../interfaces/DownloadFilter';
import { DownloadTask } from '../interfaces/DownloadTask';
import { TwitterMedia } from '../interfaces/TwitterMedia';
import { TwitterPost } from '../interfaces/TwitterPost';
import { TwitterUser } from '../interfaces/TwitterUser';
import { AriaStatus, AriaTask, aria2 } from '../utils/aria2';
import { getUserMedias, getUserTweets } from '../twitter/api';
import { useSettingsStore } from './settings';
import { getDownloadUrl } from '../twitter/utils';
import { resolveVariables } from '../utils/file-name-template';
import { FileNameTemplateData } from '../interfaces/FileNameTemplateData';
import dayjs from 'dayjs';
import { notification as antNotification } from 'antd';
import {
  deleteDownloadRecords,
  downloadRecordExists,
  upsertDownloadRecord,
} from '../utils/download-record';

let _log: ICategoriedLogger;

function log() {
  if (_log) return _log;
  _log = window.log.category('DL');
  return _log;
}

export interface CreateDownloadTaskParams {
  post: TwitterPost;
  media: TwitterMedia;
}

export interface DownloadDedupeOptions {
  // 强制绕过下载记录（重新下载时使用）
  force?: boolean;
  // 调用方已经判重，跳过重复判断
  skipDedupe?: boolean;
}

async function mergeAriaStatusToDownloadTask(
  ariaStatus: any,
  oldTask: DownloadTask,
  now = Date.now(),
): Promise<DownloadTask> {
  return {
    ...oldTask,
    gid: ariaStatus.gid,
    status: ariaStatus.status,
    completeSize: Number(ariaStatus.completedLength),
    totalSize: Number(ariaStatus.totalLength),
    fileName: await path.basename(ariaStatus.files[0].path),
    error: ariaStatus.errorMessage,
    dir: ariaStatus.dir,
    updatedAt: now,
  };
}

async function prepareDownloadTask({
  post,
  media,
}: CreateDownloadTaskParams): Promise<DownloadTask> {
  const settings = useSettingsStore.getState();
  const downloadUrl = getDownloadUrl(media);
  log().info('downloadUrl', downloadUrl);
  const templateData: FileNameTemplateData = {
    media,
    post,
  };
  const resolvedDirName = settings.download.dirTemplate
    ? resolveVariables(settings.download.dirTemplate, templateData)
    : '';
  log().info('resolved dirName', resolvedDirName);
  const dir = await path.join(settings.download.saveDirBase, resolvedDirName);
  log().info('resolved dir', dir);

  const fileName = resolveVariables(
    settings.download.fileNameTemplate,
    templateData,
  );

  log().info('resolved fileName', fileName);

  const task: DownloadTask = {
    gid: '',
    status: AriaStatus.Waiting,
    completeSize: 0,
    totalSize: Infinity,
    fileName,
    media,
    post,
    error: '',
    dir,
    updatedAt: Date.now(),
    downloadUrl,
    ariaRetryCountRemains: MAX_DOWNLOAD_RETRIES,
  };

  return task;
}

async function shouldSkipDownloadTask(
  { post, media }: CreateDownloadTaskParams,
  dir: string,
  fileName: string,
  options: DownloadDedupeOptions = {},
): Promise<boolean> {
  // 重新下载时直接绕过记录和目标文件判重
  if (options.skipDedupe || options.force) return false;

  const { download: downloadSettings } = useSettingsStore.getState();
  const recordEnabled = !!downloadSettings.recordEnabled;
  const recordMode = downloadSettings.recordMode || 'database';

  if (recordEnabled) {
    const accountId = post.user?.id;
    const mediaId = media.id;

    if (accountId && mediaId) {
      try {
        if (await downloadRecordExists(accountId, mediaId)) {
          log().info('Skip because download record exists', {
            accountId,
            mediaId,
          });
          return true;
        }
      } catch (err) {
        log().warn('Check download record failed, continue download', err);
      }
    }
  }

  // 数据库模式只认记录，不再看目标文件
  if (recordEnabled && recordMode === 'database') {
    return false;
  }

  const filePath = await path.join(dir, fileName);
  if (await fs.exists(filePath)) {
    log().info('Skip because target file exists', filePath);
    return true;
  }

  return false;
}

const recordedGids = new Set<string>();

async function saveDownloadRecord(task: DownloadTask): Promise<void> {
  if (!task.gid || recordedGids.has(task.gid)) return;
  if (!useSettingsStore.getState().download.recordEnabled) return;

  const accountId = task.post.user?.id;
  const mediaId = task.media.id;
  if (!accountId || !mediaId || !task.fileName) return;

  try {
    await upsertDownloadRecord({
      account_id: accountId,
      account_name: task.post.user?.screenName || '',
      media_id: mediaId,
      post_id: task.post.id || '',
      file_name: task.fileName,
    });
    recordedGids.add(task.gid);
  } catch (err) {
    log().warn('Save download record failed', { task, err });
  }
}

async function deleteDownloadRecordsForTasks(
  tasks: DownloadTask[],
): Promise<void> {
  const keys = tasks
    .map((task) => ({
      account_id: task.post.user?.id || '',
      media_id: task.media.id || '',
    }))
    .filter((key) => key.account_id && key.media_id);
  if (keys.length === 0) return;

  try {
    await deleteDownloadRecords(keys);
  } catch (err) {
    log().warn('Delete download records before redownload failed', {
      keys,
      err,
    });
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const MAX_DOWNLOAD_RETRIES = 3;
const DOWNLOAD_RETRY_DELAYS_MS = [1000, 2000, 4000];

interface PendingRetry {
  timerId: number;
  resolve: (proceed: boolean) => void;
}

const pendingRetryMap = new Map<string, PendingRetry>();
const pausedRetryGids = new Set<string>();
const retryingGids = new Set<string>();

function waitForRetryDelay(gid: string, delayMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const timerId = window.setTimeout(() => {
      pendingRetryMap.delete(gid);
      resolve(true);
    }, delayMs);
    pendingRetryMap.set(gid, { timerId, resolve });
  });
}

function cancelPendingRetry(gid: string): boolean {
  const pending = pendingRetryMap.get(gid);
  if (!pending) return false;
  window.clearTimeout(pending.timerId);
  pendingRetryMap.delete(gid);
  pending.resolve(false);
  return true;
}

async function removeAriaTaskAndWaitRemoved(gid: string): Promise<void> {
  try {
    await aria2.invoke('aria2.remove', gid);
  } catch (err) {
    log().warn('Remove aria2 task failed', { gid, err });
  }

  let purged = false;
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    let status: string | undefined;
    try {
      const result = await aria2.invoke('aria2.tellStatus', gid, ['status']);
      status = result?.status;
    } catch (err) {
      // GID 已不在 aria2 中，视为已移除
      log().info('Aria2 task not found when waiting removed', { gid });
      return;
    }
    if (status === AriaStatus.Removed) {
      return;
    }
    if (
      !purged &&
      (status === AriaStatus.Error || status === AriaStatus.Complete)
    ) {
      // 已停止的任务 aria2.remove 可能无法改变状态，清理其结果记录也算移除
      purged = true;
      try {
        await aria2.invoke('aria2.removeDownloadResult', gid);
      } catch (err) {
        log().warn('Remove aria2 task result failed', { gid, err });
      }
    }
    await sleep(100);
  }
  log().warn('Wait aria2 task removed timeout', { gid });
}

async function removeFailedDownloadFile(ariaStatus: any, task: DownloadTask) {
  const targetPath =
    ariaStatus?.files?.[0]?.path || (await path.join(task.dir, task.fileName));

  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      if (!(await fs.exists(targetPath))) {
        log().info('Failed download file not exists', { targetPath, attempt });
        return;
      }
      await fs.removeFile(targetPath);
      if (!(await fs.exists(targetPath))) {
        log().info('Removed failed download file', { targetPath, attempt });
        return;
      }
      log().warn('Failed download file still exists after remove', {
        targetPath,
        attempt,
      });
    } catch (err) {
      log().warn('Remove failed download file failed', {
        targetPath,
        attempt,
        err,
      });
    }
    await sleep(200);
  }
  log().error('Remove failed download file failed after retries', targetPath);
}

const creationTaskAbortControllerMap = new Map<string, AbortController>();

export interface DownloadStore {
  currentTab: string;
  setCurrentTab: (tab: string) => void;

  downloadTasks: DownloadTask[];
  autoSyncTaskIds: string[];
  setAutoSyncTaskIds: (ids: string[]) => void;
  createDownloadTask: (
    params: CreateDownloadTaskParams,
    options?: DownloadDedupeOptions,
  ) => Promise<void>;
  batchCreateDownloadTask: (
    paramsList: CreateDownloadTaskParams[],
    options?: DownloadDedupeOptions,
  ) => Promise<void>;
  pauseDownloadTask: (gid: string) => Promise<void>;
  pauseAllDownloadTask: () => Promise<void>;
  unpauseDownloadTask: (gid: string) => Promise<void>;
  unpauseAllDownloadTask: () => Promise<void>;
  removeDownloadTask: (gid: string) => Promise<void>;
  batchRemoveDownloadTasks: (gids: string[]) => Promise<void>;
  syncDownloadTaskStatus: (gid: string) => Promise<void>;
  updateDownloadTask: (task: DownloadTask, now?: number) => void;
  batchUpdateDownloadTasks: (tasks: DownloadTask[]) => void;
  redownloadTask: (gid: string) => Promise<void>;
  batchRedownloadTask: (gid: string[]) => Promise<void>;

  creationTasks: CreationTask[];
  createCreationTask: (user: TwitterUser, filter: DownloadFilter) => void;
  removeCreationTask: (id: string) => void;
  updateCreationTask: (task: CreationTask) => void;
}

export const useDownloadStore = create<DownloadStore>((set, get) => ({
  currentTab: '',
  setCurrentTab: (tab) => set({ currentTab: tab }),

  autoSyncTaskIds: [],
  setAutoSyncTaskIds: (ids) => set({ autoSyncTaskIds: ids }),

  downloadTasks: [],
  createDownloadTask: async (params, options) => {
    const task = await prepareDownloadTask(params);

    if (
      await shouldSkipDownloadTask(params, task.dir, task.fileName, options)
    ) {
      return;
    }

    if (options?.force) {
      await deleteDownloadRecordsForTasks([task]);
    }

    const gid = await aria2.invoke('aria2.addUri', [task.downloadUrl], {
      dir: task.dir,
      out: task.fileName,
      'allow-overwrite': 'true',
      'auto-file-renaming': 'false',
    });
    task.gid = gid;

    const status = await aria2.tellStatus(task.gid);
    task.status = status.status;

    set({
      downloadTasks: get().downloadTasks.concat(task),
    });
  },
  updateDownloadTask: (task, now = Date.now()) => {
    const oldTasks = get().downloadTasks;
    const oldTaskIndex = get().downloadTasks.findIndex(
      (t) => t.gid === task.gid,
    );
    if (oldTaskIndex === -1) return;
    const oldTask = oldTasks[oldTaskIndex];
    if (oldTask.updatedAt > now) return;
    const newTasks = R.adjust(oldTaskIndex, R.always(task))(oldTasks);
    set({
      downloadTasks: newTasks,
    });
  },
  batchUpdateDownloadTasks: (tasks) => {
    const { downloadTasks: oldTasks } = get();
    const newTaskMap = R.pipe<
      [DownloadTask[]],
      [DownloadTask['gid'], DownloadTask][],
      Record<string, DownloadTask>
    >(
      R.map((t: DownloadTask) => [t.gid, t]),
      R.fromPairs,
    )(tasks);

    const newTasks = oldTasks.map((oldTask) => {
      const newTask = newTaskMap[oldTask.gid];
      if (!newTask) return oldTask;
      if (newTask.updatedAt < oldTask.updatedAt) {
        return oldTask;
      }
      return newTask;
    });

    set({
      downloadTasks: newTasks,
    });
  },
  batchCreateDownloadTask: async (paramsList, options) => {
    const tasks: DownloadTask[] = [];

    for (const params of paramsList) {
      const task = await prepareDownloadTask(params);
      if (
        await shouldSkipDownloadTask(params, task.dir, task.fileName, options)
      ) {
        continue;
      }
      tasks.push(task);
    }

    if (tasks.length === 0) {
      return;
    }

    if (options?.force) {
      await deleteDownloadRecordsForTasks(tasks);
    }

    const gids: string[] = (
      await aria2.batchInvoke(
        tasks.map((task) => ({
          methodName: 'aria2.addUri',
          params: [
            [task.downloadUrl],
            {
              dir: task.dir,
              out: task.fileName,
              'allow-overwrite': 'true',
              'auto-file-renaming': 'false',
            },
          ],
        })),
      )
    ).flat();

    const statusMap = await aria2.tellStatus(gids);

    tasks.forEach((task, index) => {
      task.gid = gids[index];
      task.status = statusMap[task.gid].status;
    });

    const newTasks = get().downloadTasks.concat(tasks);
    set({
      downloadTasks: newTasks,
    });
  },
  pauseDownloadTask: async (gid) => {
    if (cancelPendingRetry(gid)) {
      pausedRetryGids.add(gid);
      const task = get().downloadTasks.find((t) => t.gid === gid);
      if (task) {
        get().updateDownloadTask(
          { ...task, status: AriaStatus.Paused },
          Date.now(),
        );
      }
      log().info('Paused task while waiting for retry', { gid });
      return;
    }
    await aria2.invoke('aria2.pause', gid);
  },
  pauseAllDownloadTask: async () => {
    const pendingGids = Array.from(pendingRetryMap.keys());
    for (const gid of pendingGids) {
      if (cancelPendingRetry(gid)) {
        pausedRetryGids.add(gid);
        const task = get().downloadTasks.find((t) => t.gid === gid);
        if (task) {
          get().updateDownloadTask(
            { ...task, status: AriaStatus.Paused },
            Date.now(),
          );
        }
      }
    }
    if (pendingGids.length > 0) {
      log().info('Paused tasks while waiting for retry', {
        gids: pendingGids,
      });
    }
    await aria2.invoke('aria2.pauseAll');
  },
  unpauseDownloadTask: async (gid) => {
    if (pausedRetryGids.has(gid)) {
      pausedRetryGids.delete(gid);
      const task = get().downloadTasks.find((t) => t.gid === gid);
      if (!task) return;

      try {
        const newTask = await prepareDownloadTask({
          post: task.post,
          media: task.media,
        });
        newTask.ariaRetryCountRemains = task.ariaRetryCountRemains;
        const newGid = await aria2.invoke('aria2.addUri', [
          newTask.downloadUrl,
        ], {
          dir: newTask.dir,
          out: newTask.fileName,
          'allow-overwrite': 'true',
          'auto-file-renaming': 'false',
        });
        newTask.gid = newGid;
        const status = await aria2.tellStatus(newTask.gid);
        newTask.status = status.status;

        const tasks = get().downloadTasks;
        const idx = tasks.findIndex((t) => t.gid === gid);
        if (idx === -1) {
          aria2.invoke('aria2.remove', newTask.gid).catch((err) => {
            log().warn('Remove resumed task failed', {
              gid: newTask.gid,
              err,
            });
          });
          return;
        }
        set({
          downloadTasks: R.adjust(idx, R.always(newTask))(tasks),
        });
        log().info('Resumed task after paused retry wait', {
          oldGid: gid,
          newGid,
          retryCountRemains: newTask.ariaRetryCountRemains,
        });
      } catch (err) {
        log().error('Resume task failed', { gid, err });
      }
      return;
    }
    await aria2.invoke('aria2.unpause', gid);
  },
  unpauseAllDownloadTask: async () => {
    const pausedGids = Array.from(pausedRetryGids);
    for (const gid of pausedGids) {
      await get().unpauseDownloadTask(gid);
    }
    await aria2.invoke('aria2.unpauseAll');
  },
  removeDownloadTask: async (gid) => {
    cancelPendingRetry(gid);
    pausedRetryGids.delete(gid);
    aria2.invoke('aria2.remove', gid).catch((err) => {
      log().warn('Remove aria2 task failed', { gid, err });
    });
    const state = get();
    set({
      downloadTasks: R.filter((v: DownloadTask) => v.gid !== gid)(
        state.downloadTasks,
      ),
      autoSyncTaskIds: R.filter((v: string) => v !== gid)(
        state.autoSyncTaskIds,
      ),
    });
  },
  batchRemoveDownloadTasks: async (gids) => {
    for (const gid of gids) {
      cancelPendingRetry(gid);
      pausedRetryGids.delete(gid);
    }
    aria2
      .batchInvoke(
        gids.map((gid) => ({
          methodName: 'aria2.remove',
          params: [gid],
        })),
      )
      .catch((err) => {
        log().error({ gids, err });
      });
    set({
      downloadTasks: R.filter((v: DownloadTask) => !gids.includes(v.gid))(
        get().downloadTasks,
      ),
    });
  },
  redownloadTask: async (gid) => {
    const store = get();
    const oldTask = store.downloadTasks.find((t) => t.gid === gid);
    if (!oldTask) {
      throw new Error('找不到旧的下载任务');
    }
    await store.removeDownloadTask(oldTask.gid);
    await store.createDownloadTask(
      {
        post: oldTask.post,
        media: oldTask.media,
      },
      { force: true },
    );
  },
  batchRedownloadTask: async (gids) => {
    const store = get();
    const oldTasks = store.downloadTasks.filter((t) => gids.includes(t.gid));
    if (oldTasks.length === 0) {
      throw new Error('找不到旧的下载任务');
    }

    await store.batchRemoveDownloadTasks(gids);
    await store.batchCreateDownloadTask(
      oldTasks.map((task) => ({
        media: task.media,
        post: task.post,
      })),
      { force: true },
    );
  },
  syncDownloadTaskStatus: async (gid) => {
    const { downloadTasks, updateDownloadTask } = get();
    const index = downloadTasks.findIndex((v) => v.gid === gid);
    if (index === -1) {
      return;
    }
    const task = downloadTasks[index];
    const now = Date.now();
    let status: AriaTask;
    try {
      status = await aria2.tellStatus(gid);
    } catch (err) {
      log().info('Tell status failed, skip sync', { gid, err });
      return;
    }

    if (status.status === 'error') {
      if (retryingGids.has(task.gid)) {
        return;
      }
      retryingGids.add(task.gid);
      try {
        await removeAriaTaskAndWaitRemoved(task.gid);
        await removeFailedDownloadFile(status, task);

        const afterCleanupTask = get().downloadTasks.find(
          (t) => t.gid === task.gid,
        );
        if (!afterCleanupTask) {
          log().info('Task removed during failure cleanup, skip retry', {
            gid: task.gid,
          });
          return;
        }

        const retryAttempt =
          MAX_DOWNLOAD_RETRIES - afterCleanupTask.ariaRetryCountRemains + 1;
        if (afterCleanupTask.ariaRetryCountRemains > 0) {
          const delayMs =
            DOWNLOAD_RETRY_DELAYS_MS[retryAttempt - 1] ??
            DOWNLOAD_RETRY_DELAYS_MS[DOWNLOAD_RETRY_DELAYS_MS.length - 1];
          const reason = status.errorMessage || task.error || '未知原因';
          log().warn('Task download failed, schedule retry', {
            gid: afterCleanupTask.gid,
            attempt: retryAttempt,
            maxAttempts: MAX_DOWNLOAD_RETRIES,
            delayMs,
            reason,
            errorCode: status.errorCode,
          });

          const proceed = await waitForRetryDelay(afterCleanupTask.gid, delayMs);
          if (!proceed) {
            log().info('Retry cancelled while waiting', {
              gid: afterCleanupTask.gid,
              attempt: retryAttempt,
              reason,
            });
            return;
          }

          const currentTask = get().downloadTasks.find(
            (t) => t.gid === afterCleanupTask.gid,
          );
          if (!currentTask) {
            log().info('Retry cancelled, task removed', {
              gid: afterCleanupTask.gid,
              attempt: retryAttempt,
            });
            return;
          }

          const newTask = await prepareDownloadTask({
            post: currentTask.post,
            media: currentTask.media,
          });
          newTask.ariaRetryCountRemains = currentTask.ariaRetryCountRemains - 1;

          const gid = await aria2.invoke('aria2.addUri', [
            newTask.downloadUrl,
          ], {
            dir: newTask.dir,
            out: newTask.fileName,
            'allow-overwrite': 'true',
            'auto-file-renaming': 'false',
          });
          newTask.gid = gid;

          const newStatus = await aria2.tellStatus(newTask.gid);
          newTask.status = newStatus.status;

          const tasks = get().downloadTasks;
          const idx = tasks.findIndex((t) => t.gid === currentTask.gid);
          if (idx === -1) {
            aria2.invoke('aria2.remove', newTask.gid).catch((err) => {
              log().warn('Remove retry task failed', {
                gid: newTask.gid,
                err,
              });
            });
            return;
          }
          set({
            downloadTasks: R.adjust(idx, R.always(newTask))(tasks),
          });
        } else {
          const newTask = await mergeAriaStatusToDownloadTask(status, task);
          updateDownloadTask(newTask, Date.now());
          const msg = '任务下载失败';
          const desc = `${newTask.fileName}\n${newTask.error || '未知原因'}`;
          log().error('Task download failed', newTask);
          antNotification.error({
            message: msg,
            description: desc,
          });
        }
      } finally {
        retryingGids.delete(task.gid);
      }
    } else {
      const newTask = await mergeAriaStatusToDownloadTask(status, task);
      updateDownloadTask(newTask, now);

      if (newTask.status === AriaStatus.Complete) {
        await saveDownloadRecord(newTask);
      }
    }
  },

  creationTasks: [],
  createCreationTask: (user, filter) => {
    const id = nanoid();
    const abortController = new AbortController();
    creationTaskAbortControllerMap.set(id, abortController);
    set({
      creationTasks: [
        ...get().creationTasks,
        {
          id,
          user,
          filter,
          status: 'waiting',
          completeCount: 0,
          skipCount: 0,
        },
      ],
    });
  },
  removeCreationTask: (id) => {
    const abortController = creationTaskAbortControllerMap.get(id);
    if (!abortController) {
      return;
    }
    abortController.abort();
    creationTaskAbortControllerMap.delete(id);
    set({
      creationTasks: get().creationTasks.filter((v) => v.id !== id),
    });
  },
  updateCreationTask: (task) => {
    set({
      creationTasks: get().creationTasks.map((oldTask) => {
        if (oldTask.id === task.id) return task;
        return oldTask;
      }),
    });
  },
}));

async function runCreationTask(task: CreationTask, abortSignal: AbortSignal) {
  log().info('Run creation task', task);
  const { filter, user } = task;

  const { batchCreateDownloadTask, updateCreationTask } =
    useDownloadStore.getState();

  let completeCount = 0;
  let skipCount = 0;

  let now = dayjs();
  const since = filter.dateRange?.[0] || dayjs.unix(0);
  const until = filter.dateRange?.[1] || now.clone();
  let nextCursor: string | undefined | null = undefined;

  const getListFn = filter.source === 'medias' ? getUserMedias : getUserTweets;

  const getMediaCounts = R.reduce((acc: number, elem: TwitterPost) => {
    return acc + (elem.medias?.length || 0);
  }, 0);

  while (nextCursor !== null && now.isAfter(since)) {
    if (abortSignal.aborted) {
      return;
    }

    log().info('CreationTask fetching', nextCursor);
    const { twitterPosts, cursor } = await getListFn(user.id, nextCursor);
    if (abortSignal.aborted) break;
    nextCursor = cursor;
    now = R.last(twitterPosts)?.createdAt || now;
    log().info('Now', now.format('YYYY-MM-DD'), 'next cursor', nextCursor);
    const filteredPosts = twitterPosts.filter(
      R.allPass([
        (post) => (post.medias ? post.medias.length >= 0 : false),
        (post) => {
          if (!post.createdAt) return true;
          return until ? post.createdAt.isBefore(until) : true;
        },
        (post) => {
          if (!post.createdAt) return true;
          return since ? post.createdAt.isAfter(since) : true;
        },
      ]),
    );

    const filteredCount =
      getMediaCounts(twitterPosts) - getMediaCounts(filteredPosts);
    skipCount += filteredCount;
    log().info('FilteredPosts', filteredPosts);

    if (filteredPosts.length === 0) {
      updateCreationTask({
        ...task,
        completeCount,
        skipCount,
      });
      continue;
    }

    const paramsList: CreateDownloadTaskParams[] = [];

    for (const post of filteredPosts) {
      const filteredMedias = post.medias!.filter(
        R.allPass([
          (media) => {
            if (!filter.mediaTypes) return false;
            return filter.mediaTypes.includes(media.type);
          },
        ]),
      );

      log().info('FilteredMedias', filteredMedias);
      for (const media of filteredMedias) {
        const task = await prepareDownloadTask({ post, media });
        log().info('Prepared download task', task);
        if (
          await shouldSkipDownloadTask({ post, media }, task.dir, task.fileName)
        ) {
          skipCount++;
          continue;
        }
        paramsList.push({
          media,
          post,
        });
      }
    }

    log().info('Params', paramsList);

    if (paramsList.length === 0) {
      updateCreationTask({
        ...task,
        completeCount,
        skipCount,
      });
      continue;
    }

    await batchCreateDownloadTask(paramsList, { skipDedupe: true });
    completeCount += paramsList.length;
    updateCreationTask({
      ...task,
      completeCount,
      skipCount,
    });

    if (abortSignal.aborted) break;
  }
}

// Schedules creation tasks
async function scheduleCreationTasks() {
  const { creationTasks, removeCreationTask, updateCreationTask } =
    useDownloadStore.getState();

  if (R.isEmpty(creationTasks)) {
    setTimeout(scheduleCreationTasks, 50);
    return;
  }

  // Check if there was a creation task running
  if (creationTasks.find((task) => task.status === 'active')) {
    setTimeout(scheduleCreationTasks, 50);
    return;
  }

  // Pick one waiting task from head
  const task = R.head(creationTasks) as CreationTask;
  const abortController = creationTaskAbortControllerMap.get(
    task.id,
  ) as AbortController;

  if (abortController.signal.aborted) {
    log().info('Aborted creation task, remove it', task);
    removeCreationTask(task.id);
    setTimeout(scheduleCreationTasks, 50);
    return;
  }

  task.status = 'active';
  updateCreationTask(task);

  try {
    await runCreationTask(task, abortController.signal);
    log().info('Completed creation task, remove it', task);
    removeCreationTask(task.id);
  } catch (err: any) {
    log().error('runCreationTaskError', err);
    removeCreationTask(task.id);
    const reason = typeof err === 'string' ? err : err?.message || '未知原因';
    antNotification.error({
      message: `爬虫任务运行失败：${reason}`,
    });
  }

  setTimeout(scheduleCreationTasks, 50);
}

scheduleCreationTasks();

const INTERVAL = 500;
// Auto sync tasks
async function scheduleAutoSyncTasks() {
  const ids = useDownloadStore.getState().autoSyncTaskIds;
  if (ids.length === 0) {
    setTimeout(scheduleAutoSyncTasks, INTERVAL);
    return;
  }

  const now = Date.now();
  const resultMap = await aria2.tellStatus(ids);
  const { downloadTasks, batchUpdateDownloadTasks } =
    useDownloadStore.getState();
  const newTasks = await Promise.all(
    downloadTasks.map<Promise<DownloadTask>>(async (oldTask) => {
      // Do not update status after someone updated it during query
      if (oldTask.updatedAt > now) return oldTask;
      if (!resultMap[oldTask.gid]) return oldTask;
      return mergeAriaStatusToDownloadTask(
        resultMap[oldTask.gid],
        oldTask,
        now,
      );
    }),
  );

  batchUpdateDownloadTasks(newTasks);

  await Promise.all(
    newTasks
      .filter((task) => task.status === AriaStatus.Complete)
      .map((task) => saveDownloadRecord(task)),
  );

  setTimeout(scheduleAutoSyncTasks, INTERVAL);
}

scheduleAutoSyncTasks();
