import KvConst from '../const/kv-const';
import settingService from './setting-service';
import smtpService from './smtp-service';
import BizError from '../error/biz-error';

/**
 * Brevo SMTP Key 保活服务。
 *
 * Brevo 免费版的 SMTP Key 连续 90 天未使用会被禁用。本服务挂在每小时定时任务中：
 * 遍历已启用保活的 Brevo 域名，读取其最后使用时间（KV 按 host+username 即 Key 身份记录），
 * 当空闲时长超过设定阈值时，直接用该域名的 Brevo 配置向指定邮箱发一封保活邮件，
 * 从而「使用」Key 以重置 90 天计时，并刷新最后使用时间。
 *
 * 保活邮件不走 emailService 全流程（不落库、不触发候选链/配额），仅直连 SMTP 发送，
 * 这样才算真正使用了 Brevo Key。
 */

const DAY_MS = 24 * 60 * 60 * 1000;
// 必须小于 Brevo 的 90 天过期阈值，留出安全余量。
const MAX_IDLE_DAYS = 89;
const DEFAULT_IDLE_DAYS = 60;

const brevoKeepaliveService = {

	// 刷新某 Brevo Key 的最后使用时间（按 host+username 标识）。KV 写入失败不影响调用方。
	async markUsed(env, host, username) {
		if (!smtpService.isBrevoHost(host)) return;
		try {
			await env.kv.put(KvConst.BREVO_LAST_USED + smtpService.brevoKeyIdentity(host, username), String(Date.now()));
		} catch (e) {
			// 忽略
		}
	},

	// 读取某 Brevo Key 的最后使用时间（ms）；无记录或读取失败返回 0（视为从未使用）。
	async getLastUsed(env, host, username) {
		try {
			const raw = await env.kv.get(KvConst.BREVO_LAST_USED + smtpService.brevoKeyIdentity(host, username));
			const n = Number(raw);
			return Number.isFinite(n) && n > 0 ? n : 0;
		} catch (e) {
			return 0;
		}
	},

	buildKeepaliveMessage(to, host, idleDays) {
		const now = new Date().toISOString();
		const subject = 'Brevo SMTP Key 保活邮件 / Brevo SMTP Keepalive';
		const text =
`这是一封 Brevo SMTP Key 保活邮件。
This is a Brevo SMTP key keepalive email.

SMTP 主机 / Host: ${host}
触发时间 / Triggered at: ${now}
空闲阈值 / Idle threshold: ${idleDays} 天 (days)
收件人 / Recipient: ${to}

此邮件由系统自动发出：该 Key 已连续 ${idleDays} 天未被使用，主动使用一次以避免 Brevo 在 90 天未使用后禁用该 Key。无需回复。
This email is sent automatically: the key has been idle for ${idleDays} days; using it once prevents Brevo from disabling it after 90 days of inactivity. No reply needed.`;
		const html =
`<div style="font-family:Arial,sans-serif;max-width:560px">
<h2>Brevo SMTP Key 保活 / Keepalive</h2>
<p>这是一封系统自动发出的保活邮件，用于防止 Brevo SMTP Key 因连续 90 天未使用被禁用。</p>
<p>This is an automated keepalive email to prevent the Brevo SMTP key from being disabled after 90 days of inactivity.</p>
<table cellpadding="6" style="border-collapse:collapse">
<tr><td>SMTP Host</td><td>${host}</td></tr>
<tr><td>Triggered at</td><td>${now}</td></tr>
<tr><td>Idle threshold</td><td>${idleDays} 天 (days)</td></tr>
<tr><td>Recipient</td><td>${to}</td></tr>
</table>
<p style="color:#888">无需回复 / No reply needed.</p>
</div>`;
		return { subject, text, html };
	},

	// 定时任务入口：检查所有启用保活的 Brevo 域名，空闲超阈值则发保活邮件。
	// 同一 Brevo Key（host+username）被多个域名共用时只发一次；同主机不同账号各自独立保活。
	async check({ env }) {
		const c = { env };
		let settingRow;
		try {
			settingRow = await settingService.query(c);
		} catch (e) {
			console.warn('[brevo-keepalive] load setting failed:', e?.message || String(e));
			return { checked: 0, sent: 0, errors: ['setting load failed'] };
		}

		const brevoDomains = settingRow?.brevoSmtpDomains || {};
		const now = Date.now();
		// 按 Brevo Key 身份（host+username）去重：同一主机下挂多个不同账号时各自独立保活，
		// 同一账号被多个域名共用时只发一封（发一次即重置该 Key 的 90 天计时）。
		const sentKeys = new Set();
		let checked = 0;
		let sent = 0;
		const errors = [];

		for (const [domain, item] of Object.entries(brevoDomains)) {
			if (!item || typeof item !== 'object') continue;
			const host = String(item.host || '').trim();
			if (!host || !smtpService.isBrevoHost(host)) continue;
			if (Number(item.keepalive) !== 1) continue;
			const username = String(item.username || '').trim();
			const keyId = smtpService.brevoKeyIdentity(host, username);
			if (sentKeys.has(keyId)) continue;

			let idleDays = Number(item.keepaliveIdleDays);
			if (!Number.isFinite(idleDays) || idleDays <= 0) idleDays = DEFAULT_IDLE_DAYS;
			idleDays = Math.min(MAX_IDLE_DAYS, Math.max(1, Math.floor(idleDays)));

			const to = String(item.keepaliveTo || '').trim();
			if (!to) {
				errors.push(`domain=${domain} host=${host} keepalive enabled but no recipient`);
				continue;
			}

			checked++;
			const lastUsed = await this.getLastUsed(env, host, username);
			// 无记录视为从未使用（lastUsed=0），必然满足空闲阈值，首次启用即触发。
			if (now - lastUsed < idleDays * DAY_MS) {
				continue;
			}

			sentKeys.add(keyId);
			try {
				// 发件人优先用配置的强制发件箱（Brevo 要求发件域名已认证），否则用域名默认 noreply。
				const sender = String(item.senderEmail || '').trim() || `noreply@${domain}`;
				const config = smtpService.getConfig(settingRow, sender, 'brevoSmtpDomains', domain);
				if (!config) {
					errors.push(`domain=${domain} host=${host} config unavailable`);
					continue;
				}
				const msg = this.buildKeepaliveMessage(to, host, idleDays);
				await smtpService.send(config, {
					name: 'Cloud Mail',
					accountEmail: sender,
					receiveEmail: [to],
					subject: msg.subject,
					text: msg.text,
					html: msg.html
				});
				await this.markUsed(env, host, username);
				sent++;
				console.log(`[brevo-keepalive] sent keepalive key=${keyId} host=${host} domain=${domain} -> ${to} (idle ${idleDays}d, lastUsed=${lastUsed ? new Date(lastUsed).toISOString() : 'never'})`);
			} catch (e) {
				errors.push(`domain=${domain} key=${keyId} send failed: ${e?.message || String(e)}`);
				console.warn(`[brevo-keepalive] send failed key=${keyId} host=${host}:`, e?.message || String(e));
			}
		}

		return { checked, sent, errors };
	},

	// 手动触发：忽略空闲阈值，立即用指定域名的 Brevo 配置发一封保活邮件并刷新最后使用时间。
	// 供设置页「手动发送保活邮件」按钮调用，也可用于测试 Brevo 配置是否可用。
	// 失败抛 BizError（带可操作 message），由 hono onError 统一返回 result.fail。
	async triggerManual(c, domain) {
		const env = c.env;
		const rawDomain = String(domain || '').replace(/^@/, '').toLowerCase();
		if (!rawDomain) {
			throw new BizError('请选择域名 / Please select a domain', 400);
		}

		let settingRow;
		try {
			settingRow = await settingService.query(c);
		} catch (e) {
			throw new BizError('读取配置失败 / Failed to load setting: ' + (e?.message || String(e)), 500);
		}

		const item = settingRow?.brevoSmtpDomains?.[rawDomain];
		if (!item || typeof item !== 'object') {
			throw new BizError('该域名未配置 Brevo SMTP / Brevo SMTP not configured for this domain', 400);
		}
		const host = String(item.host || '').trim();
		if (!host || !smtpService.isBrevoHost(host)) {
			throw new BizError('请先填写正确的 Brevo SMTP 主机 / Please fill a valid Brevo SMTP host', 400);
		}
		const to = String(item.keepaliveTo || '').trim();
		if (!to) {
			throw new BizError('请先填写保活邮件收件邮箱 / Please fill the keepalive recipient email', 400);
		}

		const username = String(item.username || '').trim();
		let idleDays = Number(item.keepaliveIdleDays);
		if (!Number.isFinite(idleDays) || idleDays <= 0) idleDays = DEFAULT_IDLE_DAYS;
		idleDays = Math.min(MAX_IDLE_DAYS, Math.max(1, Math.floor(idleDays)));

		const sender = String(item.senderEmail || '').trim() || `noreply@${rawDomain}`;
		const config = smtpService.getConfig(settingRow, sender, 'brevoSmtpDomains', rawDomain);
		if (!config) {
			throw new BizError('Brevo 配置不可用 / Brevo config unavailable', 500);
		}

		const msg = this.buildKeepaliveMessage(to, host, idleDays);
		try {
			await smtpService.send(config, {
				name: 'Cloud Mail',
				accountEmail: sender,
				receiveEmail: [to],
				subject: msg.subject,
				text: msg.text,
				html: msg.html
			});
		} catch (e) {
			throw new BizError('保活邮件发送失败 / Keepalive send failed: ' + (e?.message || String(e)), 500);
		}

		// 手动发送同样视为使用了 Key，刷新最后使用时间。
		await this.markUsed(env, host, username);
		const keyId = smtpService.brevoKeyIdentity(host, username);
		console.log(`[brevo-keepalive] manual send ok key=${keyId} host=${host} domain=${rawDomain} -> ${to}`);
		return { sent: true, domain: rawDomain, host, to, keyId };
	}
};

export default brevoKeepaliveService;
