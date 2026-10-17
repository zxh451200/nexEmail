// 自动加载所有 *.mock.ts（副作用注册）。仅当 VITE_MOCK !== 'false'。
if (import.meta.env.VITE_MOCK !== 'false') {
  import.meta.glob(['/src/framework/**/*.mock.ts', '/src/plugins/**/*.mock.ts', '/src/pages/**/*.mock.ts', '/src/mock/**/*.ts'], { eager: true })
}

export {}
