import {defineConfig} from 'vite'
import react from '@vitejs/plugin-react'

// 외부 API가 없는 SPA — Report-Only로 시작한다(security-headers.md). preview와 배포 헤더는 같은 함수로 만든다.
const contentSecurityPolicy = () =>
  [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self'",
    "connect-src 'self'",
    "img-src 'self' data:",
    "font-src 'self' data:",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
  ].join('; ')

export default defineConfig({
  cacheDir: '.vite',
  plugins: [react()],
  server: {port: 8080, host: '127.0.0.1'},
  preview: {
    headers: {
      'Content-Security-Policy-Report-Only': contentSecurityPolicy(),
      'X-Frame-Options': 'DENY',
    },
  },
  build: {assetsInlineLimit: 4096},
})
