import { createClient } from '@supabase/supabase-js'

const supabaseUrl = import.meta.env.VITE_SUPABASE_URL
const supabaseAnonKey = import.meta.env.VITE_SUPABASE_ANON_KEY

if (!supabaseUrl || !supabaseAnonKey) {
  console.warn(
    'Missing VITE_SUPABASE_URL or VITE_SUPABASE_ANON_KEY in .env.local. ' +
    'See .env.local.example and the project README for setup.'
  )
}

// Set here instead of left to the SDK, because endSession has to clear the
// stored session itself. The key is the SDK's default, so sessions saved
// before this was explicit still work.
const storageKey = defaultStorageKey()
const storage = pickStorage()

// Written over the stored session on sign-out. It is not a valid session, so
// the SDK removes it on its next read and sends SIGNED_OUT to every tab.
const SIGNED_OUT_MARK = '{"signed_out":true}'

// signInWithPassword does not wait for the SDK's auth lock, so a sign-in waits
// for endSession to settle, but never longer than this.
const SETTLE_LIMIT_MS = 15000

// Refresh tokens of sessions that were signed out on this device.
const endedTokens = new Set()
// Aborted on sign-out, to stop the auth requests that are in flight.
let authRequests = new AbortController()
const endedElsewhereListeners = new Set()

export const supabase = createClient(supabaseUrl, supabaseAnonKey, {
  auth: {
    persistSession: true,
    autoRefreshToken: true,
    detectSessionInUrl: true,
    storageKey,
    storage,
  },
  global: { fetch: guardedFetch },
})

// Another tab signed out: stop this tab's refresh too, or it would save the
// session again.
window.addEventListener('storage', (event) => {
  if (event.key !== storageKey || event.newValue !== SIGNED_OUT_MARK) return
  stopAuthRequests(parseSession(event.oldValue))
  if (!storedSession()) endedElsewhereListeners.forEach((listener) => listener())
})

// Call `listener` when the user signs out in another tab. Returns unsubscribe.
export function onSessionEndedElsewhere(listener) {
  endedElsewhereListeners.add(listener)
  return () => endedElsewhereListeners.delete(listener)
}

// End the session on this device at once, with or without a connection.
// supabase.auth.signOut() keeps the session when the server cannot be reached,
// and can wait a long time for a refresh that is being retried.
// Never throws. The promise resolves when the SDK has caught up.
// Offline, the server cannot be told, so sessions on other devices stay active.
export function endSession() {
  const ended = dropStoredSession()
  if (ended) revokeOnServer(ended)
  return Promise.race([
    settle(ended?.user?.id),
    new Promise((resolve) => setTimeout(resolve, SETTLE_LIMIT_MS)),
  ])
}

function dropStoredSession() {
  const ended = storedSession()
  try {
    storage.setItem(storageKey, SIGNED_OUT_MARK)
  } catch {
    storage.removeItem(storageKey)
  }
  storage.removeItem(`${storageKey}-code-verifier`)
  storage.removeItem(`${storageKey}-user`)
  stopAuthRequests(ended)
  return ended
}

function stopAuthRequests(ended) {
  if (ended) endedTokens.add(ended.refresh_token)
  authRequests.abort()
  authRequests = new AbortController()
}

// Reading the session makes the SDK remove the mark and send SIGNED_OUT. If
// someone else has signed in by then, the read changes nothing.
async function settle(endedUserId) {
  try {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await supabase.auth.getSession()
      // A refresh in another tab may have saved the session just after we
      // dropped it. Drop it again.
      const left = storedSession()
      if (!left || left.user?.id !== endedUserId) return
      dropStoredSession()
    }
  } catch (err) {
    console.error('Could not finish signing out:', err)
  }
}

// Sign the user out everywhere, as supabase.auth.signOut() does. This works
// only on the ended session's own tokens, so a late answer cannot affect
// whoever has signed in since.
async function revokeOnServer(ended) {
  try {
    let accessToken = ended.access_token
    if (ended.expires_at * 1000 - Date.now() < 10000) {
      // The server refuses an expired token. Get a new one on a separate
      // client that keeps nothing.
      const detached = createClient(supabaseUrl, supabaseAnonKey, {
        auth: {
          persistSession: false,
          autoRefreshToken: false,
          detectSessionInUrl: false,
          storageKey: `${storageKey}-ended`,
        },
      })
      const { data } = await detached.auth.refreshSession({
        refresh_token: ended.refresh_token,
      })
      accessToken = data?.session?.access_token
    }
    if (accessToken) await supabase.auth.admin.signOut(accessToken, 'global')
  } catch (err) {
    console.error('Could not sign out on the server:', err)
  }
}

// Auth requests that belong to the current session, so all except signing in
// and the sign-out request itself.
const SIGN_OUT_REQUEST = /\/auth\/v1\/logout/
const SESSION_REQUEST = /\/auth\/v1\/(?!logout|token\?grant_type=password)/

async function guardedFetch(input, init) {
  const url = typeof input === 'string' ? input : (input?.url ?? String(input))
  // keepalive: still sent if the tab is closed right after signing out.
  if (SIGN_OUT_REQUEST.test(url)) return fetch(input, { ...init, keepalive: true })
  if (!SESSION_REQUEST.test(url)) return fetch(input, init)

  const refreshToken = url.includes('grant_type=refresh_token')
    ? JSON.parse(init.body).refresh_token
    : null
  if (endedTokens.has(refreshToken)) return refuseRefresh()

  const { signal } = authRequests
  try {
    const response = await fetch(input, { ...init, signal })
    // Read the body here, so a sign-out can still stop a late answer. With
    // json() already answered, the SDK saves the session before any click can
    // be handled, so there is no gap after the check.
    const body = await response.text()
    if (signal.aborted) throw signal.reason
    const answer = new Response(body || null, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    })
    answer.json = async () => JSON.parse(body)
    return answer
  } catch (err) {
    if (endedTokens.has(refreshToken)) return refuseRefresh()
    throw err
  }
}

// Answer a refresh for a signed-out session. "Session not found" ends the
// SDK's retries, but also makes it clear the storage. If someone else has
// signed in, fail like a lost connection instead, which leaves storage alone.
function refuseRefresh() {
  if (storedSession()) throw new TypeError('This session was signed out')
  const body = { error_code: 'session_not_found', msg: 'This session was signed out' }
  return new Response(JSON.stringify(body), {
    status: 403,
    headers: { 'Content-Type': 'application/json' },
  })
}

function storedSession() {
  return parseSession(storage.getItem(storageKey))
}

function parseSession(text) {
  try {
    const value = JSON.parse(text)
    return value?.access_token && value.refresh_token ? value : null
  } catch {
    return null
  }
}

function defaultStorageKey() {
  try {
    return `sb-${new URL(supabaseUrl).hostname.split('.')[0]}-auth-token`
  } catch {
    return undefined // createClient reports a missing or invalid URL
  }
}

// localStorage, or memory when the browser blocks it (as the SDK does).
function pickStorage() {
  try {
    const testKey = 'prism-storage-test'
    localStorage.setItem(testKey, testKey)
    localStorage.removeItem(testKey)
    return localStorage
  } catch {
    const items = new Map()
    return {
      getItem: (key) => items.get(key) ?? null,
      setItem: (key, value) => { items.set(key, value) },
      removeItem: (key) => { items.delete(key) },
    }
  }
}
