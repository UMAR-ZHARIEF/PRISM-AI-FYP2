import { defineConfig, loadEnv } from 'vite'
import react from '@vitejs/plugin-react'
import process from 'node:process'
import guard from '../server/manualStudentEntryGuard.js'

// https://vite.dev/config/
export default defineConfig(({ mode }) => {
  if (mode !== 'manual-student-entry') throw new Error('Use the manual-student-entry mode on this test branch.');
  const env = loadEnv(mode, process.cwd(), '');
  if (env.VITE_MANUAL_STUDENT_ENTRY_TEST !== 'true' || !env.VITE_SUPABASE_ANON_KEY) {
    throw new Error('The isolated test database is not configured. Run the test setup before starting this branch.');
  }
  guard.assertProjectIsolation({ sourceRef: env.VITE_SOURCE_PROJECT_REF, testRef: env.VITE_TEST_PROJECT_REF, testUrl: env.VITE_SUPABASE_URL });
  return {
    plugins: [react()],
    server: {
      proxy: {
        '/api': {
          target: 'http://127.0.0.1:3002',
          changeOrigin: true,
        },
      },
    },
  }
})
