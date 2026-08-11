// Scoped by sessionId (fixed for the session's life), not chatId: a session follows its
// active chat's rotation, so chatId-keying would drop artifacts on each new conversation.
import { type DBSchema as IDBSchema, type IDBPObjectStore } from 'idb'
import { userScopedDb } from '$lib/userScopedDb'

export type ArtifactKind = 'md' | 'html'

export interface PersistedArtifact {
	id: string
	sessionId: string
	chatId?: string
	kind: ArtifactKind
	/** What the artifact is for, where that outlives the session — as opposed to `kind`,
	 * which is its format. Optional, so records written before it read as undefined. */
	role?: 'plan'
	/** `sessionId` on the session's one plan, absent on everything else. Its only job is to
	 * carry the unique index that makes a second plan impossible: IndexedDB leaves a record
	 * out of an index whose key path it lacks, so ordinary artifacts cannot collide, and the
	 * constraint holds across two tabs of one session where no in-memory guard could. */
	planKey?: string
	/** Plans only: the version that stands as the agreed plan. Below the current version
	 * means the current text is a proposal the user has not decided on — the only writer
	 * that can leave it that way is exit_plan_mode, since every write outside plan mode
	 * carries it forward. Undefined means nothing here was ever approved. */
	approvedVersion?: number
	name: string
	content: string
	createdAt: number
	updatedAt: number
	/** Absent on artifacts written before history existed — read it through currentVersion(). */
	version?: number
}

/** A content snapshot taken every time an artifact's content changes. */
export interface ArtifactVersion {
	/** versionKey(artifactId, version) — the store's keyPath. */
	key: string
	artifactId: string
	version: number
	name: string
	content: string
	savedAt: number
	/** What this edit changed, in the editor's words. Absent on a first version. */
	note?: string
}

/** Oldest snapshots past this are dropped: history is bounded, IndexedDB quota is not. */
export const MAX_VERSIONS_PER_ARTIFACT = 20

/**
 * A count alone does not bound storage — twenty snapshots of a max-size artifact would be
 * ~5 MB of history for one document — so a large artifact keeps proportionally fewer.
 * Sized from the incoming snapshot rather than from the whole history, which would mean
 * deserializing every stored version's content on each write just to total it up.
 */
export const MAX_VERSION_CHARS_PER_ARTIFACT = 1024 * 1024

/** However large the artifact, keep enough history for the picker to be worth opening. */
export const MIN_VERSIONS_PER_ARTIFACT = 3

function versionsToKeep(chars: number): number {
	const affordable = Math.floor(MAX_VERSION_CHARS_PER_ARTIFACT / Math.max(1, chars))
	return Math.min(MAX_VERSIONS_PER_ARTIFACT, Math.max(MIN_VERSIONS_PER_ARTIFACT, affordable))
}

export function currentVersion(a: Pick<PersistedArtifact, 'version'>): number {
	return a.version ?? 1
}

/**
 * Whether the text of `atVersion` — the current one unless given — is the agreed plan.
 * False for an ordinary artifact, for a plan nothing was ever approved on, and for one
 * whose newest version is an undecided proposal.
 *
 * `atVersion` is for a reader looking at history: the answer belongs to the version on
 * screen, not to the document. Asking about the document while showing an older version
 * labels the plan the user agreed to a draft as soon as a later proposal exists.
 */
export function isApprovedPlan(
	a: Pick<PersistedArtifact, 'role' | 'approvedVersion' | 'version'>,
	atVersion?: number
) {
	return a.role === 'plan' && a.approvedVersion === (atVersion ?? currentVersion(a))
}

export function versionKey(artifactId: string, version: number): string {
	return `${artifactId}:${version}`
}

export function artifactFilename(a: Pick<PersistedArtifact, 'name' | 'kind'>): string {
	return `${a.name}.${a.kind === 'html' ? 'html' : 'md'}`
}

export function artifactMimeType(kind: ArtifactKind): string {
	return kind === 'html' ? 'text/html' : 'text/markdown'
}

interface ArtifactsSchema extends IDBSchema {
	items: {
		key: string
		value: PersistedArtifact
		indexes: { 'by-session': string; 'by-plan-key': string }
	}
	versions: {
		key: string
		value: ArtifactVersion
		indexes: { 'by-artifact': string }
	}
}

// User-scoped like the chat-history store these are keyed against: no cross-user
// co-residency on a shared browser.
const dbh = userScopedDb<ArtifactsSchema>('copilot-artifacts', {
	version: 3,
	// Runs for a fresh database and for every earlier version alike, so create each store
	// and index only when it is missing.
	upgrade(db, tx) {
		const items = db.objectStoreNames.contains('items')
			? tx.objectStore('items')
			: (() => {
					const store = db.createObjectStore('items', { keyPath: 'id' })
					store.createIndex('by-session', 'sessionId')
					return store
				})()
		if (!items.indexNames.contains('by-plan-key')) {
			// Earlier rows have no planKey, so upgrading can build the unique index safely.
			items.createIndex('by-plan-key', 'planKey', { unique: true })
		}
		if (!db.objectStoreNames.contains('versions')) {
			const store = db.createObjectStore('versions', { keyPath: 'key' })
			store.createIndex('by-artifact', 'artifactId')
		}
	}
})

function getDB() {
	return dbh.whenReady()
}

export async function putArtifact(artifact: PersistedArtifact): Promise<void> {
	const db = await getDB()
	if (!db) return
	try {
		// A rejected write (most likely QuotaExceededError) leaves the artifact usable for the
		// session but unpersisted — degrade like the reads rather than throwing at the caller.
		await db.put('items', artifact)
	} catch (err) {
		console.error('Could not persist artifact', err)
	}
}

export async function getArtifact(id: string): Promise<PersistedArtifact | undefined> {
	const db = await getDB()
	if (!db) return undefined
	try {
		return await db.get('items', id)
	} catch (err) {
		console.error('Could not read artifact', err)
		return undefined
	}
}

export async function listArtifactsForSession(sessionId: string): Promise<PersistedArtifact[]> {
	const db = await getDB()
	if (!db) return []
	try {
		return await db.getAllFromIndex('items', 'by-session', sessionId)
	} catch (err) {
		console.error('Could not read artifacts', err)
		return []
	}
}

/** The session's plan document, or undefined. Indexed, so it answers without reading the
 * session's other artifacts — and it sees a plan another tab wrote, which memory cannot. */
export async function getPlanArtifactForSession(
	sessionId: string
): Promise<PersistedArtifact | undefined> {
	const db = await getDB()
	if (!db) return undefined
	try {
		return await db.getFromIndex('items', 'by-plan-key', sessionId)
	} catch (err) {
		console.error('Could not read session plan', err)
		return undefined
	}
}

/** What became of a write. `unavailable` is the store running without a database at all
 * (private browsing, an open that gave up), where nothing is persisted and nothing was
 * refused — distinct from `rejected`, which is the database turning this write down. */
export type WriteOutcome = 'saved' | 'rejected' | 'unavailable'

/**
 * Write an artifact and the snapshots that edit produced in one transaction.
 *
 * Never as two writes: a row stamped version N whose snapshot is missing still *reads*
 * as complete, because listVersions synthesizes N from the row itself — until the next
 * edit overwrites that row, at which point N's content is gone and the history has a
 * hole nothing can back-fill.
 *
 * Reports the outcome rather than throwing. Most callers ignore it and degrade like the
 * reads do — an artifact usable for the session but unpersisted. A caller whose write
 * carries a *constraint* cannot: for the plan, being refused is the answer.
 */
export async function putArtifactWithVersions(
	artifact: PersistedArtifact,
	snapshots: ArtifactVersion[]
): Promise<WriteOutcome> {
	const db = await getDB()
	if (!db) return 'unavailable'
	const tx = db.transaction(['items', 'versions'], 'readwrite')
	// Observed here, before the first await, and awaited as the return value below — never
	// inside the try. idb builds `done` when it wraps the transaction and rejects it when the
	// transaction aborts, so a failing request rejects `done` while control is already in the
	// catch, with nothing attached to it. That is an unhandled rejection, and the unique index
	// on `planKey` made it a routine path rather than a theoretical one.
	const settled: Promise<WriteOutcome> = tx.done.then(
		() => 'saved',
		() => 'rejected'
	)
	try {
		const versions = tx.objectStore('versions')
		await tx.objectStore('items').put(artifact)
		for (const entry of snapshots) await versions.put(entry)
		const newest = snapshots.at(-1)
		if (newest) {
			await pruneVersionsIn(versions, artifact.id, newest.content.length, artifact.approvedVersion)
		}
	} catch (err) {
		console.error('Could not persist artifact', err)
	}
	return settled
}

/**
 * Drop the oldest snapshots past the budget, except the one `protect` names.
 *
 * A plan approved at v1 and then planned against for twenty more rounds would otherwise
 * lose the very version that stands as agreed — and with it the card that opened it, the
 * banner offering it back, and read_artifact at that version. Protecting it does not raise
 * the budget: it is excluded from the candidates, not added on top, so the same number of
 * snapshots survives and what is kept simply stops being a contiguous run.
 */
async function pruneVersionsIn(
	store: VersionsStore,
	artifactId: string,
	newestChars: number,
	protect?: number
): Promise<void> {
	const keys = await store.index('by-artifact').getAllKeys(artifactId)
	const keep = versionsToKeep(newestChars)
	if (keys.length <= keep) return
	const protectedKey = protect === undefined ? undefined : versionKey(artifactId, protect)
	// Keys sort lexicographically, which puts ":10" before ":2" — order by the parsed
	// number so pruning drops the genuinely oldest snapshots.
	const oldest = keys
		.sort((a, b) => versionOf(a) - versionOf(b))
		.filter((key) => key !== protectedKey)
		.slice(0, keys.length - keep)
	for (const key of oldest) await store.delete(key)
}

function versionOf(key: string): number {
	return Number(key.slice(key.lastIndexOf(':') + 1))
}

/** The artifact's snapshots, newest first. */
export async function listArtifactVersions(artifactId: string): Promise<ArtifactVersion[]> {
	const db = await getDB()
	if (!db) return []
	try {
		const items = await db.getAllFromIndex('versions', 'by-artifact', artifactId)
		return items.sort((a, b) => b.version - a.version)
	} catch (err) {
		console.error('Could not read artifact versions', err)
		return []
	}
}

export async function getArtifactVersion(
	artifactId: string,
	version: number
): Promise<ArtifactVersion | undefined> {
	const db = await getDB()
	if (!db) return undefined
	try {
		return await db.get('versions', versionKey(artifactId, version))
	} catch (err) {
		console.error('Could not read artifact version', err)
		return undefined
	}
}

export async function deleteArtifact(id: string): Promise<void> {
	const db = await getDB()
	if (!db) return
	try {
		const tx = db.transaction(['items', 'versions'], 'readwrite')
		await tx.objectStore('items').delete(id)
		await deleteVersionsIn(tx.objectStore('versions'), id)
		await tx.done
	} catch (err) {
		console.error('Could not delete artifact', err)
	}
}

export async function deleteArtifactsForSession(sessionId: string): Promise<void> {
	const db = await getDB()
	if (!db) return
	try {
		const tx = db.transaction(['items', 'versions'], 'readwrite')
		const items = tx.objectStore('items')
		const versions = tx.objectStore('versions')
		// Collect the ids up front rather than deleting from a live cursor: interleaving
		// another store's requests between continue() calls is what breaks a cursor walk.
		const ids = await items.index('by-session').getAllKeys(sessionId)
		for (const id of ids) {
			await items.delete(id)
			await deleteVersionsIn(versions, id)
		}
		await tx.done
	} catch (err) {
		console.error('Could not delete artifacts for session', err)
	}
}

type VersionsStore = IDBPObjectStore<
	ArtifactsSchema,
	('items' | 'versions')[],
	'versions',
	'readwrite'
>

async function deleteVersionsIn(store: VersionsStore, artifactId: string): Promise<void> {
	for (const key of await store.index('by-artifact').getAllKeys(artifactId)) {
		await store.delete(key)
	}
}
