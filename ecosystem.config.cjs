module.exports = {
  apps: [
    {
      name: 'kb-service',
      script: 'npm',
      args: 'run dev',
      cwd: '/data/front/biaoshu/@knowledgebase',
      interpreter: 'none',
      instances: 1,
      autorestart: true,
      watch: false,
      max_memory_restart: '1G',
      env: {
        NODE_ENV: 'production',
        PORT: 13300,
        TESSDATA_PREFIX: '/data/front/biaoshu/@knowledgebase/lib/tessdata',
      },
      out_file: '/data/front/biaoshu/@knowledgebase/logs/out.log',
      error_file: '/data/front/biaoshu/@knowledgebase/logs/error.log',
      log_date_format: 'YYYY-MM-DD HH:mm:ss',
      merge_logs: true,
    },
  ],
};