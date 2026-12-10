import { sqliteTable, text, integer } from 'drizzle-orm/sqlite-core';
import { sql } from 'drizzle-orm';

// 退信黑名单：由 webhook 反馈（硬退件等不可达事件）自动写入，发送前用于拦截收件人。
// email 全局唯一，管理员可在后台查看与删除。
export const blacklist = sqliteTable('blacklist', {
	id: integer('id').primaryKey({ autoIncrement: true }),
	email: text('email').notNull().unique(),
	// 触发拉黑的事件类型，如 hard_bounce / blocked / invalid_email / error
	reason: text('reason'),
	// 来源渠道，当前为 brevo
	source: text('source').notNull().default('brevo'),
	// 最近一次触发的 message-id，便于排查
	lastMessageId: text('last_message_id'),
	// 累计触发次数
	count: integer('count').notNull().default(1),
	// 首次进入黑名单的时间
	firstTime: text('first_time').notNull().default(sql`CURRENT_TIMESTAMP`),
	// 最近一次触发时间
	lastTime: text('last_time').notNull().default(sql`CURRENT_TIMESTAMP`),
	updateTime: text('update_time'),
	createTime: text('create_time').notNull().default(sql`CURRENT_TIMESTAMP`),
});
export default blacklist;
