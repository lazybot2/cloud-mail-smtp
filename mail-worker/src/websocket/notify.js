// 全部邮件页共用的 Durable Object 名；个人收件箱用 userId。
export const ALL_EMAIL_HUB = 'all-email';

// 有 userId 通知个人 hub，同时始终通知全部邮件通道；失败不影响主流程。
function dispatch(env, ctx, payload, userId) {
	if (!env?.ws) {
		return;
	}

	const tasks = [];
	if (userId) {
		tasks.push(env.ws.getByName(String(userId)).notify(payload));
	}
	tasks.push(env.ws.getByName(ALL_EMAIL_HUB).notify(payload));

	const task = Promise.all(tasks).catch(err => {
		console.error('ws notify failed', err);
	});

	if (ctx && typeof ctx.waitUntil === 'function') {
		ctx.waitUntil(task);
	} else {
		void task;
	}
}

// 新邮件入库后推送：有 userId 则通知该用户收件箱；始终通知全部邮件通道。
// 无人收件时 userId 为 0，没有个人收件箱，只推全部邮件。
export function notifyMailWs(env, ctx, emailRow) {
	if (!env?.ws) {
		return;
	}

	dispatch(env, ctx, {
		type: 'new_message',
		emailId: emailRow?.emailId,
		accountId: emailRow?.accountId,
		userId: emailRow?.userId || 0
	}, emailRow?.userId || 0);
}

// 发送状态变更后推送（webhook / DSN 回执），供列表就地更新状态图标。
export function notifyMailStatusWs(env, ctx, emailRow) {
	if (!env?.ws || !emailRow?.emailId) {
		return;
	}

	dispatch(env, ctx, {
		type: 'status_update',
		emailId: emailRow.emailId,
		accountId: emailRow.accountId,
		userId: emailRow.userId || 0,
		status: emailRow.status,
		message: emailRow.message ?? null
	}, emailRow?.userId || 0);
}

// Hono 请求里取 executionCtx 再推送（站内互发走 HTTP，没有独立的 email handler ctx）。
export function notifyMailWsFromContext(c, emailRow) {
	let ctx;
	try {
		ctx = c.executionCtx;
	} catch {
		ctx = undefined;
	}
	notifyMailWs(c.env, ctx, emailRow);
}

export function notifyMailStatusWsFromContext(c, emailRow) {
	let ctx;
	try {
		ctx = c.executionCtx;
	} catch {
		ctx = undefined;
	}
	notifyMailStatusWs(c.env, ctx, emailRow);
}
