import resendService from '../service/resend-service';
import app from '../hono/hono';
app.post('/webhooks',async (c) => {
	try {
		const raw = await c.req.text();
		if (!(await resendService.verify(c, raw))) {
			return c.text('invalid signature', 401)
		}
		let body;
		try {
			body = JSON.parse(raw);
		} catch (e) {
			return c.text('invalid payload', 400)
		}
		await resendService.webhooks(c, body);
		return c.text('success', 200)
	} catch (e) {
		return  c.text(e.message, 500)
	}
})
