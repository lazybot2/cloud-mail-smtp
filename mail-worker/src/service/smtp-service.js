import { WorkerMailer } from 'worker-mailer';

/**
 * SMTP 发件服务，基于 Cloudflare TCP Sockets 实现。
 * 作为 Resend 额度用尽或未配置 Resend Token 时的发信通道。
 */

// 单封邮件发送失败时的重试策略：最多 2 次，退避 1s。
// socket 超时 15s，整体兜底 25s（含重试），总耗时小于 Worker 30s 请求限制。
const SEND_MAX_ATTEMPTS = 2;
const SEND_RETRY_BASE_DELAY_MS = 1000;
const SMTP_SOCKET_TIMEOUT_MS = 15000;
// 整体发送兜底超时：含重试的总耗时必须小于 Worker 30s 限制，否则被强杀后调用方只能看到超时无返回。
const SMTP_TOTAL_TIMEOUT_MS = 25000;

const smtpService = {

	// 从系统设置中解析发件域名对应的 SMTP 配置；field 选择读取 smtpDomains（原 SMTP）或 brevoSmtpDomains（Brevo 专用）。
	// 该域名未配置或未填写 host 时视为未启用。
	// lookupDomain：配置按「所选域名」归档，但开启强制发件箱后实际 From 可能是另一个域名的邮箱，
	// 此时必须显式传入配置域名，否则会按 From 的域名查不到配置而误报「配置不可用」。
	getConfig(settingRow, accountEmail = '', field = 'smtpDomains', lookupDomain = '') {
		let domains = settingRow?.[field] || {};
		if (typeof domains === 'string') {
			try {
				domains = JSON.parse(domains || '{}');
			} catch (e) {
				domains = {};
			}
		}
		const domain = lookupDomain
			? String(lookupDomain).split('@').pop().trim().toLowerCase()
			: String(accountEmail).split('@').pop().toLowerCase();
		const item = domains[domain] || {};

		const host = String(item.host || '').trim();
		if (!host) {
			return null;
		}

		const port = Number(item.port) || 465;
		const username = String(item.username || '').trim();
		// 密码同样去掉首尾空白/换行：从服务商后台复制 SMTP Key 时极易带上换行，
		// 会导致 AUTH 一直 535，而界面上看不出差异。
		const password = String(item.password ?? '').trim();
		// 发件人强制覆盖：iCloud/QQ 等服务商只允许用已验证邮箱发件，
		// 开启后 from 头与 Message-ID 域名改用配置的发件箱，而不是用户选择的域名邮箱。
		const senderEmail = String(item.senderEmail || '').trim();
		const forceSender = Number(item.forceSender) === 1 && !!senderEmail;
		// 加密模式必须互斥：465 端口用 implicit SSL（secure=true, startTls=false），
		// 587 端口用 STARTTLS（secure=false, startTls=true）。
		// 之前 startTls 硬编码 true，导致 465+SSL 连接上又发 STARTTLS，服务器不响应 → Socket timeout。
		const secure = Number(item.secure) === 1;
		const config = {
			host,
			port,
			secure,
			startTls: !secure,
			socketTimeoutMs: SMTP_SOCKET_TIMEOUT_MS,
			responseTimeoutMs: SMTP_SOCKET_TIMEOUT_MS,
			senderEmail,
			forceSender,
			// 请求成功/失败/延迟回执（DSN），服务商支持时寄回通知邮件；成功回执多数公共邮箱不会发送。
			dsn: {
				NOTIFY: { SUCCESS: true, FAILURE: true, DELAY: true }
			}
		};

		if (username) {
			config.credentials = {
				username,
				password
			};
			// 兼容多数服务商的 PLAIN / LOGIN 认证方式。
			config.authType = ['plain', 'login'];
		}

		return config;
	},

	// 判断 SMTP 主机是否为 Brevo 中继。
	isBrevoHost(host) {
		return /brevo/i.test(String(host || ''));
	},

	// Brevo Key 的身份标识：Brevo 所有账号的 SMTP 主机都是 smtp-relay.brevo.com，
	// 真正区分不同账号 / Key 的是 username（SMTP 登录名）。保活等按 Key 维度记录时
	// 必须带上 username，否则同一主机下挂多个 Brevo 账号会互相覆盖时间戳。
	// username 为空时退化为 host，兼容未配置认证的异常情况。
	brevoKeyIdentity(host, username) {
		const h = String(host || '').trim();
		const u = String(username || '').trim();
		return u ? `${h}:${u}` : h;
	},

	// 识别 SMTP 报错是否为额度/频率超限：返回 'quota'（配额耗尽）| 'burst'（瞬时频率）| null。
	// 匹配 Brevo 及主流中继的常见文本：quota / rate limit / too many / message rate / 421。
	classifyRateLimit(error) {
		if (!error) return null;
		const msg = String(error?.message || error || '').toLowerCase();
		if (!msg) return null;
		const isLimit = /quota|rate.?limit|too many|message rate|frequency|421/.test(msg);
		if (!isLimit) return null;
		if (/daily|monthly|plan|billing|subscription|quota/.test(msg)) {
			return 'quota';
		}
		return 'burst';
	},

	// 识别认证失败（用户名/密码错误、SMTP 登录名用错），用于给出可操作的提示。
	// 典型返回：535 5.7.8 Authentication failed、Invalid login、Failed to plain authentication。
	isAuthFail(error) {
		const msg = String(error?.message || error || '').toLowerCase();
		if (!msg) return false;
		return /535|authentication failed|invalid login|failed to (?:plain|login|cram-md5) authentication|auth(?:entication)? failed/.test(msg);
	},

	createMessageId(accountEmail) {
		const domain = (accountEmail || '').split('@').pop() || 'localhost';
		return `<${crypto.randomUUID()}@${domain}>`;
	},

	// 发送单封邮件，附件内容统一转为 base64；返回自建的 Message-ID 供退信匹配。
	async send(config, params) {
		// forceSender 开启时，from 头与 Message-ID 域名强制使用配置的发件箱邮箱。
		const senderEmail = config.forceSender ? config.senderEmail : params.accountEmail;
		const messageId = this.createMessageId(senderEmail);
		const message = {
			from: { name: params.name, email: senderEmail },
			to: params.receiveEmail.map(email => ({ email })),
			subject: params.subject,
			text: params.text,
			html: params.html
		};

		if (params.ccEmail?.length > 0) {
			message.cc = params.ccEmail.map(email => ({ email }));
		}

		if (params.bccEmail?.length > 0) {
			message.bcc = params.bccEmail.map(email => ({ email }));
		}

		// 自建 Message-ID，退信（DSN）通过 Original-Message-ID 对应回本封邮件。
		message.headers = { 'Message-ID': messageId };

		if (params.sendType === 'reply' && params.messageId) {
			message.headers['in-reply-to'] = params.messageId;
			message.headers['references'] = params.messageId;
		}

		const attachments = await this.toAttachments(params.attachments);
		if (attachments.length > 0) {
			message.attachments = attachments;
		}

		// 失败重试：连接中断、超时、4xx/5xx 响应等均按退避策略重发同一封邮件。
		// 整体兜底必须包在重试循环外层，否则两次 attempt 各 25s = 50s 会超过 Worker 30s 限制被强杀。
		const runWithRetries = async () => {
			let lastError;
			for (let attempt = 1; attempt <= SEND_MAX_ATTEMPTS; attempt++) {
				try {
					await WorkerMailer.send(config, message);
					return messageId;
				} catch (error) {
					lastError = error;
					// 额度/频率超限是确定性失败，重试只会再次触发同样错误，直接抛出不再重试。
					if (this.classifyRateLimit(error) || attempt >= SEND_MAX_ATTEMPTS) {
						throw lastError;
					}
					const delay = SEND_RETRY_BASE_DELAY_MS * attempt;
					console.warn(`smtp send failed (attempt ${attempt}/${SEND_MAX_ATTEMPTS}), retry in ${delay}ms:`, error?.message || String(error));
					await new Promise(resolve => setTimeout(resolve, delay));
				}
			}
			throw lastError;
		};
		return await Promise.race([
			runWithRetries(),
			new Promise((_, reject) => setTimeout(() => reject(new Error(`SMTP send timeout after ${SMTP_TOTAL_TIMEOUT_MS}ms (total)`)), SMTP_TOTAL_TIMEOUT_MS))
		]);
	},

	async toAttachments(attachments = []) {
		const result = [];

		for (const attachment of attachments) {
			const content = await this.toBase64(attachment.content);
			if (!content) {
				continue;
			}

			const item = {
				filename: attachment.filename || 'attachment',
				content,
				mimeType: attachment.mimeType || attachment.contentType || attachment.type || 'application/octet-stream'
			};
			// 正文内嵌图片携带 contentId，透传给 worker-mailer 以生成 Content-ID 头并按 inline 发送。
			if (attachment.contentId) {
				item.contentId = String(attachment.contentId).replace(/^<|>$/g, '');
			}
			result.push(item);
		}

		return result;
	},

	// 支持 base64 字符串、data URL、ArrayBuffer 与 Uint8Array。
	async toBase64(content) {
		if (!content) {
			return null;
		}

		if (typeof content === 'string') {
			const data = content.startsWith('data:')
				? (content.split(',')[1] || '')
				: content;
			return data.replace(/\s+/g, '');
		}

		let arrayBuffer = content;
		if (content instanceof Uint8Array) {
			arrayBuffer = content.buffer.slice(content.byteOffset, content.byteOffset + content.byteLength);
		}

		if (!(arrayBuffer instanceof ArrayBuffer)) {
			return null;
		}

		const bytes = new Uint8Array(arrayBuffer);
		let binary = '';
		for (let i = 0; i < bytes.length; i += 0x8000) {
			binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
		}
		return btoa(binary);
	}

};

export default smtpService;
