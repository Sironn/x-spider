import { useUpdateEffect } from 'ahooks';
import { notification as antNotification } from 'antd';
import { useDownloadingItemCounts } from '../useDownloadingItemCounts';

export function useTaskNotifications() {
  const inQueueTasksCount = useDownloadingItemCounts();
  useUpdateEffect(() => {
    if (inQueueTasksCount === 0) {
      antNotification.success({
        message: '任务下载完成',
      });
    }
  }, [inQueueTasksCount]);
}
