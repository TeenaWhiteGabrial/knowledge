/**
 * 文档管理系统 - API 服务
 */

import Fastify, { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import fastifyStatic from '@fastify/static';
import fastifyMultipart from '@fastify/multipart';
import { logger } from '../utils/logger';
import { KnowledgeBaseManager, KnowledgeBaseConfig } from '../kb/kb-manager';
import { config } from '../config/index.js';
import path from 'path';
import fs from 'fs/promises';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/**
 * API配置
 */
export interface APIConfig {
  port: number;
  host: string;
  cors: boolean;
  apiKey?: string;
  webRoot?: string;
}

/**
 * 默认配置
 */
const DEFAULT_CONFIG: APIConfig = {
  port: 3000,
  host: '0.0.0.0',
  cors: true,
  webRoot: path.join(process.cwd(), 'src', 'web'),
};

/**
 * 文档管理 API 服务器
 */
export class DocumentManagementServer {
  private app: FastifyInstance;
  private config: APIConfig;
  private kbManager?: KnowledgeBaseManager;

  constructor(config?: Partial<APIConfig>) {
    this.config = { ...DEFAULT_CONFIG, ...config };
    this.app = Fastify({
      logger: false,
    });
  }

  /**
   * 初始化
   */
  async initialize(): Promise<void> {
    // 配置 CORS
    if (this.config.cors) {
      await this.app.register(import('@fastify/cors'), {
        origin: true,
      });
    }

    // 配置 multipart 支持文件上传
    await this.app.register(fastifyMultipart, {
      limits: {
        fileSize: 50 * 1024 * 1024, // 50MB max
      },
    });

    // 配置静态文件服务（Web 管理界面）
    try {
      await this.app.register(fastifyStatic, {
        root: this.config.webRoot,
        prefix: '/web/',
        index: 'index.html',
      });
      logger.info(`Serving web files from: ${this.config.webRoot}`);
    } catch (e) {
      logger.warn('Web root not found, web interface will not be available');
    }

    // 注册路由
    this.registerRoutes();

    // 全局错误处理
    this.app.setErrorHandler((error, request, reply) => {
      logger.error('API Error:', error);
      reply.status(500).send({
        success: false,
        error: (error as Error).message || String(error),
      });
    });
  }

  /**
   * 设置知识库管理器
   */
  setKnowledgeBase(kbManager: KnowledgeBaseManager): void {
    this.kbManager = kbManager;
  }

  /**
   * 注册路由
   */
  private registerRoutes(): void {
    // 健康检查
    this.app.get('/health', async () => {
      return {
        status: 'ok',
        timestamp: new Date().toISOString(),
        uptime: process.uptime(),
      };
    });

    // 根路径 - 返回前端入口
    this.app.get('/', async (request: FastifyRequest, reply: FastifyReply) => {
      return reply.redirect('/web/');
    });

    // ========== 知识库 API ==========

    // 语义搜索
    this.app.post('/api/kb/search', async (request: FastifyRequest, reply: FastifyReply) => {
      const { query, topK = 10, filters } = request.body as any;

      if (!this.kbManager) {
        return reply.status(500).send({ success: false, error: 'Knowledge base not initialized' });
      }

      if (!query) {
        return reply.status(400).send({ success: false, error: 'Query is required' });
      }

      const results = await this.kbManager.search(query, topK || 10, filters);
      return { success: true, data: results };
    });

    // 获取统计信息
    this.app.get('/api/kb/stats', async (request: FastifyRequest, reply: FastifyReply) => {
      if (!this.kbManager) {
        return reply.status(500).send({ success: false, error: 'Knowledge base not initialized' });
      }

      const stats = await this.kbManager.getStats();

      // 获取队列状态
      const indexQueue = await import('../kb/index-queue.js');
      const queueStatus = indexQueue.default.getQueueStatus();

      return {
        success: true,
        data: {
          ...stats,
          queueStatus
        }
      };
    });

    // 文件上传
    this.app.post('/api/kb/upload', async (request: FastifyRequest, reply: FastifyReply) => {
      if (!this.kbManager) {
        return reply.status(500).send({ success: false, error: 'Knowledge base not initialized' });
      }

      const data = await request.file();
      if (!data) {
        return reply.status(400).send({ success: false, error: 'No file uploaded' });
      }

      const watchDir = path.join(process.cwd(), 'data', 'kb-input');
      await fs.mkdir(watchDir, { recursive: true });

      const filename = data.filename;
      const filePath = path.join(watchDir, filename);
      const timestamp = Date.now();
      const fileId = `file-${timestamp}`;

      // 保存文件
      const buffer = await data.toBuffer();
      await fs.writeFile(filePath, buffer);

      // 创建记录，状态为 pending
      const kbFileRepo = (this.kbManager as any).kbFileRepository;
      const fileExt = filename.split('.').pop() || '';
      await (kbFileRepo as any).upsert({
        id: fileId,
        file_path: filePath,
        file_name: filename,
        file_type: fileExt,
        file_size: buffer.length,
        file_hash: '',
        status: 'pending',
        chunk_count: 0,
      });

      // 触发异步索引（不等待）
      const indexQueue = (await import('../kb/index-queue.js')).default;
      indexQueue.enqueue({
        fileId,
        filePath,
        fileName: filename,
      }, async (fp: string, fid: string) => {
        await this.kbManager!.indexFile(fp, fid);
      });

      // 注册状态回调，更新数据库
      indexQueue.setStatusCallback(async (fid: string, status: string, error?: string) => {
        try {
          await (kbFileRepo as any).updateStatus(fid, status, error);
        } catch (e) {
          logger.error('Failed to update status', e);
        }
      });

      return {
        success: true,
        data: {
          id: fileId,
          filename,
          path: filePath,
          size: buffer.length,
          status: 'pending',
        },
      };
    });

    // 获取文档列表
    this.app.get('/api/kb/documents', async (request: FastifyRequest, reply: FastifyReply) => {
      if (!this.kbManager) {
        return reply.status(500).send({ success: false, error: 'Knowledge base not initialized' });
      }

      const kbFileRepo = (this.kbManager as any).kbFileRepository;
      if (!kbFileRepo) {
        return reply.status(500).send({ success: false, error: 'File repository not initialized' });
      }

      const files = kbFileRepo.findAll?.() || [];
      const fileList = [];

      for (const file of files) {
        const vectorCount = (this.kbManager as any).vectorStore?.getCountByDocumentId
          ? (this.kbManager as any).vectorStore.getCountByDocumentId(file.file_path)
          : file.chunk_count || 0;

        fileList.push({
          id: file.id,
          fileName: file.file_name,
          filePath: file.file_path,
          fileType: file.file_type,
          fileSize: file.file_size,
          status: file.status,
          chunkCount: file.chunk_count || vectorCount,
          indexedAt: file.indexed_at,
          errorMessage: file.error_message,
        });
      }

      return { success: true, data: fileList };
    });

    // 获取单个文档 - 通配符路由放在最后
    this.app.get('/api/kb/documents/*', async (request: FastifyRequest, reply: FastifyReply) => {
      const id = decodeURIComponent(request.url.split('/api/kb/documents/')[1] || '');

      if (!this.kbManager) {
        return reply.status(500).send({ success: false, error: 'Knowledge base not initialized' });
      }

      const kbFileRepo = (this.kbManager as any).kbFileRepository;
      if (!kbFileRepo) {
        return reply.status(500).send({ success: false, error: 'File repository not initialized' });
      }

      const file = kbFileRepo.findById?.(id);
      if (!file) {
        return reply.status(404).send({ success: false, error: 'Document not found' });
      }

      return {
        success: true,
        data: {
          id: file.id,
          fileName: file.file_name,
          filePath: file.file_path,
          fileType: file.file_type,
          fileSize: file.file_size,
          status: file.status,
          chunkCount: file.chunk_count,
          indexedAt: file.indexed_at,
          errorMessage: file.error_message,
        }
      };
    });

    // 删除文档
    this.app.delete('/api/kb/documents/*', async (request: FastifyRequest, reply: FastifyReply) => {
      const id = decodeURIComponent(request.url.split('/api/kb/documents/')[1]?.replace('/delete', '') || '');

      if (!this.kbManager) {
        return reply.status(500).send({ success: false, error: 'Knowledge base not initialized' });
      }

      try {
        await this.kbManager.removeFileIndex(id);
        return { success: true, message: 'Document deleted' };
      } catch (error) {
        return reply.status(500).send({
          success: false,
          error: `Delete failed: ${(error as Error).message}`,
        });
      }
    });

    // 重新索引文档 - 放在通配符路由之前
    this.app.post('/api/kb/documents/:id/reindex', async (request: FastifyRequest, reply: FastifyReply) => {
      const id = (request.params as any).id;

      if (!this.kbManager) {
        return reply.status(500).send({ success: false, error: 'Knowledge base not initialized' });
      }

      const kbFileRepo = (this.kbManager as any).kbFileRepository;
      const file = kbFileRepo?.findById?.(id);

      if (!file) {
        return reply.status(404).send({ success: false, error: 'Document not found' });
      }

      try {
        // 先删除旧索引
        await this.kbManager.removeFileIndex(id);

        // 更新状态为 pending
        kbFileRepo?.updateStatus?.(id, 'pending');

        // 异步重新索引
        const indexQueue = (await import('../kb/index-queue.js')).default;
        indexQueue.enqueue({
          fileId: id,
          filePath: file.file_path,
          fileName: file.file_name,
        }, async (fp: string, fid: string) => {
          await this.kbManager!.indexFile(fp, fid);
        });

        // 注册状态回调
        indexQueue.setStatusCallback(async (fid: string, status: string, error?: string) => {
          try {
            await kbFileRepo?.updateStatus?.(fid, status, error);
          } catch (e) {
            logger.error('Failed to update status during reindex', e);
          }
        });

        return { success: true, message: 'Document reindexing...' };
      } catch (error) {
        return reply.status(500).send({
          success: false,
          error: `Reindex failed: ${(error as Error).message}`,
        });
      }
    });

    // 获取配置
    this.app.get('/api/config', async () => {
      return {
        success: true,
        data: {
          port: this.config.port,
          host: this.config.host,
          watchPaths: process.env.WATCH_PATHS?.split(',') || ['./data/kb-input'],
          vectorStorePath: process.env.VECTOR_STORE_PATH || './data/vectors',
          embeddingModel: process.env.EMBEDDING_MODEL || 'text-embedding-3-small',
        },
      };
    });
  }

  /**
   * 启动服务器
   */
  async start(): Promise<any> {
    const address = await this.app.listen({
      port: this.config.port,
      host: this.config.host,
    });
    logger.info(`Document management server started on http://${this.config.host}:${this.config.port}`);
    return this.app.server;
  }

  /**
   * 停止服务器
   */
  async stop(): Promise<void> {
    if (this.kbManager) {
      await this.kbManager.dispose();
    }
    await this.app.close();
    logger.info('Document management server stopped');
  }
}

export default DocumentManagementServer;