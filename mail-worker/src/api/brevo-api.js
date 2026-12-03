import brevoService from '../service/brevo-service';
import app from '../hono/hono';

app.post('/brevo/webhooks', async (c) => {
	try {
		const rawBody = await c.req.text();
		const ok = await brevoService.verify(c, rawBody);
		if (!ok) {
			return c.text('invalid signature', 401);
		}

		let body;
		try {
			body = JSON.parse(rawBody);
		} catch (e) {
			return c.text('invalid payload', 400);
		}

		await brevoService.webhooks(c, body);
		return c.text('success', 200);
	} catch (e) {
		return c.text(e.message, 500);
	}
});
