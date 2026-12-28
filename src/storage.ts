export const R2_PUBLIC_BASE = 'https://mangashot.niracler.com'
export const MANGA_LIST_CACHE_KEY = 'manga_list_cache'

export interface ShotRecord {
	id: string
	title: string
	photoUrl: string
	thumbnailUrl: string
	caption: string
}

export function buildPublicUrls(id: string, ext: string) {
	return {
		photoUrl: `${R2_PUBLIC_BASE}/${id}.${ext}`,
		thumbnailUrl: `${R2_PUBLIC_BASE}/${id}.th.${ext}`,
	}
}

export function buildPublicUrl(key: string): string {
	return `${R2_PUBLIC_BASE}/${key}`
}

export async function clearMangaListCache(mangaListKV: KVNamespace): Promise<void> {
	try {
		await mangaListKV.delete(MANGA_LIST_CACHE_KEY)
	} catch (error) {
		// Cache entries expire after CACHE_TTL; log and continue so committed D1 writes are not aborted.
		console.error('Failed to clear manga_list_cache:', error)
	}
}

export async function saveShot(
	db: D1Database,
	mangaListKV: KVNamespace,
	shot: ShotRecord
): Promise<boolean> {
	const existing = await db
		.prepare('SELECT id FROM mangashot WHERE id = ?')
		.bind(shot.id)
		.first()

	if (existing) {
		await db
			.prepare('UPDATE mangashot SET title = ?, photo_url = ?, thumbnail_url = ?, caption = ? WHERE id = ?')
			.bind(shot.title, shot.photoUrl, shot.thumbnailUrl, shot.caption, shot.id)
			.run()
	} else {
		await db
			.prepare('INSERT INTO mangashot (title, photo_url, thumbnail_url, caption, id) VALUES (?, ?, ?, ?, ?)')
			.bind(shot.title, shot.photoUrl, shot.thumbnailUrl, shot.caption, shot.id)
			.run()
	}

	await clearMangaListCache(mangaListKV)
	return Boolean(existing)
}

export async function deleteShot(
	db: D1Database,
	mangaListKV: KVNamespace,
	id: string
): Promise<void> {
	await db.prepare('DELETE FROM mangashot WHERE id = ?').bind(id).run()
	await clearMangaListCache(mangaListKV)
}

export async function listRecentTags(db: D1Database, limit = 4): Promise<string[]> {
	const rows = await db
		.prepare("SELECT caption FROM mangashot WHERE caption LIKE '%#%' ORDER BY updated_at DESC LIMIT 60")
		.all<{ caption: string | null }>()

	const tags: string[] = []
	const seen = new Set<string>()
	for (const row of rows.results) {
		if (!row.caption) continue
		for (const match of row.caption.matchAll(/#([^\s#]+)/g)) {
			const tag = match[1].trim()
			if (!tag || seen.has(tag)) continue
			seen.add(tag)
			tags.push(tag)
			if (tags.length >= limit) {
				return tags
			}
		}
	}
	return tags
}
