import { Bot, Context, webhookCallback } from 'grammy'
import { handleInlineQuery } from './handlers/inlineQuery'
import { handleDocument } from './handlers/document'
import { handleDelete } from './handlers/delete'
import {
	handleDraftCallback,
	handleDraftIngest,
	handleDraftReply,
} from './handlers/drafts'
import {
	handleListMangas,
	handleListMangashots,
	handlePublicCorsPreflight,
} from './handlers/publicApi'

// Environment interface to hold required environment variables
export interface Env {
	TELEGRAM_BOT_TOKEN: string
	TELEGRAM_BOT_INFO: string
	MANGA_LIST: KVNamespace
	MY_BUCKET: R2Bucket
	DB: D1Database
	INGEST_API_TOKEN?: string
	OWNER_CHAT_ID?: string
	TELEGRAM_WEBHOOK_SECRET?: string
}

function createBot(env: Env): Bot {
	const bot = new Bot(env.TELEGRAM_BOT_TOKEN, { botInfo: JSON.parse(env.TELEGRAM_BOT_INFO) })

	bot.command("start", async (ctx: Context) => {
		const chatIdHint = ctx.chat?.id ? `\nChat ID: ${ctx.chat.id}` : ""
		await ctx.reply(`嗨嗨~ 世界，你好呀！(｡♥‿♥｡)${chatIdHint}`)
	})
	bot.command("delete", (ctx: Context) => handleDelete(ctx, env))

	bot.on("inline_query", (ctx: Context) => handleInlineQuery(ctx, env))
	bot.on("message:document", (ctx: Context) => handleDocument(ctx, env))
	bot.on("callback_query:data", (ctx: Context) => handleDraftCallback(ctx, env))
	bot.on("message:text", (ctx: Context) => handleDraftReply(ctx, env))

	return bot
}

// Main export function to handle incoming requests
export default {
	async fetch(request: Request, env: Env, _ctx: ExecutionContext): Promise<Response> {
		const url = new URL(request.url)

		if (request.method === 'OPTIONS' && (url.pathname === '/api/mangas' || url.pathname === '/api/mangashots')) {
			return handlePublicCorsPreflight()
		}
		if (request.method === 'GET' && url.pathname === '/api/mangas') {
			return handleListMangas(env)
		}
		if (request.method === 'GET' && url.pathname === '/api/mangashots') {
			return handleListMangashots(request, env)
		}

		const bot = createBot(env)

		if (request.method === 'POST' && url.pathname === '/api/drafts') {
			return handleDraftIngest(request, env, bot)
		}

		return webhookCallback(bot, "cloudflare-mod", {
			secretToken: env.TELEGRAM_WEBHOOK_SECRET,
		})(request)
	}
}
