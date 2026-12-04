import { liveQuery } from 'dexie'
import { useSyncExternalStore } from 'react'
import { db, kept, type Conflict, type Entry, type Upload } from './db'
import { getConfig, kick, setConfig, setListeners, waitFor, type Config, type Result } from './replay'

export type { Conflict, Entry, Result, Upload }
export { kick }

// entries: everyone's; mine: the signed-in user's (me undefined until the first pass has asked).
type Snapshot = { entries: Entry[]; me: string | null | undefined; mine: Entry[]; sending: boolean; ready: boolean }
let snap: Snapshot = { entries: [], me: undefined, mine: [], sending: false, ready: false }
const listeners = new Set<() => void>()
function set(change: Partial<Snapshot>) {
  snap = { ...snap, ...change }
  snap.mine = snap.entries.filter((e) => e.actor === snap.me)
  listeners.forEach((l) => l())
}
const subscribe = (l: () => void) => (listeners.add(l), () => void listeners.delete(l))

setListeners({ sending: (sending) => set({ sending }), actor: (me) => me !== snap.me && set({ me }) })
// Follows the table, including changes made in other tabs.
liveQuery(() => db.entries.orderBy('seq').toArray()).subscribe({
  next: (entries) => set({ entries, ready: true }),
  error: () => set({ ready: true }),
})

let configured: () => void
const isConfigured = new Promise<void>((r) => (configured = r))

/** Wires the outbox to the server (called once by domain at start-up) and starts a pass. */
export function configure(config: Config) {
  setConfig(config)
  configured()
  kick()
}

/**
 * Queues a command for the signed-in user and starts sending. Resolves with the server's answer for it, or
 * { ok: false, code: 'queued' } when the first attempt couldn't reach the server (it stays queued).
 */
// Stores run one after another, so entries keep the order send() was called in.
let storing: Promise<unknown> = Promise.resolve()

export async function send(
  name: string, args: Record<string, unknown>, opts: { scope: string; confirmed?: true; upload?: Upload; versionOf?: string; commandId?: string },
): Promise<Result & { commandId?: string }> {
  const commandId = opts.commandId ?? crypto.randomUUID()
  const stored = storing.then(async (): Promise<number | Result> => {
    await isConfigured
    const config = getConfig()!
    const actor = await config.actor()
    if (!actor) return { ok: false, code: 'not_signed_in', message: null }
    try {
      return await db.entries.add({
        commandId, name, args, scope: opts.scope, actor, appVersion: config.appVersion, enteredAt: config.now().toISOString(),
        ...(opts.confirmed ? { confirmed: true as const } : {}), ...(opts.upload ? { upload: opts.upload } : {}),
        ...(opts.versionOf ? { versionOf: opts.versionOf } : {}),
        state: 'pending', attempts: 0,
      })
    } catch {
      // ponytail: no IndexedDB (blocked storage): send directly, nothing survives a tab close.
      if (opts.upload) {
        const u = await config.upload(opts.upload)
        if (!u.ok) return { ...u, uploadFailed: true as const }
      }
      return config.run(name, opts.confirmed ? { ...args, confirmed: true } : args, commandId, config.now().toISOString())
    }
  })
  storing = stored.catch(() => {})
  const seq = await stored
  if (typeof seq !== 'number') return seq
  const answer = waitFor(seq)
  kick()
  return { ...(await answer), commandId }
}

// Hand-back: the user's choice for a refused (failed or conflict) entry. Nothing else drops an entry.

/**
 * "Try sending again": the same command and args, back in the queue in the same place, under a new command id
 * (the server stores the refusal under the old one and would only repeat it).
 */
export async function resend(seq: number) {
  await db.transaction('rw', db.entries, db.versions, async () => {
    const old = await db.entries.get(seq)
    if (!old || old.state === 'pending') return
    const id = crypto.randomUUID()
    // A goal or event is its command id: the changes chained to it follow it to the new id.
    if (old.name === 'record_goal' || old.name === 'record_event') {
      await db.entries.filter((x) => x.args.event_id === old.commandId || x.scope === old.commandId || x.versionOf === old.commandId).modify((x) => {
        if (x.args.event_id === old.commandId) x.args = { ...x.args, event_id: id }
        if (x.scope === old.commandId) x.scope = id
        if (x.versionOf === old.commandId) x.versionOf = id
      })
      const v = await db.versions.get(old.commandId)
      if (v) await db.versions.put({ id, version: v.version })
    }
    await db.entries.where('seq').equals(seq).modify((e) => {
    e.commandId = id
    e.state = 'pending'
    e.attempts = 0
    delete e.code
    delete e.message
    delete e.conflict
    })
  })
  kick()
}

/**
 * "Send my version" on a conflict: the same command and args against the server's current version (a versioned edit's
 * base; otherwise its expected_version arg), under a new command id (the old one has its refusal stored). Keeps the entry's place in the queue.
 */
export async function sendMine(seq: number) {
  await db.transaction('rw', db.entries, db.versions, async () => {
    const e = await db.entries.get(seq)
    if (e?.state !== 'conflict' || !e.conflict) return
    // A versioned edit takes the server's version as its base, so the edits queued behind it follow from there too.
    if (e.versionOf) await db.versions.put({ id: e.versionOf, version: e.conflict.current_version })
    else e.args = { ...e.args, ...(e.conflict.resend ?? { expected_version: e.conflict.current_version }) }
    e.commandId = crypto.randomUUID()
    e.state = 'pending'
    e.attempts = 0
    delete e.code
    delete e.message
    delete e.conflict
    await db.entries.put(e)
  })
  kick()
}

/**
 * A row's version as just read from the server. Becomes the base only when none of this user's entries for the row
 * (its scope or versionOf) is pending, since a pending one may already be applied in what was read, and never lower than the base it has.
 */
export async function noteVersion(id: string, version: number) {
  await db.transaction('rw', db.entries, db.versions, async () => {
    if (await db.entries.filter((e) => e.state === 'pending' && (e.scope === id || e.versionOf === id)).count()) return
    // Versions only go up: a read that started before a save and lands after it must not put the older version back.
    if (((await db.versions.get(id))?.version ?? 0) > version) return
    await db.versions.put({ id, version })
  })
}

/**
 * Drops a refused entry and queues the logged discard_command for it, in one step. Each discard has its own
 * scope, so one that gets stuck never holds back another.
 */
export async function discard(seq: number, reason: string) {
  const config = getConfig()
  await db.transaction('rw', db.entries, async () => {
    const e = await db.entries.get(seq)
    if (!e || e.state === 'pending') return
    await db.entries.add({
      commandId: crypto.randomUUID(), name: 'discard_command',
      args: { discarded_id: e.commandId, name: e.name, scope: e.scope, reason },
      scope: `discard:${e.commandId}`, actor: e.actor, appVersion: config?.appVersion ?? e.appVersion,
      enteredAt: (config?.now() ?? new Date()).toISOString(), state: 'pending', attempts: 0,
    })
    await db.entries.delete(seq)
  })
  kick()
}

/** Drops this user's still-queued clock commands for one Match (after one was refused, the rest would only fail too). */
export const dropQueuedClock = (matchId: string) =>
  db.entries.filter((e) => e.state === 'pending' && e.args.match_id === matchId
    && ['start_clock', 'pause_clock', 'next_period', 'set_clock', 'end_match', 'undo_period', 'add_time'].includes(e.name)).delete()

/**
 * Before the console of a Match opens again: a release_scoring of it still in the outbox must not land after the new take. With a signal it is let
 * land first (an entry being sent is still 'pending', so deleting it would not stop it), up to 5 s; offline, or still there after that, it is dropped.
 */
export async function dropQueuedRelease(matchId: string) {
  await storing
  const queued = () => db.entries.filter((e) => e.name === 'release_scoring' && e.args.match_id === matchId)
  for (let i = 0; i < 25 && navigator.onLine && (await queued().count()) > 0; i++) await new Promise((r) => setTimeout(r, 200))
  await queued().delete()
}

/**
 * Drops a goal's record_goal and its chained changes still waiting to send. True when the insert was still queued (the goal never reached the
 * server, so there is nothing to delete there).
 */
export async function dropQueuedGoal(eventId: string): Promise<boolean> {
  await storing
  const mine = (await db.entries.toArray()).filter((e) => e.state === 'pending' && (e.commandId === eventId || e.args.event_id === eventId))
  await db.entries.bulkDelete(mine.map((e) => e.seq))
  return mine.some((e) => e.commandId === eventId)
}

/** Removes a refused (failed or conflict) entry whose refusal the caller has already shown (e.g. on the form that sent it). */
export const forgetRefused = (commandId: string) =>
  db.entries.filter((e) => e.commandId === commandId && e.state !== 'pending').delete()

const idle = () => snap.ready && snap.me !== undefined && !snap.mine.some((e) => e.state === 'pending')
/**
 * The signed-in user's entries, oldest first, read from the table after every send() called so far is stored.
 * Exact at the time of the call, unlike useOutbox, which follows the table a moment later.
 */
export async function myQueued(): Promise<Entry[]> {
  await storing
  await isConfigured
  const me = await getConfig()!.actor()
  return (await db.entries.orderBy('seq').toArray()).filter((e) => e.actor === me)
}
/** Keeps what a Match's console shows, and the command ids of the changes already in it, for opening it again with no signal. */
export async function keepConsole(matchId: string, console: unknown, applied: string[]) {
  const me = await getConfig()?.actor()
  if (me) await kept.consoles.put({ key: `${me}:${matchId}`, console, applied }).catch(() => {})
}
/** The kept console of a Match for the signed-in user, or null. */
export async function keptConsole(matchId: string): Promise<{ console: unknown; applied: string[] } | null> {
  const me = await getConfig()?.actor()
  return (me && (await kept.consoles.get(`${me}:${matchId}`).catch(() => undefined))) || null
}
/** Forgets the signed-in user's kept consoles (on sign-out). */
export async function clearKeptConsoles() {
  const me = await getConfig()?.actor()
  if (me) await kept.consoles.filter((k) => k.key.startsWith(`${me}:`)).delete().catch(() => {})
}

/** True while the signed-in user has changes waiting to send. */
export const hasPending = () => snap.mine.some((e) => e.state === 'pending')

/**
 * Calls cb once, when this user has nothing pending and ok() holds. Re-checked on every outbox change;
 * call the returned function to re-check after something ok() depends on changes.
 */
export function whenEmpty(cb: () => void, ok: () => boolean = () => true): () => void {
  let done = false
  const check = () => {
    if (done || !idle() || !ok()) return
    done = true
    off()
    cb()
  }
  const off = subscribe(check)
  check()
  return check
}

/** The signed-in user's queued entries, whether a send is in flight, and whether the queue has been read yet (`ready`). */
export function useOutbox() {
  const s = useSyncExternalStore(subscribe, () => snap)
  return { entries: s.mine, sending: s.sending, ready: s.ready && s.me !== undefined }
}
