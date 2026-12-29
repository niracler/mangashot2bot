export const R2_PUBLIC_BASE = 'https://mangashot.niracler.com'
export const MANGA_LIST_CACHE_KEY = 'manga_list_cache'

export interface ShotRecord {
	id: string
	title: string
	mangaName: string
	photoUrl: string
	thumbnailUrl: string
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

export function formatShotCaption(title: string, mangaName: string): string {
	return mangaName ? `${title}  #${mangaName}` : title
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
			.prepare('UPDATE mangashot SET title = ?, manga_name = ?, photo_url = ?, thumbnail_url = ? WHERE id = ?')
			.bind(shot.title, shot.mangaName, shot.photoUrl, shot.thumbnailUrl, shot.id)
			.run()
	} else {
		await db
			.prepare('INSERT INTO mangashot (title, manga_name, photo_url, thumbnail_url, id) VALUES (?, ?, ?, ?, ?)')
			.bind(shot.title, shot.mangaName, shot.photoUrl, shot.thumbnailUrl, shot.id)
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
		.prepare(
			"SELECT manga_name FROM mangashot WHERE manga_name != '' GROUP BY manga_name ORDER BY MAX(updated_at) DESC LIMIT ?"
		)
		.bind(limit)
		.all<{ manga_name: string }>()

	return rows.results.map((row) => row.manga_name.trim()).filter(Boolean)
}
