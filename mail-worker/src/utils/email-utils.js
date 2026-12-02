import { parseHTML } from 'linkedom';

// 列表摘要只需要常见实体，避免为了解码引入完整实体表。
const HTML_ENTITIES = new Map(Object.entries({
	amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
	raquo: '»', laquo: '«', mdash: '—', ndash: '–', hellip: '…',
	lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', sbquo: '‚', bdquo: '„',
	copy: '©', reg: '®', trade: '™', middot: '·', bull: '•', times: '×', divide: '÷',
	euro: '€', pound: '£', yen: '¥', cent: '¢', curren: '¤',
	sect: '§', para: '¶', deg: '°', plusmn: '±', micro: 'µ',
	frac12: '½', frac14: '¼', frac34: '¾', sup1: '¹', sup2: '²', sup3: '³',
	ordf: 'ª', ordm: 'º', not: '¬', macr: '¯', acute: '´', cedil: '¸', uml: '¨', brvbar: '¦',
	iexcl: '¡', iquest: '¿', dagger: '†', Dagger: '‡', permil: '‰',
	lsaquo: '‹', rsaquo: '›', ensp: ' ', emsp: ' ', thinsp: ' ',
	zwnj: '', zwj: '', lrm: '', rlm: '', shy: ''
}));

const emailUtils = {

	getDomain(email) {
		if (typeof email !== 'string') return '';
		const parts = email.split('@');
		return parts.length === 2 ? parts[1] : '';
	},

	getName(email) {
		if (typeof email !== 'string') return '';
		const parts = email.trim().split('@');
		return parts.length === 2 ? parts[0] : '';
	},

	getBaseEmail(email) {
		const parts = email.split('@');
		if (parts.length !== 2) return '';
		const localPart = parts[0].split('+')[0];
		return localPart + '@' + parts[1];
	},

	// 解码常见 HTML 实体与数字实体；未知实体保持原样。
	decodeEntities(value) {
		if (!value || !value.includes('&')) return value;
		return String(value).replace(/&(#x[0-9a-f]+|#\d+|[a-zA-Z][a-zA-Z0-9]*);/g, (match, code) => {
			if (code[0] === '#') {
				const hex = code[1] === 'x' || code[1] === 'X';
				const point = hex ? parseInt(code.slice(2), 16) : Number(code.slice(1));
				return Number.isFinite(point) && point > 0 && point <= 0x10ffff ? String.fromCodePoint(point) : match;
			}
			return HTML_ENTITIES.has(code) ? HTML_ENTITIES.get(code) : match;
		});
	},

	formatText(text) {
		if (!text) return ''
		return text
			.split('\n')
			.map(line => {
				return line.replace(/[\u200B-\u200F\uFEFF\u034F\u200B-\u200F\u00A0\u3000\u00AD]/g, '')
					.replace(/\s+/g, ' ')
					.trim();
			})
			.join('\n')
			.replace(/\n{3,}/g, '\n')
			.trim();
	},

	htmlToText(content) {
		if (!content) return ''
		try {
			const wrappedContent = content.includes('<body')
				? content
				: `<!DOCTYPE html><html><body>${content}</body></html>`;
			const { document } = parseHTML(wrappedContent);
			document.querySelectorAll('style, script, title').forEach(el => el.remove());
			let text = document.body.innerText;
			return this.formatText(text);
		} catch (e) {
			console.error(e)
			return ''
		}
	}
};

export default emailUtils;
