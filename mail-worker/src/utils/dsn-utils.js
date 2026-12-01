import { emailConst } from '../const/entity-const';

/**
 * DSN（RFC 3464 投递状态通知）解析。
 * SMTP 没有送达回调，只能从服务商寄回的退信/延迟通知中提取原邮件 Message-ID 并更新发件状态。
 */
const dsnUtils = {

	// 顶层的 Content-Type 是否声明为投递状态报告。
	isReport(headers = []) {
		return headers.some(header => {
			const key = (header.key || '').toLowerCase();
			const value = (header.value || '').toLowerCase();
			return key === 'content-type'
				&& value.includes('multipart/report')
				&& value.includes('delivery-status');
		});
	},

	// 从原始 MIME 文本中解析报告；非标准 DSN（顶层不是 multipart/report）或缺少 Original-Message-ID 时返回 null。
	parse(raw, headers = []) {
		if (!raw || !this.isReport(headers)) {
			return null;
		}

		const messageIdMatch = raw.match(/Original-Message-ID\s*:\s*(<[^>\r\n]+>)/i);
		if (!messageIdMatch) {
			return null;
		}

		const actions = [...raw.matchAll(/^\s*Action\s*:\s*([a-z]+)/gim)].map(match => match[1].toLowerCase());
		const statusCodes = [...raw.matchAll(/^\s*Status\s*:\s*([0-9]+\.[0-9]+\.[0-9]+)/gim)].map(match => match[1]);
		const diagnostics = [...raw.matchAll(/^\s*Diagnostic-Code\s*:\s*([^\r\n]+)/gim)].map(match => match[1].trim());
		const recipients = [...raw.matchAll(/^\s*Final-Recipient\s*:\s*([^\r\n]+)/gim)]
			.map(match => match[1].replace(/^[^;]+;\s*/, '').trim());

		let status = null;
		if (actions.includes('failed')) {
			status = emailConst.status.BOUNCED;
		} else if (actions.includes('delayed')) {
			status = emailConst.status.DELAYED;
		} else if (actions.includes('delivered')) {
			status = emailConst.status.DELIVERED;
		}

		// 部分服务商只给 Status 不给 Action，按状态码首位兜底：2 成功、4 临时失败、5 永久失败。
		if (!status && statusCodes.length > 0) {
			const firstCode = statusCodes[0][0];
			if (firstCode === '2') {
				status = emailConst.status.DELIVERED;
			}
			if (firstCode === '4') {
				status = emailConst.status.DELAYED;
			}
			if (firstCode === '5') {
				status = emailConst.status.BOUNCED;
			}
		}

		if (!status) {
			return null;
		}

		const detail = [
			actions.length > 0 ? `action=${actions.join(',')}` : '',
			recipients.length > 0 ? `recipient=${recipients.join(',')}` : '',
			statusCodes.length > 0 ? `status=${statusCodes.join(',')}` : '',
			diagnostics.length > 0 ? `diagnostic=${diagnostics.join(' | ')}` : ''
		].filter(Boolean).join('; ');

		return {
			originalMessageId: messageIdMatch[1],
			status,
			message: detail.slice(0, 500) || null
		};
	}

};

export default dsnUtils;
