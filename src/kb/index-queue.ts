import { logger } from '../utils/logger';
import { config } from '../config/index.js';

interface IndexTask {
  fileId: string;
  filePath: string;
  fileName: string;
}

class IndexQueue {
  private queue: IndexTask[] = [];
  private running = 0;
  private concurrency: number;
  private onStatusChange?: (fileId: string, status: string, error?: string) => void;
  private processing = false;
  private currentIndexFn?: (filePath: string, fileId: string) => Promise<void>;

  constructor() {
    this.concurrency = config.INDEX_QUEUE_CONCURRENCY || 1;
  }

  setStatusCallback(callback: (fileId: string, status: string, error?: string) => void) {
    this.onStatusChange = callback;
  }

  async enqueue(task: IndexTask, indexFn: (filePath: string, fileId: string) => Promise<void>) {
    // 保存第一个 indexFn，后续复用
    if (!this.currentIndexFn) {
      this.currentIndexFn = indexFn;
    }

    this.queue.push(task);
    logger.info(`Index queue: added ${task.fileName}, queue size: ${this.queue.length}, processing=${this.processing}`);

    // 如果没有在处理中，启动处理
    if (!this.processing) {
      logger.info(`Index queue: starting processQueue, queue.length=${this.queue.length}`);
      this.processQueue();
    } else {
      logger.info(`Index queue: already processing, waiting in queue`);
    }
  }

  private async processQueue() {
    logger.info(`[Queue] processQueue called, processing=${this.processing}, queue.length=${this.queue.length}`);
    if (this.processing) {
      logger.info(`[Queue] processQueue returning early, already processing`);
      return;
    }
    this.processing = true;
    logger.info(`[Queue] processQueue starting, running=${this.running}, concurrency=${this.concurrency}`);

    try {
      while (this.queue.length > 0 && this.running < this.concurrency) {
        const task = this.queue.shift();
        if (!task) break;

        this.running++;
        this.onStatusChange?.(task.fileId, 'processing');

        logger.info(`Index queue: starting ${task.fileName}, running: ${this.running}, remaining: ${this.queue.length}`);

        logger.info(`[Queue] Calling indexFn for ${task.fileName}...`);
        try {
          await this.currentIndexFn!(task.filePath, task.fileId);
          this.onStatusChange?.(task.fileId, 'completed');
          logger.info(`Index completed: ${task.fileName}`);
        } catch (error) {
          const errorMsg = (error as Error).message;
          this.onStatusChange?.(task.fileId, 'failed', errorMsg);
          logger.error(`Index failed: ${task.fileName}`, error);
        } finally {
          this.running--;
          logger.info(`[Queue] Task done, running=${this.running}, queue.length=${this.queue.length}`);
        }
      }
      // 如果有更多任务且有空闲槽位，继续处理
      if (this.queue.length > 0 && this.running < this.concurrency) {
        logger.info(`[Queue] More tasks in queue, continuing...`);
      }
    } finally {
      // 只有当队列为空时才重置 processing 标志
      if (this.queue.length === 0) {
        logger.info(`[Queue] Queue empty, marking processing=false`);
        this.processing = false;
      } else {
        logger.info(`[Queue] Queue not empty (${this.queue.length}), keeping processing=true, triggering next task`);
        // 队列还有任务，继续处理
        this.processQueue();
      }
    }
  }

  getQueueStatus() {
    return {
      queueSize: this.queue.length,
      running: this.running,
      concurrency: this.concurrency,
    };
  }
}

export default new IndexQueue();