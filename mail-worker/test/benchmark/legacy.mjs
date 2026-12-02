// 改动前的实现基线：逐字复制自 commit 0edf724 的 proxy-service（linkedom 版）。
// 仅用于基准对比；生产代码已改为正则扫描。
import { parseHTML } from 'linkedom';

const ATTRS = ['src', 'poster', 'background', 'data-src', 'data-original', 'data-lazy-src'];
const PROXY_LINK_TTL = 3600;

// 旧版 rewriter：没有去重缓存，每个链接都重新签名。
function legacyRewriter(proxy, key, r2Domain) {
	const exp = String(Math.floor(Date.now() / 1000) + PROXY_LINK_TTL);
	return raw => {
		const restored = proxy.fromProxyPath(raw);
		const url = restored || (proxy.shouldProxyUrl(raw, r2Domain) ? proxy.absoluteUrl(raw) : null);
		return url ? proxy.toProxyPath(url, exp, key) : null;
	};
}

function imageDimension(img, name) {
	const value = (img.style.getPropertyValue(name) || img.getAttribute(name) || '')
		.replace(/\s*!important$/i, '')
		.trim();
	if (/^(?:0+(?:\.0+)?|\.0+)(?:px|%)?$/i.test(value)) {
		return 0;
	}
	if (/^0*1(?:\.0+)?(?:px)?$/i.test(value)) {
		return 1;
	}
}

function removeTrackingImages(document, proxy, r2Domain) {
	const isExternal = url => proxy.fromProxyPath(url) || proxy.shouldProxyUrl(url, r2Domain);
	const hasExternalImage = el => ATTRS.some(attr => isExternal(el.getAttribute(attr))) ||
		el.getAttribute('srcset')?.split(',').some(candidate => isExternal(candidate.trim().split(/\s+/, 1)[0]));

	for (const img of document.querySelectorAll('img')) {
		const width = imageDimension(img, 'width');
		const height = imageDimension(img, 'height');
		if (width !== 0 && height !== 0 && !(width === 1 && height === 1)) {
			continue;
		}
		const picture = img.parentElement?.localName === 'picture' ? img.parentElement : null;
		if (hasExternalImage(img) || (picture && Array.from(picture.querySelectorAll('source')).some(hasExternalImage))) {
			(picture || img).remove();
		}
	}
}

async function legacyRewriteSrcset(srcset, rewriteUrl) {
	const parts = await Promise.all(String(srcset).split(',').map(async part => {
		const bits = part.trim().split(/\s+/);
		const path = await rewriteUrl(bits[0]);
		if (path) {
			bits[0] = path;
		}
		return bits.join(' ');
	}));
	return parts.join(', ');
}

async function legacyRewriteCssUrls(css, rewriteUrl) {
	if (!css) {
		return css;
	}
	const pattern = /url\(\s*(['"]?)(.*?)\1\s*\)/gi;
	const paths = await Promise.all(Array.from(css.matchAll(pattern), match => rewriteUrl(match[2])));
	let index = 0;
	return css.replace(pattern, (match, quote) => {
		const path = paths[index++];
		return path ? 'url(' + quote + path + quote + ')' : match;
	});
}

export function createLegacy(proxy) {
	return {
		rewriter: (key, r2Domain) => legacyRewriter(proxy, key, r2Domain),

		async applyRewrite(html, rewriteUrl, r2Domain) {
			const { document } = parseHTML(html);
			removeTrackingImages(document, proxy, r2Domain);
			const updates = [];
			const rewriteAttr = async (el, attr) => {
				const path = await rewriteUrl(el.getAttribute(attr));
				if (path) {
					el.setAttribute(attr, path);
				}
			};

			document.querySelectorAll('img,source,video,audio,track,input').forEach(el => {
				ATTRS.forEach(attr => updates.push(rewriteAttr(el, attr)));
				const srcset = el.getAttribute('srcset');
				if (srcset) {
					updates.push(legacyRewriteSrcset(srcset, rewriteUrl).then(value => el.setAttribute('srcset', value)));
				}
			});

			document.querySelectorAll('[background]').forEach(el => updates.push(rewriteAttr(el, 'background')));
			document.querySelectorAll('[style]').forEach(el => {
				updates.push(legacyRewriteCssUrls(el.getAttribute('style'), rewriteUrl).then(value => el.setAttribute('style', value)));
			});
			document.querySelectorAll('style').forEach(el => {
				updates.push(legacyRewriteCssUrls(el.textContent, rewriteUrl).then(value => { el.textContent = value; }));
			});

			await Promise.all(updates);
			return document.toString();
		}
	};
}
