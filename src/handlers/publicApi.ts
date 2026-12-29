import { Env } from '..'
import { formatShotCaption } from '../storage'

const DEFAULT_PAGE_SIZE = 20
const MAX_PAGE_SIZE = 100

const CORS_HEADERS: Record<string, string> = {
	'Access-Control-Allow-Origin': '*',
	'Access-Control-Allow-Methods': 'GET, OPTIONS',
	'Access-Control-Allow-Headers': 'Content-Type',
}

interface MangaShotRow {
	id: string
	title: string
	manga_name: string
	photo_url: string
	thumbnail_url: string | null
	created_at: string | null
}

function escapeLikePattern(term: string): string {
	return term.replace(/[\\%_]/g, (ch) => `\\${ch}`)
}

function parsePositiveInt(raw: string | null, fallback: number, max?: number): number {
	const parsed = Number.parseInt(raw ?? '', 10)
	if (!Number.isFinite(parsed) || parsed <= 0) {
		return fallback
	}
	return max !== undefined ? Math.min(parsed, max) : parsed
}

export function handlePublicCorsPreflight(): Response {
	return new Response(null, { status: 204, headers: CORS_HEADERS })
}

export async function handleListMangas(env: Env): Promise<Response> {
	const rows = await env.DB.prepare(
		`SELECT manga_name, COUNT(*) AS count
		 FROM mangashot
		 WHERE manga_name != ''
		 GROUP BY manga_name
		 ORDER BY count DESC, MAX(updated_at) DESC`
	).all<{ manga_name: string; count: number }>()

	const data = rows.results.map((row) => ({
		manga_name: row.manga_name,
		count: Number(row.count),
	}))

	return Response.json(
		{ data },
		{
			headers: {
				...CORS_HEADERS,
				'Cache-Control': 'public, max-age=300',
			},
		}
	)
}

export async function handleListMangashots(request: Request, env: Env): Promise<Response> {
	const url = new URL(request.url)
	const page = parsePositiveInt(url.searchParams.get('page'), 1)
	const pageSize = parsePositiveInt(
		url.searchParams.get('pageSize') ?? url.searchParams.get('limit'),
		DEFAULT_PAGE_SIZE,
		MAX_PAGE_SIZE
	)
	const mangaName = (url.searchParams.get('manga_name') ?? '').trim()
	const titleTerm = (
		url.searchParams.get('title') ??
		url.searchParams.get('search') ??
		url.searchParams.get('query') ??
		url.searchParams.get('q') ??
		''
	).trim()

	const conditions: string[] = []
	const params: Array<string | number> = []

	if (mangaName) {
		conditions.push('manga_name = ?')
		params.push(mangaName)
	}
	if (titleTerm) {
		conditions.push("title LIKE ? ESCAPE '\\'")
		params.push(`%${escapeLikePattern(titleTerm)}%`)
	}

	const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : ''
	const offset = (page - 1) * pageSize

	const [countRow, listRows] = await Promise.all([
		env.DB.prepare(`SELECT COUNT(*) AS total FROM mangashot ${whereClause}`)
			.bind(...params)
			.first<{ total: number }>(),
		env.DB.prepare(
			`SELECT id, title, manga_name, photo_url, thumbnail_url, created_at
			 FROM mangashot
			 ${whereClause}
			 ORDER BY created_at DESC, updated_at DESC, id DESC
			 LIMIT ? OFFSET ?`
		)
			.bind(...params, pageSize, offset)
			.all<MangaShotRow>(),
	])

	const total = Number(countRow?.total ?? 0)
	const totalPages = Math.max(1, Math.ceil(total / pageSize))

	const data = listRows.results.map((row) => ({
		id: row.id,
		title: row.title,
		manga_name: row.manga_name,
		photo_url: row.photo_url,
		...(row.thumbnail_url ? { thumbnail_url: row.thumbnail_url } : {}),
		caption: formatShotCaption(row.title, row.manga_name),
		...(row.created_at ? { created_at: row.created_at } : {}),
	}))

	return Response.json(
		{
			data,
			pagination: {
				page,
				pageSize,
				total,
				totalPages,
			},
		},
		{
			headers: {
				...CORS_HEADERS,
				'Cache-Control': titleTerm ? 'public, max-age=60' : 'public, max-age=300',
			},
		}
	)
}
