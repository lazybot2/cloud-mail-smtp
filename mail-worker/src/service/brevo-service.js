import emailService from './email-service';
import blacklistService from './blacklist-service';
import { emailConst } from '../const/entity-const';
import { notifyMailStatusWsFromContext } from '../websocket/notify';

/**
 * Brevo webhook 状态回调处理。
 * 仅处理 webhook，不包含 API 发件（Brevo 发件走 SMTP）。
 * 当 SMTP host 为 smtp-relay.brevo.com 时，Brevo 后台会推送状态事件到此 endpoint。
 */

const brevoService = {

	bytesFromHex(value) {
		try {
			const clean = value.replace(/\s+/g, '');
			if (clean.length % 2 !== 0) return null;
			const bytes = new Uint8Array(clean.length / 2);
			for (let i = 0; i < clean.length; i += 2) {
				bytes[i / 2] = parseInt(clean.substr(i, 2), 16);
			}
			return bytes;
		} catch (e) {
			return null;
		}
	},

	timingSafeEqual(a, b) {
		if (a.length !== b.length) return false;
		let diff = 0;
		for (let i = 0; i < a.length; i++) {
			diff |= a[i] ^ b[i];
		}
		return diff === 0;
	},

	// Brevo 可选的 HMAC SHA256 签名校验（Public Key 对 raw body 签名，Hex 格式）。
	// 未配置 brevo_webhook_secret 时跳过校验，兼容未开启签名的部署。
	async verify(c, rawBody) {
		const secret = c.env.brevo_webhook_secret;
		if (!secret) {
			console.log('[brevo-webhook] verify: secret not configured, skip signature check');
			return true;
		}

		const signature = c.req.header('x-mailin-signature') || c.req.header('x-brevo-signature');
		console.log(`[brevo-webhook] verify: secret configured, signature header=${signature ? 'present' : 'MISSING'}`);
		if (!signature) {
			// secret 已配置则强制校验：未收到签名头说明来源不可信，直接拒绝
			console.warn('brevo webhook: secret 已配置但未收到签名头，已拒绝');
			return false;
		}

		const keyBytes = this.bytesFromHex(secret);
		if (!keyBytes) {
			console.warn('brevo webhook: secret 格式非法（应为 Hex），已拒绝');
			return false;
		}

		const key = await crypto.subtle.importKey('raw', keyBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
		const expected = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(rawBody)));
		const provided = this.bytesFromHex(signature);
		const ok = provided ? this.timingSafeEqual(provided, expected) : false;
		console.log(`[brevo-webhook] verify: signature ${ok ? 'OK' : 'MISMATCH'}`);
		return ok;
	},

	// Brevo 事件类型 → 系统状态映射
	// 文档：https://developers.brevo.com/docs/how-to-use-webhooks
	mapStatus(event) {
		switch (event) {
			case 'delivered':
				return { status: emailConst.status.DELIVERED, message: null };
			case 'opened':
			case 'unique_opened':
				return { status: emailConst.status.OPENED, message: null };
			case 'complaint':
				return { status: emailConst.status.COMPLAINED, message: null };
			case 'hard_bounce':
			case 'soft_bounce':
			case 'blocked':
			case 'invalid_email':
				return { status: emailConst.status.BOUNCED };
			case 'deferred':
				return { status: emailConst.status.DELAYED, message: null };
			case 'error':
				return { status: emailConst.status.FAILED };
			default:
				// request/sent/opened/clicked/unsubscribed 等不影响发送状态，忽略
				return null;
		}
	},

	// Brevo 不同渠道/版本下 message-id 可能带或不带尖括号，字段名也可能变化；
	// 统一归一化后多候选匹配，避免因格式差异导致状态永远匹配不上。
	async webhooks(c, body) {
		const event = body.event;
		const rawMessageId = body['message-id'] ?? body.messageId ?? body.message_id;
		console.log(`[brevo-webhook] recv event=${event} message-id=${rawMessageId ?? '(none)'} email=${body.email ?? ''}`);

		// 不可达事件写入本地黑名单（是否写入受 shouldBlock 开关判定）；失败不影响回执主流程。
		if (await blacklistService.shouldBlock(c, event)) {
			try {
				await blacklistService.block(c, {
					email: body.email,
					reason: event,
					source: 'brevo',
					messageId: rawMessageId
				});
			} catch (e) {
				console.warn(`[brevo-webhook] blacklist block failed: ${e.message}`);
			}
		}

		const bare = String(rawMessageId ?? '').trim().replace(/^<|>$/g, '');

		if (!bare) {
			console.warn(`brevo webhook: missing message-id, event ${event}`);
			return;
		}

		const mapped = this.mapStatus(event);
		if (!mapped) {
			console.log(`[brevo-webhook] ignore event=${event} (no status mapping, does not affect send status)`);
			return;
		}

		const params = {
			status: mapped.status,
			message: mapped.message !== undefined
				? mapped.message
				: JSON.stringify({ event, message: body.reason || body.detail || '', email: body.email || '' })
		};

		const candidates = [...new Set([String(rawMessageId).trim(), bare, `<${bare}>`])].filter(Boolean);
		let emailRow = null;
		for (const candidate of candidates) {
			emailRow = await emailService.updateEmailStatus(c, { ...params, resendEmailId: candidate });
			if (emailRow) break;
		}

		if (!emailRow) {
			console.warn(`brevo webhook: unknown message-id ${candidates.join(' | ')}, event ${event}, email ${body.email || ''}`);
			return;
		}

		console.log(`[brevo-webhook] matched emailId=${emailRow.emailId} event=${event} -> status=${emailRow.status} (target=${params.status})`);
		if (emailRow.status === params.status) {
			notifyMailStatusWsFromContext(c, emailRow);
		}
	}
};

export default brevoService;
