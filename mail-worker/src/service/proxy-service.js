import { parseHTML } from 'linkedom';
import { and, eq, or, sql } from 'drizzle-orm';
import orm from '../entity/orm';
import email from '../entity/email';
import settingService from './setting-service';
import emailUtils from '../utils/email-utils';

// 可能带远程图地址的属性；data-* 覆盖懒加载写法。
const ATTRS = ['src', 'poster', 'background', 'data-src', 'data-original', 'data-lazy-src'];

const PROXY_MEDIA_TYPES = new Set([
	'image/avif', 'image/bmp', 'image/gif', 'image/jpeg', 'image/pjpeg', 'image/png', 'image/webp',
	'image/apng', 'image/x-icon', 'image/vnd.microsoft.icon'
]);

const PROXY_IMAGE_EXTENSIONS = new Map([
	['avif', 'image/avif'], ['bmp', 'image/bmp'], ['gif', 'image/gif'],
	['jpg', 'image/jpeg'], ['jpeg', 'image/jpeg'], ['jpe', 'image/jpeg'], ['jfif', 'image/jpeg'],
	['pjpeg', 'image/pjpeg'], ['png', 'image/png'], ['webp', 'image/webp'],
	['apng', 'image/apng'], ['ico', 'image/x-icon']
]);

const PROXY_IP_PLACEHOLDER = '192.0.2.1';
const PROXY_LINK_TTL = 3600;
const PROXY_MAX_REDIRECTS = 5;
const PROXY_REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

// 列表/详情改写只做字符串扫描：媒体标签、background 与含 url( 的 style 才解析属性。
const MEDIA_TAGS = new Set(['img', 'source', 'video', 'audio', 'track', 'input']);
const TAG_PATTERN = /<([a-zA-Z][\w:-]*)((?:"[^"]*"|'[^']*'|[^>"'])*)>/g;
const STYLE_PATTERN = /(<style\b[^>]*>)([\s\S]*?)(<\/style\s*>)/gi;
// 注释与脚本内容不参与改写，先占位再还原。
const PRESERVE_PATTERN = /<!--[\s\S]*?-->|<script\b[^>]*>[\s\S]*?<\/script\s*>/gi;
const TOKEN_PATTERN = /\u0001(\d+)\u0001/g;
const PRESERVE_TOKEN_PATTERN = /\u0002(\d+)\u0002/g;
const encoder = new TextEncoder();

// 属性与尺寸正则按名字缓存，避免每封邮件重复编译。
const ATTR_PATTERNS = new Map();
const DIMENSION_PATTERNS = new Map();

function attrPattern(name) {
	let pattern = ATTR_PATTERNS.get(name);
	if (!pattern) {
		pattern = new RegExp('(\\s' + name + '\\s*=\\s*)("[^"]*"|\'[^\']*\'|[^\\s"\'=<>`]+)', 'i');
		ATTR_PATTERNS.set(name, pattern);
	}
	return pattern;
}

function dimensionPattern(name) {
	let pattern = DIMENSION_PATTERNS.get(name);
	if (!pattern) {
		pattern = new RegExp('(?:^|;)\\s*' + name + '\\s*:\\s*([^;]+)', 'i');
		DIMENSION_PATTERNS.set(name, pattern);
	}
	return pattern;
}

function unquote(value) {
	if (!value) {
		return value;
	}
	return value[0] === '"' || value[0] === '\'' ? value.slice(1, -1) : value;
}

const proxyService = {

	// 改写单封邮件 HTML：内部读取 R2 域名，把外链图换成 /proxy?url=。
	// 不写回数据库，只影响本次查询响应。CID / data / 本站附件不改。
	async rewriteHtml(c, html) {
		if (!html) {
			return html;
		}
		const { r2Domain } = await settingService.query(c);
		return this.applyRewrite(html, this.rewriter(await this.signingKey(c.env), r2Domain), r2Domain);
	},

	// 发出邮件前把 /proxy?url= 还原成原始外链，避免引用正文把代理地址带给收件人。
	restoreHtml(html) {
		if (!html) {
			return html;
		}
		return this.applyRestore(html);
	},

	// Worker 入口 /proxy：校验来源后代拉，只返回允许的图片类型。
	// 前端改写链接带 emailId：确认该邮件正文确实包含目标地址，避免逐条链接签名。
	// 旧签名链接（Telegram 预览）继续按 exp + sig 校验。
	async fetchImage(c, params) {
		const rawUrl = params.get('url');
		if (!rawUrl) {
			return new Response(null, { status: 403 });
		}

		const emailId = params.get('emailId');

		if (/^[1-9]\d{0,12}$/.test(emailId || '')) {
			try {
				const target = this.proxyTarget(rawUrl);
				if (!target) {
					return new Response(null, { status: 400 });
				}
				const sourceForms = [rawUrl, rawUrl.replace(/&/g, '&amp;'), rawUrl.replace(/^https:/i, '')];
				const match = await orm(c).select({ emailId: email.emailId }).from(email)
					.where(and(
						eq(email.emailId, Number(emailId)),
						or(...sourceForms.map(source => sql`instr(${email.content}, ${source}) > 0`))
					))
					.limit(1)
					.get();
				if (!match) {
					return new Response(null, { status: 403 });
				}
				return this.fetchValidatedImage(target);
			} catch {
				return new Response(null, { status: 502 });
			}
		}

		const exp = params.get('exp');
		const signature = this.decodeSignature(params.get('sig'));
		if (!/^[1-9]\d{0,12}$/.test(exp) || Number(exp) <= Math.floor(Date.now() / 1000) ||
			!signature) {
			return new Response(null, { status: 403 });
		}
		try {

			const key = await this.signingKey(c.env);
			const valid = await crypto.subtle.verify('HMAC', key, signature, this.signatureInput(rawUrl, exp));
			if (!valid) {
				return new Response(null, { status: 403 });
			}

			const target = this.proxyTarget(rawUrl);

			if (!target) {
				return new Response(null, { status: 400 });
			}

			return this.fetchValidatedImage(target);
		} catch {
			return new Response(null, { status: 502 });
		}
	},

	async fetchValidatedImage(initialTarget) {
		try {

			let target = initialTarget;

			const requestOptions = {
				redirect: 'manual',
				// 使用文档保留地址覆盖可修改的访客 IP 头；补齐浏览器头，避免部分站点按 UA 拒绝（403）。
				headers: {
					'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36',
					'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/jxl,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7',
					'Accept-Encoding': 'gzip, deflate, br, zstd',
					'X-Real-IP': PROXY_IP_PLACEHOLDER,
					'CF-Connecting-IP': PROXY_IP_PLACEHOLDER
				}
			};

			let res = await fetch(target.href, requestOptions);

			for (let redirects = 0; PROXY_REDIRECT_STATUSES.has(res.status); redirects++) {
				const location = res.headers.get('Location');
				await res.body?.cancel();
				if (redirects >= PROXY_MAX_REDIRECTS) {
					return new Response(null, { status: 502 });
				}
				target = this.proxyTarget(location, target);
				if (!target) {
					return new Response(null, { status: 502 });
				}
				res = await fetch(target.href, requestOptions);
			}

			if (!res.ok) {
				await res.body?.cancel();
				return new Response(null, { status: 502 });
			}

			let type = res.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase();

			if (!type || type === 'application/octet-stream') {
				// 仅在响应类型缺失或通用时，按最终 URL 的路径后缀推导。
				const extension = target.pathname.toLowerCase().match(/\.([a-z0-9]+)$/)?.[1];
				type = PROXY_IMAGE_EXTENSIONS.get(extension);
			}

			if (!res.body || !PROXY_MEDIA_TYPES.has(type)) {
				await res.body?.cancel();
				return new Response(null, { status: 415 });
			}

			const headers = new Headers({
				'Content-Type': type,
				'X-Content-Type-Options': 'nosniff',
				'Content-Security-Policy': "sandbox; default-src 'none'",
				'Referrer-Policy': 'no-referrer',
				'Cache-Control': 'public, max-age=3600'
			});

			const disposition = res.headers.get('Content-Disposition');
			if (disposition) {
				headers.set('Content-Disposition', disposition);
			}

			let body = res.body;
			const length = res.headers.get('Content-Length');
			const encoding = res.headers.get('Content-Encoding')?.toLowerCase();

			// Workers 从固定长度流生成 Content-Length。压缩响应的上游长度可能与解码后的内容不同。
			if (length && /^\d+$/.test(length) && Number.isSafeInteger(Number(length)) && (!encoding || encoding === 'identity')) {
				const { readable, writable } = new FixedLengthStream(Number(length));
				// 传输错误会通过 readable 传给客户端。
				body.pipeTo(writable).catch(() => {});
				body = readable;
			}

			return new Response(body, { status: res.status, headers });
		} catch {
			return new Response(null, { status: 502 });
		}
	},

	// ---------- 私有方法 ----------

	decodeSignature(sig) {
		// 32 字节的 Base64URL 签名末字符只有高 4 位有效。
		if (!sig || !/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/.test(sig)) {
			return null;
		}
		const base64 = sig.replaceAll('-', '+').replaceAll('_', '/') + '=';
		return Uint8Array.from(atob(base64), ch => ch.charCodeAt(0));
	},

	async signingKey(env) {
		if (!env.jwt_secret) {
			throw new Error('Missing jwt_secret for image proxy');
		}
		const algorithm = { name: 'HMAC', hash: 'SHA-256' };
		const root = await crypto.subtle.importKey('raw', encoder.encode(env.jwt_secret), algorithm, false, ['sign']);
		// 从现有部署密钥派生图片代理专用密钥。
		const key = await crypto.subtle.sign('HMAC', root, encoder.encode('cloud-mail/image-proxy/v1'));
		return crypto.subtle.importKey('raw', key, algorithm, false, ['sign', 'verify']);
	},

	signatureInput(url, exp) {
		return encoder.encode(JSON.stringify([url, exp]));
	},

	rewriter(key, r2Domain) {
		const exp = String(Math.floor(Date.now() / 1000) + PROXY_LINK_TTL);
		// 同一次查询里 logo、图标等链接大量重复，按原地址去重后只签名一次。
		const cache = new Map();
		return raw => {
			const restored = this.fromProxyPath(raw);
			const url = restored || (this.shouldProxyUrl(raw, r2Domain) ? this.absoluteUrl(raw) : null);
			if (!url) {
				return null;
			}
			if (!cache.has(url)) {
				cache.set(url, this.toProxyPath(url, exp, key));
			}
			return cache.get(url);
		};
	},

	proxyTarget(rawUrl, base) {
		if (!rawUrl?.trim()) {
			return null;
		}
		try {
			const url = new URL(rawUrl, base);
			const host = url.hostname.replace(/\.$/, '');
			if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
				return null;
			}
			// 过滤 IP 字面量和本地域名，不解析 DNS 记录。
			if (!host.includes('.') || host.startsWith('[') || /^[\d.]+$/.test(host) ||
				/\.(localhost|local|internal)$/.test(host)) {
				return null;
			}
			return url;
		} catch {
			return null;
		}
	},

	// 读标签属性的原始值（实体已解码）；属性可带引号或不带。
	attrValue(tag, name) {
		const match = tag.match(attrPattern(name));
		return match ? emailUtils.decodeEntities(unquote(match[2])) : null;
	},

	// 用占位符替换单个属性值，保留原有引号；无需代理时返回原标签。
	replaceAttr(tag, name, tokenFor) {
		return tag.replace(attrPattern(name), (match, lead, quoted) => {
			const quote = quoted[0] === '"' || quoted[0] === '\'' ? quoted[0] : '';
			const token = tokenFor(emailUtils.decodeEntities(unquote(quoted)));
			return token ? lead + quote + token + quote : match;
		});
	},

	// 整体覆盖属性值，统一使用双引号。
	setAttr(tag, name, value) {
		const pattern = attrPattern(name);
		if (!pattern.test(tag)) {
			return tag;
		}
		return tag.replace(pattern, (match, lead) => lead + '"' + String(value).replace(/"/g, '&quot;') + '"');
	},

	// srcset 按逗号分段，只改写每段的首个地址，保留 1x/2x 描述符。
	replaceSrcset(tag, tokenFor) {
		const srcset = this.attrValue(tag, 'srcset');
		if (!srcset) {
			return tag;
		}
		const rewritten = srcset.split(',').map(part => {
			const bits = part.trim().split(/\s+/);
			const token = tokenFor(bits[0]);
			if (token) {
				bits[0] = token;
			}
			return bits.join(' ');
		}).join(', ');
		return this.setAttr(tag, 'srcset', rewritten);
	},

	// 改写 CSS 里的 url(...)，一般是背景图。
	replaceCssUrls(css, tokenFor) {
		if (!css || !css.includes('url(')) {
			return css;
		}
		return String(css).replace(/url\(\s*(['"]?)(.*?)\1\s*\)/gi, (match, quote, raw) => {
			const token = tokenFor(emailUtils.decodeEntities(raw));
			return token ? 'url(' + quote + token + quote + ')' : match;
		});
	},

	// 宽或高为 0，或宽高均为 1px 的外链图片判定为追踪像素。
	isTrackingImage(tag, r2Domain) {
		const style = this.attrValue(tag, 'style');
		const width = this.imageDimension(tag, 'width', style);
		const height = this.imageDimension(tag, 'height', style);
		if (width !== 0 && height !== 0 && !(width === 1 && height === 1)) {
			return false;
		}
		const isExternal = value => !!value && !!(this.fromProxyPath(value) || this.shouldProxyUrl(value, r2Domain));
		if (ATTRS.some(attr => isExternal(this.attrValue(tag, attr)))) {
			return true;
		}
		return this.attrValue(tag, 'srcset')?.split(',').some(candidate =>
			isExternal(candidate.trim().split(/\s+/, 1)[0])) || false;
	},

	// 内联样式优先，其次同名属性；仅识别过滤规则所需的 0 与 1px。
	imageDimension(tag, name, style = this.attrValue(tag, 'style')) {
		const inline = (style || '').match(dimensionPattern(name))?.[1];
		const value = (inline || this.attrValue(tag, name) || '').replace(/\s*!important$/i, '').trim();
		if (/^(?:0+(?:\.0+)?|\.0+)(?:px|%)?$/i.test(value)) {
			return 0;
		}
		if (/^0*1(?:\.0+)?(?:px)?$/i.test(value)) {
			return 1;
		}
	},

	// 用字符串扫描改写 img/srcset/CSS url 等外链，避免为每封邮件构建 DOM。
	async applyRewrite(html, rewriteUrl, r2Domain) {
		if (!html) {
			return html;
		}
		const slots = [];
		const tokens = new Map();
		const tokenFor = raw => {
			if (!raw) {
				return null;
			}
			const value = String(raw).trim();
			// 先做同步判定，cid/data/相对地址和本站附件不产生签名请求。
			if (!value || !(this.fromProxyPath(value) || this.shouldProxyUrl(value, r2Domain))) {
				return null;
			}
			if (!tokens.has(value)) {
				const slot = { token: '\u0001' + slots.length + '\u0001', raw: value };
				slot.path = rewriteUrl(value);
				slots.push(slot);
				tokens.set(value, slot.token);
			}
			return tokens.get(value);
		};

		const preserved = [];
		let out = String(html).replace(PRESERVE_PATTERN, value => {
			preserved.push(value);
			return '\u0002' + (preserved.length - 1) + '\u0002';
		});

		out = out.replace(TAG_PATTERN, (tag, name) => {
			const lower = name.toLowerCase();
			const tagLower = tag.toLowerCase();
			if (lower === 'img' && this.isTrackingImage(tag, r2Domain)) {
				return '';
			}
			if (MEDIA_TAGS.has(lower)) {
				for (const attr of ATTRS) {
					if (tagLower.includes(attr)) {
						tag = this.replaceAttr(tag, attr, tokenFor);
					}
				}
				tag = this.replaceSrcset(tag, tokenFor);
			} else if (tagLower.includes('background')) {
				tag = this.replaceAttr(tag, 'background', tokenFor);
			}
			if (tagLower.includes('style')) {
				const style = this.attrValue(tag, 'style');
				if (style?.includes('url(')) {
					tag = this.setAttr(tag, 'style', this.replaceCssUrls(style, tokenFor));
				}
			}
			return tag;
		});

		out = out.replace(STYLE_PATTERN, (match, open, css, close) =>
			open + this.replaceCssUrls(css, tokenFor) + close);

		if (slots.length > 0) {
			const paths = await Promise.all(slots.map(slot => slot.path));
			out = out.replace(TOKEN_PATTERN, (match, index) => paths[Number(index)] ?? slots[Number(index)].raw);
		}

		return out.replace(PRESERVE_TOKEN_PATTERN, (match, index) => preserved[Number(index)]);
	},

	// 把正文里的 /proxy?url= 还原成原始地址。
	applyRestore(html) {
		const { document } = parseHTML(html);
		const restoreAttr = (el, attr) => {
			const original = this.fromProxyPath(el.getAttribute(attr));
			if (original) {
				el.setAttribute(attr, original);
			}
		};

		document.querySelectorAll('img,source,video,audio,track,input').forEach(el => {
			ATTRS.forEach(attr => restoreAttr(el, attr));
			const srcset = el.getAttribute('srcset');
			if (srcset) {
				el.setAttribute('srcset', this.restoreSrcset(srcset));
			}
		});

		document.querySelectorAll('[background]').forEach(el => restoreAttr(el, 'background'));
		document.querySelectorAll('[style]').forEach(el => {
			el.setAttribute('style', this.restoreCssUrls(el.getAttribute('style')));
		});
		document.querySelectorAll('style').forEach(el => {
			el.textContent = this.restoreCssUrls(el.textContent);
		});

		return document.toString();
	},

	// 拼浏览器可直接请求的签名代理地址。
	async toProxyPath(url, exp, key) {
		const signature = await crypto.subtle.sign('HMAC', key, this.signatureInput(url, exp));
		const sig = btoa(String.fromCharCode(...new Uint8Array(signature)))
			.replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
		return '/proxy?' + new URLSearchParams({ url, exp, sig });
	},

	// 从新旧代理链接中还原原图地址，兼容编辑器输出的相对地址。
	fromProxyPath(raw) {
		if (!raw || !String(raw).includes('proxy?')) {
			return null;
		}
		try {
			const path = new URL(raw, 'https://proxy.invalid/');
			if (path.pathname !== '/proxy') {
				return null;
			}
			const original = path.searchParams.get('url');
			return /^https?:\/\//i.test(original || '') ? original : null;
		} catch {
			return null;
		}
	},

	// 协议相对地址 //cdn.example/a.png 补成 https:。
	absoluteUrl(value) {
		const trimmed = String(value).trim();
		if (trimmed.startsWith('//')) {
			return 'https:' + trimmed;
		}
		return trimmed;
	},

	// 只代理 http(s) 外链；跳过 CID、data/blob、本站附件、已代理地址、自有 R2。
	shouldProxyUrl(raw, r2Domain) {
		if (!raw) {
			return false;
		}
		const value = String(raw).trim();
		if (!value || value.startsWith('{{domain}}') || /^(data:|blob:|cid:)/i.test(value)) {
			return false;
		}
		if (value.includes('proxy?url=')) {
			return false;
		}
		if (value.startsWith('//')) {
			return this.shouldProxyUrl('https:' + value, r2Domain);
		}
		if (!/^[a-z][a-z0-9+.-]*:/i.test(value)) {
			return false;
		}

		let parsed;
		try {
			parsed = new URL(value);
		} catch {
			return false;
		}
		if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
			return false;
		}
		const origin = this.r2Origin(r2Domain);
		return !(origin && parsed.origin === origin);
	},

	// 还原 srcset 里每一段代理地址。
	restoreSrcset(srcset) {
		return String(srcset).split(',').map(part => {
			const bits = part.trim().split(/\s+/);
			const original = this.fromProxyPath(bits[0]);
			if (original) {
				bits[0] = original;
			}
			return bits.join(' ');
		}).join(', ');
	},

	// 还原 CSS url(...) 里的代理地址。
	restoreCssUrls(css) {
		if (!css) {
			return css;
		}
		return String(css).replace(/url\(\s*(['"]?)(.*?)\1\s*\)/gi, (match, quote, url) => {
			const original = this.fromProxyPath(url);
			if (!original) {
				return match;
			}
			return `url(${quote}${original}${quote})`;
		});
	},

	// 把配置里的 R2 域名收成 origin，用来识别自有对象存储上的图。
	r2Origin(r2Domain) {
		if (!r2Domain) {
			return '';
		}
		try {
			const withScheme = /^https?:\/\//i.test(r2Domain) ? r2Domain : `https://${r2Domain}`;
			return new URL(withScheme).origin;
		} catch {
			return '';
		}
	}
};

export default proxyService;
