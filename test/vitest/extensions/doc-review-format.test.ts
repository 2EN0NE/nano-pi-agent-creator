import { describe, expect, it } from 'vitest';
import {
	binaryRejection,
	detectFormat,
	largeDocPrompt,
	oversizedLineRejection,
	readCapRejection,
	inspectDoc,
	preferredStrategy,
	strategiesFor,
	strategyNotice,
} from '../../../extensions/verification/doc-review/format.js';

/**
 * 能力探测：分块策略是**能力受限**的选项。
 * 起因是 UAT 实测——14.5MB 的 PDF 被当文本读进来，用户还被提供了「按 markdown 标题分」。
 */

const markdown = ['# 标题', '', '## 动机', '正文', '## 机制', '正文'].join('\n');
const plain = ['第一段正文。', '第二段正文。', '第三段正文。'].join('\n');

describe('detectFormat', () => {
	it('PDF 魔数直接判二进制（不看内容比例）', () => {
		expect(detectFormat('%PDF-1.4\n1 0 obj\n<<...>>')).toBe('binary');
	});

	it('NUL 字节判二进制（PDF 流 / 压缩包被 utf-8 读进来的典型残留）', () => {
		expect(detectFormat('normal text\u0000more')).toBe('binary');
	});

	it('控制字符比例过高判二进制', () => {
		expect(detectFormat(`text${'\u0001'.repeat(50)}`)).toBe('binary');
	});

	it('带 ANSI 颜色的文本日志不算二进制（ESC 不能被当成二进制证据）', () => {
		// 彩色日志 / 进度条：每行 2–4 个 ESC，若直接算占比会到 ~11%、被判 binary，
		// 用户还会被建议拿 markitdown 去「转换」一个本来正常的文本。
		const line = '\u001b[32mINFO\u001b[0m request ok in \u001b[33m12ms\u001b[0m';
		expect(detectFormat(`${line}\n`.repeat(200))).toBe('plain');
	});

	it('剥掉 ANSI 后仍按真实控制字符比例判二进制', () => {
		const line = `\u001b[32mINFO\u001b[0m ${'\u0001'.repeat(50)}`;
		expect(detectFormat(`${line}\n`.repeat(50))).toBe('binary');
	});

	it('pdftotext 提取稿的换页符（\\f）不算二进制证据', () => {
		// 回归：最小 PDF 的提取结果就是 `Hello\n\f`——若把换页符算进控制字符占比（1/8 = 12.5%），
		// 刚提取成功的 PDF 会被反过来判成二进制，参照源直接进不来。
		expect(detectFormat('第 1 页正文\n\f')).toBe('plain');
		expect(detectFormat(['一页正文。', '\f', '二页正文。'].join('\n'))).toBe('plain');
	});

	it('有可用标题层才是 markdown', () => {
		expect(detectFormat(markdown)).toBe('markdown');
	});

	it('只有一个一级标题不算可用标题（无切分价值）', () => {
		expect(detectFormat('# 只有一个标题\n\n正文\n正文')).toBe('plain');
	});

	it('普通文本判 plain', () => {
		expect(detectFormat(plain)).toBe('plain');
	});

	it('空文稿按 plain（不是 binary，交给后续流程报空文稿问题）', () => {
		expect(detectFormat('')).toBe('plain');
	});
});

describe('inspectDoc（能不能切完，以及切完大概几块）', () => {
	it('小文稿：一块就够，并能识别标题', () => {
		const caps = inspectDoc(markdown);
		expect(caps).toMatchObject({
			format: 'markdown',
			hasHeadings: true,
			minChunks: 1,
		});
		expect(caps.totalLines).toBe(6);
	});

	it('超包络文稿：minChunks 报出真实块数（UAT 的 297 块就是没拦这里）', () => {
		const big = Array.from({ length: 3000 }, () => 'x'.repeat(100)).join('\n');
		const caps = inspectDoc(big);
		expect(caps.minChunks).toBeGreaterThan(4);
	});

	it('按行装箱估算：200 行 × 30KB 需要 200 块，而不是按字节量算出的 126 块', () => {
		// 切分是按行的，一条 30KB 的行只能独占一块（2 × 30KB > 48KB 单块上限）。
		const text = Array.from({ length: 200 }, () => 'x'.repeat(30 * 1024)).join('\n');
		const caps = inspectDoc(text);
		expect(caps.minChunks).toBe(200);
	});

	it('单行超单块上限：oversizedLine 指向它（多切块也解决不了）', () => {
		const caps = inspectDoc(['正常一行', 'x'.repeat(60 * 1024), '正常一行'].join('\n'));
		expect(caps.oversizedLine).toBe(2);
	});
});

describe('按能力渲染策略选项', () => {
	it('markdown：三种策略全给', () => {
		expect(strategiesFor(inspectDoc(markdown))).toEqual(['headings', 'equal', 'agent']);
	});

	it('纯文本：不给「按标题分」', () => {
		expect(strategiesFor(inspectDoc(plain))).toEqual(['equal', 'agent']);
	});

	it('不给理由要说出来（屏幕下方提示，不静默消失一个选项）', () => {
		expect(strategyNotice(inspectDoc(plain))).toContain('按标题分');
		expect(strategyNotice(inspectDoc(markdown))).toBe('');
	});
});

describe('策略屏预选（回退不丢已确定的策略）', () => {
	const plainCaps = inspectDoc(plain);
	const markdownCaps = inspectDoc(markdown);

	it('本屏已确定的值优先于上次记住的默认值', () => {
		// 回归：回退到策略屏时高亮默认值「按标题分」，直接回车就把已选的「Agent 自主分」换掉
		expect(preferredStrategy(strategiesFor(markdownCaps), 'agent', 'headings')).toBe('agent');
	});

	it('已确定的值本次不可用时回落到默认值，再回落到第一个可用项', () => {
		// 纯文本没有「按标题分」：initial 是 headings 时不能用它
		expect(preferredStrategy(strategiesFor(plainCaps), 'headings', 'equal')).toBe('equal');
		expect(preferredStrategy(strategiesFor(plainCaps), 'headings', 'headings')).toBe('equal');
	});

	it('没有已确定值与默认值时，选第一个可用项', () => {
		expect(preferredStrategy(strategiesFor(plainCaps), undefined, 'headings')).toBe('equal');
	});
});

describe('拒绝文案要可执行', () => {
	it('二进制：PDF 不再要求手动转换，其它类型给一条能直接跑的命令', () => {
		const pdf = binaryRejection('/a/paper.pdf');
		expect(pdf).toContain('/a/paper.pdf');
		expect(pdf).toContain('PDF 会自动提取');

		const other = binaryRejection('/a/slides.pptx');
		expect(other).toContain('/a/slides.pptx');
		expect(other).toContain('markitdown');
	});

	it('超出默认包络：写清需要多少块、默认上限多少、本次要提到多少（是确认，不是拒绝）', () => {
		const caps = inspectDoc(Array.from({ length: 200 }, () => 'x'.repeat(1024)).join('\n'));
		const message = largeDocPrompt(caps, 2);
		expect(message).toContain(`需约 ${caps.minChunks} 块`);
		expect(message).toContain('默认上限 2 块');
		expect(message).toContain(`提到 ${caps.minChunks} 块`);
	});

	it('单行超限：指出行号并给出可执行的一步，而不是报一个假的块数', () => {
		const caps = inspectDoc(['a', 'x'.repeat(60 * 1024)].join('\n'));
		const message = oversizedLineRejection(caps);
		expect(message).toContain('第 2 行');
		expect(message).toContain('拆分');
	});

	it('PDF 提取文本：章节编号也算标题层，「按标题分」可用', () => {
		const pdfish = [
			'01 什么是客户端健壮性',
			'正文 a',
			'02 基于接口数据变异的方案',
			'正文 b',
			'03 总结及展望',
			'正文 c',
		].join('\n');
		const caps = inspectDoc(pdfish);
		expect(caps.format).toBe('plain');
		expect(caps.hasHeadings).toBe(true);
		expect(strategiesFor(caps)).toContain('headings');
		expect(strategyNotice(caps)).toBe('');
	});

	it('内存硬上限：拒绝并说清上限（这条不能靠确认放行）', () => {
		const message = readCapRejection(100 * 1024 * 1024);
		expect(message).toContain('100.0MB');
		expect(message).toContain('64MB');
		expect(message).toContain('拆分或抽样');
	});
});
