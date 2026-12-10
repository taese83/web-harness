import {defineConfig} from 'vitest/config'

export default defineConfig({
  test: {
    environment: 'jsdom',
    globals: true,
    setupFiles: ['src/test/setup.ts'],
    include: ['src/**/*.{test,spec}.{ts,tsx}'],
    // 서비스 시간대 — 날짜 경계 동작이 실행 호스트의 시간대에 갈리지 않게 고정한다(playwright timezoneId와 같다).
    env: {TZ: 'Asia/Seoul'},
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json-summary'],
      include: ['src/shared/**', 'src/pages/**'],
    },
  },
})
