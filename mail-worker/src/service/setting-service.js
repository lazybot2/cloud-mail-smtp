import KvConst from '../const/kv-const';
import setting from '../entity/setting';
import orm from '../entity/orm';
import {settingConst, verifyRecordType} from '../const/entity-const';
import fileUtils from '../utils/file-utils';
import r2Service from './r2-service';
import constant from '../const/constant';
import BizError from '../error/biz-error';
import {t} from '../i18n/i18n'
import verifyRecordService from './verify-record-service';
import userContext from '../security/user-context';
import domainUtils from '../utils/domain-uitls';

const settingService = {

	async refresh(c) {
		const settingRow = await orm(c).select().from(setting).get();
		settingRow.resendTokens = JSON.parse(settingRow.resendTokens);
		settingRow.smtpDomains = JSON.parse(settingRow.smtpDomains || '{}');
		settingRow.brevoSmtpDomains = JSON.parse(settingRow.brevoSmtpDomains || '{}');
		settingRow.r2Domain = '';
		c.set('setting', settingRow);
		await c.env.kv.put(KvConst.SETTING, JSON.stringify(settingRow));
	},

	async query(c) {

		if (c.get?.('setting')) {
			return c.get('setting')
		}

		const setting = await c.env.kv.get(KvConst.SETTING, { type: 'json' });

		if (!setting) {
			throw new BizError('数据库未初始化 Database not initialized.');
		}

		let domainList = c.env.domain;

		if (typeof domainList === 'string') {
			try {
				domainList = JSON.parse(domainList)
			} catch (error) {
				throw new BizError(t('notJsonDomain'));
			}
		}

		if (!c.env.domain) {
			throw new BizError(t('noDomainVariable'));
		}

		domainList = domainList.map(item => '@' + item);
		setting.domainList = domainList;

		let projectLink = c.env.project_link;
		if (typeof projectLink === 'string' && projectLink === 'false') {
			projectLink = false
		} else if (projectLink === false) {
			projectLink = false
		} else {
			projectLink = true
		}

		setting.projectLink = projectLink;
		setting.loginVerify ??= settingConst.loginVerify.CLOSE;
		setting.loginVerifyCount ??= 1;

		setting.emailPrefixFilter = setting.emailPrefixFilter.split(",").filter(Boolean);
		if (typeof setting.smtpDomains === 'string') {
			setting.smtpDomains = JSON.parse(setting.smtpDomains || '{}');
		}
		setting.smtpDomains ??= {};
		if (typeof setting.brevoSmtpDomains === 'string') {
			setting.brevoSmtpDomains = JSON.parse(setting.brevoSmtpDomains || '{}');
		}
		setting.brevoSmtpDomains ??= {};
		setting.autoRefresh = Number(setting.autoRefresh) === 1 ? 1 : 2; // 1 关闭，2 开启
		setting.blacklistEnabled = Number(setting.blacklistEnabled) === 0 ? 0 : 1;
		setting.blacklistBlockedEnabled = Number(setting.blacklistBlockedEnabled) === 0 ? 0 : 1;

		c.set?.('setting', setting);
		return setting;
	},

	async get(c) {

		const [rawSetting, recordList] = await Promise.all([
			await this.query(c),
			verifyRecordService.selectListByIP(c)
		]);
		// 脱敏只作用于返回给前端的副本，避免污染 c.get('setting') 缓存中的真实配置。
		const settingRow = structuredClone(rawSetting);

		settingRow.secretKey = settingRow.secretKey ? `${settingRow.secretKey.slice(0, 6)}******` : null;

		Object.keys(settingRow.resendTokens).forEach(key => {
			settingRow.resendTokens[key] = `${settingRow.resendTokens[key].slice(0, 12)}******`;
		});

		settingRow.s3AccessKey = settingRow.s3AccessKey ? `${settingRow.s3AccessKey.slice(0, 12)}******` : null;
		settingRow.s3SecretKey = settingRow.s3SecretKey ? `${settingRow.s3SecretKey.slice(0, 12)}******` : null;
		settingRow.tgBotToken = settingRow.tgBotToken ? `${settingRow.tgBotToken.slice(0, 20)}******` : null;
		Object.keys(settingRow.smtpDomains || {}).forEach(domain => {
			const item = settingRow.smtpDomains[domain];
			if (item?.password) {
				item.password = `${item.password.slice(0, 6)}******`;
			}
		});
		Object.keys(settingRow.brevoSmtpDomains || {}).forEach(domain => {
			const item = settingRow.brevoSmtpDomains[domain];
			if (item?.password) {
				item.password = `${item.password.slice(0, 6)}******`;
			}
		});
		settingRow.hasR2 = !!c.env.r2
		settingRow.hasCfEmail = !!c.env.email

		let regVerifyOpen = false
		let addVerifyOpen = false
		let loginVerifyOpen = false

		recordList.forEach(row => {
			if (row.type === verifyRecordType.REG) {
				regVerifyOpen = row.count >= settingRow.regVerifyCount
			}
			if (row.type === verifyRecordType.ADD) {
				addVerifyOpen = row.count >= settingRow.addVerifyCount
			}
			if (row.type === verifyRecordType.LOGIN) {
				loginVerifyOpen = row.count >= settingRow.loginVerifyCount
			}
		})

		settingRow.regVerifyOpen = regVerifyOpen
		settingRow.addVerifyOpen = addVerifyOpen
		settingRow.loginVerifyOpen = loginVerifyOpen

		settingRow.storageType = await r2Service.storageType(c);

		return settingRow;
	},

	// 按域名合并 SMTP 配置：host 为空表示删除该域名；密码留空或为脱敏值时沿用原密码。
	mergeSmtpDomains(current = {}, incoming = {}) {
		const merged = { ...current };
		Object.entries(incoming || {}).forEach(([rawDomain, item]) => {
			const domain = String(rawDomain).replace(/^@/, '').toLowerCase();
			const host = String(item?.host || '').trim();
			if (!host) {
				delete merged[domain];
				return;
			}
			const prev = current[domain] || {};
			const port = Number(item.port);
			const password = typeof item.password === 'string' && item.password && !item.password.includes('******')
				? item.password
				: (prev.password || '');
			merged[domain] = {
				host,
				port: Number.isInteger(port) && port > 0 && port <= 65535 ? port : 465,
				username: String(item.username || '').trim(),
				password,
				secure: Number(item.secure) === 1 ? 1 : 0,
				senderEmail: String(item.senderEmail || '').trim(),
				forceSender: Number(item.forceSender) === 1 ? 1 : 0,
				// Brevo Key 保活配置：仅 brevoSmtpDomains 使用；原 SMTP 域名保存这些字段无副作用。
				keepalive: Number(item.keepalive) === 1 ? 1 : 0,
				keepaliveIdleDays: Math.min(89, Math.max(1, Math.floor(Number(item.keepaliveIdleDays) || 60))),
				keepaliveTo: String(item.keepaliveTo || '').trim()
			};
		});
		return merged;
	},

	async set(c, params) {
		const settingData = await this.query(c);
		let resendTokens = { ...settingData.resendTokens, ...params.resendTokens };
		Object.keys(resendTokens).forEach(domain => {
			if (!resendTokens[domain]) delete resendTokens[domain];
		});

		if (Array.isArray(params.emailPrefixFilter)) {
			params.emailPrefixFilter = params.emailPrefixFilter + '';
		}

		if (Array.isArray(params.aiCodeFilter)) {
			params.aiCodeFilter = params.aiCodeFilter + '';
		}

		if (params.webhookUrl !== undefined) {
			params.webhookUrl = domainUtils.toOssDomain(params.webhookUrl) || '';
		}

		params.resendTokens = JSON.stringify(resendTokens);

		if (params.smtpDomains !== undefined) {
			params.smtpDomains = JSON.stringify(this.mergeSmtpDomains(settingData.smtpDomains, params.smtpDomains));
		}

		if (params.brevoSmtpDomains !== undefined) {
			params.brevoSmtpDomains = JSON.stringify(this.mergeSmtpDomains(settingData.brevoSmtpDomains || {}, params.brevoSmtpDomains));
		}

		if (params.autoRefresh !== undefined) {
			params.autoRefresh = Number(params.autoRefresh) === 1 ? 1 : 2;
		}

		// 全局 SMTP 配置已废弃，忽略旧版本前端可能提交的字段。
		['smtpHost', 'smtpPort', 'smtpUsername', 'smtpPassword', 'smtpSecure'].forEach(key => delete params[key]);

		if (params.loginVerifyCount !== undefined && (!Number.isSafeInteger(params.loginVerifyCount) || params.loginVerifyCount < 1)) {
			params.loginVerifyCount = 1;
		}

		await orm(c).update(setting).set({ ...params }).returning().get();
		await this.refresh(c);
	},

	async deleteBackground(c) {

		const { background } = await this.query(c);
		if (!background) return

		if (background.startsWith('http')) {
			await orm(c).update(setting).set({ background: '' }).run();
			await this.refresh(c)
			return;
		}

		if (background) {
			await r2Service.delete(c,background)
			await orm(c).update(setting).set({ background: '' }).run();
			await this.refresh(c)
		}
	},

	async setBackground(c, params) {

		let { background } = params

		await this.deleteBackground(c);

		if (background && !background.startsWith('http')) {

			const file = fileUtils.base64ToFile(background)

			const arrayBuffer = await file.arrayBuffer();
			background = constant.BACKGROUND_PREFIX + await fileUtils.getBuffHash(arrayBuffer) + fileUtils.getExtFileName(file.name);


			await r2Service.putObj(c, background, arrayBuffer, {
				contentType: file.type,
				cacheControl: `public, max-age=31536000, immutable`,
				contentDisposition: `inline; filename="${file.name}"`
			});

		}

		await orm(c).update(setting).set({ background }).run();
		await this.refresh(c);
		return background;
	},


	async setBlacklist(c, params) {
		const { blackSubject, blackContent, blackFrom  } = params
		await orm(c).update(setting).set({ blackSubject, blackContent, blackFrom }).run();
		await this.refresh(c);
		return this.get(c);
	},

	async websiteConfig(c) {

		const settingRow = await this.get(c);
		const token = await userContext.getToken(c);

		return {
			register: settingRow.register,
			title: settingRow.title,
			manyEmail: settingRow.manyEmail,
			addEmail: settingRow.addEmail,
			autoRefresh: settingRow.autoRefresh,
			addEmailVerify: settingRow.addEmailVerify,
			registerVerify: settingRow.registerVerify,
			loginVerify: settingRow.loginVerify,
			send: settingRow.send,
			r2Domain: settingRow.r2Domain,
			siteKey: settingRow.siteKey,
			background: settingRow.background,
			loginOpacity: settingRow.loginOpacity,
			domainList: settingRow.loginDomain === 1 && !token ? [] : settingRow.domainList,
			regKey: settingRow.regKey,
			regVerifyOpen: settingRow.regVerifyOpen,
			addVerifyOpen: settingRow.addVerifyOpen,
			loginVerifyOpen: settingRow.loginVerifyOpen,
			noticeTitle: settingRow.noticeTitle,
			noticeContent: settingRow.noticeContent,
			noticeType: settingRow.noticeType,
			noticeDuration: settingRow.noticeDuration,
			noticePosition: settingRow.noticePosition,
			noticeWidth: settingRow.noticeWidth,
			noticeOffset: settingRow.noticeOffset,
			notice: settingRow.notice,
			loginDomain: settingRow.loginDomain,
			linuxdoClientId: settingRow.linuxdoClientId,
			linuxdoSwitch: settingRow.linuxdoSwitch,
			githubClientId: settingRow.githubClientId,
			githubSwitch: settingRow.githubSwitch,
			googleClientId: settingRow.googleClientId,
			googleSwitch: settingRow.googleSwitch,
			minEmailPrefix: settingRow.minEmailPrefix,
			projectLink: settingRow.projectLink
		};
	},

};

export default settingService;
