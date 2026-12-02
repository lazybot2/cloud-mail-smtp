// 列表接口 CPU 基准：对比改动前（linkedom）与改动后（正则扫描）。
// 由 run.mjs 打包后执行；请通过 `pnpm bench:cpu` 运行，不要直接 node 本文件。
import proxyService from '../../src/service/proxy-service.js';
import emailService from '../../src/service/email-service.js';
import emailUtils from '../../src/utils/email-utils.js';
import { createLegacy } from './legacy.mjs';
import { buildSimulatedEmails, EDGE_CASES, KNOWN_DIFFERENCES } from './fixtures.mjs';

const R2_DOMAIN = 'r2.example.com';
const ITERATIONS = Number(process.env.BENCH_ITER || 5);
const EMAIL_COUNT = Number(process.env.BENCH_EMAILS || 44);

const emails = buildSimulatedEmails(EMAIL_COUNT);
const legacy = createLegacy(proxyService);

function normalizeText(value) {
	return String(value).replace(/\s+/g, ' ').trim();
}

function proxyUrls(html) {
	const urls = [];
	for (const match of String(html).matchAll(/\/proxy\?[^"'\s)]*/g)) {
		const url = new URL('https://invalid.local' + match[0].replace(/&amp;/g, '&'));
		urls.push(url.searchParams.get('url'));
	}
	return urls.sort();
}

const sameList = (a, b) => a.length === b.length && a.every((value, index) => value === b[index]);

function legacyText(item) {
	return normalizeText(emailUtils.formatText(emailUtils.htmlToText(item.html)));
}

function newText(item) {
	return normalizeText(emailService.stripHtml(item.html));
}

// 取多轮中的最小 CPU 时间，降低 GC / 调度噪声。
async function measureCpu(fn) {
	await fn();
	const samples = [];
	for (let i = 0; i < ITERATIONS; i++) {
		const start = process.cpuUsage();
		await fn();
		const delta = process.cpuUsage(start);
		samples.push((delta.user + delta.system) / 1000);
	}
	samples.sort((left, right) => left - right);
	return samples[0];
}

const pad = (value, width) => String(value).padStart(width);
const formatMs = value => pad(value.toFixed(1), 10);
const formatPercent = value => pad(value.toFixed(0) + '%', 8);

// 统计一次查询实际触发多少次签名（用于衡量去重缓存收益）。
async function countSignatures(run) {
	const original = proxyService.toProxyPath;
	let count = 0;
	proxyService.toProxyPath = function (...args) {
		count++;
		return original.apply(this, args);
	};
	try {
		await run();
	} finally {
		proxyService.toProxyPath = original;
	}
	return count;
}

async function main() {
	const totalBytes = emails.reduce((sum, item) => sum + item.html.length, 0);
	console.log('=== 模拟邮件 ===');
	console.log(`数量 ${emails.length} 封，单封约 ${Math.round(totalBytes / emails.length / 1024)}KB，合计 ${Math.round(totalBytes / 1024)}KB`);

	const key = await proxyService.signingKey({ jwt_secret: 'bench-secret' });

	// ---- 正确性 ----
	const legacyOutputs = [];
	const legacyRewriter = legacy.rewriter(key, R2_DOMAIN);
	for (const item of emails) {
		legacyOutputs.push(await legacy.applyRewrite(item.html, legacyRewriter, R2_DOMAIN));
	}
	const newOutputs = [];
	const newRewriter = proxyService.rewriter(key, R2_DOMAIN);
	for (const item of emails) {
		newOutputs.push(await proxyService.applyRewrite(item.html, newRewriter, R2_DOMAIN));
	}

	let linksMatch = 0;
	let trackingLeaks = 0;
	let textMatch = 0;
	const textDiffs = [];
	for (let i = 0; i < emails.length; i++) {
		if (sameList(proxyUrls(legacyOutputs[i]), proxyUrls(newOutputs[i]))) {
			linksMatch++;
		}
		if (/track\.example\.com/.test(newOutputs[i])) {
			trackingLeaks++;
		}
		const before = legacyText(emails[i]);
		const after = newText(emails[i]);
		if (before === after) {
			textMatch++;
		} else if (textDiffs.length < 2) {
			textDiffs.push({ index: i + 1, before: before.slice(0, 120), after: after.slice(0, 120) });
		}
	}
	const totalLinks = proxyUrls(newOutputs[0]).length;

	console.log('\n=== 正确性 ===');
	console.log(`代理链接一致: ${linksMatch === emails.length ? 'PASS' : 'FAIL'} (${linksMatch}/${emails.length} 封，单封 ${totalLinks} 条)`);
	console.log(`追踪像素清除: ${trackingLeaks === 0 ? 'PASS' : 'FAIL'} (残留 ${trackingLeaks} 封)`);
	console.log(`摘要文本一致: ${textMatch === emails.length ? 'PASS' : 'FAIL'} (${textMatch}/${emails.length} 封)`);
	if (textDiffs.length > 0) {
		for (const diff of textDiffs) {
			console.log(`  第 ${diff.index} 封 legacy: ${diff.before}`);
			console.log(`  第 ${diff.index} 封 新版  : ${diff.after}`);
		}
	}

	// ---- 边界用例回归 ----
	let edgeTotal = 0;
	let edgePass = 0;
	const edgeFailures = [];
	for (const [name, source] of Object.entries(EDGE_CASES)) {
		edgeTotal++;
		const legacyHtml = await legacy.applyRewrite(source, legacy.rewriter(key, R2_DOMAIN), R2_DOMAIN);
		const freshHtml = await proxyService.applyRewrite(source, proxyService.rewriter(key, R2_DOMAIN), R2_DOMAIN);
		if (sameList(proxyUrls(legacyHtml), proxyUrls(freshHtml)) && !/t\.example\.com/.test(freshHtml)) {
			edgePass++;
		} else {
			edgeFailures.push({ name, legacy: proxyUrls(legacyHtml), fresh: proxyUrls(freshHtml) });
		}
	}
	for (const [name, spec] of Object.entries(KNOWN_DIFFERENCES)) {
		edgeTotal++;
		const freshHtml = await proxyService.applyRewrite(spec.html, proxyService.rewriter(key, R2_DOMAIN), R2_DOMAIN);
		const urls = proxyUrls(freshHtml);
		const ok = urls.includes(spec.expectContains) &&
			(!spec.expectMissing || !urls.includes(spec.expectMissing));
		if (ok) {
			edgePass++;
		} else {
			edgeFailures.push({ name, legacy: ['<预期差异>'], fresh: urls });
		}
	}
	console.log(`\n=== 边界用例 ===`);
	console.log(`改写规则回归: ${edgePass === edgeTotal ? 'PASS' : 'FAIL'} (${edgePass}/${edgeTotal})`);
	for (const failure of edgeFailures) {
		console.log(`  ${failure.name}: 旧=${JSON.stringify(failure.legacy)} 新=${JSON.stringify(failure.fresh)}`);
	}

	// ---- CPU ----
	// 签名桩：隔离 HTML 解析/改写本身的开销，避免 node 的 crypto.subtle 单次调用成本掩盖差异。
	const stubRewriter = () => async raw => {
		const value = String(raw || '').trim();
		if (!value) {
			return null;
		}
		return /^https?:\/\//i.test(value) || value.startsWith('//') || value.startsWith('/proxy')
			? '/proxy?url=stub'
			: null;
	};

	const legacyTextCpu = await measureCpu(() => emails.map(legacyText));
	const newTextCpu = await measureCpu(() => emails.map(newText));
	const legacyHtmlCpu = await measureCpu(async () => {
		for (const item of emails) {
			await legacy.applyRewrite(item.html, stubRewriter(), R2_DOMAIN);
		}
	});
	const newHtmlCpu = await measureCpu(async () => {
		for (const item of emails) {
			await proxyService.applyRewrite(item.html, stubRewriter(), R2_DOMAIN);
		}
	});
	const legacyRewriteCpu = await measureCpu(async () => {
		const rewriter = legacy.rewriter(key, R2_DOMAIN);
		for (const item of emails) {
			await legacy.applyRewrite(item.html, rewriter, R2_DOMAIN);
		}
	});
	const newRewriteCpu = await measureCpu(async () => {
		const rewriter = proxyService.rewriter(key, R2_DOMAIN);
		for (const item of emails) {
			await proxyService.applyRewrite(item.html, rewriter, R2_DOMAIN);
		}
	});

	const legacySigns = await countSignatures(async () => {
		const rewriter = legacy.rewriter(key, R2_DOMAIN);
		for (const item of emails) {
			await legacy.applyRewrite(item.html, rewriter, R2_DOMAIN);
		}
	});
	const newSigns = await countSignatures(async () => {
		const rewriter = proxyService.rewriter(key, R2_DOMAIN);
		for (const item of emails) {
			await proxyService.applyRewrite(item.html, rewriter, R2_DOMAIN);
		}
	});

	const rows = [
		['列表摘要', legacyTextCpu, newTextCpu],
		['列表改写(纯HTML)', legacyHtmlCpu, newHtmlCpu],
		['列表改写(含签名)', legacyRewriteCpu, newRewriteCpu],
		['单次请求合计', legacyTextCpu + legacyRewriteCpu, newTextCpu + newRewriteCpu]
	];

	console.log(`\n=== CPU（process.cpuUsage 累计，${ITERATIONS} 轮取最小值）===`);
	console.log('阶段                 改动前(ms)  改动后(ms)     降幅');
	for (const [name, before, after] of rows) {
		console.log(`${name.padEnd(20)}${formatMs(before)}  ${formatMs(after)}  ${formatPercent((1 - after / before) * 100)}`);
	}
	console.log('\n说明：node 的 CPU 累计仅用于横向对比，不等于 workerd 的 isolate CPU；');
	console.log('     Workers 免费版单次请求预算 10ms，可据此判断是否已脱离 exceededCpu 风险。');
	console.log(`\n单次查询签名次数: 改动前 ${legacySigns} 次 → 改动后 ${newSigns} 次（降 ${((1 - newSigns / legacySigns) * 100).toFixed(0)}%，重复链接已去重）`);

	const totalBefore = legacyTextCpu + legacyRewriteCpu;
	const totalAfter = newTextCpu + newRewriteCpu;
	const htmlSpeedup = legacyHtmlCpu / newHtmlCpu;
	console.log(`\nHTML 处理加速: ${htmlSpeedup.toFixed(1)}x`);
	console.log(`端到端加速:   ${(totalBefore / totalAfter).toFixed(1)}x（node 的 HMAC 单次成本远高于 workerd，此行偏保守）`);

	const failures = [];
	if (linksMatch !== emails.length) failures.push('代理链接不一致');
	if (trackingLeaks !== 0) failures.push('追踪像素未清除');
	if (textMatch !== emails.length) failures.push('摘要文本不一致');
	if (edgePass !== edgeTotal) failures.push(`边界用例失败 ${edgeTotal - edgePass} 个`);
	if (!(htmlSpeedup >= 3)) failures.push(`HTML 处理加速不足 3x（实际 ${htmlSpeedup.toFixed(2)}x）`);

	if (failures.length > 0) {
		console.log(`\n结论: FAIL - ${failures.join('；')}`);
		process.exitCode = 1;
		return;
	}
	console.log('\n结论: PASS');
}

main().catch(error => {
	console.error(error);
	process.exitCode = 1;
});
