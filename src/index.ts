/**
 * 文档管理系统 - 入口文件
 */

import 'dotenv/config';
import path from 'path';
import { fileURLToPath } from 'url';
import { logger } from './utils/logger.js';
import { config } from './config/index.js';
import { initDatabase } from './db/index.js';
import { DocumentManagementServer } from './api/server.js';
import { KnowledgeBaseManager } from './kb/kb-manager.js';

// 从配置文件读取 Tesseract 路径并转换为绝对路径
if (process.env.TESSDATA_PREFIX) {
  process.env.TESSDATA_PREFIX = path.resolve(process.env.TESSDATA_PREFIX);
  logger.info(`TESSDATA_PREFIX set to: ${process.env.TESSDATA_PREFIX}`);
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

async function main() {
  logger.info('Starting Document Management System...');

  // 初始化数据库
  await initDatabase();

  // 解析配置
  const port = parseInt(process.env.PORT || '3000');
  const host = process.env.HOST || '0.0.0.0';
  const vectorStorePath = process.env.VECTOR_STORE_PATH || './data/vectors';

  // 创建知识库配置
  const kbConfig = {
    kbId: 'default-kb',
    kbName: 'Document Knowledge Base',
    vectorStorePath: path.resolve(vectorStorePath),
    embeddingConfig: {
      modelName: process.env.EMBEDDING_MODEL || 'Xenova/bge-small-zh-v1.5',
      dimensions: parseInt(process.env.EMBEDDING_DIMENSION || '384'),
    },
  };

  // 创建知识库管理器
  const kbManager = new KnowledgeBaseManager(kbConfig);

  // 初始化知识库
  try {
    await kbManager.initialize();
    logger.info('Knowledge base initialized successfully');
  } catch (error) {
    logger.error('Failed to initialize knowledge base:', error);
    process.exit(1);
  }

  // 创建 API 服务器
  const server = new DocumentManagementServer({
    port,
    host,
    cors: true,
    webRoot: path.join(__dirname, 'web'),
  });

  // 设置知识库
  server.setKnowledgeBase(kbManager);

  // 初始化并启动服务器
  try {
    await server.initialize();
    await server.start();
    logger.info(`Server is running at http://${host}:${port}`);

    // 任务恢复：检查并重新执行未完成的任务
    const indexQueue = (await import('./kb/index-queue.js')).default;
    const pendingFiles = (kbManager as any).kbFileRepository?.findPendingOrProcessing?.() || [];

    if (pendingFiles.length > 0) {
      logger.info(`Found ${pendingFiles.length} pending tasks to recover`);

      for (const file of pendingFiles) {
        // 将状态重置为 pending
        (kbManager as any).kbFileRepository?.updateStatus?.(file.id, 'pending');

        // 重新加入队列
        indexQueue.enqueue({
          fileId: file.id,
          filePath: file.file_path,
          fileName: file.file_name,
        }, async (fp: string, fid: string) => {
          await kbManager.indexFile(fp, fid);
        });

        // 注册状态回调
        indexQueue.setStatusCallback(async (fid: string, status: string, error?: string) => {
          try {
            await (kbManager as any).kbFileRepository?.updateStatus?.(fid, status, error);
          } catch (e) {
            logger.error('Failed to update status during recovery', e);
          }
        });

        logger.info(`Recovered task: ${file.file_name} (${file.id})`);
      }
    }
  } catch (error) {
    logger.error('Failed to start server:', error);
    process.exit(1);
  }

  // 优雅退出
  const shutdown = async () => {
    logger.info('Shutting down...');
    await server.stop();
    process.exit(0);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((error) => {
  logger.error('Fatal error:', error);
  process.exit(1);
});