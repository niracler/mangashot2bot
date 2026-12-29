import { env, createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker, { Env } from "../src/index";

interface TelegramCall {
	method: string;
	body: Record<string, unknown>;
}

const SCHEMA_STATEMENTS = [
	`CREATE TABLE IF NOT EXISTS mangashot (
		id VARCHAR(255) PRIMARY KEY,
		title TEXT NOT NULL,
		manga_name TEXT NOT NULL,
		photo_url TEXT NOT NULL,
		thumbnail_url TEXT NOT NULL,
		created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
		updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
	)`,
	`CREATE TABLE IF NOT EXISTS draft_mangashot (
		id VARCHAR(255) PRIMARY KEY,
		source_uuid TEXT UNIQUE,
		suggested_title TEXT NOT NULL,
		suggested_tag TEXT,
		quick_tags TEXT NOT NULL DEFAULT '[]',
		crop_key TEXT NOT NULL,
		crop_thumb_key TEXT NOT NULL,
		full_key TEXT,
		full_thumb_key TEXT,
		file_ext TEXT NOT NULL DEFAULT 'jpeg',
		use_full INTEGER NOT NULL DEFAULT 0,
		telegram_chat_id TEXT,
		telegram_message_id INTEGER,
		status TEXT NOT NULL DEFAULT 'pending',
		created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
		updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
	)`,
	`CREATE TRIGGER IF NOT EXISTS update_updated_at
	AFTER UPDATE ON mangashot
	BEGIN
		UPDATE mangashot SET updated_at = CURRENT_TIMESTAMP WHERE rowid = NEW.rowid;
	END`,
	`CREATE TRIGGER IF NOT EXISTS update_draft_mangashot_updated_at
	AFTER UPDATE ON draft_mangashot
	BEGIN
		UPDATE draft_mangashot SET updated_at = CURRENT_TIMESTAMP WHERE rowid = NEW.rowid;
	END`,
];

function makeEnv(overrides: Partial<Env> = {}): Env {
	const base = env as unknown as Env;
	return {
		...base,
		TELEGRAM_BOT_TOKEN: "123456:TEST_TOKEN",
		INGEST_API_TOKEN: "super-secret-ingest-token",
		OWNER_CHAT_ID: "99887766",
		...overrides,
	};
}

async function callWorker(request: Request, testEnv: Env): Promise<Response> {
	const ctx = createExecutionContext();
	const response = await worker.fetch(request, testEnv, ctx);
	await waitOnExecutionContext(ctx);
	return response;
}

function makeDraftForm(options: {
	title?: string;
	sourceUuid?: string;
	tag?: string;
	includeFull?: boolean;
} = {}): FormData {
	const form = new FormData();
	if (options.title !== undefined) {
		form.set("title", options.title);
	}
	if (options.sourceUuid !== undefined) {
		form.set("source_uuid", options.sourceUuid);
	}
	if (options.tag !== undefined) {
		form.set("tag", options.tag);
	}
	form.set("crop_image", new File([new Uint8Array([1, 2, 3, 4])], "crop.jpg", { type: "image/jpeg" }));
	form.set("crop_thumb", new File([new Uint8Array([5, 6])], "crop.th.jpg", { type: "image/jpeg" }));
	if (options.includeFull) {
		form.set("full_image", new File([new Uint8Array([9, 8, 7, 6, 5])], "full.jpg", { type: "image/jpeg" }));
		form.set("full_thumb", new File([new Uint8Array([9, 9])], "full.th.jpg", { type: "image/jpeg" }));
	}
	return form;
}

describe("mangashot2bot draft review and query flow", () => {
	let telegramCalls: TelegramCall[];
	let nextMessageId: number;
	let failEditMedia: boolean;

	beforeEach(async () => {
		telegramCalls = [];
		nextMessageId = 100;
		failEditMedia = false;

		const testEnv = makeEnv();
		for (const sql of SCHEMA_STATEMENTS) {
			await testEnv.DB.prepare(sql).run();
		}
		await testEnv.DB.prepare("DELETE FROM mangashot").run();
		await testEnv.DB.prepare("DELETE FROM draft_mangashot").run();
		await testEnv.MANGA_LIST.delete("manga_list_cache");

		vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (!url.startsWith("https://api.telegram.org/bot")) {
				throw new Error(`Unexpected outbound fetch: ${url}`);
			}
			const method = url.split("/").pop() ?? "";
			if (method === "editMessageMedia" && failEditMedia) {
				return Response.json(
					{ ok: false, error_code: 400, description: "Bad Request: failed to get HTTP URL content" },
					{ status: 400 }
				);
			}
			const bodyText = typeof init?.body === "string" ? init.body : "{}";
			const body = JSON.parse(bodyText) as Record<string, unknown>;
			telegramCalls.push({ method, body });

			if (method === "sendPhoto" || method === "sendMessage") {
				const messageId = nextMessageId++;
				return Response.json({
					ok: true,
					result: {
						message_id: messageId,
						date: 1700000000,
						chat: { id: Number(body.chat_id ?? 99887766), type: "private" },
					},
				});
			}

			return Response.json({ ok: true, result: true });
		});
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("rejects unauthorized or unconfigured draft ingest requests", async () => {
		const unconfiguredEnv = makeEnv({ INGEST_API_TOKEN: undefined, OWNER_CHAT_ID: undefined });
		const res503 = await callWorker(
			new Request("https://bot.example/api/drafts", { method: "POST", body: makeDraftForm({ title: "测试" }) }),
			unconfiguredEnv
		);
		expect(res503.status).toBe(503);

		const testEnv = makeEnv();
		const res401 = await callWorker(
			new Request("https://bot.example/api/drafts", {
				method: "POST",
				headers: { Authorization: "Bearer wrong-token" },
				body: makeDraftForm({ title: "测试" }),
			}),
			testEnv
		);
		expect(res401.status).toBe(401);

		const res400 = await callWorker(
			new Request("https://bot.example/api/drafts", {
				method: "POST",
				headers: { Authorization: "Bearer super-secret-ingest-token" },
				body: makeDraftForm({}),
			}),
			testEnv
		);
		expect(res400.status).toBe(400);
	});

	it("deduplicates by source_uuid, toggles full page, and approves via recent tag button", async () => {
		const testEnv = makeEnv();
		await testEnv.DB.prepare(
			"INSERT INTO mangashot (id, title, manga_name, photo_url, thumbnail_url, updated_at) VALUES (?, ?, ?, ?, ?, ?)"
		)
			.bind("old1", "我预判了你的预判", "咒术回战", "https://mangashot.niracler.com/old1.jpeg", "https://mangashot.niracler.com/old1.th.jpeg", "2026-12-27 10:00:00")
			.run();
		await testEnv.DB.prepare(
			"INSERT INTO mangashot (id, title, manga_name, photo_url, thumbnail_url, updated_at) VALUES (?, ?, ?, ?, ?, ?)"
		)
			.bind("old2", "很好，这样就对了", "不死不幸", "https://mangashot.niracler.com/old2.jpeg", "https://mangashot.niracler.com/old2.th.jpeg", "2026-12-26 10:00:00")
			.run();
		await testEnv.MANGA_LIST.put("manga_list_cache", JSON.stringify({ timestamp: Date.now(), data: [] }));

		const ingestReq = () =>
			new Request("https://bot.example/api/drafts", {
				method: "POST",
				headers: { Authorization: "Bearer super-secret-ingest-token" },
				body: makeDraftForm({
					title: "没有色情的世界就没有未来",
					sourceUuid: "UUID-ABC-123",
					includeFull: true,
				}),
			});

		const firstRes = await callWorker(ingestReq(), testEnv);
		expect(firstRes.status).toBe(201);
		const created = (await firstRes.json()) as { id: string; deduplicated: boolean; telegram_message_id: number };
		expect(created.deduplicated).toBe(false);
		expect(created.telegram_message_id).toBe(100);
		expect(telegramCalls).toHaveLength(1);
		expect(telegramCalls[0].method).toBe("sendPhoto");

		// Second ingest with same source_uuid must deduplicate without calling Telegram again
		const dupRes = await callWorker(ingestReq(), testEnv);
		expect(dupRes.status).toBe(200);
		const dupBody = (await dupRes.json()) as { id: string; deduplicated: boolean };
		expect(dupBody.id).toBe(created.id);
		expect(dupBody.deduplicated).toBe(true);
		expect(telegramCalls).toHaveLength(1);

		// Toggle to full page variant
		const toggleUpdate = {
			update_id: 1,
			callback_query: {
				id: "cb-toggle",
				from: { id: 99887766, is_bot: false, first_name: "Owner" },
				chat_instance: "inst-1",
				message: {
					message_id: 100,
					date: 1700000001,
					chat: { id: 99887766, type: "private" },
				},
				data: `d:v:${created.id}:1`,
			},
		};
		const toggleRes = await callWorker(
			new Request("https://bot.example/", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(toggleUpdate),
			}),
			testEnv
		);
		expect(toggleRes.status).toBe(200);
		const editMediaCall = telegramCalls.find((c) => c.method === "editMessageMedia");
		expect(editMediaCall).toBeDefined();
		expect((editMediaCall?.body.media as { media: string }).media).toContain(`drafts/${created.id}.full.jpeg`);

		// Approve with first quick tag button (#咒术回战) on full variant
		const approveUpdate = {
			update_id: 2,
			callback_query: {
				id: "cb-approve",
				from: { id: 99887766, is_bot: false, first_name: "Owner" },
				chat_instance: "inst-1",
				message: {
					message_id: 100,
					date: 1700000002,
					chat: { id: 99887766, type: "private" },
				},
				data: `d:t:${created.id}:0:1`,
			},
		};
		const approveRes = await callWorker(
			new Request("https://bot.example/", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(approveUpdate),
			}),
			testEnv
		);
		expect(approveRes.status).toBe(200);

		// Verify promoted R2 bytes match full_image (since we toggled to full) and drafts were cleaned
		const finalPhoto = await testEnv.MY_BUCKET.get(`${created.id}.jpeg`);
		expect(finalPhoto).not.toBeNull();
		expect(Array.from(new Uint8Array(await finalPhoto!.arrayBuffer()))).toEqual([9, 8, 7, 6, 5]);
		expect(await testEnv.MY_BUCKET.get(`drafts/${created.id}.jpeg`)).toBeNull();
		expect(await testEnv.MY_BUCKET.get(`drafts/${created.id}.full.jpeg`)).toBeNull();

		// Verify D1 record and KV cache invalidation
		const savedRow = await testEnv.DB.prepare("SELECT title, manga_name FROM mangashot WHERE id = ?")
			.bind(created.id)
			.first<{ title: string; manga_name: string }>();
		expect(savedRow).toEqual({
			title: "没有色情的世界就没有未来",
			manga_name: "咒术回战",
		});
		expect(await testEnv.MANGA_LIST.get("manga_list_cache")).toBeNull();

		// Verify inline keyboard was explicitly cleared
		const editCaptionCall = telegramCalls.find((c) => c.method === "editMessageCaption");
		expect(editCaptionCall?.body.reply_markup).toEqual({ inline_keyboard: [] });
	});

	it("approves draft via reply #tag, supports inline search by tag, and clears cache on /delete reply", async () => {
		const testEnv = makeEnv();
		const res = await callWorker(
			new Request("https://bot.example/api/drafts", {
				method: "POST",
				headers: { Authorization: "Bearer super-secret-ingest-token" },
				body: makeDraftForm({
					title: "不准对我的同伴出手",
					sourceUuid: "UUID-REPLY-1",
				}),
			}),
			testEnv
		);
		const created = (await res.json()) as { id: string; telegram_message_id: number };

		// Reply with only #manga_name -> keeps suggested_title
		const replyUpdate = {
			update_id: 10,
			message: {
				message_id: 200,
				date: 1700000010,
				chat: { id: 99887766, type: "private" },
				from: { id: 99887766, is_bot: false, first_name: "Owner" },
				text: "#新追漫画",
				reply_to_message: {
					message_id: created.telegram_message_id,
					date: 1700000000,
					chat: { id: 99887766, type: "private" },
				},
			},
		};
		const replyRes = await callWorker(
			new Request("https://bot.example/", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(replyUpdate),
			}),
			testEnv
		);
		expect(replyRes.status).toBe(200);

		const saved = await testEnv.DB.prepare("SELECT title, manga_name FROM mangashot WHERE id = ?")
			.bind(created.id)
			.first<{ title: string; manga_name: string }>();
		expect(saved).toEqual({
			title: "不准对我的同伴出手",
			manga_name: "新追漫画",
		});

		// Inline query searching by #tag (caption) should match and populate cache
		const inlineUpdate = {
			update_id: 11,
			inline_query: {
				id: "iq-1",
				from: { id: 99887766, is_bot: false, first_name: "Owner" },
				query: "新追漫画",
				offset: "",
			},
		};
		const inlineRes = await callWorker(
			new Request("https://bot.example/", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(inlineUpdate),
			}),
			testEnv
		);
		expect(inlineRes.status).toBe(200);
		const answerCall = telegramCalls.find((c) => c.method === "answerInlineQuery");
		const results = answerCall?.body.results as Array<{ id: string }>;
		expect(results.map((r) => r.id)).toEqual([created.id]);
		expect(await testEnv.MANGA_LIST.get("manga_list_cache")).not.toBeNull();

		// /delete replying to approved draft caption containing "ID: <id>" deletes shot and clears KV cache
		const deleteUpdate = {
			update_id: 12,
			message: {
				message_id: 201,
				date: 1700000012,
				chat: { id: 99887766, type: "private" },
				from: { id: 99887766, is_bot: false, first_name: "Owner" },
				text: "/delete",
				entities: [{ offset: 0, length: 7, type: "bot_command" }],
				reply_to_message: {
					message_id: created.telegram_message_id,
					date: 1700000000,
					chat: { id: 99887766, type: "private" },
					caption: `✅ 已入库\n不准对我的同伴出手 #新追漫画\nID: ${created.id}`,
				},
			},
		};
		const delRes = await callWorker(
			new Request("https://bot.example/", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(deleteUpdate),
			}),
			testEnv
		);
		expect(delRes.status).toBe(200);
		expect(await testEnv.DB.prepare("SELECT id FROM mangashot WHERE id = ?").bind(created.id).first()).toBeNull();
		expect(await testEnv.MANGA_LIST.get("manga_list_cache")).toBeNull();
	});

	it("blocks non-owner callbacks and cleans R2 objects when owner skips a draft", async () => {
		const testEnv = makeEnv();
		const res = await callWorker(
			new Request("https://bot.example/api/drafts", {
				method: "POST",
				headers: { Authorization: "Bearer super-secret-ingest-token" },
				body: makeDraftForm({
					title: "跳过测试",
					sourceUuid: "UUID-SKIP-1",
				}),
			}),
			testEnv
		);
		const created = (await res.json()) as { id: string; telegram_message_id: number };

		// Stranger tries to skip
		await callWorker(
			new Request("https://bot.example/", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					update_id: 20,
					callback_query: {
						id: "cb-stranger",
						from: { id: 111111, is_bot: false, first_name: "Stranger" },
						chat_instance: "inst-x",
						message: {
							message_id: created.telegram_message_id,
							date: 1700000020,
							chat: { id: 99887766, type: "private" },
						},
						data: `d:x:${created.id}`,
					},
				}),
			}),
			testEnv
		);
		const stillPending = await testEnv.DB.prepare("SELECT status FROM draft_mangashot WHERE id = ?")
			.bind(created.id)
			.first<{ status: string }>();
		expect(stillPending?.status).toBe("pending");

		// Owner skips
		await callWorker(
			new Request("https://bot.example/", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					update_id: 21,
					callback_query: {
						id: "cb-owner-skip",
						from: { id: 99887766, is_bot: false, first_name: "Owner" },
						chat_instance: "inst-x",
						message: {
							message_id: created.telegram_message_id,
							date: 1700000021,
							chat: { id: 99887766, type: "private" },
						},
						data: `d:x:${created.id}`,
					},
				}),
			}),
			testEnv
		);
		const skipped = await testEnv.DB.prepare("SELECT status FROM draft_mangashot WHERE id = ?")
			.bind(created.id)
			.first<{ status: string }>();
		expect(skipped?.status).toBe("skipped");
		expect(await testEnv.MY_BUCKET.get(`drafts/${created.id}.jpeg`)).toBeNull();
	});

	it("returns 409 for in-flight creating draft, keeps use_full unchanged on editMessageMedia failure, and matches trailing ID on /delete", async () => {
		const testEnv = makeEnv();

		// 1. In-flight 'creating' draft must return 409 rather than false deduplicated 200
		await testEnv.DB.prepare(
			`INSERT INTO draft_mangashot
			 (id, source_uuid, suggested_title, crop_key, crop_thumb_key, status)
			 VALUES (?, ?, ?, ?, ?, 'creating')`
		)
			.bind("inflight1", "UUID-INFLIGHT", "测试", "drafts/inflight1.jpeg", "drafts/inflight1.th.jpeg")
			.run();

		const conflictRes = await callWorker(
			new Request("https://bot.example/api/drafts", {
				method: "POST",
				headers: { Authorization: "Bearer super-secret-ingest-token" },
				body: makeDraftForm({ title: "测试", sourceUuid: "UUID-INFLIGHT" }),
			}),
			testEnv
		);
		expect(conflictRes.status).toBe(409);

		// 2. editMessageMedia failure must not mutate use_full in D1
		const createRes = await callWorker(
			new Request("https://bot.example/api/drafts", {
				method: "POST",
				headers: { Authorization: "Bearer super-secret-ingest-token" },
				body: makeDraftForm({ title: "切图失败回滚", sourceUuid: "UUID-EDIT-FAIL", includeFull: true }),
			}),
			testEnv
		);
		const created = (await createRes.json()) as { id: string; telegram_message_id: number };

		failEditMedia = true;
		await expect(
			callWorker(
				new Request("https://bot.example/", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						update_id: 30,
						callback_query: {
							id: "cb-toggle-fail",
							from: { id: 99887766, is_bot: false, first_name: "Owner" },
							chat_instance: "inst-fail",
							message: {
								message_id: created.telegram_message_id,
								date: 1700000030,
								chat: { id: 99887766, type: "private" },
							},
							data: `d:v:${created.id}:1`,
						},
					}),
				}),
				testEnv
			)
		).rejects.toThrow("editMessageMedia");
		failEditMedia = false;
		const afterFail = await testEnv.DB.prepare("SELECT use_full FROM draft_mangashot WHERE id = ?")
			.bind(created.id)
			.first<{ use_full: number }>();
		expect(afterFail?.use_full).toBe(0);

		// 3. /delete replying to caption whose title contains "ID: FAKE" must match trailing "ID: real_shot_id"
		await testEnv.DB.prepare(
			"INSERT INTO mangashot (id, title, manga_name, photo_url, thumbnail_url) VALUES (?, ?, ?, ?, ?)"
		)
			.bind("real_shot_id", "我的ID: FAKE不是这个", "测试", "https://mangashot.niracler.com/real_shot_id.jpeg", "https://mangashot.niracler.com/real_shot_id.th.jpeg")
			.run();
		await testEnv.DB.prepare(
			"INSERT INTO mangashot (id, title, manga_name, photo_url, thumbnail_url) VALUES (?, ?, ?, ?, ?)"
		)
			.bind("FAKE", "无辜记录", "测试", "https://mangashot.niracler.com/FAKE.jpeg", "https://mangashot.niracler.com/FAKE.th.jpeg")
			.run();

		await callWorker(
			new Request("https://bot.example/", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					update_id: 31,
					message: {
						message_id: 301,
						date: 1700000031,
						chat: { id: 99887766, type: "private" },
						from: { id: 99887766, is_bot: false, first_name: "Owner" },
						text: "/delete",
						entities: [{ offset: 0, length: 7, type: "bot_command" }],
						reply_to_message: {
							message_id: 300,
							date: 1700000030,
							chat: { id: 99887766, type: "private" },
							caption: "✅ 已入库\n我的ID: FAKE不是这个 #测试\nID: real_shot_id",
						},
					},
				}),
			}),
			testEnv
		);
		expect(await testEnv.DB.prepare("SELECT id FROM mangashot WHERE id = ?").bind("real_shot_id").first()).toBeNull();
		expect(await testEnv.DB.prepare("SELECT id FROM mangashot WHERE id = ?").bind("FAKE").first()).not.toBeNull();

		// 4. Webhook secret token rejects spoofed Telegram requests when TELEGRAM_WEBHOOK_SECRET is configured
		const securedEnv = makeEnv({ TELEGRAM_WEBHOOK_SECRET: "webhook-secret-xyz" });
		const spoofedRes = await callWorker(
			new Request("https://bot.example/", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ update_id: 99 }),
			}),
			securedEnv
		);
		expect(spoofedRes.status).toBe(401);
	});

	it("serves /api/mangas and /api/mangashots with filtering, pagination, and positive totalPages on empty search", async () => {
		const testEnv = makeEnv();
		await testEnv.DB.prepare(
			"INSERT INTO mangashot (id, title, manga_name, photo_url, thumbnail_url, created_at) VALUES (?, ?, ?, ?, ?, ?)"
		)
			.bind("s1", "不行，我还是觉得你很下头", "迷宫干", "https://mangashot.niracler.com/s1.jpeg", "https://mangashot.niracler.com/s1.th.jpeg", "2026-12-20 10:00:00")
			.run();
		await testEnv.DB.prepare(
			"INSERT INTO mangashot (id, title, manga_name, photo_url, thumbnail_url, created_at) VALUES (?, ?, ?, ?, ?, ?)"
		)
			.bind("s2", "这里一个正常人都没有！", "迷宫干", "https://mangashot.niracler.com/s2.jpeg", "https://mangashot.niracler.com/s2.th.jpeg", "2026-12-21 10:00:00")
			.run();
		await testEnv.DB.prepare(
			"INSERT INTO mangashot (id, title, manga_name, photo_url, thumbnail_url, created_at) VALUES (?, ?, ?, ?, ?, ?)"
		)
			.bind("s3", "一起睡！", "入间同学入魔了", "https://mangashot.niracler.com/s3.jpeg", "https://mangashot.niracler.com/s3.th.jpeg", "2026-12-22 10:00:00")
			.run();

		const mangasRes = await callWorker(new Request("https://bot.example/api/mangas"), testEnv);
		expect(mangasRes.status).toBe(200);
		expect(await mangasRes.json()).toEqual({
			data: [
				{ manga_name: "迷宫干", count: 2 },
				{ manga_name: "入间同学入魔了", count: 1 },
			],
		});

		const filteredRes = await callWorker(
			new Request("https://bot.example/api/mangashots?page=1&manga_name=%E8%BF%B7%E5%AE%AB%E5%B9%B2&title=%E6%AD%A3%E5%B8%B8%E4%BA%BA"),
			testEnv
		);
		expect(filteredRes.status).toBe(200);
		const filtered = (await filteredRes.json()) as {
			data: Array<{ id: string; title: string; manga_name: string; caption: string }>;
			pagination: { page: number; pageSize: number; total: number; totalPages: number };
		};
		expect(filtered.pagination).toEqual({ page: 1, pageSize: 20, total: 1, totalPages: 1 });
		expect(filtered.data.map((item) => item.id)).toEqual(["s2"]);
		expect(filtered.data[0].caption).toBe("这里一个正常人都没有！  #迷宫干");

		const emptyRes = await callWorker(
			new Request("https://bot.example/api/mangashots?page=1&title=%E4%B8%8D%E5%AD%98%E5%9C%A8%E7%9A%84%E5%8F%B0%E8%AF%8D"),
			testEnv
		);
		expect(emptyRes.status).toBe(200);
		const emptyBody = (await emptyRes.json()) as {
			data: unknown[];
			pagination: { total: number; totalPages: number };
		};
		expect(emptyBody.data).toEqual([]);
		expect(emptyBody.pagination.total).toBe(0);
		expect(emptyBody.pagination.totalPages).toBe(1);
	});
});
