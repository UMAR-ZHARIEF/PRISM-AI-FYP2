function assertProjectIsolation({ sourceRef, testRef, testUrl }) {
  if (!/^[a-z]{20}$/.test(sourceRef || '') || !/^[a-z]{20}$/.test(testRef || '')) {
    throw new Error('The isolated test environment needs explicit source and test project references.');
  }
  if (sourceRef === testRef) throw new Error('Refusing to use the original Supabase project for the manual-entry test.');
  let url;
  try { url = new URL(testUrl); }
  catch { throw new Error('The test Supabase URL is missing or invalid.'); }
  if (url.protocol !== 'https:' || url.hostname !== `${testRef}.supabase.co` || url.username || url.password || url.port || url.search || url.hash || url.pathname !== '/') {
    throw new Error('The Supabase connection does not match the explicitly isolated test project.');
  }
}

function assertManualStudentEntryEnvironment(env) {
  if (env.MANUAL_STUDENT_ENTRY_TEST !== 'true') {
    throw new Error('This branch is test-only. Initialize the isolated project and start with server/.env.manual-student-entry.');
  }
  assertProjectIsolation({ sourceRef: env.SOURCE_PROJECT_REF, testRef: env.TEST_PROJECT_REF, testUrl: env.SUPABASE_URL });
  if (!env.SUPABASE_SECRET_KEY || env.PORT !== '3002') {
    throw new Error('The isolated backend requires its own Supabase key and PORT=3002.');
  }
}

module.exports = { assertProjectIsolation, assertManualStudentEntryEnvironment };
