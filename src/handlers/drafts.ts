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
	const keyboard = new InlineKeyboard()
	for (let i = 0; i < quickTags.length; i += 1) {
		keyboard.text(`#${quickTags[i]}`, `d:t:${draftId}:${i}`)
		if (i % 2 === 1 && i < quickTags.length - 1) {
			keyboard.row()
		}
	}
	if (quickTags.length > 0) {
		keyboard.row()
	}
	if (hasFullVariant) {
		keyboard.text(useFull ? '✂️ 换回单格' : '🖼 换用整页', `d:v:${draftId}`)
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
	if (present.length > 0) {
		await bucket.delete(present)
	}
}

async function approveDraft(
	env: Env,
	draft: DraftRow,
	title: string,
	caption: string
): Promise<void> {
	const sourcePhotoKey = draft.use_full && draft.full_key ? draft.full_key : draft.crop_key
	const sourceThumbKey = draft.use_full && draft.full_thumb_key ? draft.full_thumb_key : draft.crop_thumb_key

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
		photoUrl,
		thumbnailUrl,
		caption,
	})

	await env.DB.prepare("UPDATE draft_mangashot SET status = 'approved' WHERE id = ?")
		.bind(draft.id)
		.run()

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
		const existing = await env.DB.prepare('SELECT id, status FROM draft_mangashot WHERE source_uuid = ?')
			.bind(sourceUuid)
			.first<{ id: string; status: string }>()
		if (existing) {
			return Response.json({
				id: existing.id,
				status: existing.status,
				deduplicated: true,
			})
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
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'pending')`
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
			const existing = await env.DB.prepare('SELECT id, status FROM draft_mangashot WHERE source_uuid = ?')
				.bind(sourceUuid)
				.first<{ id: string; status: string }>()
			if (existing) {
				return Response.json({
					id: existing.id,
					status: existing.status,
					deduplicated: true,
				})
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
		await env.DB.prepare('DELETE FROM draft_mangashot WHERE id = ?').bind(id).run()
		await deleteDraftObjects(env.MY_BUCKET, [cropKey, cropThumbKey, fullKey, fullThumbKey])
		throw error
	}

	await env.DB.prepare(
		'UPDATE draft_mangashot SET telegram_chat_id = ?, telegram_message_id = ? WHERE id = ?'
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

	const draft = await env.DB.prepare('SELECT * FROM draft_mangashot WHERE id = ?')
		.bind(draftId)
		.first<DraftRow>()

	if (!draft || draft.status !== 'pending') {
		await ctx.answerCallbackQuery({ text: '这条草稿已处理过啦' })
		return
	}

	const quickTags = parseQuickTags(draft.quick_tags)

	if (action === 't') {
		const idx = Number.parseInt(parts[3] ?? '', 10)
		const tag = Number.isInteger(idx) ? quickTags[idx] : undefined
		if (!tag) {
			await ctx.answerCallbackQuery({ text: '标签选项已失效，请直接回复 #漫画名' })
			return
		}
		const caption = `${draft.suggested_title} #${tag}`
		await approveDraft(env, draft, draft.suggested_title, caption)
		await ctx.editMessageCaption({
			caption: `✅ 已入库\n${caption}\nID: ${draft.id}`,
			reply_markup: { inline_keyboard: [] },
		})
		await ctx.answerCallbackQuery({ text: `已入库 #${tag}` })
		return
	}

	if (action === 'v') {
		if (!draft.full_key) {
			await ctx.answerCallbackQuery({ text: '这条草稿没有整页备选图' })
			return
		}
		const nextUseFull = draft.use_full ? 0 : 1
		await env.DB.prepare('UPDATE draft_mangashot SET use_full = ? WHERE id = ?')
			.bind(nextUseFull, draft.id)
			.run()

		const nextKey = nextUseFull ? draft.full_key : draft.crop_key
		const nextCaption = buildDraftCaption(draft.suggested_title, draft.suggested_tag, Boolean(nextUseFull))
		const nextKeyboard = buildDraftKeyboard(draft.id, quickTags, true, Boolean(nextUseFull))

		await ctx.editMessageMedia(
			{
				type: 'photo',
				media: buildPublicUrl(nextKey),
				caption: nextCaption,
			},
			{ reply_markup: nextKeyboard }
		)
		await ctx.answerCallbackQuery({ text: nextUseFull ? '已切换为整页原图' : '已切换为裁剪单格' })
		return
	}

	if (action === 'x') {
		await env.DB.prepare("UPDATE draft_mangashot SET status = 'skipped' WHERE id = ?")
			.bind(draft.id)
			.run()
		await deleteDraftObjects(env.MY_BUCKET, [
			draft.crop_key,
			draft.crop_thumb_key,
			draft.full_key,
			draft.full_thumb_key,
		])
		await ctx.editMessageCaption({
			caption: `🗑 已跳过\n${draft.suggested_title}`,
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
		"SELECT * FROM draft_mangashot WHERE telegram_chat_id = ? AND telegram_message_id = ? AND status = 'pending'"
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

	const finalTitle = customTitle || draft.suggested_title
	const caption = `${finalTitle} #${tagPart}`

	await approveDraft(env, draft, finalTitle, caption)

	await ctx.api.editMessageCaption(chatId, replyToId, {
		caption: `✅ 已入库\n${caption}\nID: ${draft.id}`,
		reply_markup: { inline_keyboard: [] },
	})
	await ctx.reply(`✅ 已入库：${caption}\nID: ${draft.id}`)
}
