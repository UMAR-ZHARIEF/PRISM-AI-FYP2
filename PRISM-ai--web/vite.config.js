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
        // Live MJPEG stream from face_recognition.py (Camera.jsx <img src="/stream">).
        // This branch runs the AI in AI_TEST_MODE, whose stream port defaults
        // to 5175 (production uses 5174); VITE_AI_STREAM_PORT overrides it and
        // must match the server's AI_PORT if that is set.
        '/stream': {
          target: `http://127.0.0.1:${env.VITE_AI_STREAM_PORT || '5175'}`,
          changeOrigin: true,
        },
      },
    },
  }
})
