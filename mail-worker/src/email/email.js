import PostalMime from 'postal-mime';
import emailService from '../service/email-service';
import accountService from '../service/account-service';
import settingService from '../service/setting-service';
import attService from '../service/att-service';
import constant from '../const/constant';
import fileUtils from '../utils/file-utils';
import { emailConst, isDel, settingConst } from '../const/entity-const';
import emailUtils from '../utils/email-utils';
import roleService from '../service/role-service';
import userService from '../service/user-service';
import telegramService from '../service/telegram-service';
import aiService from '../service/ai-service';
import webhookService from '../service/webhook-service';
import { notifyMailWs, notifyMailStatusWs } from '../websocket/notify';
import dsnUtils from '../utils/dsn-utils';
import forwardMime from '../utils/forward-mime';
import smtpService from '../service/smtp-service';

export async function email(message, env, ctx) {

	try {

		const settingRow = await settingService.query({ env });

		const {
			receive,
			tgChatId,
			tgBotStatus,
			forwardStatus,
			forwardEmail,
			webhookStatus,
			webhookUrl,
			webhookRetry,
			webhookSecret,
			ruleEmail,
			ruleType,
			r2Domain,
			noRecipient,
			blackSubject,
			blackContent,
			blackFrom,
			aiCode,
			aiCodeFilter
		} = settingRow;

		if (receive === settingConst.receive.CLOSE) {
			message.setReject('Service suspended');
			return;
		}

		const reader = message.raw.getReader();
		let content = '';

		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			content += new TextDecoder().decode(value);
		}

		const email = await PostalMime.parse(content);


		const blockFlag = checkBlock(blackSubject, blackContent, blackFrom, email);

		if (blockFlag) {
			message.setReject('Message rejected');
			return;
		}

		let account = await accountService.selectByEmailIncludeDel({ env: env }, message.to);

		if (!account) {
			const baseEmail = emailUtils.getBaseEmail(message.to);
			if (baseEmail && baseEmail !== message.to) {
				account = await accountService.selectByEmailIncludeDel({ env: env }, baseEmail);
			}
		}

		if (!account && noRecipient === settingConst.noRecipient.CLOSE) {
			message.setReject('Recipient not found');
			return;
		}

		let userRow = {}

		if (account) {
			 userRow = await userService.selectByIdIncludeDel({ env: env }, account.userId);
		}

		if (account && userRow.email !== env.admin) {

			let { banEmail, availDomain } = await roleService.selectByUserId({ env: env }, account.userId);

			if (!roleService.hasAvailDomainPerm(availDomain, message.to)) {
				message.setReject('The recipient is not authorized to use this domain.');
				return;
			}

			if(roleService.isBanEmail(banEmail, email.from.address)) {
				message.setReject('The recipient is disabled from receiving emails.');
				return;
			}

		}

		// SMTP 回执（DSN）：只在黑名单、收件人与权限校验通过后才更新发件状态，
		// 避免伪造邮件投递到任意地址（含不存在的账号）就能改写状态。
		if (account) {
			const dsn = dsnUtils.parse(content, email.headers);
			if (dsn) {
				const emailRow = await emailService.updateEmailStatus({ env }, {
					status: dsn.status,
					resendEmailId: dsn.originalMessageId,
					message: dsn.message
				});
				if (!emailRow) {
					console.warn(`dsn: no matched sent email, message-id ${dsn.originalMessageId}, status ${dsn.status}`);
				} else if (emailRow.status === dsn.status) {
					notifyMailStatusWs(env, ctx, emailRow);
				}
			}
		}


		if (!email.to) {
			email.to = [{ address: message.to, name: emailUtils.getName(message.to)}]
		}

		const toName = email.to.find(item => item.address === message.to)?.name || '';
		const code = await aiService.extractCode({ env }, email, { aiCode, aiCodeFilter });
		const fromAddress = email.from?.address || '';

		const params = {
			toEmail: message.to,
			toName: toName,
			sendEmail: fromAddress,
			name: email.from?.name || emailUtils.getName(fromAddress),
			senderEmail: message.from || '',
			subject: email.subject,
			code,
			content: email.html,
			text: email.text,
			cc: email.cc ? JSON.stringify(email.cc) : '[]',
			bcc: email.bcc ? JSON.stringify(email.bcc) : '[]',
			recipient: JSON.stringify(email.to),
			inReplyTo: email.inReplyTo,
			relation: email.references,
			messageId: email.messageId,
			userId: account ? account.userId : 0,
			accountId: account ? account.accountId : 0,
			isDel: isDel.DELETE,
			status: emailConst.status.SAVING
		};

		const attachments = [];
		const cidAttachments = [];

		for (let item of email.attachments) {
			let attachment = { ...item };
			attachment.key = constant.ATTACHMENT_PREFIX + await fileUtils.getBuffHash(attachment.content) + fileUtils.getExtFileName(item.filename);
			attachment.size = item.content.length ?? item.content.byteLength;
			attachments.push(attachment);
			if (attachment.contentId) {
				cidAttachments.push(attachment);
			}
		}

		let emailRow = await emailService.receive({ env }, params, cidAttachments, r2Domain);

		attachments.forEach(attachment => {
			attachment.emailId = emailRow.emailId;
			attachment.userId = emailRow.userId;
			attachment.accountId = emailRow.accountId;
		});

		try {
			if (attachments.length > 0) {
				await attService.addAtt({ env }, attachments);
			}
		} catch (e) {
			console.error(e);
		}

		emailRow = await emailService.completeReceive({ env }, account ? emailConst.status.RECEIVE : emailConst.status.NOONE, emailRow.emailId);

		// 有账号才推个人收件箱；无人收件（无 account / userId=0）只推全部邮件。
		notifyMailWs(env, ctx, emailRow);

		if (ruleType === settingConst.ruleType.RULE) {
			if (!emailService.matchForwardRule({
				ruleEmail,
				userEmail: userRow?.email
			})) {
				return;
			}
		}

		//转发到TG
		if (tgBotStatus === settingConst.tgBotStatus.OPEN && tgChatId) {
			await telegramService.sendEmailToBot({ env }, emailRow)
		}

		//转发到其他邮箱
		if (forwardStatus === settingConst.forwardStatus.OPEN && forwardEmail) {

			const emails = forwardEmail.split(',').map(item => item.trim()).filter(Boolean);

			await Promise.all(emails.map(async address => {

				try {
					await message.forward(address);
					return;
				} catch (e) {
					console.error(`转发邮箱 ${address} 失败：${e?.name || ''} ${e?.message || '(无错误信息)'}`, e);
				}

				// message.forward 依赖 Email Routing 的目标地址校验和邮件运行时状态，失败时可能不带错误文案。
				// 此时改用 send_email 绑定，按已解析内容重建邮件投递，保证转发不丢信。
				try {
					await forwardMime.send(env.forward, {
						accountEmail: message.to,
						name: emailUtils.getName(message.to),
						replyTo: fromAddress,
						receiveEmail: [{ address, name: '' }],
						subject: email.subject,
						text: email.text,
						html: email.html,
						attachments: await emailService.toCloudflareAttachments(email.attachments || [])
					}, address);
				} catch (e) {
					console.error(`转发邮箱 ${address} 失败：${e?.name || ''} ${e?.message || '(无错误信息)'}`, e);
				}

				// Cloudflare 出站到目标 MX（例如 mx3.qq.com）TLS 握手失败时，上面两条 Cloudflare 通道都会失败。
				// 改用项目自有的发信通道（Resend / Brevo / 自建 SMTP），走不同出口。
				let resendTokens = settingRow.resendTokens || {};
				if (typeof resendTokens === 'string') {
					try {
						resendTokens = JSON.parse(resendTokens);
					} catch (e) {
						resendTokens = {};
					}
				}
				const resendToken = resendTokens[emailUtils.getDomain(message.to)];

				if (resendToken) {
					try {
						const result = await emailService.sendByResend(resendToken, {
							accountEmail: message.to,
							name: emailUtils.getName(message.to),
							receiveEmail: [address],
							ccEmail: [],
							bccEmail: [],
							subject: email.subject,
							text: email.text,
							html: email.html,
							attachments: email.attachments || []
						});
						if (!result?.error) {
							return;
						}
						console.error(`转发邮箱 ${address} Resend 失败：${result.error?.message || JSON.stringify(result.error)}`);
					} catch (e) {
						console.error(`转发邮箱 ${address} Resend 失败：${e?.name || ''} ${e?.message || '(无错误信息)'}`, e);
					}
				}

				const smtpConfig = smtpService.getConfig(settingRow, message.to, 'brevoSmtpDomains')
					|| smtpService.getConfig(settingRow, message.to);

				if (!smtpConfig) {
					console.error(`转发邮箱 ${address} 失败：未配置可用的 Resend/SMTP 通道`);
					return;
				}

				try {
					await smtpService.send(smtpConfig, {
						accountEmail: message.to,
						name: emailUtils.getName(message.to),
						receiveEmail: [address],
						subject: email.subject,
						text: email.text,
						html: email.html,
						attachments: email.attachments || []
					});
				} catch (e) {
					console.error(`转发邮箱 ${address} SMTP 失败：${e?.name || ''} ${e?.message || '(无错误信息)'}`, e);
				}

			}));

		}

		//转发到 Webhook
		if (webhookStatus === settingConst.webhookStatus.OPEN && webhookUrl) {
			await webhookService.sendEmail({ env }, emailRow, webhookUrl, webhookRetry, webhookSecret);
		}

	} catch (e) {
		console.error('邮件接收异常: ', e);
		throw e
	}
}

function checkBlock(blackSubjectStr, blackContentStr, blackFromStr, email) {

	const blackFromList = blackFromStr ? blackFromStr.split(',') : []
	const blackContentList = blackContentStr ? blackContentStr.split(',') : []
	const blackSubjectList = blackSubjectStr ? blackSubjectStr.split(',') : []

	for (const blackSubject of blackSubjectList) {
		if (email.subject?.includes(blackSubject)) {
			return true
		}
	}

	for (const blackContent of blackContentList) {
		if (email.html?.includes(blackContent) || email.text?.includes(blackContent)) {
			return true
		}
	}

	for (const blackFrom of blackFromList) {
		if (email.from.address === blackFrom || emailUtils.getDomain(email.from.address) === blackFrom) {
			return true
		}
	}

	return false

}
