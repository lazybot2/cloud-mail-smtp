import app from '../hono/hono';
import emailService from '../service/email-service';
import result from '../model/result';
import userContext from '../security/user-context';
import attService from '../service/att-service';
import KvConst from '../const/kv-const';

// 发送去重：对请求内容算 SHA-256 指纹，120 秒内相同请求直接返回上次结果，防止客户端重试导致重复发信。
const SEND_DEDUP_TTL = 120;

async function sendFingerprint(params, userId) {
	const data = JSON.stringify({
		userId,
		accountId: params.accountId,
		receiveEmail: (params.receiveEmail || []).slice().sort(),
		ccEmail: (params.ccEmail || []).slice().sort(),
		bccEmail: (params.bccEmail || []).slice().sort(),
		subject: params.subject || '',
		content: params.content || '',
		text: params.text || '',
		manyType: params.manyType || '',
	});
	const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(data));
	return Array.from(new Uint8Array(hash)).map(b => b.toString(16).padStart(2, '0')).join('');
}

app.get('/email/list', async (c) => {
	const data = await emailService.list(c, c.req.query(), userContext.getUserId(c));
	return c.json(result.ok(data));
});

app.get('/email/latest', async (c) => {
	const list = await emailService.latest(c, c.req.query(), userContext.getUserId(c));
	return c.json(result.ok(list));
});

app.delete('/email/delete', async (c) => {
	await emailService.delete(c, c.req.query(), userContext.getUserId(c));
	return c.json(result.ok());
});

app.get('/email/attList', async (c) => {
	const attList = await attService.list(c, c.req.query(), userContext.getUserId(c));
	return c.json(result.ok(attList));
});

app.post('/email/send', async (c) => {
	const params = await c.req.json();
	const userId = userContext.getUserId(c);
	const dedupKey = KvConst.SEND_DEDUP + await sendFingerprint(params, userId);

	const cached = await c.env.kv.get(dedupKey, { type: 'json' });
	if (cached) {
		console.log('[send-dedup] hit, returning cached result');
		return c.json(result.ok(cached));
	}

	const email = await emailService.send(c, params, userId);
	await c.env.kv.put(dedupKey, JSON.stringify(email), { expirationTtl: SEND_DEDUP_TTL });
	return c.json(result.ok(email));
});

app.put('/email/read', async (c) => {
	await emailService.read(c, await c.req.json(), userContext.getUserId(c));
	return c.json(result.ok());
})

