import app from '../hono/hono';
import result from '../model/result';
import blacklistService from '../service/blacklist-service';

// 退信黑名单：仅支持查看与删除，不提供添加（由 webhook 反馈自动写入）。
app.get('/blacklist/list', async (c) => {
	const data = await blacklistService.list(c, c.req.query());
	return c.json(result.ok(data));
});

app.delete('/blacklist/delete', async (c) => {
	await blacklistService.remove(c, c.req.query());
	return c.json(result.ok());
});
