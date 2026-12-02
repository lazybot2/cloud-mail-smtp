// 基准入口：用本地 esbuild 打包 runner（Worker 代码含 ESM 无扩展名导入），
// 再在 node 中执行；cloudflare:sockets 由临时 stub 顶替。
// 用法：node test/benchmark/run.mjs   或   pnpm bench:cpu
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const workerRoot = join(here, '..', '..');

// .bin/esbuild 可能指向旧版本，优先取 .pnpm 里版本最高的那个。
function findEsbuild() {
	const pnpmDir = join(workerRoot, 'node_modules', '.pnpm');
	if (existsSync(pnpmDir)) {
		const candidates = readdirSync(pnpmDir)
			.filter(name => /^esbuild@\d+\.\d+\.\d+$/.test(name))
			.sort((left, right) => {
				const parse = value => value.slice('esbuild@'.length).split('.').map(Number);
				const a = parse(left);
				const b = parse(right);
				return b[0] - a[0] || b[1] - a[1] || b[2] - a[2];
			});
		for (const name of candidates) {
			const binary = join(pnpmDir, name, 'node_modules', 'esbuild', 'bin', 'esbuild');
			if (existsSync(binary)) {
				return binary;
			}
		}
	}
	return join(workerRoot, 'node_modules', '.bin', 'esbuild');
}

const esbuild = findEsbuild();
const bundle = join(tmpdir(), `cloud-mail-bench-${process.pid}.cjs`);
const stub = join(tmpdir(), `cloud-mail-bench-stub-${process.pid}.cjs`);

if (!existsSync(esbuild)) {
	console.error('未找到本地 esbuild，请先在 mail-worker 下执行 pnpm install');
	process.exit(1);
}

writeFileSync(stub, `
const Module = require('module');
const load = Module._load;
Module._load = function (request, parent, isMain) {
	if (request === 'cloudflare:sockets') {
		return { connect: () => ({ opened: Promise.resolve(), close: () => {} }) };
	}
	return load.apply(this, arguments);
};
`);

try {
	execFileSync(esbuild, [
		join(here, 'runner.mjs'),
		'--bundle',
		'--platform=node',
		'--format=cjs',
		'--external:cloudflare:*',
		`--outfile=${bundle}`,
		'--log-level=error'
	], { stdio: 'inherit' });

	const result = spawnSync(process.execPath, ['--require', stub, bundle], { stdio: 'inherit' });
	process.exitCode = result.status ?? 1;
} finally {
	rmSync(bundle, { force: true });
	rmSync(stub, { force: true });
}
