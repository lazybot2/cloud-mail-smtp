import orm from '../entity/orm';
import blacklist from '../entity/blacklist';
import { desc, inArray, like, sql } from 'drizzle-orm';
import userContext from '../security/user-context';
import BizError from '../error/biz-error';
import { t } from '../i18n/i18n';
import settingService from './setting-service';

// 地址明确无效 / 平台本身已拒收（平台 suppression）—— 始终自动拉黑，不受开关控制。
// 排除 soft_bounce（临时退信，如邮箱满）、complaint/spam（投递成功但被标记，并非不可达）。
export const BLACKLIST_ALWAYS_EVENTS = new Set(['hard_bounce', 'invalid_email', 'suppressed']);
// 被收件方平台/服务器拦截（如 QQ 拒收）等非地址无效事件 —— 是否自动拉黑受 setting.blacklistBlockedEnabled 控制。
export const BLACKLIST_BLOCKED_EVENTS = new Set(['blocked', 'error', 'complained', 'failed']);
export const BLACKLIST_EVENTS = new Set([...BLACKLIST_ALWAYS_EVENTS, ...BLACKLIST_BLOCKED_EVENTS]);

export function isBlacklistEvent(event) {
	return BLACKLIST_EVENTS.has(event);
}

const blacklistService = {

	normalize(email) {
		return String(email || '').trim().toLowerCase();
	},

	isAdminEmail(c, email) {
		return this.normalize(email) === this.normalize(c.env.admin);
	},

	requireAdmin(c) {
		const user = userContext.getUser(c);
		if (!user || this.normalize(user.email) !== this.normalize(c.env.admin)) {
			throw new BizError(t('unauthorized'), 403);
		}
	},

	// 该事件是否应写入黑名单：always 类（地址无效 / 平台拒收）始终写入；
	// blocked 类（被平台拦截等）取决于 setting.blacklistBlockedEnabled 开关。
	async shouldBlock(c, event) {
		if (!event) return false;
		if (BLACKLIST_ALWAYS_EVENTS.has(event)) return true;
		if (!BLACKLIST_BLOCKED_EVENTS.has(event)) return false;
		const settingRow = await settingService.query(c);
		return Number(settingRow.blacklistBlockedEnabled) !== 0;
	},

	// 发送前是否启用黑名单拦截（master 开关 setting.blacklistEnabled）。
	async isInterceptionEnabled(c) {
		const settingRow = await settingService.query(c);
		return Number(settingRow.blacklistEnabled) !== 0;
	},

	// 写入 / 累加黑名单：email 全局唯一，重复事件只累加计数并刷新最近时间。
	async block(c, { email, reason, source = 'brevo', messageId }) {
		const normalized = this.normalize(email);
		if (!normalized) return null;
		// 不拉黑管理员自身（保活收件人等系统地址常见为管理员邮箱）。
		if (this.isAdminEmail(c, normalized)) return null;

		await c.env.db.prepare(`
			INSERT INTO blacklist (email, reason, source, last_message_id, count, first_time, last_time, create_time)
			VALUES (?, ?, ?, ?, 1, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
			ON CONFLICT(email) DO UPDATE SET
				reason = excluded.reason,
				source = excluded.source,
				last_message_id = excluded.last_message_id,
				count = count + 1,
				last_time = CURRENT_TIMESTAMP,
				update_time = CURRENT_TIMESTAMP
		`).bind(normalized, reason || null, source, messageId || null).run();

		return normalized;
	},

	// 批量查询入参中已被拉黑的邮箱，返回归一化后的 Set，供发送前过滤。
	async blockedEmails(c, emails) {
		const normalized = [...new Set((emails || [])
			.map(e => this.normalize(e))
			.filter(Boolean))];
		if (!normalized.length) return new Set();

		const rows = await orm(c)
			.select({ email: blacklist.email })
			.from(blacklist)
			.where(inArray(blacklist.email, normalized))
			.all();

		return new Set(rows.map(r => this.normalize(r.email)));
	},

	async list(c, params) {
		this.requireAdmin(c);
		const page = Math.max(1, Number(params?.page) || 1);
		const size = Math.min(200, Math.max(1, Number(params?.size) || 50));
		const keyword = String(params?.keyword || '').trim();

		let query = orm(c).select().from(blacklist);
		let countQuery = orm(c).select({ value: sql`count(*)` }).from(blacklist);
		if (keyword) {
			query = query.where(like(blacklist.email, `%${keyword}%`));
			countQuery = countQuery.where(like(blacklist.email, `%${keyword}%`));
		}

		const [countRow, list] = await Promise.all([
			countQuery.get(),
			query
				.orderBy(desc(blacklist.lastTime), desc(blacklist.id))
				.limit(size)
				.offset((page - 1) * size)
				.all()
		]);

		return {
			list,
			total: Number(countRow?.value) || 0,
			page,
			size
		};
	},

	async remove(c, params) {
		this.requireAdmin(c);
		const ids = String(params?.ids || '')
			.split(',')
			.map(s => Number(s.trim()))
			.filter(n => Number.isFinite(n) && n > 0);
		if (!ids.length) return;
		await orm(c).delete(blacklist).where(inArray(blacklist.id, ids)).run();
	}
};

export default blacklistService;
