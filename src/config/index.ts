import { z } from 'zod'
import dotenv from 'dotenv'
import path from 'path'
import fs from 'fs'
import { fileURLToPath } from 'url'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)

// 加载环境变量
dotenv.config({ path: path.join(__dirname, '../../.env') })

// 尝试加载 config.json
let configJson: any = {}
const configJsonPath = path.join(__dirname, '../../config.json')
if (fs.existsSync(configJsonPath)) {
  try {
    configJson = JSON.parse(fs.readFileSync(configJsonPath, 'utf-8'))
  } catch (e) {
    console.warn('Failed to load config.json:', e)
  }
}

const configSchema = z.object({
  // 服务配置
  PORT: z.coerce.number().default(3000),
  HOST: z.string().default('0.0.0.0'),

  // 模型配置 - 统一优先级: 环境变量 > config.json > 默认值
  OPENAI_API_KEY: z.string().optional(),
  OPENAI_BASE_URL: z.string().default('https://api.openai.com/v1'),
  MODEL_NAME: z.string().default('MiniMax-M2.5'),
  EMBEDDING_MODEL_NAME: z.string().default('bge-small-zh-v1.5'),

  // 嵌入配置 - 默认使用本地模式，100%对齐「本地优先」设计理念
  EMBEDDING_MODE: z.enum(['local', 'remote']).default('local'),
  EMBEDDING_LOCAL_MODEL: z.string().default('Xenova/bge-small-zh-v1.5'),
  EMBEDDING_LOCAL_QUANTIZED: z.boolean().default(true),
  EMBEDDING_CACHE_DIR: z.string().default('./data/models'),

  // 向量存储配置
  VECTOR_STORE: z.enum(['sqlite', 'memory']).default('sqlite'),

  // 路径配置
  KNOWLEDGE_BASE_PATH: z.string().default('./data/knowledge'),
  UPLOAD_PATH: z.string().default('./data/uploads'),
  EXPORT_PATH: z.string().default('./data/exports'),
  DB_PATH: z.string().default('./data/biaoshu.db'),
  VECTOR_INDEX_PATH: z.string().default('./data/vector'),

  // 日志配置
  LOG_LEVEL: z.enum(['error', 'warn', 'info', 'debug']).default('info'),

  // 向量检索配置
  VECTOR_DIMENSION: z.coerce.number().default(384),
  TOP_K: z.coerce.number().default(5),

  // 索引队列配置
  INDEX_QUEUE_CONCURRENCY: z.coerce.number().default(1),
})

export type Config = z.infer<typeof configSchema>

// 统一配置优先级: 环境变量 > config.json > 默认值
function getConfigValue(key: string, defaultValue: any): any {
  // 1. 优先检查环境变量
  if (process.env[key] !== undefined) {
    return process.env[key]
  }

  // 2. 检查 config.json (支持嵌套结构)
  const keys = key.split('_')
  let value: any = configJson

  for (const k of keys) {
    if (value && typeof value === 'object' && k in value) {
      value = value[k]
    } else {
      value = undefined
      break
    }
  }

  if (value !== undefined && value !== null) {
    return value
  }

  // 3. 返回默认值
  return defaultValue
}

// 构建配置对象
const envConfig: any = {}

// 服务配置
envConfig.PORT = getConfigValue('PORT', 3000)
envConfig.HOST = getConfigValue('HOST', '0.0.0.0')

// 模型配置
envConfig.OPENAI_API_KEY = getConfigValue('OPENAI_API_KEY', undefined)
envConfig.OPENAI_BASE_URL = getConfigValue('OPENAI_BASE_URL', 'https://api.openai.com/v1')
envConfig.MODEL_NAME = getConfigValue('MODEL_NAME', 'gpt-3.5-turbo')
envConfig.EMBEDDING_MODEL_NAME = getConfigValue('EMBEDDING_MODEL_NAME', 'bge-small-zh-v1.5')

// 嵌入配置
envConfig.EMBEDDING_MODE = getConfigValue('EMBEDDING_MODE', 'remote')
envConfig.EMBEDDING_LOCAL_MODEL = getConfigValue('EMBEDDING_LOCAL_MODEL', 'Xenova/bge-small-zh-v1.5')
envConfig.EMBEDDING_LOCAL_QUANTIZED = getConfigValue('EMBEDDING_LOCAL_QUANTIZED', 'true') === 'true'

// 向量存储配置
envConfig.VECTOR_STORE = getConfigValue('VECTOR_STORE', 'sqlite')

// 路径配置
envConfig.KNOWLEDGE_BASE_PATH = getConfigValue('KNOWLEDGE_BASE_PATH', './data/knowledge')
envConfig.UPLOAD_PATH = getConfigValue('UPLOAD_PATH', './data/uploads')
envConfig.EXPORT_PATH = getConfigValue('EXPORT_PATH', './data/exports')
envConfig.DB_PATH = getConfigValue('DB_PATH', './data/biaoshu.db')
envConfig.VECTOR_INDEX_PATH = getConfigValue('VECTOR_INDEX_PATH', './data/vector')

// 日志配置
envConfig.LOG_LEVEL = getConfigValue('LOG_LEVEL', 'info')

// 向量检索配置
envConfig.VECTOR_DIMENSION = getConfigValue('VECTOR_DIMENSION', 384)
envConfig.TOP_K = getConfigValue('TOP_K', 5)
envConfig.INDEX_QUEUE_CONCURRENCY = getConfigValue('INDEX_QUEUE_CONCURRENCY', 1)

// 校验并导出配置
export const config = configSchema.parse(envConfig)

// 确保目录存在
const dirs = [
  config.KNOWLEDGE_BASE_PATH,
  config.UPLOAD_PATH,
  config.EXPORT_PATH,
  config.VECTOR_INDEX_PATH,
  path.dirname(config.DB_PATH),
]

dirs.forEach((dir) => {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true })
  }
})

// 配置校验函数 (doctor 命令用)
export function validateConfig(): { valid: boolean; errors: string[]; warnings: string[] } {
  const errors: string[] = []
  const warnings: string[] = []

  // 检查必需的 API Key
  if (!config.OPENAI_API_KEY && config.EMBEDDING_MODE === 'remote') {
    warnings.push('未配置 OPENAI_API_KEY，远程嵌入功能不可用')
  }

  // 检查本地模式配置
  if (config.EMBEDDING_MODE === 'local') {
    warnings.push('当前使用本地嵌入模式，数据不会外发，符合本地优先设计理念')
  }

  // 检查端口
  if (config.PORT < 1 || config.PORT > 65535) {
    errors.push('PORT 必须在 1-65535 之间')
  }

  // 检查向量维度
  if (config.VECTOR_DIMENSION < 1 || config.VECTOR_DIMENSION > 4096) {
    errors.push('VECTOR_DIMENSION 必须在 1-4096 之间')
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
  }
}

// 网络状态检测函数
export async function checkNetworkStatus(): Promise<{ online: boolean; latency?: number }> {
  const testUrls = [
    'https://api.openai.com',
    'https://huggingface.co',
  ]

  for (const url of testUrls) {
    try {
      const start = Date.now()
      const controller = new AbortController()
      const timeoutId = setTimeout(() => controller.abort(), 5000)

      const response = await fetch(url, {
        method: 'HEAD',
        signal: controller.signal,
      })

      clearTimeout(timeoutId)

      if (response.ok) {
        return { online: true, latency: Date.now() - start }
      }
    } catch {
      // 继续尝试下一个
    }
  }

  return { online: false }
}