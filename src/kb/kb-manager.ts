import { logger } from '../utils/logger';
import DocumentParserFactory, { DocumentParseResult } from './document-parser';
import DocumentProcessor, { DocumentChunk } from './document-processor';
import EmbeddingModelFactory, { IEmbeddingModel } from './embedding';
import { VectorStore, SQLiteVectorStore } from '../vector/index.js';
import { KbFileRepository } from '../db/repositories/kb-file.repository.js';
import path from 'path';
import fs from 'fs/promises';

/**
 * 知识库配置
 */
export interface KnowledgeBaseConfig {
  /** 知识库ID */
  kbId: string;
  /** 知识库名称 */
  kbName: string;
  /** 向量存储路径 */
  vectorStorePath: string;
  /** 嵌入模型配置 */
  embeddingConfig: any;
  /** 文档处理配置 */
  processingConfig?: any;
  /** 嵌入模型加载进度回调 */
  embeddingProgressCallback?: (progress: number, message: string) => void;
}

/**
 * 知识库状态
 */
export enum KnowledgeBaseStatus {
  INITIALIZING = 'initializing',
  READY = 'ready',
  INDEXING = 'indexing',
  ERROR = 'error',
}

/**
 * 知识库管理器 - 纯向量检索
 */
export class KnowledgeBaseManager {
  private config: KnowledgeBaseConfig;
  private status: KnowledgeBaseStatus = KnowledgeBaseStatus.INITIALIZING;
  private documentProcessor: DocumentProcessor;
  private embeddingModel?: IEmbeddingModel;
  private vectorStore: VectorStore;
  private kbFileRepository?: KbFileRepository;

  constructor(config: KnowledgeBaseConfig) {
    this.config = config;

    // 初始化文档处理器
    this.documentProcessor = new DocumentProcessor(config.processingConfig);

    // 初始化向量存储 - 默认使用 SQLite 存储
    const dimension = config.embeddingConfig?.dimensions || 512;
    const useSQLite = process.env.VECTOR_STORE !== 'memory';
    if (useSQLite) {
      this.vectorStore = new SQLiteVectorStore(dimension) as unknown as VectorStore;
    } else {
      this.vectorStore = new VectorStore();
    }
  }

  /**
   * 初始化知识库
   */
  async initialize(): Promise<void> {
    try {
      logger.info(`Initializing knowledge base: ${this.config.kbName} (${this.config.kbId})`);

      // 初始化数据库仓库
      this.kbFileRepository = new KbFileRepository();
      (this.kbFileRepository as any).ensureTable();

      // 加载向量存储
      await this.vectorStore.load(this.config.vectorStorePath || 'data/vectors');

      // 初始化嵌入模型
      this.embeddingModel = await EmbeddingModelFactory.create(
        this.config.embeddingConfig,
        this.config.embeddingProgressCallback
      );

      this.status = KnowledgeBaseStatus.READY;
      logger.info(`Knowledge base ${this.config.kbName} initialized successfully`);
    } catch (error) {
      this.status = KnowledgeBaseStatus.ERROR;
      logger.error(`Failed to initialize knowledge base:`, error);
      throw error;
    }
  }

  /**
   * 索引单个文件
   */
  async indexFile(filePath: string, externalFileId?: string): Promise<void> {
    logger.info(`Indexing file: ${filePath}`);
    const startTime = Date.now();

    const normalizedPath = filePath;

    // 计算文件 MD5 哈希（先于解析，避免重复工作）
    const fileHash = await this.calculateFileHash(normalizedPath);

    // 检查文件是否已存在（通过 hash 查重）
    if (!externalFileId) {
      const existingFile = (this.kbFileRepository as any).findByHash?.(fileHash);
      if (existingFile) {
        logger.info(`[${normalizedPath}] File already exists with id: ${existingFile.id}, skipping...`);
        return existingFile.id;
      }
    }

    let parseResult: DocumentParseResult | undefined;

    try {
      // 1. 解析文档
      logger.info(`[${normalizedPath}] Step 1/4: Parsing document...`);
      parseResult = await DocumentParserFactory.parse(normalizedPath);

      if (!parseResult) {
        throw new Error('Document parser returned empty result');
      }

      const textPreview = parseResult.text?.substring(0, 100) || '(empty)';
      logger.info(`[${normalizedPath}] Parsed, ${parseResult.pages?.length || 0} pages, ${textPreview}...`);

      // 2. 处理文档，生成分片
      let fileId = externalFileId;
      if (!fileId) {
        const fileRecord = (this.kbFileRepository as any).findByPath?.(normalizedPath);
        fileId = fileRecord?.id || `file-${Date.now()}-${Math.random().toString(36).substring(2, 8)}`;
      }
      logger.info(`[${normalizedPath}] Step 2/4: Chunking document...`);

      const chunks = await this.documentProcessor.processDocument(fileId, parseResult);
      logger.info(`[${normalizedPath}] Chunked into ${chunks.length} chunks`);

      // 3. 为所有分片生成嵌入向量
      logger.info(`[${normalizedPath}] Step 3/4: Generating embeddings for ${chunks.length} chunks...`);
      const chunkContents = chunks.map(chunk => chunk.content);
      const embeddings = await this.embeddingModel!.embedBatch(chunkContents);
      logger.info(`[${normalizedPath}] Generated ${embeddings.length} embeddings, dim=${embeddings[0]?.length || 0}`);

      // 4. 存储向量索引
      logger.info(`[${normalizedPath}] Step 4/4: Storing vectors...`);
      const vectorIds: string[] = [];
      for (let i = 0; i < chunks.length; i++) {
        const chunk = chunks[i];
        const embedding = embeddings[i];

        const cleanMetadata: Record<string, any> = {
          documentId: fileId,
          filePath: normalizedPath,
          chunkIndex: chunk.index,
          content: chunk.content,
        };

        if (chunk.metadata) {
          for (const [key, value] of Object.entries(chunk.metadata)) {
            if (value !== undefined) {
              cleanMetadata[key] = value;
            }
          }
        }

        await this.vectorStore.add([embedding], [chunk.id], [cleanMetadata]);
        vectorIds.push(chunk.id);
      }

      // 保存文档记录
      await (this.kbFileRepository as any).upsert({
        id: fileId,
        file_path: normalizedPath,
        file_name: path.basename(normalizedPath),
        file_type: parseResult.metadata.fileType,
        file_size: parseResult.metadata.fileSize,
        file_hash: fileHash,
        status: 'completed',
        chunk_count: chunks.length,
      });

      // 保存向量到磁盘
      await (this.vectorStore as any).save(this.config.vectorStorePath || 'data/vectors');

      logger.info(`Successfully indexed file ${normalizedPath} in ${Date.now() - startTime}ms, ${chunks.length} chunks`);
    } catch (error) {
      const fileSize = parseResult?.metadata?.fileSize || 0;
      // 更新原有文件记录状态为 failed
      await (this.kbFileRepository as any).upsert({
        id: fileId,
        file_path: normalizedPath,
        file_name: path.basename(normalizedPath),
        file_type: path.extname(normalizedPath).slice(1),
        file_size: fileSize,
        file_hash: fileHash || '',
        status: 'failed',
        error_message: (error as Error).message,
      });

      throw error;
    }
  }

  /**
   * 删除文件索引
   */
  async removeFileIndex(fileId: string): Promise<void> {
    logger.info(`Removing index for file id: ${fileId}`);

    try {
      const fileRecord = (this.kbFileRepository as any).findById(fileId);
      if (!fileRecord) {
        logger.warn(`File record not found: ${fileId}`);
        return;
      }

      // 删除向量记录 - chunk id 格式是 fileId-chunk-*
      await this.vectorStore.delete([`${fileId}-chunk-%`]);

      // 删除数据库记录
      (this.kbFileRepository as any).delete?.(fileId);

      logger.info(`Successfully removed index for file id: ${fileId}`);
    } catch (error) {
      logger.error(`Failed to remove file index ${fileId}:`, error);
      throw error;
    }
  }

  /**
   * 语义检索
   */
  async search(query: string, topK: number = 10, filters?: Record<string, any>): Promise<any[]> {
    if (!this.embeddingModel) {
      throw new Error('Embedding model not initialized');
    }

    const queryEmbedding = await this.embeddingModel.embed(query);
    const results = await (this.vectorStore as any).search(queryEmbedding, topK * 2);

    // 过滤低相似度结果（相似度 < 0.4 返回空）
    const filtered = results.filter(r => (r.score || 0) >= 0.4);
    return filtered.slice(0, topK);
  }

  /**
   * 获取知识库统计信息
   */
  async getStats(): Promise<{
    kbId: string;
    kbName: string;
    status: KnowledgeBaseStatus;
    fileCount: number;
    chunkCount: number;
    vectorCount: number;
    vectorDimension: number;
  }> {
    const fileStats = await this.kbFileRepository.getStats();
    const vectorCount = await this.vectorStore.getCount();

    return {
      kbId: this.config.kbId,
      kbName: this.config.kbName,
      status: this.status,
      fileCount: fileStats.total || 0,
      chunkCount: vectorCount,
      vectorCount,
      vectorDimension: (this.vectorStore as any).getDimension?.() || 0,
    };
  }

  /**
   * 生成文件ID
   */
  private generateFileId(filePath: string): string {
    // 使用时间戳+随机数生成简单ID，避免中文路径编码问题
    return `file-${Date.now()}-${Math.random().toString(36).substring(2, 8)}`;
  }

  private async calculateFileHash(filePath: string): Promise<string> {
    const crypto = await import('crypto');
    const fs = await import('fs');
    const hash = crypto.createHash('md5');
    const fileBuffer = fs.readFileSync(filePath);
    hash.update(fileBuffer);
    return hash.digest('hex');
  }

  /**
   * 获取知识库状态
   */
  getStatus(): KnowledgeBaseStatus {
    return this.status;
  }

  /**
   * 释放资源
   */
  async dispose(): Promise<void> {
    logger.info(`Disposing knowledge base ${this.config.kbName}`);

    if (this.embeddingModel) {
      await this.embeddingModel.dispose();
    }

    await (this.vectorStore as any).save(this.config.vectorStorePath || 'data/vectors');

    this.status = KnowledgeBaseStatus.ERROR;
  }
}

export default KnowledgeBaseManager;