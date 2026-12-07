import emailService from './email-service';
import { emailConst } from '../const/entity-const';
import { notifyMailStatusWsFromContext } from '../websocket/notify';

const resendService = {

	bytesFromBase64(value) {
		try {
			const binary = atob(value);
			const bytes = new Uint8Array(binary.length);
			for (let i = 0; i < binary.length; i++) {
				bytes[i] = binary.charCodeAt(i);
			}
			return bytes;
		} catch (e) {
			return null;
		}
	},

	timingSafeEqual(a, b) {
		if (a.length !== b.length) {
			return false;
		}
		let diff = 0;
		for (let i = 0; i < a.length; i++) {
			diff |= a[i] ^ b[i];
		}
		return diff === 0;
	},

	// Resend 使用 Svix 签名：HMAC-SHA256(secret, `${svix-id}.${svix-timestamp}.${rawBody}`)，
	// 签名头格式为 `v1,<base64>`，可能包含多个空格分隔的签名。
	// 未配置 resend_webhook_secret 时跳过校验，兼容未开启签名的部署。
	async verify(c, rawBody) {

		const secret = c.env.resend_webhook_secret;
		if (!secret) {
			console.log('[resend-webhook] verify: secret not configured, skip signature check');
			return true;
		}

		const id = c.req.header('svix-id');
		const timestamp = c.req.header('svix-timestamp');
		const signature = c.req.header('svix-signature');
		if (!id || !timestamp || !signature) {
			return false;
		}

		const seconds = Number(timestamp);
		if (!Number.isFinite(seconds) || Math.abs(Date.now() / 1000 - seconds) > 300) {
			return false;
		}

		const keyBytes = this.bytesFromBase64(secret.replace(/^whsec_/, ''));
		if (!keyBytes) {
			return false;
		}

		const key = await crypto.subtle.importKey('raw', keyBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
		const expected = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${id}.${timestamp}.${rawBody}`)));

		const ok = signature.split(' ').some(item => {
			const [version, value] = item.split(',');
			if (version !== 'v1' || !value) {
				return false;
			}
			const provided = this.bytesFromBase64(value);
			return provided ? this.timingSafeEqual(provided, expected) : false;
		});
		console.log(`[resend-webhook] verify: secret configured, signature ${ok ? 'OK' : 'MISMATCH'}`);
		return ok;
	},

	async webhooks(c, body) {

		const { type, data } = body;
		console.log(`[resend-webhook] recv type=${type} email_id=${data?.email_id ?? '(none)'}`);

		if (!data?.email_id) {
			console.warn(`resend webhook: missing email_id, type ${type}`);
			return;
		}

		const params = {
			resendEmailId: data.email_id,
			status: emailConst.status.SENT
		}

		if (type === 'email.delivered') {
			params.status = emailConst.status.DELIVERED
			params.message = null
		} else if (type === 'email.opened') {
			params.status = emailConst.status.OPENED
			params.message = null
		} else if (type === 'email.complained') {
			params.status = emailConst.status.COMPLAINED
			params.message = null
		} else if (type === 'email.bounced') {
			let bounce = data.bounce
			bounce = JSON.stringify(bounce);
			params.status = emailConst.status.BOUNCED
			params.message = bounce
		} else if (type === 'email.delivery_delayed') {
			params.status = emailConst.status.DELAYED
			params.message = null
		} else if (type === 'email.failed') {
			params.status = emailConst.status.FAILED
			params.message = data.failed?.reason
		} else if (type === 'email.suppressed') {
			params.status = emailConst.status.SUPPRESSED
			params.message = data.suppressed?.message
		} else {
			// 其余事件（email.sent/opened/clicked 等）不影响发送状态，直接忽略，
			// 避免把已送达/退信的记录重置回「已发送」。
			console.log(`[resend-webhook] ignore type=${type} (does not affect send status)`);
			return;
		}

		const emailRow = await emailService.updateEmailStatus(c, params)

		if (!emailRow) {
			// 未知邮件事件（如历史数据、重复投递、测试事件）：记录日志后正常返回，
			// 避免 Resend 因连续收到 500 而熔断关闭 Webhook
			console.warn(`resend webhook: unknown email_id ${params.resendEmailId}, type ${type}`);
			return;
		}

		console.log(`[resend-webhook] matched emailId=${emailRow.emailId} type=${type} -> status=${emailRow.status} (target=${params.status})`);
		// 仅当状态真正生效时推送；被迁移保护拦下的重复/过期事件不打扰前端。
		if (emailRow.status === params.status) {
			notifyMailStatusWsFromContext(c, emailRow);
		}

	}
}

export default resendService
