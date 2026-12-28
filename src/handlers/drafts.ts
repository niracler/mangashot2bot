import { Bot, Context, InlineKeyboard } from 'grammy'
import { Env } from '..'
import {
	buildPublicUrl,
	buildPublicUrls,
	listRecentTags,
	saveShot,
} from '../storage'

interface DraftRow {
	id: string
	source_uuid: string | null
	suggested_title: string
	suggested_tag: string | null
	quick_tags: string
	crop_key: string
	crop_thumb_key: string
	full_key: string | null
	full_thumb_key: string | null
	file_ext: string
	use_full: number
	telegram_chat_id: string | null
	telegram_message_id: number | null
	status: string
}

const CONTENT_TYPE_TO_EXT: Record<string, string> = {
	'image/jpeg': 'jpeg',
	'image/jpg': 'jpeg',
	'image/png': 'png',
	'image/webp': 'webp',
}

function resolveExtension(mimeType: string): string {
	return CONTENT_TYPE_TO_EXT[mimeType.toLowerCase()] ?? 'jpeg'
}

function normalizeTag(raw: string): string {
	return raw.trim().replace(/^#+/, '').trim()
}

async function sha256(value: string): Promise<ArrayBuffer> {
	return crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))
}

async function verifyBearerToken(request: Request, expectedToken: string): Promise<boolean> {
	const header = request.headers.get('Authorization')
	if (!header || !header.startsWith('Bearer ')) {
		return false
	}
	const provided = header.slice('Bearer '.length).trim()
	if (!provided) {
		return false
	}
	const [providedDigest, expectedDigest] = await Promise.all([
		sha256(provided),
		sha256(expectedToken),
	])
	return crypto.subtle.timingSafeEqual(providedDigest, expectedDigest)
}

function buildDraftCaption(title: string, suggestedTag: string | null, useFull: boolean): string {
	const lines = [
		'📥 待确认漫画截图',
		`标题：${title}`,
	]
	if (suggestedTag) {
		lines.push(`候选标签：#${suggestedTag}`)
	}
	lines.push(`版本：${useFull ? '整页原图' : '裁剪单格'}`)
	lines.push('')
	lines.push('点下方标签直接入库，或回复本消息发「#漫画名」/「新标题 #漫画名」。')
	return lines.join('\n')
}

function buildDraftKeyboard(
	draftId: string,
	quickTags: string[],
	hasFullVariant: boolean,
	useFull: boolean
): InlineKeyboard {
	const variantFlag = useFull ? '1' : '0'
	const nextVariantFlag = useFull ? '0' : '1'
	const keyboard = new InlineKeyboard()
	for (let i = 0; i < quickTags.length; i += 1) {
		keyboard.text(`#${quickTags[i]}`, `d:t:${draftId}:${i}:${variantFlag}`)
		if (i % 2 === 1 && i < quickTags.length - 1) {
			keyboard.row()
		}
	}
	if (quickTags.length > 0) {
		keyboard.row()
	}
	if (hasFullVariant) {
		keyboard.text(useFull ? '✂️ 换回单格' : '🖼 换用整页', `d:v:${draftId}:${nextVariantFlag}`)
	}
	keyboard.text('❌ 跳过', `d:x:${draftId}`)
	return keyboard
}

function parseQuickTags(raw: string): string[] {
	const parsed = JSON.parse(raw) as unknown
	if (!Array.isArray(parsed)) return []
	return parsed.filter((item): item is string => typeof item === 'string' && item.length > 0)
}

async function deleteDraftObjects(bucket: R2Bucket, keys: Array<string | null | undefined>): Promise<void> {
	const present = keys.filter((key): key is string => Boolean(key))
	if (present.length === 0) return
	try {
		await bucket.delete(present)
	} catch (error) {
		// Cleanup runs after commit; log so transient R2 delete failures never block Telegram confirmation.
		console.error('Failed to delete temporary draft objects:', present, error)
	}
}

async function resolveExistingSourceUuid(env: Env, sourceUuid: string): Promise<Response | null> {
	const existing = await env.DB.prepare(
		`SELECT id, status, crop_key, crop_thumb_key, full_key, full_thumb_key,
		        CASE WHEN created_at < datetime('now', '-2 minutes') THEN 1 ELSE 0 END AS is_stale
		 FROM draft_mangashot
		 WHERE source_uuid = ?`
	)
		.bind(sourceUuid)
		.first<{
			id: string
			status: string
			crop_key: string
			crop_thumb_key: string
			full_key: string | null
			full_thumb_key: string | null
			is_stale: number
		}>()

	if (!existing) {
		return null
	}

	if (existing.status === 'creating') {
		if (existing.is_stale === 1) {
			const removed = await env.DB.prepare(
				"DELETE FROM draft_mangashot WHERE id = ? AND status = 'creating' RETURNING id"
			)
				.bind(existing.id)
				.first<{ id: string }>()
			if (removed) {
				await deleteDraftObjects(env.MY_BUCKET, [
					existing.crop_key,
					existing.crop_thumb_key,
					existing.full_key,
					existing.full_thumb_key,
				])
				return null
			}
		}
		return Response.json(
			{
				error: 'Draft delivery already in progress',
				id: existing.id,
				status: existing.status,
			},
			{ status: 409 }
		)
	}

	return Response.json({
		id: existing.id,
		status: existing.status,
		deduplicated: true,
	})
}

const STALE_CLAIM_CONDITION = "(status = 'pending' OR (status LIKE 'approving:%' AND updated_at < datetime('now', '-2 minutes')))"

async function claimDraftForApproval(
	db: D1Database,
	draftId: string
): Promise<{ draft: DraftRow; claimStatus: string } | null> {
	const claimStatus = `approving:${crypto.randomUUID().slice(0, 8)}`
	const draft = await db
		.prepare(
			`UPDATE draft_mangashot
			 SET status = ?
			 WHERE id = ? AND ${STALE_CLAIM_CONDITION}
			 RETURNING *`
		)
		.bind(claimStatus, draftId)
		.first<DraftRow>()
	if (!draft) {
		return null
	}
	return { draft, claimStatus }
}

async function approveClaimedDraft(
	env: Env,
	draft: DraftRow,
	claimStatus: string,
	title: string,
	mangaName: string,
	useFullOverride?: boolean
): Promise<void> {
	const useFull = useFullOverride ?? Boolean(draft.use_full)
	const sourcePhotoKey = useFull && draft.full_key ? draft.full_key : draft.crop_key
	const sourceThumbKey = useFull && draft.full_thumb_key ? draft.full_thumb_key : draft.crop_thumb_key

	let shotSaved = false
	try {
		const [photoObj, thumbObj] = await Promise.all([
			env.MY_BUCKET.get(sourcePhotoKey),
			env.MY_BUCKET.get(sourceThumbKey),
		])
		if (!photoObj || !thumbObj) {
			throw new Error(`Draft media missing in R2 for draft ${draft.id}`)
		}

		const [photoBytes, thumbBytes] = await Promise.all([
			photoObj.arrayBuffer(),
			thumbObj.arrayBuffer(),
		])

		const finalPhotoKey = `${draft.id}.${draft.file_ext}`
		const finalThumbKey = `${draft.id}.th.${draft.file_ext}`
		const contentType = photoObj.httpMetadata?.contentType ?? `image/${draft.file_ext}`

		await Promise.all([
			env.MY_BUCKET.put(finalPhotoKey, photoBytes, { httpMetadata: { contentType } }),
			env.MY_BUCKET.put(finalThumbKey, thumbBytes, { httpMetadata: { contentType } }),
		])

		const { photoUrl, thumbnailUrl } = buildPublicUrls(draft.id, draft.file_ext)
		await saveShot(env.DB, env.MANGA_LIST, {
			id: draft.id,
			title,
			mangaName,
			photoUrl,
			thumbnailUrl,
		})
		shotSaved = true

		await env.DB.prepare("UPDATE draft_mangashot SET status = 'approved' WHERE id = ? AND status = ?")
			.bind(draft.id, claimStatus)
			.run()
	} catch (error) {
		if (!shotSaved) {
			await env.DB.prepare("UPDATE draft_mangashot SET status = 'pending' WHERE id = ? AND status = ?")
				.bind(draft.id, claimStatus)
				.run()
		}
		throw error
	}

	await deleteDraftObjects(env.MY_BUCKET, [
		draft.crop_key,
		draft.crop_thumb_key,
		draft.full_key,
		draft.full_thumb_key,
	])
}

export async function handleDraftIngest(request: Request, env: Env, bot: Bot): Promise<Response> {
	if (!env.INGEST_API_TOKEN || !env.OWNER_CHAT_ID) {
		return Response.json(
			{ error: 'INGEST_API_TOKEN and OWNER_CHAT_ID must be configured' },
			{ status: 503 }
		)
	}

	if (!(await verifyBearerToken(request, env.INGEST_API_TOKEN))) {
		return Response.json({ error: 'Unauthorized' }, { status: 401 })
	}

	const form = await request.formData()
	const rawTitle = form.get('title')
	const rawSourceUuid = form.get('source_uuid')
	const rawTag = form.get('tag')
	const cropImage = form.get('crop_image')
	const cropThumb = form.get('crop_thumb')
	const fullImage = form.get('full_image')
	const fullThumb = form.get('full_thumb')

	const title = typeof rawTitle === 'string' ? rawTitle.trim() : ''
	const sourceUuid = typeof rawSourceUuid === 'string' && rawSourceUuid.trim() ? rawSourceUuid.trim() : null
	const suggestedTag = typeof rawTag === 'string' && normalizeTag(rawTag) ? normalizeTag(rawTag) : null

	if (!title) {
		return Response.json({ error: 'Missing required field: title' }, { status: 400 })
	}
	if (!(cropImage instanceof File) || !(cropThumb instanceof File)) {
		return Response.json({ error: 'Missing required files: crop_image and crop_thumb' }, { status: 400 })
	}
	const hasFullImage = fullImage instanceof File
	const hasFullThumb = fullThumb instanceof File
	if (hasFullImage !== hasFullThumb) {
		return Response.json({ error: 'full_image and full_thumb must be provided together' }, { status: 400 })
	}

	if (sourceUuid) {
		const existingResponse = await resolveExistingSourceUuid(env, sourceUuid)
		if (existingResponse) {
			return existingResponse
		}
	}

	const id = crypto.randomUUID().replace(/-/g, '')
	const fileExt = resolveExtension(cropImage.type)
	const contentType = cropImage.type || `image/${fileExt}`

	const cropKey = `drafts/${id}.${fileExt}`
	const cropThumbKey = `drafts/${id}.th.${fileExt}`
	const fullKey = hasFullImage ? `drafts/${id}.full.${fileExt}` : null
	const fullThumbKey = hasFullThumb ? `drafts/${id}.full.th.${fileExt}` : null

	const recentTags = await listRecentTags(env.DB, 4)
	const quickTags: string[] = []
	if (suggestedTag) {
		quickTags.push(suggestedTag)
	}
	for (const tag of recentTags) {
		if (!quickTags.includes(tag) && quickTags.length < 4) {
			quickTags.push(tag)
		}
	}

	const uploads: Array<Promise<unknown>> = [
		env.MY_BUCKET.put(cropKey, await cropImage.arrayBuffer(), { httpMetadata: { contentType } }),
		env.MY_BUCKET.put(cropThumbKey, await cropThumb.arrayBuffer(), { httpMetadata: { contentType } }),
	]
	if (hasFullImage && hasFullThumb && fullKey && fullThumbKey) {
		uploads.push(
			env.MY_BUCKET.put(fullKey, await fullImage.arrayBuffer(), { httpMetadata: { contentType } }),
			env.MY_BUCKET.put(fullThumbKey, await fullThumb.arrayBuffer(), { httpMetadata: { contentType } })
		)
	}
	await Promise.all(uploads)

	try {
		await env.DB.prepare(
			`INSERT INTO draft_mangashot
			 (id, source_uuid, suggested_title, suggested_tag, quick_tags, crop_key, crop_thumb_key, full_key, full_thumb_key, file_ext, use_full, status)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'creating')`
		)
			.bind(
				id,
				sourceUuid,
				title,
				suggestedTag,
				JSON.stringify(quickTags),
				cropKey,
				cropThumbKey,
				fullKey,
				fullThumbKey,
				fileExt
			)
			.run()
	} catch (error) {
		await deleteDraftObjects(env.MY_BUCKET, [cropKey, cropThumbKey, fullKey, fullThumbKey])
		if (sourceUuid) {
			const existingResponse = await resolveExistingSourceUuid(env, sourceUuid)
			if (existingResponse) {
				return existingResponse
			}
		}
		throw error
	}

	const caption = buildDraftCaption(title, suggestedTag, false)
	const keyboard = buildDraftKeyboard(id, quickTags, Boolean(fullKey), false)

	let sentMessageId: number
	try {
		const sent = await bot.api.sendPhoto(env.OWNER_CHAT_ID, buildPublicUrl(cropKey), {
			caption,
			reply_markup: keyboard,
		})
		sentMessageId = sent.message_id
	} catch (error) {
		await env.DB.prepare("DELETE FROM draft_mangashot WHERE id = ? AND status = 'creating'").bind(id).run()
		await deleteDraftObjects(env.MY_BUCKET, [cropKey, cropThumbKey, fullKey, fullThumbKey])
		throw error
	}

	await env.DB.prepare(
		"UPDATE draft_mangashot SET status = 'pending', telegram_chat_id = ?, telegram_message_id = ? WHERE id = ? AND status = 'creating'"
	)
		.bind(env.OWNER_CHAT_ID, sentMessageId, id)
		.run()

	return Response.json(
		{
			id,
			status: 'pending',
			telegram_message_id: sentMessageId,
			deduplicated: false,
		},
		{ status: 201 }
	)
}

function isOwner(ctx: Context, env: Env): boolean {
	if (!env.OWNER_CHAT_ID) return false
	return String(ctx.from?.id ?? '') === env.OWNER_CHAT_ID
}

export async function handleDraftCallback(ctx: Context, env: Env): Promise<void> {
	const data = ctx.callbackQuery?.data
	if (!data || !data.startsWith('d:')) return

	if (!isOwner(ctx, env)) {
		await ctx.answerCallbackQuery({ text: '无权操作该草稿', show_alert: true })
		return
	}

	const parts = data.split(':')
	const action = parts[1]
	const draftId = parts[2]
	if (!draftId) {
		await ctx.answerCallbackQuery({ text: '无效的草稿操作' })
		return
	}

	if (action === 't') {
		const idx = Number.parseInt(parts[3] ?? '', 10)
		const variantOverride = parts[4] === '1' ? true : parts[4] === '0' ? false : undefined
		const previewDraft = await env.DB.prepare(
			`SELECT quick_tags FROM draft_mangashot WHERE id = ? AND ${STALE_CLAIM_CONDITION}`
		)
			.bind(draftId)
			.first<{ quick_tags: string }>()
		if (!previewDraft) {
			await ctx.answerCallbackQuery({ text: '这条草稿已处理过啦' })
			return
		}
		const tag = Number.isInteger(idx) ? parseQuickTags(previewDraft.quick_tags)[idx] : undefined
		if (!tag) {
			await ctx.answerCallbackQuery({ text: '标签选项已失效，请直接回复 #漫画名' })
			return
		}

		const claimed = await claimDraftForApproval(env.DB, draftId)
		if (!claimed) {
			await ctx.answerCallbackQuery({ text: '这条草稿已处理过啦' })
			return
		}

		const caption = `${claimed.draft.suggested_title} #${tag}`
		await approveClaimedDraft(env, claimed.draft, claimed.claimStatus, claimed.draft.suggested_title, tag, variantOverride)
		await ctx.editMessageCaption({
			caption: `✅ 已入库\n${caption}\nID: ${claimed.draft.id}`,
			reply_markup: { inline_keyboard: [] },
		})
		await ctx.answerCallbackQuery({ text: `已入库 #${tag}` })
		return
	}

	if (action === 'v') {
		const draft = await env.DB.prepare("SELECT * FROM draft_mangashot WHERE id = ? AND status = 'pending'")
			.bind(draftId)
			.first<DraftRow>()
		if (!draft) {
			await ctx.answerCallbackQuery({ text: '这条草稿已处理过啦' })
			return
		}
		if (!draft.full_key) {
			await ctx.answerCallbackQuery({ text: '这条草稿没有整页备选图' })
			return
		}

		const requestedUseFull = parts[3] === '1' ? 1 : parts[3] === '0' ? 0 : draft.use_full ? 0 : 1
		const prevUseFull = draft.use_full
		const updated = await env.DB.prepare(
			"UPDATE draft_mangashot SET use_full = ? WHERE id = ? AND status = 'pending' RETURNING id"
		)
			.bind(requestedUseFull, draft.id)
			.first<{ id: string }>()
		if (!updated) {
			await ctx.answerCallbackQuery({ text: '这条草稿已处理过啦' })
			return
		}

		const quickTags = parseQuickTags(draft.quick_tags)
		const nextKey = requestedUseFull ? draft.full_key : draft.crop_key
		const nextCaption = buildDraftCaption(draft.suggested_title, draft.suggested_tag, Boolean(requestedUseFull))
		const nextKeyboard = buildDraftKeyboard(draft.id, quickTags, true, Boolean(requestedUseFull))

		try {
			await ctx.editMessageMedia(
				{
					type: 'photo',
					media: buildPublicUrl(nextKey),
					caption: nextCaption,
				},
				{ reply_markup: nextKeyboard }
			)
		} catch (error) {
			await env.DB.prepare(
				"UPDATE draft_mangashot SET use_full = ? WHERE id = ? AND status = 'pending' AND use_full = ?"
			)
				.bind(prevUseFull, draft.id, requestedUseFull)
				.run()
			throw error
		}

		await ctx.answerCallbackQuery({ text: requestedUseFull ? '已切换为整页原图' : '已切换为裁剪单格' })
		return
	}

	if (action === 'x') {
		const claimed = await env.DB.prepare(
			`UPDATE draft_mangashot SET status = 'skipped' WHERE id = ? AND ${STALE_CLAIM_CONDITION} RETURNING *`
		)
			.bind(draftId)
			.first<DraftRow>()
		if (!claimed) {
			await ctx.answerCallbackQuery({ text: '这条草稿已处理过啦' })
			return
		}

		await deleteDraftObjects(env.MY_BUCKET, [
			claimed.crop_key,
			claimed.crop_thumb_key,
			claimed.full_key,
			claimed.full_thumb_key,
		])
		await ctx.editMessageCaption({
			caption: `🗑 已跳过\n${claimed.suggested_title}`,
			reply_markup: { inline_keyboard: [] },
		})
		await ctx.answerCallbackQuery({ text: '已跳过' })
	}
}

export async function handleDraftReply(ctx: Context, env: Env): Promise<void> {
	const replyToId = ctx.message?.reply_to_message?.message_id
	const text = ctx.message?.text?.trim()
	const chatId = ctx.chat?.id
	if (!replyToId || !text || !chatId || text.startsWith('/')) return
	if (!isOwner(ctx, env)) return

	const draft = await env.DB.prepare(
		`SELECT * FROM draft_mangashot WHERE telegram_chat_id = ? AND telegram_message_id = ? AND ${STALE_CLAIM_CONDITION}`
	)
		.bind(String(chatId), replyToId)
		.first<DraftRow>()

	if (!draft) return

	const hashIndex = text.indexOf('#')
	if (hashIndex === -1) {
		await ctx.reply('请带上 #漫画名，例如直接回复「#咒术回战」或「新标题 #咒术回战」')
		return
	}

	const customTitle = text.slice(0, hashIndex).trim()
	const tagPart = text.slice(hashIndex + 1).trim()
	if (!tagPart) {
		await ctx.reply('标签不能为空哦，请回复「#漫画名」或「新标题 #漫画名」')
		return
	}

	const claimed = await claimDraftForApproval(env.DB, draft.id)
	if (!claimed) {
		await ctx.reply('这条草稿已处理过啦')
		return
	}

	const finalTitle = customTitle || claimed.draft.suggested_title
	const mangaName = normalizeTag(tagPart)
	const caption = `${finalTitle} #${mangaName}`

	await approveClaimedDraft(env, claimed.draft, claimed.claimStatus, finalTitle, mangaName)

	await ctx.api.editMessageCaption(chatId, replyToId, {
		caption: `✅ 已入库\n${caption}\nID: ${claimed.draft.id}`,
		reply_markup: { inline_keyboard: [] },
	})
	await ctx.reply(`✅ 已入库：${caption}\nID: ${claimed.draft.id}`)
}
