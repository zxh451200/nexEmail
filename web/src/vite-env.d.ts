/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** 后端未就绪时用本地 mock（默认 true） */
  readonly VITE_MOCK?: string
  readonly VITE_API_BASE?: string
}

interface ImportMeta {
  readonly env: ImportMetaEnv
}

/** 前端版本，构建时由 vite.config.ts 的 define 注入 */
declare const __APP_VERSION__: string
