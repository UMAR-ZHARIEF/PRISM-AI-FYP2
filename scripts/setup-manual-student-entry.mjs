// Creates an independent hosted test project. The source client is used ONLY
// for SELECT/getUserById; every create/update goes through the target client.
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, writeFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(path.join(root, 'server/package.json'));
const { parse } = require('dotenv');
const { createClient } = require('@supabase/supabase-js');
const privateDir = path.join(root, '.manual-student-entry');
const statePath = path.join(privateDir, 'setup.local.json');
const projectName = 'PRISM-AI Manual Student Entry';
const secrets = new Set();
const emptyTables = [
  'students', 'attendance_records', 'parent_students', 'teacher_notes',
  'biometric_consents', 'engagement_records', 'engagement_summaries',
  'engagement_risk_scores', 'notifications', 'school_events', 'audit_logs', 'ai_models',
];
let state = { staff: {}, appliedMigrations: [] };

function cli(args) {
  const quote = value => `'${String(value).replaceAll("'", "''")}'`;
  const command = `& supabase ${args.map(quote).join(' ')}; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }`;
  const workdirIndex = args.indexOf('--workdir');
  const cwd = workdirIndex >= 0 ? args[workdirIndex + 1] : root;
  try {
    return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], {
      cwd, encoding: 'utf8', windowsHide: true, timeout: 180_000,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    let detail = String(error.stderr || '').trim();
    for (const secret of secrets) if (secret) detail = detail.replaceAll(secret, '[redacted]');
    throw new Error(`Supabase CLI ${args[0]} ${args[1] || ''} failed: ${detail || 'no additional details'}`);
  }
}

function cliJson(args) { return JSON.parse(cli([...args, '--output', 'json'])); }
async function saveState() { await writeFile(statePath, JSON.stringify(state, null, 2), { mode: 0o600 }); }
function client(url, key) {
  return createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
}
function assertDifferentProjects(sourceUrl, targetRef) {
  if (!/^[a-z]{20}$/.test(targetRef) || new URL(sourceUrl).hostname === `${targetRef}.supabase.co`) {
    throw new Error('Isolation check failed: target must be a different Supabase project.');
  }
}
async function rows(db, table, select = '*') {
  const { data, error } = await db.from(table).select(select);
  if (error) throw new Error(`Could not read ${table}: ${error.message}`);
  return data;
}
async function count(db, table) {
  const { count: total, error } = await db.from(table).select('*', { count: 'exact', head: true });
  if (error) throw new Error(`Could not count ${table}: ${error.message}`);
  return total;
}
async function upsert(db, table, values, onConflict) {
  if (!values.length) return;
  const { error } = await db.from(table).upsert(values, { onConflict });
  if (error) throw new Error(`Target insert into ${table} failed: ${error.message}`);
}

async function verifyEnvironment(source, target, { staff, sections, subjects, subjectTeachers }) {
  const [profiles, targetSections, targetSubjects, targetAssignments] = await Promise.all([
    rows(target, 'profiles'), rows(target, 'class_sections'), rows(target, 'subjects'), rows(target, 'subject_teachers'),
  ]);
  const sourceSubjectNames = new Map(subjects.map(subject => [subject.id, subject.name]));
  const targetSubjectNames = new Map(targetSubjects.map(subject => [subject.id, subject.name]));
  const expectedAssignments = subjectTeachers.map(row => `${sourceSubjectNames.get(row.subject_id)}|${state.staff[row.teacher_id]?.targetId}|${row.year_num}`).sort();
  const actualAssignments = targetAssignments.map(row => `${targetSubjectNames.get(row.subject_id)}|${row.teacher_id}|${row.year_num}`).sort();
  const report = {
    sourceProjectRef: state.sourceRef, testProjectRef: state.projectRef,
    sourceStudentsBefore: state.sourceStudentsBefore, sourceStudentsAfter: await count(source, 'students'),
    staff: profiles.reduce((counts, row) => ({ ...counts, [row.role]: (counts[row.role] || 0) + 1 }), {}),
    years: await count(target, 'years'), subjects: targetSubjects.length,
    classes: targetSections.length, subjectAssignments: targetAssignments.length,
    homeroomAssignmentsMatch: targetSections.length === sections.length && sections.every(section => {
      const match = targetSections.find(item => item.id === section.id);
      return match && match.year_num === section.year_num && match.name === section.name
        && match.homeroom_teacher_id === (section.homeroom_teacher_id ? state.staff[section.homeroom_teacher_id]?.targetId : null);
    }),
    subjectAssignmentsMatch: JSON.stringify(expectedAssignments) === JSON.stringify(actualAssignments),
    emptyTables: Object.fromEntries(await Promise.all(emptyTables.map(async table => [table, await count(target, table)]))),
  };
  if (Object.values(report.emptyTables).some(total => total !== 0)) throw new Error('The test project is no longer empty. No data was deleted.');
  if (profiles.length !== staff.length || profiles.some(profile => !['admin', 'teacher'].includes(profile.role))) throw new Error('Test staff counts or roles do not match.');
  if (!report.homeroomAssignmentsMatch || !report.subjectAssignmentsMatch) throw new Error('Teacher assignments do not match the source.');
  if (report.sourceStudentsBefore !== report.sourceStudentsAfter) throw new Error('Source student count changed since the setup began; inspect before continuing.');
  await writeFile(path.join(privateDir, 'verification.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
}

async function main() {
  const branch = execFileSync('git', ['branch', '--show-current'], { cwd: root, encoding: 'utf8' }).trim();
  if (branch !== 'test/manual-student-entry') throw new Error('Run this setup only on test/manual-student-entry.');
  const env = parse(await readFile(path.join(root, 'server/.env'), 'utf8'));
  const sourceUrl = env.SUPABASE_URL;
  const sourceKey = env.SUPABASE_SECRET_KEY || env.SUPABASE_SERVICE_KEY;
  if (!sourceUrl || !sourceKey) throw new Error('The existing source connection is missing.');
  secrets.add(sourceKey);
  const source = client(sourceUrl, sourceKey);
  const sourceRef = new URL(sourceUrl).hostname.split('.')[0];
  const sourceStudents = await count(source, 'students');
  const { data: staff, error: staffError } = await source.from('profiles')
    .select('id, role, full_name, phone, avatar_url').in('role', ['admin', 'teacher']);
  if (staffError || !staff.some(person => person.role === 'admin')) throw new Error('Cannot load source staff or no administrator exists.');
  const [years, subjects, sections, subjectTeachers, settings] = await Promise.all([
    rows(source, 'years'), rows(source, 'subjects'), rows(source, 'class_sections'),
    rows(source, 'subject_teachers'), rows(source, 'app_settings'),
  ]);
  console.log(`Source (read-only): ${staff.length} staff, ${sections.length} classes, ${sourceStudents} students retained.`);
  if (process.argv.includes('--inspect-source')) {
    console.log(JSON.stringify({ staff: staff.length, years: years.length, subjects: subjects.length,
      classes: sections.length, subjectAssignments: subjectTeachers.length, students: sourceStudents }, null, 2));
    return;
  }
  await mkdir(privateDir, { recursive: true });
  try { state = JSON.parse(await readFile(statePath, 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (state.sourceRef && state.sourceRef !== sourceRef) throw new Error('Source project differs from the saved setup.');
  state.sourceRef = sourceRef;
  state.sourceStudentsBefore ??= sourceStudents;
  if (process.argv.includes('--verify-only')) {
    assertDifferentProjects(sourceUrl, state.projectRef);
    if (!state.serviceKey) throw new Error('The test project has not been initialized yet.');
    secrets.add(state.serviceKey);
    await verifyEnvironment(source, client(`https://${state.projectRef}.supabase.co`, state.serviceKey), { staff, sections, subjects, subjectTeachers });
    return;
  }
  let projects = cliJson(['projects', 'list']);
  const sourceProject = projects.find(project => project.id === sourceRef);
  const organizations = cliJson(['orgs', 'list']);
  const orgFlag = process.argv.indexOf('--organization-id');
  const requestedOrg = orgFlag >= 0 ? process.argv[orgFlag + 1] : null;
  const organization = requestedOrg
    ? organizations.find(org => org.id === requestedOrg || org.slug === requestedOrg)
    : (sourceProject ? organizations.find(org => org.id === sourceProject.organization_id || org.slug === sourceProject.organization_id) : null)
      || (organizations.length === 1 ? organizations[0] : null);
  if (!organization) {
    throw new Error(organizations.length === 0
      ? 'No organizations are available to the current CLI login. Sign in with project-creation access, or create your own test organization in Supabase Dashboard.'
      : 'Choose the test organization explicitly using --organization-id.');
  }
  const organizationId = organization.id || organization.slug;
  const region = sourceProject?.region || 'ap-southeast-1';
  if (!state.projectRef) {
    const matches = projects.filter(project => project.name === projectName && project.organization_id === organizationId);
    if (matches.length > 1) throw new Error('Multiple matching test projects exist; select one explicitly before continuing.');
    if (matches.length === 1) state.projectRef = matches[0].id;
    else {
      state.dbPassword = randomBytes(30).toString('base64url');
      secrets.add(state.dbPassword);
      await saveState();
      // Capture CLI output: neither generated credentials nor API keys are printed.
      cli(['projects', 'create', projectName, '--org-id', organizationId,
        '--region', region, '--db-password', state.dbPassword, '--output', 'json', '--yes']);
      projects = cliJson(['projects', 'list']);
      const created = projects.filter(project => project.name === projectName && project.organization_id === organizationId);
      if (created.length !== 1) throw new Error('Project creation outcome needs inspection; do not blindly retry creation.');
      state.projectRef = created[0].id;
    }
    await saveState();
  }
  assertDifferentProjects(sourceUrl, state.projectRef);
  secrets.add(state.dbPassword);
  console.log(`Independent test project: ${state.projectRef}`);
  if (process.argv.includes('--provision-only')) return;

  let healthy = false;
  for (let attempt = 0; attempt < 36; attempt++) {
    const project = cliJson(['projects', 'list']).find(item => item.id === state.projectRef);
    if (!project || project.name !== projectName) throw new Error('Target project identity does not match the isolated test project.');
    if (project.status === 'ACTIVE_HEALTHY') { healthy = true; break; }
    await new Promise(resolve => setTimeout(resolve, 5000));
  }
  if (!healthy) throw new Error('Test project is not healthy yet. Rerun after provisioning completes.');
  const keys = cliJson(['projects', 'api-keys', '--project-ref', state.projectRef, '--reveal']);
  state.anonKey = keys.find(key => key.name === 'anon')?.api_key;
  state.serviceKey = keys.find(key => key.name === 'service_role')?.api_key;
  if (!state.anonKey || !state.serviceKey) throw new Error('Test project API keys are not ready.');
  secrets.add(state.anonKey); secrets.add(state.serviceKey);
  await saveState();

  const cliDir = path.join(privateDir, 'cli');
  await mkdir(cliDir, { recursive: true });
  try { await readFile(path.join(cliDir, 'supabase/config.toml')); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    cli(['init', '--workdir', cliDir, '--yes']);
  }
  cli(['link', '--project-ref', state.projectRef, '--password', state.dbPassword, '--workdir', cliDir, '--yes']);
  const linkedRef = (await readFile(path.join(cliDir, 'supabase/.temp/project-ref'), 'utf8')).trim();
  if (linkedRef !== state.projectRef) throw new Error('Isolated CLI link verification failed.');
  const migrationsDir = path.join(root, 'supabase/migrations');
  const migrations = (await readdir(migrationsDir)).filter(name => /^\d+.*\.sql$/.test(name)).sort();
  for (const migration of migrations) {
    if (state.appliedMigrations.includes(migration)) continue;
    cli(['db', 'query', '--linked', '--file', path.join(migrationsDir, migration), '--workdir', cliDir]);
    state.appliedMigrations.push(migration);
    await saveState();
    console.log(`Applied to test project only: ${migration}`);
  }

  const targetUrl = `https://${state.projectRef}.supabase.co`;
  const target = client(targetUrl, state.serviceKey);
  for (const table of emptyTables) {
    if (await count(target, table) !== 0) throw new Error(`Target ${table} is not empty. No records will be deleted; setup stopped.`);
  }
  await upsert(target, 'years', years.map(({ year_num, label }) => ({ year_num, label })), 'year_num');
  // subjects.id is GENERATED ALWAYS: preserve subject names, then remap IDs.
  await upsert(target, 'subjects', subjects.map(({ name }) => ({ name })), 'name');
  const targetSubjects = await rows(target, 'subjects');
  const subjectIds = new Map(subjects.map(subject => [subject.id, targetSubjects.find(item => item.name === subject.name)?.id]));
  const { data: targetUsers, error: listError } = await target.auth.admin.listUsers({ page: 1, perPage: 1000 });
  if (listError) throw new Error('Cannot list test accounts.');
  for (const person of staff) {
    const { data: authData, error } = await source.auth.admin.getUserById(person.id);
    if (error || !authData.user?.email) throw new Error('Cannot read a source staff account.');
    const email = authData.user.email;
    let targetUser = targetUsers.users.find(user => user.email?.toLowerCase() === email.toLowerCase());
    state.staff[person.id] ??= { email, role: person.role, fullName: person.full_name, password: randomBytes(18).toString('base64url') };
    secrets.add(state.staff[person.id].password);
    await saveState();
    if (!targetUser) {
      const { data, error: createError } = await target.auth.admin.createUser({
        email, password: state.staff[person.id].password, email_confirm: true,
        user_metadata: { full_name: person.full_name, role: person.role },
      });
      if (createError) throw new Error(`Cannot create test staff account: ${createError.message}`);
      targetUser = data.user;
    }
    state.staff[person.id].targetId = targetUser.id;
    await saveState();
    await upsert(target, 'profiles', [{ id: targetUser.id, role: person.role,
      full_name: person.full_name, phone: person.phone, avatar_url: person.avatar_url }], 'id');
  }
  const staffId = oldId => {
    if (!oldId) return null;
    const id = state.staff[oldId]?.targetId;
    if (!id) throw new Error('A class assignment refers to a non-staff account; refusing to drop it silently.');
    return id;
  };
  await upsert(target, 'class_sections', sections.map(section => ({
    id: section.id, year_num: section.year_num, name: section.name, color: section.color,
    homeroom_teacher_id: staffId(section.homeroom_teacher_id),
  })), 'id');
  await upsert(target, 'subject_teachers', subjectTeachers.map(row => ({
    subject_id: subjectIds.get(row.subject_id), teacher_id: staffId(row.teacher_id), year_num: row.year_num,
  })), 'subject_id,teacher_id,year_num');
  const settingKeys = ['school_name', 'late_cutoff', 'det_size', 'match_threshold', 'classroom_label'];
  if (settings[0]) await upsert(target, 'app_settings', [{ id: 1, autorestart_ai: false,
    ...Object.fromEntries(settingKeys.filter(key => settings[0][key] !== undefined).map(key => [key, settings[0][key]])),
  }], 'id');

  const frontendEnv = [
    `VITE_SUPABASE_URL=${targetUrl}`, `VITE_SUPABASE_ANON_KEY=${state.anonKey}`,
    'VITE_MANUAL_STUDENT_ENTRY_TEST=true', `VITE_TEST_PROJECT_REF=${state.projectRef}`,
    `VITE_SOURCE_PROJECT_REF=${sourceRef}`, '',
  ].join('\n');
  const serverEnv = [
    `SUPABASE_URL=${targetUrl}`, `SUPABASE_SECRET_KEY=${state.serviceKey}`,
    'MANUAL_STUDENT_ENTRY_TEST=true', `TEST_PROJECT_REF=${state.projectRef}`,
    `SOURCE_PROJECT_REF=${sourceRef}`, 'PORT=3002', `AI_BRIDGE_KEY=${randomBytes(24).toString('hex')}`, '',
  ].join('\n');
  await writeFile(path.join(root, 'PRISM-ai--web/.env.manual-student-entry.local'), frontendEnv, { mode: 0o600 });
  await writeFile(path.join(root, 'server/.env.manual-student-entry'), serverEnv, { mode: 0o600 });
  await writeFile(path.join(privateDir, 'staff-logins.local.json'), JSON.stringify(Object.values(state.staff).map(({ email, role, fullName, password }) => ({ email, role, fullName, password })), null, 2), { mode: 0o600 });

  await verifyEnvironment(source, target, { staff, sections, subjects, subjectTeachers });
  console.log('Test environment ready. Private test passwords are in .manual-student-entry/staff-logins.local.json; values were not printed.');
}

main().catch(error => {
  let message = error.message;
  for (const secret of secrets) if (secret) message = message.replaceAll(secret, '[redacted]');
  console.error(message);
  process.exitCode = 1;
});
