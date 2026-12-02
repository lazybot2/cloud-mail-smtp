// 确定性模拟邮件：用于对比列表接口改写/摘要的 CPU 开销。
// 覆盖真实订阅邮件常见结构：内联样式、背景图、srcset、懒加载、CID、条件注释、追踪像素。

const LOGO = 'https://cdn.example.com/assets/logo.png';
const TRACK = 'https://track.example.com/open';
const TARGET_BYTES = 34 * 1024;

function article(i, j) {
	const index = j % 4;
	return `
			<tr>
				<td background="https://cdn.example.com/bg/${index}.jpg" style="padding:12px;background-image:url('https://cdn.example.com/bg/${index}.jpg');font-family:Arial,Helvetica,sans-serif">
					<h3 style="margin:0 0 8px;color:#222222;font-size:16px;line-height:1.4">第 ${i}-${j} 条资讯标题</h3>
					<p style="margin:0 0 10px;color:#555555;line-height:1.6">这里是模拟的订阅邮件正文摘要，包含足够多的文字以接近真实新闻邮件的排版密度，用于测量列表摘取与图片改写的开销。</p>
					<a href="https://site.example.com/article/${i}/${j}" style="color:#1a73e8;text-decoration:none">阅读全文 &raquo;</a>
					<img src="https://cdn.example.com/article/${i}-${j}.jpg" width="480" height="270" alt="cover ${j}">
					<img srcset="https://cdn.example.com/article/${i}-${j}-1x.jpg 1x, https://cdn.example.com/article/${i}-${j}-2x.jpg 2x" src="https://cdn.example.com/article/${i}-${j}-1x.jpg" alt="retina">
					<img src="${TRACK}/${i}/${j}.gif" width="1" height="1" alt="">
				</td>
			</tr>`;
}

function buildEmail(i) {
	const articles = [];
	let body = article(i, 0);
	for (let j = 1; body.length < TARGET_BYTES; j++) {
		body += article(i, j);
		articles.push(j);
	}
	return `<!doctype html>
<html>
<head>
	<meta charset="utf-8">
	<title>Newsletter ${i}</title>
	<style>
		.btn{background-image:url(https://cdn.example.com/css/btn.png);border:0}
		.wrap{width:600px;margin:0 auto}
	</style>
</head>
<body>
	<!--[if mso]><img src="https://cdn.example.com/mso/${i}.png" width="600" height="40"><![endif]-->
	<table class="wrap">
		<tr><td align="center" style="padding:16px">
			<img src="${LOGO}" width="140" height="40" alt="logo">
		</td></tr>
		<tr><td valign="top"><table width="600">${body}</table></td></tr>
		<tr><td align="center" style="padding:12px">
			<img src="cid:footer-logo" alt="cid">
			<img data-src="https://cdn.example.com/lazy/${i}.png" src="/local/placeholder.png" alt="lazy">
		</td></tr>
	</table>
	<img src="https://cdn.example.com/q.png?x=1&amp;y=2" alt="query">
</body>
</html>`;
}

export function buildSimulatedEmails(count = 44) {
	return Array.from({ length: count }, (_, i) => ({
		id: i + 1,
		subject: `模拟订阅邮件 ${i + 1}`,
		text: '',
		html: buildEmail(i)
	}));
}

// 边界用例：覆盖改写规则的分支，用于回归对比改动前后。
export const EDGE_CASES = {
	basic: '<p>Hello</p><img src="https://cdn.a.com/logo.png"><img src="cid:inline1">',
	lazy: '<img data-src="https://cdn.a.com/lazy.jpg" data-original="https://cdn.a.com/o.jpg" src="/local/x.png">',
	srcset: '<img src="https://cdn.a.com/a.png" srcset="https://cdn.a.com/a1.png 1x, https://cdn.a.com/a2.png 2x">',
	background: '<td background="https://cdn.a.com/bg.jpg" style="background:url(\'https://cdn.a.com/bg2.jpg\')">x</td>',
	styleBlock: '<style>.a{background-image:url(https://cdn.a.com/css1.png)} .b{background:url("//cdn.a.com/css2.png")}</style><div class="a">t</div>',
	trackingAttr: '<img src="https://t.example.com/pixel.gif" width="1" height="1"><p>after</p>',
	trackingStyle: '<img src="https://t.example.com/p.gif" style="width:1px;height:1px">',
	trackingZero: '<img src="https://t.example.com/z.gif" width="0">',
	notTracking: '<img src="https://cdn.a.com/big.png" width="10" height="10">',
	entities: '<img src="https://cdn.a.com/a.png?x=1&amp;y=2"><a href="https://cdn.a.com/not-image">link</a>',
	protocolRelative: '<img src="//cdn.a.com/proto.png">',
	r2Own: '<img src="https://r2.example.com/own.png">',
	existingProxy: '<img src="/proxy?url=https%3A%2F%2Fcdn.a.com%2Fold.png&exp=1&sig=abc">',
	comment: '<!--[if mso]><img src="https://cdn.a.com/outlook.png"><![endif]--><img src="https://cdn.a.com/real.png">',
	script: '<script>var x = \'<img src="https://cdn.a.com/in-script.png">\';</script><img src="https://cdn.a.com/real2.png">',
	unquoted: '<img src=https://cdn.a.com/unquoted.png>',
	video: '<video poster="https://cdn.a.com/poster.jpg"><source src="https://cdn.a.com/v.mp4"></video>',
	audioTrack: '<audio src="https://cdn.a.com/a.mp3"></audio><track src="https://cdn.a.com/t.vtt">',
	inputImage: '<input type="image" src="https://cdn.a.com/btn.png">',
	backgroundOnImg: '<img src="https://cdn.a.com/i.png" background="https://cdn.a.com/ibg.png">',
	styleNoUrl: '<div style="color:red;font-family:\'A B\',sans-serif">text</div>',
	empty: ''
};

// 已知行为差异：picture 只删追踪 img；大写属性旧实现漏改，新实现会改写。
export const KNOWN_DIFFERENCES = {
	picture: {
		html: '<picture><source srcset="https://cdn.a.com/p.webp 1x"><img src="https://cdn.a.com/p.png" width="1" height="1"></picture>',
		expectContains: 'https://cdn.a.com/p.webp',
		expectMissing: 'https://cdn.a.com/p.png'
	},
	uppercase: {
		html: '<IMG SRC="https://cdn.a.com/upper.png"><IMG SRC=\'https://cdn.a.com/single.png\'>',
		expectContains: 'https://cdn.a.com/upper.png',
		expectMissing: null
	}
};
