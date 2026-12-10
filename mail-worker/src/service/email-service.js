import orm from '../entity/orm';
import email from '../entity/email';
import { emailListColumns, emailBriefColumns, EMAIL_LIST_TEXT_LEN } from '../lib/email-list-columns';
import { attConst, emailConst, isDel, settingConst } from '../const/entity-const';
import { and, desc, eq, gt, inArray, notInArray, lt, count, asc, sql, ne, or, like, lte, gte } from 'drizzle-orm';
import { star } from '../entity/star';
import settingService from './setting-service';
import accountService from './account-service';
import BizError from '../error/biz-error';
import emailUtils from '../utils/email-utils';
import fileUtils from '../utils/file-utils';
import { Resend } from 'resend';
import attService from './att-service';
import { parseHTML } from 'linkedom';
import userService from './user-service';
import blacklistService from './blacklist-service';
import roleService from './role-service';
import user from '../entity/user';
import starService from './star-service';
import dayjs from 'dayjs';
import kvConst from '../const/kv-const';
import { t } from '../i18n/i18n'
import domainUtils from '../utils/domain-uitls';
import account from "../entity/account";
import { att } from '../entity/att';
import telegramService from './telegram-service';
import webhookService from './webhook-service';
import forwardMime from '../utils/forward-mime';
import verifyUtils from '../utils/verify-utils';
import { notifyMailWsFromContext } from '../websocket/notify';
import proxyService from './proxy-service';
import smtpService from './smtp-service';
import userContext from '../security/user-context';

const emailService = {

	async list(c, params, userId) {

		let {
			emailId,
			type,
			accountId,
			size,
			timeSort,
			allReceive,
			full,
			text,
			searchType,
			startDate,
			endDate,
		} = params;

		size = Number(size);
		type = Number(type);
		emailId = Number(emailId) || 0;
		timeSort = Number(timeSort);
		accountId = Number(accountId);
		allReceive = Number(allReceive);
		full = Number(full);

		if (isNaN(type)) {
			type = 0;
		}

		if (isNaN(accountId)) {
			throw new BizError(t('emptyAccountId'));
		}

		if (isNaN(size)) {
			size = 10;
		}

		if (isNaN(full)) {
			full = 1;
		}

		full = full === 1;

		if (size > 50) {
			size = 50;
		}

		if (isNaN(allReceive)) {
			let accountRow = await accountService.selectById(c, accountId);
			allReceive = accountRow.allReceive;
		}

		const filters = this.emailListFilters({
			userId,
			accountId,
			type,
			allReceive,
			emailId,
			timeSort,
			text,
			searchType,
			startDate,
			endDate,
		});
		const countFilters = this.emailListFilters({
			userId,
			accountId,
			type,
			allReceive,
			withCursor: false,
			text,
			searchType,
			startDate,
			endDate,
		});
		const columns = full ? emailListColumns : emailBriefColumns;

		const query = orm(c)
			.select({
				...columns,
				starId: star.starId
			})
			.from(email)
			.leftJoin(
				star,
				and(
					eq(star.emailId, email.emailId),
					eq(star.userId, userId)
				)
			)
			.innerJoin(
				account,
				eq(account.accountId, email.accountId)
			)
			.where(and(...filters));

		if (timeSort) {
			query.orderBy(asc(email.emailId));
		} else {
			query.orderBy(desc(email.emailId));
		}

		const listQuery = query.limit(size).all();

		// count 只在首屏摘要请求里需要：完整列表不展示总数，翻页时总数不变。
		const needTotal = !full && !emailId;
		const totalQuery = needTotal
			? orm(c).select({ total: count() }).from(email)
				.innerJoin(
					account,
					eq(account.accountId, email.accountId)
				)
				.where(and(...countFilters))
				.get()
			: null;

		const latestEmailQuery = orm(c).select({
			emailId: email.emailId,
			accountId: email.accountId,
			userId: email.userId,
		}).from(email).where(
			and(
				eq(email.userId, userId),
				eq(email.type, type),
				eq(email.isDel, isDel.NORMAL),
				allReceive ? undefined : eq(email.accountId, accountId)
			))
			.orderBy(desc(email.emailId)).limit(1).get();

		let [list, totalRow, latestEmail] = await Promise.all([listQuery, totalQuery, latestEmailQuery]);

		list = list.map(item => ({
			...item,
			isStar: item.starId != null ? 1 : 0
		}));

		if (full) {
			await this.emailAddAtt(c, list);
		} else {
			this.applyListText(list);
		}

		if (!latestEmail) {
			latestEmail = {
				emailId: 0,
				accountId: accountId,
				userId: userId,
			}
		}

		return { list, total: totalRow?.total, latestEmail };
	},

	toListText(item) {
		const limit = EMAIL_LIST_TEXT_LEN;
		if (item.text) {
			const text = emailUtils.formatText(item.text).replace(/\s+/g, ' ').trim();
			if (text) {
				return text.slice(0, limit);
			}
		}
		return this.stripHtml(item.content, limit);
	},

	// 列表摘要只需一段纯文本，用正则去标签，避免为每封邮件构建 DOM。
	// 空白压缩与实体解码只处理摘要长度附近的前缀，大正文不再整篇多扫两遍。
	stripHtml(html, limit = EMAIL_LIST_TEXT_LEN) {
		if (!html) {
			return '';
		}
		const text = String(html)
			.replace(/<!--[\s\S]*?-->/g, ' ')
			.replace(/<(head|style|script|title)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ')
			.replace(/<[^>]*>/g, ' ');
		const prefixLen = Math.max(limit * 8, 2048);
		let plain = emailUtils.decodeEntities(text.slice(0, prefixLen)).replace(/\s+/g, ' ').trim();
		// 标签密集的邮件前 2.4KB 可能凑不满摘要，此时再压缩全文。
		if (plain.length < limit && text.length > prefixLen) {
			plain = emailUtils.decodeEntities(text).replace(/\s+/g, ' ').trim();
		}
		return plain.slice(0, limit);
	},

	applyListText(list) {
		for (const item of list) {
			item.listText = this.toListText(item);
			delete item.text;
			delete item.content;
		}
		return list;
	},

	// 时间范围先通过窄索引筛出 ID，避免逐行读取大字段之后的 create_time。
	createTimeCondition({ startDate, endDate, userId }) {
		if (!startDate && !endDate) return null;
		const parts = [];
		if (userId) parts.push(sql`e.user_id = ${userId}`);
		if (startDate) parts.push(sql`e.create_time >= ${startDate}`);
		if (endDate) parts.push(sql`e.create_time <= ${endDate}`);
		return sql`${email.emailId} IN (SELECT e.email_id FROM email AS e WHERE ${sql.join(parts, sql` AND `)})`;
	},

	// 两个地址分别扫描各自的索引；UNION 去重，避免同时命中时重复计数。
	// 显式指定索引，避免 D1 为 UNION 合并排序而改用表扫描。
	emailAddressCondition(pattern) {
		return sql`${email.emailId} IN (
			SELECT e.email_id FROM email AS e INDEXED BY idx_email_to_email_nocase WHERE e.to_email COLLATE NOCASE LIKE ${pattern}
			UNION
			SELECT e.email_id FROM email AS e INDEXED BY idx_email_send_email_nocase WHERE e.send_email COLLATE NOCASE LIKE ${pattern}
		)`;
	},

	emailListFilters({
		userId,
		accountId,
		type,
		allReceive,
		emailId,
		timeSort,
		withCursor = true,
		text,
		searchType,
		startDate,
		endDate,
	}) {
		const conditions = [
			eq(email.userId, userId),
			eq(email.type, type),
			eq(email.isDel, isDel.NORMAL),
			eq(account.isDel, isDel.NORMAL),
		];
		if (!allReceive) {
			conditions.push(eq(email.accountId, accountId));
		}
		if (withCursor && emailId) {
			conditions.push(timeSort ? gt(email.emailId, emailId) : lt(email.emailId, emailId));
		}

		if (text?.trim() && searchType) {
			const searchText = `%${text.trim()}%`;

			if (searchType === 'subject') {
				conditions.push(sql`${email.subject} COLLATE NOCASE LIKE ${searchText}`);
			}

			if (searchType === 'content') {
				conditions.push(
					or(
						sql`${email.text} COLLATE NOCASE LIKE ${searchText}`,
						sql`${email.content} COLLATE NOCASE LIKE ${searchText}`,
					)
				);
			}

			if (searchType === 'sender') {
				conditions.push(sql`${email.name} COLLATE NOCASE LIKE ${searchText}`);
			}

			if (searchType === 'senderAddress') {
				conditions.push(sql`${email.sendEmail} COLLATE NOCASE LIKE ${searchText}`);
			}

			if (searchType === 'recipientAddress') {
				// 发件记录的收件人保存在 recipient JSON 里，to_email 为空，需一并匹配。
				conditions.push(
					or(
						sql`${email.toEmail} COLLATE NOCASE LIKE ${searchText}`,
						sql`${email.recipient} COLLATE NOCASE LIKE ${searchText}`,
					)
				);
			}
		}

		const timeCond = this.createTimeCondition({ startDate, endDate, userId });
		if (timeCond) conditions.push(timeCond);

		return conditions;
	},

	allEmailListFilters({ emailId, name, subject, accountEmail, userEmail, type, timeSort, withCursor = true, text, searchType, startDate, endDate }) {
		const conditions = [
			ne(email.status, emailConst.status.SAVING)
		];

		if (type === 'send') {
			conditions.push(eq(email.type, emailConst.type.SEND));
		}

		if (type === 'receive') {
			conditions.push(eq(email.type, emailConst.type.RECEIVE));
		}

		if (type === 'delete') {
			conditions.push(eq(email.isDel, isDel.DELETE));
		}

		if (type === 'noone') {
			conditions.push(eq(email.status, emailConst.status.NOONE));
		}

		if (userEmail) {
			conditions.push(sql`${user.email} COLLATE NOCASE LIKE ${userEmail + '%'}`);
		}

		if (accountEmail) {
			conditions.push(this.emailAddressCondition(accountEmail + '%'));
		}

		if (name) {
			conditions.push(sql`${email.name} COLLATE NOCASE LIKE ${name + '%'}`);
		}

		if (subject) {
			conditions.push(sql`${email.subject} COLLATE NOCASE LIKE ${subject + '%'}`);
		}

		if (text?.trim() && searchType) {
			const searchText = `%${text.trim()}%`;

			if (searchType === 'subject') {
				conditions.push(sql`${email.subject} COLLATE NOCASE LIKE ${searchText}`);
			}

			if (searchType === 'sender') {
				conditions.push(sql`${email.name} COLLATE NOCASE LIKE ${searchText}`);
			}

			if (searchType === 'senderAddress') {
				conditions.push(sql`${email.sendEmail} COLLATE NOCASE LIKE ${searchText}`);
			}

			if (searchType === 'recipientAddress') {
				// 发件记录的收件人保存在 recipient JSON 里，to_email 为空，需一并匹配。
				conditions.push(
					or(
						sql`${email.toEmail} COLLATE NOCASE LIKE ${searchText}`,
						sql`${email.recipient} COLLATE NOCASE LIKE ${searchText}`,
					)
				);
			}

			if (searchType === 'user') {
				conditions.push(sql`${user.email} COLLATE NOCASE LIKE ${searchText}`);
			}

			if (searchType === 'account') {
				conditions.push(this.emailAddressCondition(searchText));
			}
		}

		const timeCond = this.createTimeCondition({ startDate, endDate });
		if (timeCond) conditions.push(timeCond);

		if (withCursor && emailId) {
			conditions.push(timeSort ? gt(email.emailId, emailId) : lt(email.emailId, emailId));
		}

		return conditions;
	},

	async delete(c, params, userId) {
		const { emailIds } = params;
		const emailIdList = emailIds.split(',').map(Number);
		const { syncDelete } = await settingService.query(c);

		if (syncDelete === settingConst.syncDelete.OPEN) {
			const owned = await orm(c).select({ emailId: email.emailId }).from(email)
				.where(and(eq(email.userId, userId), inArray(email.emailId, emailIdList)))
				.all();
			const ownedIds = owned.map(row => row.emailId);
			if (ownedIds.length) {
				await this.physicsDelete(c, { emailIds: ownedIds.join(',') });
			}
			return;
		}

		await orm(c).update(email).set({ isDel: isDel.DELETE }).where(
			and(
				eq(email.userId, userId),
				inArray(email.emailId, emailIdList)))
			.run();
	},

	receive(c, params, cidAttList, r2domain) {
		params.content = this.imgReplace(params.content, cidAttList, r2domain)
		return orm(c).insert(email).values({ ...params }).returning().get();
	},

	normalizeAddressList(value) {
		if (value == null || value === '') {
			return [];
		}
		const list = Array.isArray(value) ? value : [value];
		const result = [];
		const seen = new Set();
		for (const item of list) {
			const address = String(item ?? '').trim();
			if (!address) {
				continue;
			}
			if (!verifyUtils.isEmail(address)) {
				throw new BizError(t('notEmail'));
			}
			const key = address.toLowerCase();
			if (seen.has(key)) {
				continue;
			}
			seen.add(key);
			result.push(address);
		}
		return result;
	},

	// 发送入口：公共校验、参数准备、渠道选择和结果汇总。
	async send(c, params, userId) {
		const _t0 = Date.now();
		const _log = (stage, extra = '') => console.log(`[send-trace] ${stage} +${Date.now() - _t0}ms ${extra}`);
		_log('start', `accountId=${params.accountId} contentLen=${(params.content || '').length} att=${(params.attachments || []).length} manyType=${params.manyType}`);
		let {
			accountId, //发送账号id
			name, //发件人名字
			sendType, //发件类型
			emailId, //邮件id，如果是回复邮件会带
			receiveEmail, //收件人邮箱
			ccEmail, //抄送
			bccEmail, //密送
			text, //邮件纯文本
			content, //邮件内容
			subject, //邮件标题
			attachments = [] //附件
		} = params;

		// 子邮箱 token：发件身份锁定为登录时的子邮箱，忽略调用方传入的 accountId，
		// 确保用子邮箱 API 登录后发件人显示为子邮箱。
		if (!userContext.getIsPrimary(c)) {
			const tokenAccountId = userContext.getAccountId(c);
			if (!tokenAccountId) {
				throw new BizError(t('senderAccountNotExist'));
			}
			accountId = tokenAccountId;
		}

		receiveEmail = this.normalizeAddressList(receiveEmail);
		ccEmail = this.normalizeAddressList(ccEmail);
		bccEmail = this.normalizeAddressList(bccEmail);

		// 发送前过滤本地黑名单：被 webhook 判定为不可达的收件人不再发送，
		// 并把被拦截的地址一并返回给调用方提示。master 开关关闭时不拦截。
		const blockedRecipients = [];
		if (await blacklistService.isInterceptionEnabled(c)) {
			const blacklisted = await blacklistService.blockedEmails(c, [
				...receiveEmail,
				...ccEmail,
				...bccEmail
			]);
			if (blacklisted.size > 0) {
				const filterOutBlacklisted = (list) => list.filter(addr => {
					if (blacklisted.has(addr.toLowerCase())) {
						blockedRecipients.push(addr);
						return false;
					}
					return true;
				});
				receiveEmail = filterOutBlacklisted(receiveEmail);
				ccEmail = filterOutBlacklisted(ccEmail);
				bccEmail = filterOutBlacklisted(bccEmail);
			}
		}

		// 全部收件人均命中黑名单：不再直接拒发，而是在后面存一条「本地拦截」发件记录并返回，更直观。
		const allRecipientsBlocked = blockedRecipients.length > 0
			&& receiveEmail.length === 0 && ccEmail.length === 0 && bccEmail.length === 0;

		// 未指定收件人（且并非被黑名单全部拦截）→ 不允许发送。
		if (!allRecipientsBlocked && receiveEmail.length === 0) {
			throw new BizError(t('emptyReceiveEmail'));
		}

		const takenAddress = new Set(receiveEmail.map(item => item.toLowerCase()));
		ccEmail = ccEmail.filter(address => !takenAddress.has(address.toLowerCase()));
		ccEmail.forEach(address => takenAddress.add(address.toLowerCase()));
		bccEmail = bccEmail.filter(address => !takenAddress.has(address.toLowerCase()));

		const settingRow = await settingService.query(c);
		const { resendTokens, r2Domain, send, domainList } = settingRow;

		// 引用正文里的 /proxy?url= 还原成原始外链再发。
		content = proxyService.restoreHtml(content);
		let { imageDataList, html } = await attService.toImageUrlHtml(c, content);
		_log('toImageUrlHtml', `imageDataList=${imageDataList.length} htmlLen=${html.length}`);

		//判断是否关闭发件功能
		if (send === settingConst.send.CLOSE) {
			throw new BizError(t('disabledSend'), 403);
		}

		const userRow = await userService.selectById(c, userId);
		const roleRow = await roleService.selectById(c, userRow.type);

		// 分开发送不带抄送和密送。
		const separate = params.manyType === 'divide';
		if (separate) {
			ccEmail = [];
			bccEmail = [];
		}
		const copyCount = ccEmail.length + bccEmail.length;
		const quotaCount = receiveEmail.length + copyCount;

		//判断接收方是不是全部为站内邮箱
		const allInternal = [...receiveEmail, ...ccEmail, ...bccEmail].every(email => {
			const domain = '@' + emailUtils.getDomain(email);
			return domainList.includes(domain);
		});

		if (c.env.admin !== userRow.email) {

			//发件被禁用
			if (roleRow.sendType === 'ban') {
				throw new BizError(t('bannedSend'), 403);
			}

			//发件被禁用
			if (roleRow.sendType === 'internal' && !allInternal) {
				throw new BizError(t('onlyInternalSend'), 403);
			}

		}

		//如果不是管理员，权限设置了发送次数
		if (c.env.admin !== userRow.email && roleRow.sendCount) {

			if (userRow.sendCount >= roleRow.sendCount) {
				if (roleRow.sendType === 'day') throw new BizError(t('daySendLimit'), 403);
				if (roleRow.sendType === 'count') throw new BizError(t('totalSendLimit'), 403);
			}

			if (userRow.sendCount + quotaCount > roleRow.sendCount) {
				if (roleRow.sendType === 'day') throw new BizError(t('daySendLack'), 403);
				if (roleRow.sendType === 'count') throw new BizError(t('totalSendLack'), 403);
			}

		}

		const accountRow = await accountService.selectById(c, accountId);

		if (!accountRow) {
			throw new BizError(t('senderAccountNotExist'));
		}

		if (accountRow.userId !== userId) {
			throw new BizError(t('sendEmailNotCurUser'));
		}

		if (c.env.admin !== userRow.email) {
			//用户没有这个域名的使用权限
			if(!roleService.hasAvailDomainPerm(roleRow.availDomain, accountRow.email)) {
				throw new BizError(t('noDomainPermSend'),403)
			}

		}

		const domain = emailUtils.getDomain(accountRow.email);
		const resendToken = resendTokens[domain];
		const useCloudflareEmail = !!c.env.email;
		// SMTP 支持按发件域名配置，未单独配置的域名回落到全局默认配置。
		const smtpConfig = smtpService.getConfig(settingRow, accountRow.email);
		// Brevo 专用 SMTP：Resend 之后、原 SMTP 之前的中继通道，配置结构与原 SMTP 完全一致。
		const brevoSmtpConfig = smtpService.getConfig(settingRow, accountRow.email, 'brevoSmtpDomains');
		_log('channel-select', `domain=${domain} resendToken=${!!resendToken} brevo=${brevoSmtpConfig ? brevoSmtpConfig.host : 'null'} smtp=${smtpConfig ? smtpConfig.host : 'null'} cfEmail=${useCloudflareEmail} allInternal=${allInternal}`);

		//如果接收方存在站外邮箱，又没有发信服务
		if (!useCloudflareEmail && !resendToken && !brevoSmtpConfig && !smtpConfig && !allInternal) {
			throw new BizError(t('noSendProvider'));
		}

		//没有发件人名字自动截取
		if (!name) {
			name = emailUtils.getName(accountRow.email);
		}

		let emailRow = {
			messageId: null
		};

		//如果是回复邮件
		if (sendType === 'reply') {

			emailRow = await this.selectById(c, emailId);

			if (!emailRow) {
				throw new BizError(t('notExistEmailReply'));
			}

		}

		const sendParams = {
			name,
			accountEmail: accountRow.email,
			receiveEmail,
			ccEmail,
			bccEmail,
			subject,
			text,
			html,
			attachments: [...imageDataList, ...attachments],
			sendType,
			messageId: emailRow.messageId
		};

		if (imageDataList.length > 10) {
			throw new BizError(t('imageAttLimit'));
		}
		if (attachments.length > 10) {
			throw new BizError(t('attLimit'));
		}

		if (!allInternal) {
			const perMessageCount = (separate ? 1 : receiveEmail.length) + copyCount;
			if (perMessageCount > 50) {
				throw new BizError(t('recipientLimit'));
			}
		}

		// sendParams 用于渠道请求，saveParams 保留保存记录所需的账号、权限和附件数据。
		const context = {
			separate, allInternal, useCloudflareEmail, resendToken, brevoSmtpConfig, smtpConfig, sendParams,
			saveParams: {
				accountId, userId, name, subject, text, html,
				sendEmail: accountRow.email,
				ccEmail, bccEmail,
				messageId: emailRow.messageId,
				sendType, useCloudflareEmail, roleRow, r2Domain,
				imageDataList, attachments
			}
		};

		// 被本地黑名单拦截的收件人：存一条「本地拦截」发件记录，直观展示在已发送里；
		// 不计发信配额、不经发信渠道。
		const blockedEmailResults = [];
		if (blockedRecipients.length > 0) {
			blockedEmailResults.push(await this.saveBlockedEmail(c, { ...context.saveParams, receiveEmail: blockedRecipients }));
		}

		// 全部收件人都被拦截：仅返回本地拦截记录，不进入发信流程。
		if (allRecipientsBlocked) {
			if (!separate) return { emails: blockedEmailResults, blockedRecipients };
			return { emails: blockedEmailResults, failedRecipients: [], blockedRecipients, error: '' };
		}

		// 全部站内收件人走本地投递；存在站外收件人时优先 CF，其次 Resend（额度用尽自动降级），
		// 再走 Brevo 专用 SMTP → 原 SMTP 候选链（Brevo 超限/失败自动回退原 SMTP）。
		let deliveries;
		if (allInternal) {
			_log('dispatch', 'channel=internal');
			deliveries = this.sendInternal(c, context);
		} else if (useCloudflareEmail) {
			_log('dispatch', 'channel=cloudflare');
			deliveries = this.sendCloudflare(c, context);
		} else if (resendToken) {
			_log('dispatch', 'channel=resend');
			deliveries = this.sendResend(c, context);
		} else {
			const primary = brevoSmtpConfig || smtpConfig;
			_log('dispatch', `channel=smtp-chain brevo=${!!brevoSmtpConfig} smtp=${!!smtpConfig} host=${primary.host}:${primary.port} forceSender=${primary.forceSender}`);
			deliveries = this.sendSmtp(c, context);
		}

		const emailResults = [...blockedEmailResults];
		let sendError = '';

		// 渠道每完成一组发送并保存记录后返回结果，后续发送失败仍保留已完成部分。
		for await (const delivery of deliveries) {
			if (delivery.error) {
				sendError = delivery.error.message;
				_log('delivery-error', sendError);
				break;
			}
			_log('delivery-ok', `count=${delivery.emails?.length || 0}`);
			emailResults.push(...delivery.emails);
		}
		_log('done', `results=${emailResults.length} error=${sendError || 'none'}`);

		if (!separate) {
			if (sendError) throw new BizError(sendError);
			return { emails: emailResults, blockedRecipients };
		}

		// 分开发送只返回尚未完成的收件人，供前端保留并重试。
		const sentRecipients = emailResults.flatMap(item =>
			JSON.parse(item.recipient).map(recipient => recipient.address)
		);
		return {
			emails: emailResults,
			failedRecipients: sendParams.receiveEmail.filter(address => !sentRecipients.includes(address)),
			blockedRecipients,
			error: sendError
		};
	},

	// 站内发送：普通发送共用一条发件记录，分开发送则每人一条，再写入站内收件箱。
	async *sendInternal(c, { separate, sendParams, saveParams }) {
		const recipientGroups = separate
			? sendParams.receiveEmail.map(address => [address])
			: [sendParams.receiveEmail];
		for (const receiveEmail of recipientGroups) {
			const emailResult = await this.saveSentEmail(c, { ...saveParams, receiveEmail });
			const inboxAddresses = [...receiveEmail, ...sendParams.ccEmail, ...sendParams.bccEmail];
			const emailRowList = await this.HandleOnSiteEmail(c, inboxAddresses, emailResult, emailResult.attList);
			await this.forwardOnSiteEmail(c, emailRowList, { sendParams: { ...sendParams, receiveEmail } });
			yield { emails: [emailResult] };
		}
	},

	// CF 发送：普通发送一次提交所有收件人，分开发送逐人调用并保存结果。
	async *sendCloudflare(c, { separate, sendParams, saveParams }) {
		const recipientGroups = separate
			? sendParams.receiveEmail.map(address => [address])
			: [sendParams.receiveEmail];
		for (const receiveEmail of recipientGroups) {
			let result;
			try {
				result = await this.sendByCloudflareEmail(c, { ...sendParams, receiveEmail });
			} catch (error) {
				if (!separate) throw error;
				// 分开发送遇到渠道错误即停止，已成功的记录由入口汇总。
				yield { error: { message: error.message } };
				return;
			}
			const emailResult = await this.saveSentEmail(c, {
				...saveParams, receiveEmail, providerId: result.data.id
			});
			yield { emails: [emailResult] };
		}
	},

	// Resend 分开发送一次最多提交 100 封独立邮件，普通发送仍调用单封接口；超限且配置了 SMTP 时改由 SMTP 逐人发送。
	async *sendResend(c, { separate, resendToken, brevoSmtpConfig, smtpConfig, sendParams, saveParams }) {
		if (separate && sendParams.receiveEmail.length > 100) {
			if (!brevoSmtpConfig && !smtpConfig) {
				throw new BizError(t('resendRecipientLimit'));
			}
			yield* this.sendSmtp(c, { separate, brevoSmtpConfig, smtpConfig, sendParams, saveParams });
			return;
		}
		// 批量接口不支持附件，包含正文转换得到的内嵌附件；配置了 SMTP 时改由 SMTP 逐人发送。
		if (separate && sendParams.attachments.length > 0) {
			if (!brevoSmtpConfig && !smtpConfig) {
				throw new BizError(t('resendSeparateAttachments'));
			}
			yield* this.sendSmtp(c, { separate, brevoSmtpConfig, smtpConfig, sendParams, saveParams });
			return;
		}
		// 该发件域名处于限流冷却期（截止下个正点）时，直接走 SMTP，避免每封信先吃一次 429。
		if (smtpConfig && await this.isResendCoolingDown(c, sendParams.accountEmail)) {
			yield* this.sendSmtp(c, { separate, brevoSmtpConfig, smtpConfig, sendParams, saveParams });
			return;
		}
		let result;
		try {
			result = separate
				? await this.sendBatchByResend(resendToken, sendParams)
				: await this.sendByResend(resendToken, sendParams);
		} catch (error) {
			// Resend 额度/频率超限时自动降级到 SMTP；其他异常保持原有处理方式。
			const limitType = this.classifyResendRateLimit(error);
			if (limitType) {
				yield* this.resendLimitFallback(c, { separate, brevoSmtpConfig, smtpConfig, sendParams, saveParams, error, limitType });
				return;
			}
			if (!separate) throw error;
			yield { error: { message: error.message } };
			return;
		}
		if (result.error) {
			// Resend SDK 通过 error 字段返回限流错误（statusCode 429 / rate_limit_exceeded）。
			const limitType = this.classifyResendRateLimit(result.error);
			if (limitType) {
				yield* this.resendLimitFallback(c, { separate, brevoSmtpConfig, smtpConfig, sendParams, saveParams, error: result.error, limitType });
				return;
			}
			yield { error: result.error };
			return;
		}
		// 严格校验模式下，批量返回的邮件 ID 按提交顺序对应各收件人。
		const items = separate
			? sendParams.receiveEmail.map((address, index) => ({
				receiveEmail: [address], id: result.data.data[index].id
			}))
			: [{ receiveEmail: sendParams.receiveEmail, id: result.data?.id }];
		const emails = [];
		for (const item of items) {
			emails.push(await this.saveSentEmail(c, {
				...saveParams, receiveEmail: item.receiveEmail, providerId: item.id
			}));
		}
		yield { emails };
	},

	// Resend 限额/频率超限后的处理：按类型标记冷却，优先走 Brevo 专用 SMTP，再回退原 SMTP；两者都未配置才返回明确错误。
	async *resendLimitFallback(c, { separate, brevoSmtpConfig, smtpConfig, sendParams, saveParams, error, limitType }) {
		await this.markResendCooldown(c, sendParams.accountEmail, limitType, error);
		if (!brevoSmtpConfig && !smtpConfig) {
			const message = t('resendRateLimitNoSmtp');
			if (!separate) {
				throw new BizError(message);
			}
			yield { error: { message } };
			return;
		}
		yield* this.sendSmtp(c, { separate, brevoSmtpConfig, smtpConfig, sendParams, saveParams });
	},

	// Resend 限流类型识别：返回 'burst'（瞬时 429）| 'quota'（日/月配额耗尽）| null（非限流）
	// Resend 429 响应体：burst 的 message 是频率/窗口相关；quota 的 message 含 daily/monthly/plan。
	classifyResendRateLimit(error) {
		if (!error) return null;
		const isRateLimit = error.statusCode === 429 || error.status === 429
			|| error.name === 'rate_limit_exceeded'
			|| /rate.?limit|too many requests|quota exceeded/i.test(error.message || '');
		if (!isRateLimit) return null;
		const msg = (error.message || '').toLowerCase();
		if (/daily|monthly|plan|billing|subscription/.test(msg)) {
			return 'quota';
		}
		return 'burst';
	},

	// 冷却截止时间：quota 取下个正点（Resend 日配额按天刷新），burst 固定 10 分钟。
	// 若 Resend 响应带 retryAfter 头（秒），优先使用。
	resendCooldownDeadline(limitType, error, now = Date.now()) {
		// 优先用 Resend 返回的 retryAfter 提示
		const retry = error?.retryAfter || error?.retry_after || error?.headers?.['retry-after'];
		if (retry && /^\d+$/.test(String(retry))) {
			return now + Number(retry) * 1000;
		}
		if (limitType === 'quota') {
			// 日配额耗尽 → 冷却到下个正点（Resend 日配额 UTC 0 点刷新，整点对齐足够接近）
			const hour = 60 * 60 * 1000;
			const deadline = Math.ceil(now / hour) * hour;
			return deadline > now ? deadline : deadline + hour;
		}
		// burst：瞬时频率限流 → 冷却 10 分钟，让 SMTP 扛过 burst 窗口
		return now + 10 * 60 * 1000;
	},

	// 冷却标记按发件域名记录，KV 过期或读取失败都视为未冷却。
	async isResendCoolingDown(c, accountEmail) {
		try {
			const deadline = await c.env.kv.get(kvConst.RESEND_COOLDOWN + emailUtils.getDomain(accountEmail));
			return !!deadline && Number(deadline) > Date.now();
		} catch (error) {
			return false;
		}
	},

	// 冷却标记只用于减少限流期间的无效请求，写入失败不影响本次降级发送。
	async markResendCooldown(c, accountEmail, limitType = 'burst', error = null) {
		const now = Date.now();
		const deadline = this.resendCooldownDeadline(limitType, error, now);
		const expirationTtl = Math.max(60, Math.ceil((deadline - now) / 1000));
		try {
			await c.env.kv.put(kvConst.RESEND_COOLDOWN + emailUtils.getDomain(accountEmail), String(deadline), {
				expirationTtl
			});
		} catch (error) {
			// 忽略：KV 写入失败不应影响邮件降级发送。
		}
	},

	// Brevo 超限冷却按 SMTP 主机记录（同一 Brevo 账号可能被多个发件域名共用）。
	// KV 读取失败视为未冷却，不阻塞正常发送。
	async isBrevoCoolingDown(c, host) {
		if (!smtpService.isBrevoHost(host)) return false;
		try {
			const deadline = await c.env.kv.get(kvConst.BREVO_COOLDOWN + host);
			return !!deadline && Number(deadline) > Date.now();
		} catch (error) {
			return false;
		}
	},

	// 写入失败不影响本次超限错误的返回。
	async markBrevoCooldown(c, host, limitType = 'burst', error = null) {
		if (!smtpService.isBrevoHost(host)) return;
		const now = Date.now();
		const deadline = this.brevoCooldownDeadline(limitType, error, now);
		const expirationTtl = Math.max(60, Math.ceil((deadline - now) / 1000));
		try {
			await c.env.kv.put(kvConst.BREVO_COOLDOWN + host, String(deadline), { expirationTtl });
		} catch (error) {
			// 忽略：KV 写入失败不应影响超限提示的返回。
		}
	},

	// Brevo Key 每次发件成功后刷新最后使用时间（按 host+username 标识 Key），供保活任务判断空闲时长。
	// KV 写入失败不影响发件结果。
	async markBrevoKeyUsed(c, host, username) {
		if (!smtpService.isBrevoHost(host)) return;
		try {
			await c.env.kv.put(kvConst.BREVO_LAST_USED + smtpService.brevoKeyIdentity(host, username), String(Date.now()));
		} catch (error) {
			// 忽略：保活时间戳写入失败不影响本次发件。
		}
	},

	// quota 冷却到下个正点（Brevo 免费版日配额按天刷新，整点对齐足够接近），burst 固定 10 分钟。
	// 若报错带 retryAfter（秒），优先使用。
	brevoCooldownDeadline(limitType, error, now = Date.now()) {
		const retry = error?.retryAfter || error?.retry_after || error?.headers?.['retry-after'];
		if (retry && /^\d+$/.test(String(retry))) {
			return now + Number(retry) * 1000;
		}
		if (limitType === 'quota') {
			const hour = 60 * 60 * 1000;
			const deadline = Math.ceil(now / hour) * hour;
			return deadline > now ? deadline : deadline + hour;
		}
		return now + 10 * 60 * 1000;
	},

	// SMTP 候选链发送：按 Brevo 专用 SMTP → 原 SMTP 顺序尝试，任一成功即落库返回。
	// Brevo 超限会标记冷却并继续回退原 SMTP；冷却中的 Brevo 直接跳过；所有候选都失败时，
	// 最后失败为 Brevo 超限则返回干净的超限提示，否则返回原始 SMTP 错误。
	// 普通发送一次提交全部收件人，分开发送逐人调用。
	async *sendSmtp(c, { separate, brevoSmtpConfig, smtpConfig, sendParams, saveParams }) {
		// 构造候选链：Brevo 专用 → 原 SMTP；过滤空配置，按 host:port 去重避免重复投递。
		const candidates = [];
		const seen = new Set();
		for (const cfg of [brevoSmtpConfig, smtpConfig]) {
			if (!cfg || !cfg.host) continue;
			const key = `${cfg.host}:${cfg.port}`;
			if (seen.has(key)) continue;
			seen.add(key);
			candidates.push({ config: cfg, isBrevo: smtpService.isBrevoHost(cfg.host) });
		}
		if (candidates.length === 0) {
			throw new BizError(t('noSendProvider'));
		}

		const recipientGroups = separate
			? sendParams.receiveEmail.map(address => [address])
			: [sendParams.receiveEmail];

		for (const receiveEmail of recipientGroups) {
			let delivered = false;
			let messageId = null;
			let lastError = null;
			let lastLimitType = null;
			let lastIsBrevo = false;
			let brevoCoolingSkipped = false;

			for (const { config, isBrevo } of candidates) {
				// 冷却中的 Brevo 直接跳过，避免每封邮件先吃一次超限错误。
				if (isBrevo && await this.isBrevoCoolingDown(c, config.host)) {
					brevoCoolingSkipped = true;
					continue;
				}
				const _s = Date.now();
				try {
					console.log(`[send-trace] smtp-send-start to=${receiveEmail.length} host=${config.host}:${config.port} brevo=${isBrevo}`);
					messageId = await smtpService.send(config, { ...sendParams, receiveEmail });
					console.log(`[send-trace] smtp-send-ok +${Date.now() - _s}ms`);
					// Brevo 发件成功即视为 Key 被使用，刷新最后使用时间，重置 90 天过期计时。
					if (isBrevo) {
						await this.markBrevoKeyUsed(c, config.host, config.credentials?.username);
					}
					delivered = true;
					break;
				} catch (error) {
					lastError = error;
					// 记录最后一次真正失败的候选，供全部失败时判断该返回哪种提示。
					lastIsBrevo = isBrevo;
					lastLimitType = smtpService.classifyRateLimit(error);
					if (isBrevo && lastLimitType) {
						// Brevo 额度/频率超限：标记冷却，继续回退下一候选，而不是直接返回原始报错。
						await this.markBrevoCooldown(c, config.host, lastLimitType, error);
						console.log(`[send-trace] smtp-brevo-limit type=${lastLimitType} host=${config.host} -> fallback err=${error?.message || String(error)}`);
					} else {
						console.log(`[send-trace] smtp-send-fail +${Date.now() - _s}ms host=${config.host} err=${error?.message || String(error)}`);
					}
					// 继续尝试下一候选
				}
			}

			if (!delivered) {
				// 没有任何候选真正尝试过（全部因 Brevo 冷却被跳过）：Brevo 仍在冷却，返回干净超限提示。
				let isBrevoLimit = !!(lastLimitType && lastIsBrevo);
				let message;
				if (!lastError && brevoCoolingSkipped) {
					isBrevoLimit = true;
					message = t('brevoRateLimit');
				} else if (isBrevoLimit) {
					message = t('brevoRateLimit');
				} else if (lastIsBrevo && lastError && smtpService.isAuthFail(lastError)) {
					// Brevo 认证失败：给出可操作提示（SMTP 登录名 / SMTP Key 易与账号邮箱、API Key 混淆）。
					message = t('brevoAuthFail');
				} else {
					message = t('smtpSendFail') + (lastError?.message || String(lastError));
				}
				if (!separate) {
					throw isBrevoLimit ? new BizError(message, 403) : new BizError(message);
				}
				yield { error: { message } };
				return;
			}

			// providerId 落库后，退信（DSN）可按 Message-ID 匹配到这条发件记录。
			const _s2 = Date.now();
			const emailResult = await this.saveSentEmail(c, { ...saveParams, receiveEmail, providerId: messageId });
			console.log(`[send-trace] smtp-save-ok +${Date.now() - _s2}ms`);
			yield { emails: [emailResult] };
		}
	},

	// 三个渠道共用的发件记录保存：恢复正文图片 URL、保存附件并更新发送计数。
	async saveSentEmail(c, params) {
		const {
			accountId, userId, name, subject, text, html, sendEmail, receiveEmail,
			ccEmail = [], bccEmail = [],
			providerId, messageId, sendType, useCloudflareEmail,
			roleRow, r2Domain, attachments
		} = params;
		const imageDataList = params.imageDataList.map(item => ({
			...item, contentId: `<${item.contentId.replace(/^<|>$/g, '')}>`
		}));
		const emailData = {
			sendEmail, name, subject, text, accountId, userId,
			content: this.imgReplace(html, imageDataList, r2Domain),
			status: useCloudflareEmail ? emailConst.status.DELIVERED : emailConst.status.SENT,
			type: emailConst.type.SEND,
			resendEmailId: providerId,
			recipient: JSON.stringify(receiveEmail.map(address => ({ address, name: '' }))),
			cc: JSON.stringify(ccEmail.map(address => ({ address, name: '' }))),
			bcc: JSON.stringify(bccEmail.map(address => ({ address, name: '' })))
		};
		if (sendType === 'reply') {
			emailData.inReplyTo = messageId;
			emailData.relation = messageId;
		}
		const deliveredCount = receiveEmail.length + ccEmail.length + bccEmail.length;
		if (roleRow.sendCount && roleRow.sendType !== 'internal') {
			await userService.incrUserSendCount(c, deliveredCount, userId);
		}

		const emailResult = await orm(c).insert(email).values(emailData).returning().get();

		if (imageDataList.length > 0) {
			await attService.saveArticleAtt(c, imageDataList, userId, accountId, emailResult.emailId);
		}

		if (attachments?.length > 0) {
			await attService.saveSendAtt(c, attachments, userId, accountId, emailResult.emailId);
		}

		const attList = await attService.selectByEmailIds(c, [emailResult.emailId]);
		emailResult.attList = attList;

		const dateStr = dayjs().format('YYYY-MM-DD');
		let daySendTotal = await c.env.kv.get(kvConst.SEND_DAY_COUNT + dateStr);

		//记录每天发件次数统计
		if (!daySendTotal) {
			await c.env.kv.put(kvConst.SEND_DAY_COUNT + dateStr, JSON.stringify(deliveredCount), { expirationTtl: 60 * 60 * 24 });
		} else  {
			daySendTotal = Number(daySendTotal) + deliveredCount
			await c.env.kv.put(kvConst.SEND_DAY_COUNT + dateStr, JSON.stringify(daySendTotal), { expirationTtl: 60 * 60 * 24 });
		}

		return emailResult;
	},

	// 本地拦截记录：被退信黑名单拦下的收件人存一条发件记录（状态=本地拦截），
	// 仅用于直观展示，不计发信配额、不经发信渠道。
	async saveBlockedEmail(c, params) {
		const {
			accountId, userId, name, subject, text, html, sendEmail, receiveEmail,
			ccEmail = [], bccEmail = [], messageId, sendType, r2Domain, attachments
		} = params;
		const imageDataList = (params.imageDataList || []).map(item => ({
			...item, contentId: `<${item.contentId.replace(/^<|>$/g, '')}>`
		}));
		const emailData = {
			sendEmail, name, subject, text, accountId, userId,
			content: this.imgReplace(html, imageDataList, r2Domain),
			status: emailConst.status.BLOCKED,
			type: emailConst.type.SEND,
			message: t('locallyBlockedReason'),
			recipient: JSON.stringify(receiveEmail.map(address => ({ address, name: '' }))),
			cc: JSON.stringify(ccEmail.map(address => ({ address, name: '' }))),
			bcc: JSON.stringify(bccEmail.map(address => ({ address, name: '' })))
		};
		if (sendType === 'reply') {
			emailData.inReplyTo = messageId;
			emailData.relation = messageId;
		}
		const emailResult = await orm(c).insert(email).values(emailData).returning().get();
		if (imageDataList.length > 0) {
			await attService.saveArticleAtt(c, imageDataList, userId, accountId, emailResult.emailId);
		}
		if (attachments?.length > 0) {
			await attService.saveSendAtt(c, attachments, userId, accountId, emailResult.emailId);
		}
		emailResult.attList = await attService.selectByEmailIds(c, [emailResult.emailId]);
		return emailResult;
	},

	// 附件已在 Resend 处理器中校验，批量接口为每位收件人构造独立邮件。
	async sendBatchByResend(resendToken, params) {
		const resend = new Resend(resendToken);
		const sendForm = {
			from: `${params.name} <${params.accountEmail}>`,
			subject: params.subject,
			text: params.text,
			html: params.html
		};
		if (params.sendType === 'reply' && params.messageId) {
			sendForm.headers = {
				'in-reply-to': params.messageId,
				'references': params.messageId
			};
		}
		return resend.batch.send(params.receiveEmail.map(address => ({
			...sendForm,
			to: [address],
			...(params.ccEmail.length > 0 ? { cc: params.ccEmail } : {}),
			...(params.bccEmail.length > 0 ? { bcc: params.bccEmail } : {})
		})), { batchValidation: 'strict' });
	},

	async sendByCloudflareEmail(c, params) {
		const sendForm = {
			from: { email: params.accountEmail, name: params.name },
			to: [...params.receiveEmail],
			subject: params.subject
		};

		if (params.ccEmail.length > 0) {
			sendForm.cc = [...params.ccEmail];
		}

		if (params.bccEmail.length > 0) {
			sendForm.bcc = [...params.bccEmail];
		}

		if (params.text) {
			sendForm.text = params.text;
		}

		if (params.html) {
			sendForm.html = params.html;
		}

		const attachments = await this.toCloudflareAttachments(params.attachments);
		if (attachments.length > 0) {
			sendForm.attachments = attachments;
		}

		if (params.sendType === 'reply' && params.messageId) {
			sendForm.headers = {
				'in-reply-to': params.messageId,
				'references': params.messageId
			};
		}

		const result = await c.env.email.send(sendForm);

		return {
			data: {
				id: result.messageId
			}
		};
	},

	async sendByResend(resendToken, params) {
		const resend = new Resend(resendToken);

		const sendForm = {
			from: `${params.name} <${params.accountEmail}>`,
			to: [...params.receiveEmail],
			subject: params.subject,
			text: params.text,
			html: params.html,
			attachments: await this.toResendAttachments(params.attachments)
		};

		if (params.ccEmail.length > 0) {
			sendForm.cc = [...params.ccEmail];
		}

		if (params.bccEmail.length > 0) {
			sendForm.bcc = [...params.bccEmail];
		}

		if (params.sendType === 'reply') {
			sendForm.headers = {
				'in-reply-to': params.messageId,
				'references': params.messageId
			};
		}

		return await resend.emails.send(sendForm);
	},

	async toCloudflareAttachments(attachments) {
		const arrayBufferAttachments = await this.toArrayBufferAttachments(attachments);

		return arrayBufferAttachments.map(attachment => {
			const item = {
				content: attachment.content,
				filename: attachment.filename,
				type: attachment.mimeType || attachment.contentType || attachment.type || 'application/octet-stream',
				disposition: attachment.contentId ? 'inline' : 'attachment'
			};

			if (attachment.contentId) {
				item.contentId = attachment.contentId.replace(/^<|>$/g, '');
			}

			return item;
		});
	},

	async toResendAttachments(attachments = []) {
		const result = [];

		for (const attachment of attachments) {
			const content = await this.toAttachmentBase64(attachment);
			if (!content) {
				continue;
			}

			// 只提交 Resend 支持的字段，避免内部字段（key/size/buff 等）被一并序列化。
			const item = {
				filename: attachment.filename || 'attachment',
				content,
				contentType: attachment.contentType || attachment.mimeType || attachment.type || 'application/octet-stream'
			};
			if (attachment.contentId) {
				item.contentId = String(attachment.contentId).replace(/^<|>$/g, '');
			}

			result.push(item);
		}

		return result;
	},

	async toArrayBufferAttachments(attachments = []) {
		const result = [];

		for (const attachment of attachments) {
			const content = await this.toAttachmentArrayBuffer(attachment);
			if (!content) {
				continue;
			}

			result.push({ ...attachment, content });
		}

		return result;
	},

	async toAttachmentBase64(attachment) {
		let content = attachment.content;

		if (!content) {
			return null;
		}

		if (typeof content === 'string') {
			if (content.startsWith('data:')) {
				content = content.split(',')[1] || content;
			}
			return content.replace(/\s+/g, '');
		}

		const arrayBuffer = await this.toAttachmentArrayBuffer(attachment);
		if (!arrayBuffer) {
			return null;
		}

		const bytes = new Uint8Array(arrayBuffer);
		let binary = '';

		for (let i = 0; i < bytes.length; i += 0x8000) {
			binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
		}

		return btoa(binary);
	},

	async toAttachmentArrayBuffer(attachment) {
		let content = attachment.content;

		if (!content) {
			return null;
		}

		if (content instanceof ArrayBuffer) {
			return content;
		}

		if (content instanceof Uint8Array) {
			return content.buffer.slice(content.byteOffset, content.byteOffset + content.byteLength);
		}

		if (typeof content === 'string') {
			if (content.startsWith('data:')) {
				content = content.split(',')[1] || content;
			}
			return fileUtils.base64ToUint8Array(content.replace(/\s+/g, '')).buffer;
		}

		return content;
	},

	//处理站内邮件发送
	async HandleOnSiteEmail(c, receiveEmail, sendEmailData, attList) {

		const { noRecipient  } = await settingService.query(c);

		//查询所有收件人账号信息
		let accountList = await orm(c).select().from(account).where(inArray(sql`${account.email} COLLATE NOCASE`, receiveEmail)).all();

		// 对于含+未精确匹配的收件人，获取基础地址账号
		const plusEmails = receiveEmail.filter(
			e => e.includes('+') && !accountList.some(a => a.email.toLowerCase() === e.toLowerCase())
		);
		const baseAccounts = [];
		if (plusEmails.length > 0) {
			const baseEmails = [...new Set(
				plusEmails.map(e => emailUtils.getBaseEmail(e)).filter(Boolean)
			)];
			const existing = new Set(accountList.map(a => a.email.toLowerCase()));
			const needed = baseEmails.filter(e => !existing.has(e.toLowerCase()));
			if (needed.length > 0) {
				const rows = await orm(c).select().from(account)
					.where(inArray(sql`${account.email} COLLATE NOCASE`, needed)).all();
				baseAccounts.push(...rows);
			}
		}

		// 合并精确匹配和基础地址匹配的账号用于权限查询
		const allAccounts = [...accountList, ...baseAccounts];

		//查询所有收件人权限身份
		const userIds = allAccounts.map(accountRow => accountRow.userId);
		let roleList = await roleService.selectByUserIds(c, userIds);

		//封装数据库准备保存到数据库
		const emailDataList = [];

		for (const email of receiveEmail) {

			//把发件人邮件改成收件
			const emailValues = {...sendEmailData}
			emailValues.bcc = '[]';
			emailValues.status = emailConst.status.RECEIVE;
			emailValues.type = emailConst.type.RECEIVE;
			emailValues.toEmail = email;
			emailValues.toName = emailUtils.getName(email);
			emailValues.emailId = null;

			let accountRow = allAccounts.find(accountRow => accountRow.email.toLowerCase() === email.toLowerCase());

			// 精确匹配不到时回退到主地址（去掉 +tag）
			if (!accountRow && email.includes('+')) {
				const baseEmail = emailUtils.getBaseEmail(email);
				accountRow = allAccounts.find(accountRow => accountRow.email.toLowerCase() === baseEmail.toLowerCase());
			}

			//如果收件人存在就把邮件信息改成收件人的
			if (accountRow) {

				//设置给收件人保存
				emailValues.userId = accountRow.userId;
				emailValues.accountId = accountRow.accountId;
				emailValues.type = emailConst.type.RECEIVE;
				emailValues.status = emailConst.status.RECEIVE;

				const roleRow = roleList.find(roleRow => roleRow.userId === accountRow.userId);

				let { banEmail, availDomain } = roleRow;

				//如果收件人没有这个域名的使用权限和有邮件拦截，就把邮件改为拒收状态
				if (email !== c.env.admin) {

					if (!roleService.hasAvailDomainPerm(availDomain, email)) {
						emailValues.status = emailConst.status.BOUNCED;
						emailValues.message = `The recipient <${email}> is not authorized to use this domain.`;
					} else if(roleService.isBanEmail(banEmail, sendEmailData.sendEmail)) {
						emailValues.status = emailConst.status.BOUNCED;
						emailValues.message = `The recipient <${email}> is disabled from receiving emails.`;
					}

				}

				emailDataList.push(emailValues);

			} else {

				//设置无收件人邮件信息
				emailValues.userId = 0;
				emailValues.accountId = 0;
				emailValues.type = emailConst.type.RECEIVE;
				emailValues.status = emailConst.status.NOONE;

				//如果无人收件关闭改为拒收
				if (noRecipient === settingConst.noRecipient.CLOSE) {
					emailValues.status = emailConst.status.BOUNCED;
					emailValues.message = `Recipient not found: <${email}>`;
				}

				emailDataList.push(emailValues);

			}

		}

		//保存邮件
		const receiveEmailList = emailDataList.filter(emailRow => emailRow.status === emailConst.status.RECEIVE || emailRow.status === emailConst.status.NOONE);
		const emailRowList = [];

		for (const emailData of receiveEmailList) {

			const emailRow = await orm(c).insert(email).values(emailData).returning().get();
			emailRowList.push(emailRow);
			// 站内信同样：有 userId 推收件箱，无人收件只推全部邮件。
			notifyMailWsFromContext(c, emailRow);

			//设置附件保存
			for (const attRow of attList) {
				const attValues = {...attRow};
				attValues.emailId = emailRow.emailId;
				attValues.accountId = emailRow.accountId;
				attValues.userId = emailRow.userId;
				attValues.attId = null;
				await orm(c).insert(att).values(attValues).run();
			}

		}

		const bouncedEmail = emailDataList.find(emailRow => emailRow.status === emailConst.status.BOUNCED);


		let status = emailConst.status.DELIVERED;
		let message = ''
		//如果有拒收邮件，就把发件人的邮件改成拒收
		if (bouncedEmail) {
			const messageJson = { message: bouncedEmail.message };
			message = JSON.stringify(messageJson);
			status = emailConst.status.BOUNCED;
		}

		await orm(c).update(email).set({ status, message: message }).where(eq(email.emailId, sendEmailData.emailId)).run();

		return emailRowList;
	},

	// 规则转发：只按所属用户登录邮箱匹配，名单仍存在 rule_email。
	matchForwardRule({ ruleEmail, userEmail }) {
		const users = String(ruleEmail || '').split(',').map(item => item.trim().toLowerCase()).filter(Boolean);
		return !!(userEmail && users.includes(String(userEmail).toLowerCase()));
	},

	//站内邮件不经过 email 事件，在这里按转发规则推送
	async forwardOnSiteEmail(c, emailRowList, { sendParams }) {

		const { tgBotStatus, tgChatId, forwardStatus, forwardEmail, webhookStatus, webhookUrl, webhookRetry, webhookSecret, ruleEmail, ruleType } = await settingService.query(c);

		if (ruleType === settingConst.ruleType.RULE) {
			const userIds = [...new Set(emailRowList.map(row => row.userId).filter(Boolean))];
			const userRows = userIds.length
				? await orm(c).select({ userId: user.userId, email: user.email }).from(user).where(inArray(user.userId, userIds)).all()
				: [];
			const userEmailById = Object.fromEntries(userRows.map(row => [row.userId, row.email]));
			emailRowList = emailRowList.filter(emailRow => this.matchForwardRule({
				ruleEmail,
				userEmail: userEmailById[emailRow.userId]
			}));
		}

		for (const emailRow of emailRowList) {

			//转发到TG
			if (tgBotStatus === settingConst.tgBotStatus.OPEN && tgChatId) {
				await telegramService.sendEmailToBot(c, emailRow);
			}

			//转发到 Webhook
			if (webhookStatus === settingConst.webhookStatus.OPEN && webhookUrl) {
				await webhookService.sendEmail(c, emailRow, webhookUrl, webhookRetry, webhookSecret);
			}

		}

		//转发到其他邮箱。发件人用站内实际发件人，信头收件人保留原收件人，信封送到已验证地址。
		if (forwardStatus === settingConst.forwardStatus.OPEN && forwardEmail && emailRowList.length > 0) {

			const addresses = forwardEmail.split(',').map(address => address.trim()).filter(Boolean);
			const params = {
				...sendParams,
				attachments: await this.toCloudflareAttachments(sendParams.attachments || []),
				receiveEmail: emailRowList.map(row => ({ address: row.toEmail, name: row.toName || '' })).filter(item => item.address)
			};

			await Promise.all(addresses.map(async address => {

				try {
					const result = await forwardMime.send(c.env.forward, params, address);
					if (result?.error) {
						console.error(`转发邮箱 ${address} 失败：`, result.error);
					}
				} catch (e) {
					console.error(`转发邮箱 ${address} 失败：`, e);
				}

			}));

		}

	},

	imgReplace(content, cidAttList, r2domain) {

		if (!content) {
			return ''
		}

		const { document } = parseHTML(content);

		const images = Array.from(document.querySelectorAll('img'));

		const useAtts = []

		for (const img of images) {

			const src = img.getAttribute('src');
			if (src && src.startsWith('cid:') && cidAttList) {

				const cid = src.replace(/^cid:/, '');
				const attCidIndex = cidAttList.findIndex(cidAtt => cidAtt.contentId.replace(/^<|>$/g, '') === cid);

				if (attCidIndex > -1) {
					const cidAtt = cidAttList[attCidIndex];
					img.setAttribute('src', '{{domain}}' + cidAtt.key);
					useAtts.push(cidAtt)
				}

			}

			r2domain = domainUtils.toOssDomain(r2domain)

			if (src && src.startsWith(r2domain + '/')) {
				img.setAttribute('src', src.replace(r2domain + '/', '{{domain}}'));
			}

		}

		useAtts.forEach(att => {
			att.type = attConst.type.EMBED
		})

		return document.toString();
	},

	selectById(c, emailId) {
		return orm(c).select().from(email).where(
			and(eq(email.emailId, emailId),
				eq(email.isDel, isDel.NORMAL)))
			.get();
	},

	async latest(c, params, userId) {
		let { emailId, accountId, allReceive } = params;
		allReceive = Number(allReceive);

		if (isNaN(allReceive)) {
			let accountRow = await accountService.selectById(c, accountId);
			allReceive = accountRow.allReceive;
		}

		const list = await orm(c).select({ ...emailListColumns }).from(email)
			.innerJoin(
				account,
				eq(account.accountId, email.accountId)
			)
			.where(
				and(
					gt(email.emailId, emailId),
					eq(email.userId, userId),
					eq(email.isDel, isDel.NORMAL),
					eq(account.isDel, isDel.NORMAL),
					allReceive ? undefined : eq(email.accountId, accountId),
					eq(email.type, emailConst.type.RECEIVE)
				))
			.orderBy(desc(email.emailId))
			.limit(50);

		await this.emailAddAtt(c, list);
		for (const item of list) {
			item.listText = this.toListText(item);
		}
		return list;
	},

	async physicsDelete(c, params) {
		let { emailIds } = params;
		emailIds = emailIds.split(',').map(Number);
		await attService.removeByEmailIds(c, emailIds);
		await starService.removeByEmailIds(c, emailIds);
		await orm(c).delete(email).where(inArray(email.emailId, emailIds)).run();
	},

	async physicsDeleteUserIds(c, userIds) {
		await attService.removeByUserIds(c, userIds);
		await orm(c).delete(email).where(inArray(email.userId, userIds)).run();
	},

	// 状态迁移保护下推到 SQL，避免并发回执互相覆盖：延迟通知只能作用于已发送/已延迟的记录，
	// 送达通知不能覆盖退信、投诉和失败，已发送状态不能被回写成其他非发送状态之外的记录覆盖。
	// 返回 null 表示没有匹配记录。
	async updateEmailStatus(c, params) {
		const { status, resendEmailId, message } = params;
		if (!resendEmailId) {
			return null;
		}

		const { status: statusConst } = emailConst;
		let condition = eq(email.resendEmailId, resendEmailId);

		if (status === statusConst.SENT) {
			condition = and(condition, eq(email.status, statusConst.SENT));
		}

		if (status === statusConst.DELAYED) {
			condition = and(condition, inArray(email.status, [statusConst.SENT, statusConst.DELAYED]));
		}

		if (status === statusConst.SUPPRESSED) {
			condition = and(condition, eq(email.status, statusConst.SENT));
		}

		if (status === statusConst.DELIVERED) {
			// delivered 不回退已读(OPENED)，也不覆盖退信等终态失败态
			condition = and(condition, notInArray(email.status, [statusConst.BOUNCED, statusConst.COMPLAINED, statusConst.FAILED, statusConst.SUPPRESSED, statusConst.OPENED]));
		}

		if (status === statusConst.OPENED) {
			// opened 隐含已送达：允许从 SENT/DELIVERED 迁移（应对 webhook 事件乱序，
			// opened 可能先于 delivered 到达），但不覆盖退信/投诉/失败/抑制等终态
			condition = and(condition, notInArray(email.status, [statusConst.BOUNCED, statusConst.COMPLAINED, statusConst.FAILED, statusConst.SUPPRESSED]));
		}

		const updated = await orm(c).update(email).set({
			status: status,
			message: message
		}).where(condition).returning().get();

		if (updated) {
			return updated;
		}

		// 状态迁移被保护条件拦下时，返回当前实际状态，供调用方判断是否需要推送。
		return orm(c).select({
			emailId: email.emailId,
			accountId: email.accountId,
			userId: email.userId,
			status: email.status,
			message: email.message
		}).from(email)
			.where(eq(email.resendEmailId, resendEmailId)).get();
	},

	async selectUserEmailCountList(c, userIds, type, del = isDel.NORMAL) {
		const result = await orm(c)
			.select({
				userId: email.userId,
				count: count(email.emailId)
			})
			.from(email)
			.where(and(
				inArray(email.userId, userIds),
				eq(email.type, type),
				eq(email.isDel, del),
				ne(email.status, emailConst.status.SAVING),
			))
			.groupBy(email.userId);
		return result;
	},

	async allList(c, params) {

		let { emailId, size, name, subject, accountEmail, userEmail, type, timeSort, full, text, searchType, startDate, endDate } = params;

		size = Number(size);
		emailId = Number(emailId) || 0;
		timeSort = Number(timeSort);
		full = Number(full);

		if (type === undefined) {
			type = 'receive';
		}

		if (isNaN(size)) {
			size = 10;
		}

		if (size > 50) {
			size = 50;
		}

		if (isNaN(full)) {
			full = 1;
		}

		full = full === 1;

		const filters = this.allEmailListFilters({ emailId, name, subject, accountEmail, userEmail, type, timeSort, text, searchType, startDate, endDate });
		const countFilters = this.allEmailListFilters({ emailId, name, subject, accountEmail, userEmail, type, timeSort, text, searchType, startDate, endDate, withCursor: false });
		const searchUser = Boolean(text?.trim() && searchType === 'user');
		const columns = full ? emailListColumns : emailBriefColumns;

		const listWhere = and(...filters);
		const countWhere = and(...countFilters);
		const query = orm(c).select({ ...columns, userEmail: user.email })
			.from(email)
			.leftJoin(user, eq(email.userId, user.userId));
		if (listWhere) query.where(listWhere);

		// count 只在首屏摘要请求里需要：完整列表不展示总数，翻页时总数不变。
		const needTotal = !full && !emailId;

		// count 不搜用户时无需 join user
		const queryCount = !needTotal ? null : (userEmail || searchUser
			? orm(c).select({ total: count() })
				.from(email)
				.leftJoin(user, eq(email.userId, user.userId))
			: orm(c).select({ total: count() })
				.from(email));
		if (needTotal && countWhere) queryCount.where(countWhere);

		if (timeSort) {
			query.orderBy(asc(email.emailId));
		} else {
			query.orderBy(desc(email.emailId));
		}

		const listQuery = query.limit(size).all();
		const totalQuery = needTotal ? queryCount.get() : null;
		const latestEmailQuery = orm(c).select({
			emailId: email.emailId,
			accountId: email.accountId,
			userId: email.userId,
		}).from(email)
			.where(eq(email.type, emailConst.type.RECEIVE))
			.orderBy(desc(email.emailId)).limit(1).get();

		let [list, totalRow, latestEmail] = await Promise.all([listQuery, totalQuery, latestEmailQuery]);

		if (full) {
			await this.emailAddAtt(c, list);
		} else {
			this.applyListText(list);
		}

		if (!latestEmail) {
			latestEmail = {
				emailId: 0,
				accountId: 0,
				userId: 0,
			}
		}

		return { list: list, total: totalRow?.total, latestEmail };
	},

	async allEmailLatest(c, params) {

		const { emailId } = params;

		let list = await orm(c).select({ ...emailListColumns, userEmail: user.email }).from(email)
			.leftJoin(user, eq(email.userId, user.userId))
			.where(
				and(
					gt(email.emailId, emailId),
					eq(email.type, emailConst.type.RECEIVE),
					ne(email.status, emailConst.status.SAVING)
				))
			.orderBy(desc(email.emailId))
			.limit(50);

		await this.emailAddAtt(c, list);
		for (const item of list) {
			item.listText = this.toListText(item);
		}
		return list;
	},

	async emailAddAtt(c, list) {

		const emailIds = list.map(item => item.emailId);

		if (emailIds.length > 0) {

			const attList = await attService.selectByEmailIds(c, emailIds);

			list.forEach(emailRow => {
				const atts = attList.filter(attRow => attRow.emailId === emailRow.emailId);
				emailRow.attList = atts;
			});
		}
	},

	async restoreByUserId(c, userId) {
		await orm(c).update(email).set({ isDel: isDel.NORMAL }).where(eq(email.userId, userId)).run();
	},

	async completeReceive(c, status, emailId) {
		return await orm(c).update(email).set({
			isDel: isDel.NORMAL,
			status: status
		}).where(eq(email.emailId, emailId)).returning().get();
	},

	async completeReceiveAll(c) {
		// 用 EXISTS 走 status=6 部分索引 + account 主键；避免 IN (SELECT account_id FROM account) 触发全盘扫描
		await c.env.db.prepare(
			`UPDATE email
			 SET status = ${emailConst.status.RECEIVE}
			 WHERE status = ${emailConst.status.SAVING}
			   AND EXISTS (SELECT 1 FROM account WHERE account.account_id = email.account_id)`
		).run();
		await c.env.db.prepare(
			`UPDATE email
			 SET status = ${emailConst.status.NOONE}
			 WHERE status = ${emailConst.status.SAVING}`
		).run();
	},

	async autoClean(c) {
		const { autoCleanDays, autoCleanExclude } = await settingService.query(c);
		const days = Number(autoCleanDays);

		if (!days || days <= 0) {
			return;
		}

		const cutoff = dayjs().subtract(days, 'day').format('YYYY-MM-DD HH:mm:ss');
		const excludeEmails = String(autoCleanExclude || '')
			.split(/[,，]/)
			.map(item => item.trim())
			.filter(Boolean);

		let excludeUserIds = [];
		if (excludeEmails.length) {
			const rows = await orm(c)
				.select({ userId: user.userId })
				.from(user)
				.where(sql`${user.email} COLLATE NOCASE IN (${sql.join(excludeEmails.map(email => sql`${email}`), sql`, `)})`)
				.all();
			excludeUserIds = rows.map(row => row.userId);
		}

		const batchSize = 95;

		while (true) {
			const conditions = [lt(email.createTime, cutoff)];
			if (excludeUserIds.length) {
				conditions.push(notInArray(email.userId, excludeUserIds));
			}

			const rows = await orm(c)
				.select({ emailId: email.emailId })
				.from(email)
				.where(and(...conditions))
				.limit(batchSize)
				.all();

			if (!rows.length) {
				break;
			}

			const emailIds = rows.map(row => row.emailId);
			await this.physicsDelete(c, { emailIds: emailIds.join(',') });

			if (rows.length < batchSize) {
				break;
			}
		}
	},

	async batchDelete(c, params) {
		let { sendName, sendEmail, toEmail, subject, startTime, endTime, type  } = params

		let right = type === 'left' || type === 'include'
		let left = type === 'include'

		const conditions = []

		if (sendName) {
			conditions.push(like(email.name,`${left ? '%' : ''}${sendName}${right ? '%' : ''}`))
		}

		if (subject) {
			conditions.push(like(email.subject,`${left ? '%' : ''}${subject}${right ? '%' : ''}`))
		}

		if (sendEmail) {
			conditions.push(like(email.sendEmail,`${left ? '%' : ''}${sendEmail}${right ? '%' : ''}`))
		}

		if (toEmail) {
			conditions.push(like(email.toEmail,`${left ? '%' : ''}${toEmail}${right ? '%' : ''}`))
		}

		if (startTime && endTime) {
			conditions.push(gte(email.createTime,`${startTime}`))
			conditions.push(lte(email.createTime,`${endTime}`))
		}

		if (conditions.length === 0) {
			return;
		}

		const emailIdsRow = await orm(c).select({emailId: email.emailId}).from(email).where(conditions.length > 1 ? and(...conditions) : conditions[0]).all();

		const emailIds = emailIdsRow.map(row => row.emailId);

		if (emailIds.length === 0){
			return;
		}

		await attService.removeByEmailIds(c, emailIds);

		await orm(c).delete(email).where(conditions.length > 1 ? and(...conditions) : conditions[0]).run();
	},

	async physicsDeleteByAccountId(c, accountId) {
		await attService.removeByAccountId(c, accountId);
		await orm(c).delete(email).where(eq(email.accountId, accountId)).run();
	},

	async read(c, params, userId) {
		const { emailIds } = params;
		await orm(c).update(email).set({ unread: emailConst.unread.READ }).where(and(eq(email.userId, userId), inArray(email.emailId, emailIds)));
	}
};

export default emailService;
