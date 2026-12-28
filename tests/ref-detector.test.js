'use strict';
/**
 * ref-detector 跨章范围经文引用识别测试（node:test + JSDOM）
 *
 * 被测目标：src/static/js/ref-detector.js
 * 新增能力（本次修改）：
 *   1. 无书卷前缀的跨章范围引用（依赖块内上下文书名）：
 *      「五1~六17」「五12~八39」「五1~六17节」「五12至八39」
 *      → 单一范围键 书c1:v1-c2:v2（如 罗5:12-8:39）
 *   2. 「至/到」作为范围连接符（带书卷）：赛四四26至四五2 / 罗一1到五11
 *   3. 中文「章节式」跨章：五章一节至六章十七（节） → F5 跨章尾组 m[8]/m[9]
 *   4. 括号多段：首段确立书卷，后续段继承（徒十三1~十四28，十五40~十八22）
 *
 * 加载方式：与 lazy-renderer.test.js 同构——JSDOM + vm.runInThisContext。
 * ref-detector.js 暴露 win.BKRef = { wrapRefs, escHtml, expandCnRefs, cnToInt, scanCtx }。
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('fs');
const { join } = require('path');
const vm = require('vm');
const { JSDOM } = require('jsdom');

// ── 构造 JSDOM 环境并加载被测模块 ──────────────────────────────────────
const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>', {
  url: 'http://localhost/',
  pretendToBeVisual: true
});
global.window = dom.window;
global.document = dom.window.document;
global.win = dom.window;

// 依赖链：bible-books-meta.js（db 元数据）→ ref-parser.js（解析引擎）→ ref-detector.js（桥接）
// ref-detector.js 暴露 win.BKRef = { wrapRefs, escHtml, expandCnRefs, cnToInt, scanCtx, inferChapterCtx }。
const base = join(__dirname, '..', 'src', 'static', 'js');
for (const f of ['bible-books-meta.js', 'ref-parser.js', 'ref-detector.js']) {
  const src = join(base, f);
  vm.runInThisContext(readFileSync(src, 'utf-8'), { filename: src, displayErrors: true });
}

const BKRef = win.BKRef;
assert.ok(BKRef, 'ref-detector.js 必须暴露 win.BKRef');

const { wrapRefs, expandCnRefs } = BKRef;

// ── 辅助断言 ────────────────────────────────────────────────────────────
/** 断言 text 被 wrapRefs 包裹且 data-refs 含 expect */
function expectRefs(text, expect, ctx, label) {
  const out = wrapRefs(text, ctx || '', {});
  assert.ok(
    out.includes('data-refs="' + expect + '"'),
    (label || text) + ' 应包裹为 data-refs="' + expect + '"，实际输出：' + out
  );
}

/** 断言 text 不产生 scripture-ref span（负例/纯文本） */
function expectNoRef(text, ctx, label) {
  const out = wrapRefs(text, ctx || '', {});
  assert.ok(
    !out.includes('scripture-ref'),
    (label || text) + ' 不应产生引用 span，实际输出：' + out
  );
}

// ── 一、无书卷前缀跨章范围（新能力核心） ──────────────────────────────
describe('无书卷前缀跨章范围（F1x 上下文继承）', () => {
  test('括号内：罗马书（五12~八39）', () => {
    expectRefs('罗马书前文（五12~八39）继续', '罗5:12-8:39');
  });
  test('括号内：罗马书（五1~六17）', () => {
    expectRefs('罗马书（五1~六17）又一处', '罗5:1-6:17');
  });
  test('全角波浪线：启示录（二一1~二二5）', () => {
    expectRefs('启示录（二一1~二二5）末章', '启21:1-22:5');
  });
  test('带「节」尾缀：（五1~六17节）', () => {
    // 行内路径：bookReq 分支不匹配（无书卷），bookless 分支的跨章组含 (?:节)?
    const out = wrapRefs('罗马书（五1~六17节）', '', {});
    assert.ok(out.includes('data-refs="罗5:1-6:17"'),
      '应发跨章单键，实际：' + out);
  });
  test('无括号行内：前文有书名（五12~八39）', () => {
    // pushPlain 的裸书名收集器确立上下文后，同段落内相对引用可解析
    const out = wrapRefs('在罗马书里（五12~八39）如此说', '', {});
    assert.ok(out.includes('data-refs="罗5:12-8:39"'), '实际：' + out);
  });
  test('无上下文时保持纯文本（严格模式）', () => {
    expectNoRef('（二二1~二五1）无书卷线索');
  });
  test('同段落前文引用确立上下文：约三16（二1~四17）', () => {
    // 前一个完整引用「约三16」更新 book=约 ch=3，括号相对引用继承
    const out = wrapRefs('约三16 之后（二1~四17）继续', '', {});
    assert.ok(out.includes('data-refs="约2:1-4:17"'), '实际：' + out);
  });
});

// ── 二、「至/到」范围连接符（带书卷） ─────────────────────────────────
describe('「至/到」连接符跨章范围', () => {
  test('赛四四26至四五2', () => {
    expectRefs('赛四四26至四五2 说了什么', '赛44:26-45:2');
  });
  test('罗一1到五11', () => {
    expectRefs('罗一1到五11 是范围', '罗1:1-5:11');
  });
  test('弗五18至六9', () => {
    expectRefs('弗五18至六9 家庭范围', '弗5:18-6:9');
  });
  test('倒序拒绝：赛四五2至四四26 不产生引用', () => {
    expectNoRef('赛四五2至四四26 倒序');
  });
});

// ── 三、中文「章节式」跨章（F5 跨章尾组） ────────────────────────────
describe('中文章节式跨章（F5 m[8]/m[9]）', () => {
  test('罗马书（五章一节至六章十七节）', () => {
    expectRefs('罗马书（五章一节至六章十七节）章节式', '罗5:1-6:17');
  });
  test('尾「节」可省略：五章一节至六章十七', () => {
    const out = wrapRefs('罗马书（五章一节至六章十七）', '', {});
    assert.ok(out.includes('data-refs="罗5:1-6:17"'), '实际：' + out);
  });
  test('带「的」连接：罗马书（五章一节至六章的十七节）', () => {
    const out = wrapRefs('罗马书（五章一节至六章的十七节）', '', {});
    assert.ok(out.includes('data-refs="罗5:1-6:17"'), '实际：' + out);
  });
  test('同章「五章一节至六节」仍走 emitRange（不回归）', () => {
    const out = wrapRefs('罗马书（五章一节至六节）同章', '', {});
    assert.ok(out.includes('data-refs="罗5:1,罗5:2,罗5:3,罗5:4,罗5:5,罗5:6"'),
      '同章至仍应逐节展开，实际：' + out);
  });
});

// ── 四、括号多段继承首段书卷 ──────────────────────────────────────────
describe('括号多段：首段确立书卷、后续段继承', () => {
  test('（徒十三1~十四28，十五40~十八22）', () => {
    expectRefs('（徒十三1~十四28，十五40~十八22）使徒行传', '徒13:1-14:28,徒15:40-18:22');
  });
  test('（创二一1～二八9，三五28～29）：同章段逐节展开', () => {
    expectRefs('（创二一1～二八9，三五28～29）见创世记', '创21:1-28:9,创35:28,创35:29');
  });
  test('（出七1~十一1）', () => {
    const out = wrapRefs('出埃及记（七1~十一1）灾祸', '', {});
    assert.ok(out.includes('data-refs="出7:1-11:1"'), '实际：' + out);
  });
  test('（民十三25~十四12）', () => {
    expectRefs('（民十三25~十四12）探子', '民13:25-14:12');
  });
});

// ── 五、带书卷跨章（既有 F1x 能力 + 连接符扩展） ─────────────────────
describe('带书卷跨章范围（F1x）', () => {
  test('伯二11~三二1', () => {
    expectRefs('伯二11~三二1 约伯', '伯2:11-32:1');
  });
  test('赛五七1~五八14', () => {
    expectRefs('赛五七1~五八14 显式范围', '赛57:1-58:14');
  });
  test('太五1~七1', () => {
    expectRefs('太五1~七1 山上教训', '太5:1-7:1');
  });
  test('创一27~十二3', () => {
    expectRefs('创一27~十二3 呼召', '创1:27-12:3');
  });
});

// ── 六、回归基线（既有格式不得破坏） ─────────────────────────────────
describe('回归基线：既有引用格式', () => {
  test('约壹三16（单节）', () => {
    expectRefs('约壹三16 爱弟兄', '约壹3:16');
  });
  test('腓四5~9（同章范围，逐节展开）', () => {
    expectRefs('腓四5~9 谦让', '腓4:5,腓4:6,腓4:7,腓4:8,腓4:9');
  });
  test('弗一22~23（同章范围）', () => {
    expectRefs('弗一22~23 教会', '弗1:22,弗1:23');
  });
  test('弗四5~9（同章范围）', () => {
    expectRefs('弗四5~9 同章', '弗4:5,弗4:6,弗4:7,弗4:8,弗4:9');
  });
  test('（约三16）括号单节', () => {
    expectRefs('（约三16）括号', '约3:16');
  });
  test('（林前十13）括号单节', () => {
    expectRefs('（林前十13）试探', '林前10:13');
  });
});

// ── 七、负例（防误识别严格模式） ─────────────────────────────────────
describe('负例：防误识别', () => {
  test('出三百（选勇士）', () => {
    expectNoRef('选出三百勇士');
  });
  test('徒一个（量词误识别）', () => {
    expectNoRef('徒一个也不留');
  });
  test('全书二十二章（复合词误识别）', () => {
    expectNoRef('全书二十二章');
  });
  test('这一节（自然语言修饰）', () => {
    expectNoRef('在这一节里');
  });
  test('但二（整章速记不包裹）', () => {
    expectNoRef('但二 看见梦');
  });
  test('（启三至五章）（整章范围不包裹）', () => {
    expectNoRef('（启三至五章）整章范围');
  });
  test('约四十（整章不包裹）', () => {
    expectNoRef('约四十 之久');
  });
  test('倒序跨章拒绝：弗六9至五18', () => {
    expectNoRef('弗六9至五18 倒序');
  });
  test('无上下文相对引用（一4）不包裹', () => {
    expectNoRef('在一4 里没有书卷线索');
  });
});

// ── 八、expandCnRefs 直接调用（数据层验证） ──────────────────────────
describe('expandCnRefs 数据层', () => {
  test('F1x 无书卷继承 defBook', () => {
    assert.deepEqual(expandCnRefs('五12~八39', '罗', 4), ['罗5:12-8:39']);
  });
  test('F1x 无书卷且无 defBook → 空数组', () => {
    assert.deepEqual(expandCnRefs('五12~八39', '', 0), []);
  });
  test('F1x 倒序 → 空数组', () => {
    assert.deepEqual(expandCnRefs('八39~五12', '罗', 4), []);
  });
  test('F1x 带书卷+至', () => {
    assert.deepEqual(expandCnRefs('赛四四26至四五2', '', 0), ['赛44:26-45:2']);
  });
  test('F5 跨章尾组', () => {
    assert.deepEqual(expandCnRefs('五章一节至六章十七节', '罗', 0), ['罗5:1-6:17']);
  });
  test('F5 跨章端点倒序拒绝', () => {
    assert.deepEqual(expandCnRefs('六章十七节至五章一节', '罗', 0), []);
  });
  test('同章 F1 逐节展开不回归', () => {
    assert.deepEqual(
      expandCnRefs('四5~9', '弗', 4),
      ['弗4:5', '弗4:6', '弗4:7', '弗4:8', '弗4:9']
    );
  });
  test('整章范围（五至六章）无节数 → 空数组', () => {
    assert.deepEqual(expandCnRefs('五至六章', '启', 2), []);
  });
});

// ── 九、F1 同章「至/到」范围 + 「节」尾缀（本次新增） ─────────────────
describe('F1 同章至/到范围与节尾缀', () => {
  test('创三1至6节（同章范围逐节展开）', () => {
    assert.deepEqual(
      expandCnRefs('创三1至6节', '', 0),
      ['创3:1', '创3:2', '创3:3', '创3:4', '创3:5', '创3:6']
    );
  });
  test('约壹五11至12节', () => {
    assert.deepEqual(expandCnRefs('约壹五11至12节', '', 0), ['约壹5:11', '约壹5:12']);
  });
  test('林前一18至25节', () => {
    assert.deepEqual(
      expandCnRefs('林前一18至25节', '', 0),
      ['林前1:18', '林前1:19', '林前1:20', '林前1:21', '林前1:22', '林前1:23',
       '林前1:24', '林前1:25']
    );
  });
  test('弗三19节下（单节+节+下）', () => {
    assert.deepEqual(expandCnRefs('弗三19节下', '', 0), ['弗3:19下']);
  });
  test('诗二12节上（单节+节+上）', () => {
    assert.deepEqual(expandCnRefs('诗二12节上', '', 0), ['诗2:12上']);
  });
  test('创三1至6节上（范围尾端修饰）', () => {
    assert.deepEqual(
      expandCnRefs('创三1至6节上', '', 0),
      ['创3:1', '创3:2', '创3:3', '创3:4', '创3:5', '创3:6上']
    );
  });
  test('弗一13下至14节（v1 修饰+范围+节尾缀）', () => {
    assert.deepEqual(expandCnRefs('弗一13下至14节', '', 0), ['弗1:13下', '弗1:14']);
  });
  test('wrapRefs：创三1至6节 整体包裹', () => {
    expectRefs('如创三1至6节所说', '创3:1,创3:2,创3:3,创3:4,创3:5,创3:6');
  });
  test('wrapRefs：弗三19节下 整体包裹', () => {
    expectRefs('在弗三19节下我们看见', '弗3:19下');
  });
  test('链式：出二五31至32节，37', () => {
    assert.deepEqual(
      expandCnRefs('出二五31至32节，37', '', 0),
      ['出25:31', '出25:32', '出25:37']
    );
  });
  test('链式上下文：太十一20至30节 + 二十五节', () => {
    // 前段确立 book=太 ch=11，后段 F7 续接 → 太11:25
    assert.deepEqual(
      expandCnRefs('太十一20至30节，二十五节', '', 0),
      ['太11:20', '太11:21', '太11:22', '太11:23', '太11:24', '太11:25',
       '太11:26', '太11:27', '太11:28', '太11:29', '太11:30', '太11:25']
    );
  });
  test('wrapRefs 链式上下文：加五19至20节…', () => {
    expectRefs('加五19至20节 继续', '加5:19,加5:20');
  });
});

// ── 十、跨章不回归（F1x 优先级） ───────────────────────────────────────
describe('跨章形态不被 F1 扩展劫持', () => {
  test('赛四四26至四五2 仍发单一范围键', () => {
    assert.deepEqual(expandCnRefs('赛四四26至四五2', '', 0), ['赛44:26-45:2']);
  });
  test('罗五12至八39 仍发单一范围键', () => {
    assert.deepEqual(expandCnRefs('罗五12至八39', '', 0), ['罗5:12-8:39']);
  });
  test('罗一1到五11（到）跨章', () => {
    assert.deepEqual(expandCnRefs('罗一1到五11', '', 0), ['罗1:1-5:11']);
  });
  test('无书卷跨章至：五12至八39（依赖上下文）', () => {
    assert.deepEqual(expandCnRefs('五12至八39', '罗', 4), ['罗5:12-8:39']);
  });
});

// ── 十一、中章+阿节混排（branch2 versePart 支持阿拉伯节号） ─────────────
describe('中章+阿节混排不再拆断（以弗所书一章2节，3节）', () => {
  test('以弗所书一章2节，3节。整句识别', () => {
    // 旧版 versePart 不支持阿拉伯节号，branch2 只吞「以弗所书一章」，
    // 「2节」「3节」成裸节 token，无上下文时整句丢失
    const out = wrapRefs('以弗所书一章2节，3节。', '', {});
    assert.ok(out.includes('data-refs="弗1:2"'), '实际：' + out);
    assert.ok(out.includes('data-refs="弗1:3"'), '实际：' + out);
  });
  test('以弗所书一章2节，3节（续接引用继承显式引用上下文，不用篇默认章）', () => {
    // 篇默认为弗5 时，「3节」仍应继承前面显式引用「一章」→ 弗1:3 而非弗5:3
    const out = wrapRefs('以弗所书一章2节，3节。', '弗5', {});
    assert.ok(out.includes('data-refs="弗1:2"'), '实际：' + out);
    assert.ok(out.includes('data-refs="弗1:3"'), '实际：' + out);
    assert.ok(!out.includes('data-refs="弗5:3"'), '不应误用篇默认章，实际：' + out);
  });
  test('一章2~9节（同章阿节范围）', () => {
    expectRefs('弗一章2~9节 经文', '弗1:2,弗1:3,弗1:4,弗1:5,弗1:6,弗1:7,弗1:8,弗1:9');
  });
  test('一章2节至三章13节（跨章范围单键）', () => {
    assert.deepEqual(expandCnRefs('弗一章2节至三章13节', '', 0), ['弗1:2-3:13']);
  });
  test('无上下文「2节」仍不识别（严格模式保持）', () => {
    expectNoRef('纯文本 2节 3节 无书卷无上下文');
  });
});

// ── 十二、inferChapterCtx：篇默认经文上下文推断 ────────────────────────
describe('inferChapterCtx 篇默认上下文', () => {
  const infer = BKRef.inferChapterCtx;
  assert.ok(infer, '必须暴露 inferChapterCtx');

  test('弗生命读经（书名=卷缩写，正文首引用「以弗所一章三节」）→ 弗1', () => {
    const ch = { title: '第二篇　三方面的美言', content: '在本篇信息中，我们要来看关于神三方面的美言。以弗所一章三节说，“我们主耶稣基督的神与父。”' };
    assert.equal(infer(ch, '弗'), '弗1');
  });
  test('罗马书生命读经（无读经行，正文首引用相对章括号）→ 罗1', () => {
    const ch = { title: '第三篇　邪恶的根源与约束的路', content: '保罗在引言之后，在四方面陈明定罪的事：一般的——对人类（一18～32），专一的——对自义者（二1～16）。' };
    assert.equal(infer(ch, '罗'), '罗1');
  });
  test('读经行单卷但书名不含卷：不再作为全篇默认（收缩后保守返回空）', () => {
    const ch = { title: '1972年 为着召会生活接受基督作人位', content: '读经：弗一4，7，22~23，二8，15，三16~17上，19。\n\n## 对以弗所书的两种认识\n\n以弗所书是每一个爱主的基督徒所看重并宝贝的。' };
    // 合集类书报的读经行只是一段引文，不能当全篇默认书卷
    assert.equal(infer(ch, '1972年 为着召会生活接受基督作人位'), '');
  });
  test('读经行多卷：正文首引用不在白名单 → 不采用（lee8-334 形态）', () => {
    const ch = { title: '某合集', content: '读经：提前三15，来三12，太十六18，启五6下，罗十五16。\n\n## 壹 神圣三一对失丧罪人的寻找\n\n子，在失丧的罪人外面，在十字架上，客观的来寻找他们，如同牧人寻找迷羊──路十五4。' };
    // 路十五不在读经行白名单 → 保守不启用
    assert.equal(infer(ch, '某合集'), '');
  });
  test('读经行多卷：不再用正文首引用猜篇默认（收缩后保守返回空）', () => {
    const ch = { title: '某合集', content: '读经：来一1~2上，约一1，创一6~7，9，11，14~15，诗三三6上，9。\n\n## 壹 神是说话的神\n\n我们的神是说话的神（来一1~2上）。因为神是我们的父，所以我们这些作祂儿女的人必须跟从祂说话。' };
    // 多卷读经行无法确定全篇主书卷，不再根据正文首引用猜「来1」
    assert.equal(infer(ch, '某合集'), '');
  });
  test('读经行书卷与书名卷一致（书名=卷）→ 读经行优先', () => {
    const ch = { title: '帖前', content: '读经：帖撒罗尼迦前书一章四至十节。\n我们越读帖撒罗尼迦前书，就越看见这卷书实在是写给年幼信徒的。' };
    assert.equal(infer(ch, '帖前'), '帖前1');
  });
  test('书名卷合集「撒上下」+ 正文「撒下一1」→ 撒下1', () => {
    const ch = { title: '撒上下', content: '本篇信息我们要来看大卫的事（撒下一1~27）。大卫亨通的时候。' };
    assert.equal(infer(ch, '撒上下'), '撒下1');
  });
  test('结晶读经（书名含卷全名）→ 正文首引用章', () => {
    const ch = { title: '4086-罗马书结晶读经', content: '第一篇 说，“神的福音论到祂的儿子（罗一1~4）。”' };
    assert.equal(infer(ch, '4086-罗马书结晶读经'), '罗1');
  });
  test('福音类书籍（书名无卷名、无读经行）→ 空串（严格模式不变）', () => {
    const ch = { title: '1001-到底有没有神', content: '全世界数百种的民族，有数千种的方言。约三16 说，神爱世人。' };
    assert.equal(infer(ch, '1001-到底有没有神'), '');
  });
  test('章节数组 content（bundle 类）也可推断', () => {
    const ch = { title: '弗', content: [{ type: 'paragraph', text: '我们来看神的拣选（弗一4）这件事。' }] };
    assert.equal(infer(ch, '弗'), '弗1');
  });
  test('显式 scripture_ctx 字段直通', () => {
    const ch = { title: '某篇', content: '正文', scripture_ctx: '弗2' };
    assert.equal(infer(ch, '弗'), '弗2');
  });
  test('介言篇首个有节引用为相对章（「二15」→ 弗2）', () => {
    // 相对章引用有节数 → 参与主章推断，章号取自身
    const ch = { title: '介言', content: '这是弗书的介言。以弗所二章说到新人（二15）。「丰满」见于一章二十三节和四章十三节。' };
    assert.equal(infer(ch, '弗'), '弗2');
  });
  test('整章引用（无节数）不参与主章推断 → 书卷级兜底', () => {
    const ch = { title: '弗', content: '这是弗书的介言。以弗所二章说到新人（二章）。「丰满」见于一章与四章。' };
    assert.equal(infer(ch, '弗'), '弗');
  });
  test('介言篇首个有节引用为交叉书卷时不误判（跳过继续找本卷）', () => {
    // 创世记生命读经介言里先引用约六35（生命的粮）——书卷不一致须跳过，采用后续本卷引用
    const ch = { title: '创', content: '创世记介言。主说我是生命的粮（约六35）。然后我们来到创世记一章一节，起初神创造诸天与地。' };
    assert.equal(infer(ch, '创'), '创1');
  });
  test('单字书名「创」可命中卷缩写（titleBooks 非空）', () => {
    const ch = { title: '创', content: '介言先引约六35，随后（创一1）正式开始。' };
    // 若 titleBooks 为空，约六35 会被误判为主章
    assert.notEqual(infer(ch, '创'), '约6');
  });
  test('书名卷已知时读经行交叉卷不参与主章推断（申命记介言场景）', () => {
    // 读经行多卷（含提后），书名卷=申；正文首引用提后三16 ∉ [申] → 跳过，采用后续申卷引用
    const ch = { title: '申', content: '读经：申命记一章一节，八章三节，提摩太后书三章十六节。\n\n## 壹 介言\n\n圣经都是神的呼出（提后三16）。申命记一章一节如下。' };
    const r = infer(ch, '申');
    assert.ok(r.indexOf('申') === 0, 'got ' + r);
  });
  test('混排节+修饰（「弗一章2节上」→ 弗1:2上）', () => {
    assert.deepEqual(expandCnRefs('弗一章2节上', '', 0), ['弗1:2上']);
  });
});

// ── 十三、篇默认上下文接入 wrapRefs 的行为 ─────────────────────────────
describe('篇默认上下文下的正文识别行为', () => {
  test('单独裸节引用用篇默认（「在5节里」→ 弗1:5）', () => {
    expectRefs('在5节里 我们看见', '弗1:5', '弗1');
  });
  test('中文裸节引用用篇默认（「三节」→ 弗1:3）', () => {
    expectRefs('保罗在三节也说到', '弗1:3', '弗1');
  });
  test('相对章引用用篇默认书卷（「一章二十三节」→ 弗1:23）', () => {
    expectRefs('“丰满”一辞见于一章二十三节', '弗1:23', '弗');
  });
  test('相对章+阿节（「四5」→ 弗4:5）', () => {
    expectRefs('在四5保罗说', '弗4:5', '弗');
  });
  test('同段显式引用优先于篇默认（「罗马书五章2节，3节」在弗1默认下 → 罗5）', () => {
    const out = wrapRefs('罗马书五章2节，3节。', '弗1', {});
    assert.ok(out.includes('data-refs="罗5:2"'), '实际：' + out);
    assert.ok(out.includes('data-refs="罗5:3"'), '实际：' + out);
  });
  test('括号内相对引用用篇默认（「（二15）」→ 弗2:15）', () => {
    expectRefs('召会是新人（二15）。', '弗2:15', '弗');
  });
  test('无篇默认时保持严格模式', () => {
    expectNoRef('在5节里 我们看见');
    expectNoRef('保罗在三节也说到');
  });
  test('诗歌节次不受篇默认误伤（「N首」后「第三节」→ 不识别）', () => {
    expectNoRef('诗歌一百三十五首第三节说到', '弗1');
  });
});

// ── 十四、移植文法回归（bible 项目 ref_link_parser 权威口径） ─────────────
// 期望值取自 bible 项目 tests/test_ref_region.py（正版 APK 字节码验证），
// 经 books API（expandCnRefs / wrapRefs）表达。
describe('移植文法回归（bible 项目 region 口径）', () => {
  test('章中文/节阿拉伯互斥：「创一6，9」', () => {
    assert.deepEqual(expandCnRefs('创一6，9', '', 0), ['创1:6', '创1:9']);
  });
  test('「西二9，一15～19」新章切换', () => {
    assert.deepEqual(expandCnRefs('西二9，一15～19', '', 0),
      ['西2:9', '西1:15', '西1:16', '西1:17', '西1:18', '西1:19']);
  });
  test('「诗一○四7～9」逐位数字（○=0）', () => {
    assert.deepEqual(expandCnRefs('诗一○四7～9', '', 0), ['诗104:7', '诗104:8', '诗104:9']);
  });
  test('「弗一10，三9，提前一4下」上下文继承（太1:11 注3 场景）', () => {
    assert.deepEqual(expandCnRefs('弗一10，三9，提前一4下', '', 0), ['弗1:10', '弗3:9', '提前1:4下']);
  });
  test('「十一29～32和42～52节」运行章号（非注解所属章，路13:6 场景）', () => {
    assert.deepEqual(
      expandCnRefs('十一29～32和42～52节', '路', 13),
      ['路11:29', '路11:30', '路11:31', '路11:32', '路11:42', '路11:43', '路11:44',
       '路11:45', '路11:46', '路11:47', '路11:48', '路11:49', '路11:50', '路11:51', '路11:52']);
  });
  test('「本章4节～二五46」阿节起跨章范围（太24 场景）', () => {
    assert.deepEqual(expandCnRefs('本章4节～二五46', '太', 24), ['太24:4-25:46']);
  });
  test('「2下～28」起点修饰在范围号之前（利13 场景）', () => {
    const keys = expandCnRefs('2下～28', '利', 13);
    assert.equal(keys[0], '利13:2下');
    assert.equal(keys.length, 27);                    // 2～28 共 27 节
    assert.equal(keys[keys.length - 1], '利13:28');
  });
  test('单章书省略章号：「犹11」「犹二十节」「门十至十二节」', () => {
    assert.deepEqual(expandCnRefs('犹11', '', 0), ['犹1:11']);
    assert.deepEqual(expandCnRefs('犹二十节', '', 0), ['犹1:20']);
    assert.deepEqual(expandCnRefs('门十至十二节', '', 0), ['门1:10', '门1:11', '门1:12']);
  });
  test('「腓一19～21上」区间终点节内位置', () => {
    assert.deepEqual(expandCnRefs('腓一19～21上', '', 0), ['腓1:19', '腓1:20', '腓1:21上']);
  });
  test('括注开头裸章：「（四四；）」整章引用（region 口径解析有效）', () => {
    // 整章引用在 books 正文口径被过滤 → wrapRefs 无 span；用解析器 region 口径直验证
    const p = win.BKRefParser.RefParser.fromMeta(win.BK_BIBLE_BOOKS_META);
    const r = p.parse('（四四；）', 1, 1, true);
    assert.equal(r.refs.length, 1);
    assert.equal(r.refs[0].v1, 0);
    assert.equal(r.refs[0].chapter, 44);
  });
  test('跨卷整章区间：「撒上十六～撒下二四」book2', () => {
    const p = win.BKRefParser.RefParser.fromMeta(win.BK_BIBLE_BOOKS_META);
    const r = p.parse('撒上十六～撒下二四', 9, 16, true);
    assert.equal(r.refs.length, 1);
    assert.equal(r.refs[0].book, 9);
    assert.equal(r.refs[0].book2, 10);
    assert.equal(r.refs[0].chapter, 16);
    assert.equal(r.refs[0].chapter2, 24);
    assert.equal(r.refs[0].v1, 0);
  });
  test('串珠首段区间标签：「3～32：」列出本章节范围（创5 场景）', () => {
    assert.deepEqual(
      expandCnRefs('3～32：代上一1～4，路三36～38', '创', 5).slice(0, 3),
      ['创5:3', '创5:4', '创5:5']
    );
    assert.ok(expandCnRefs('3～32：代上一1～4，路三36～38', '创', 5).indexOf('代上1:1') >= 0);
  });
  test('繁→简归一：「耶二二28～30」「啟十二1」', () => {
    assert.deepEqual(expandCnRefs('耶二二28～30', '', 0), ['耶22:28', '耶22:29', '耶22:30']);
    assert.deepEqual(expandCnRefs('啟十二1', '', 0), ['启12:1']);
    assert.deepEqual(expandCnRefs('約壹四7', '', 0), ['约壹4:7']);
  });
  test('词边界：「本书」「结果」「同来」不作书卷', () => {
    expectNoRef('本书更多揭示，结果同来');
    expectNoRef('三一神的具体化身');
  });
});

// ── 十五、db 校验（bible 项目 zh_rcv.db 章节数据） ─────────────────────
describe('章/节越界校验（db 元数据）', () => {
  test('越界章号否决：「约四十」约翰福音仅 21 章', () => {
    expectNoRef('约四十 之久');
  });
  test('越界节号否决：「约三99」约翰福音三章仅 36 节', () => {
    expectNoRef('约三99 的启示');
  });
  test('合法边缘值通过：「诗一○四」（诗篇有 150 篇）', () => {
    expectRefs('诗一○四13 有功效', '诗104:13');
  });
  test('越界节号在范围端点否决：「创一40」（创一章 31 节）', () => {
    expectNoRef('创一40 的话');
  });
});

// ── 十六、注N 指针（fn-ref，bible 项目 NoteRef 文法） ──────────────────
describe('注解指针（注N/段号/X与注）', () => {
  test('「但一8注1」→ fn-ref 单指针', () => {
    const out = wrapRefs('但一8注1 的注解', '', {});
    assert.ok(out.includes('class="scripture-ref fn-ref"'), '实际：' + out);
    assert.ok(out.includes('data-vkey="但1:8"'), '实际：' + out);
    assert.ok(out.includes('data-fn="1"'), '实际：' + out);
    assert.ok(out.includes('但一8注1'), '实际：' + out);
  });
  test('「X与注N」= 经文与注解各自可点（正版口径）', () => {
    const out = wrapRefs('罗一20与注1 说到', '', {});
    assert.ok(out.includes('data-refs="罗1:20"'), '实际：' + out);
    assert.ok(out.includes('data-vkey="罗1:20"') && out.includes('data-fn="1"'), '实际：' + out);
  });
  test('段号不是章号：「创十九37注2一段」「彼后二1注5第二点」', () => {
    const out1 = wrapRefs('（创十九37注2一段）', '', {});
    assert.ok(out1.includes('data-vkey="创19:37"') && out1.includes('data-fn="2"'), '实际：' + out1);
    assert.ok(out1.includes('一段'), '段号应保留在可点文字内：' + out1);
    const out2 = wrapRefs('（彼后二1注5第二点）', '', {});
    assert.ok(out2.includes('data-vkey="彼后2:1"') && out2.includes('data-fn="5"'), '实际：' + out2);
  });
  test('逗号续接多注：「太一3注1，21注1」→ 两个 fn-ref', () => {
    const out = wrapRefs('太一3注1，21注1 说到', '', {});
    const m1 = out.match(/class="scripture-ref fn-ref"/g) || [];
    assert.equal(m1.length, 2, '实际：' + out);
    assert.ok(out.includes('data-vkey="太1:3"') && out.includes('data-vkey="太1:21"'), '实际：' + out);
  });
  test('无锚点「注N」不链接（books 无节级上下文）', () => {
    expectNoRef('见注5 的说明');
  });
});

// ── 十七、阿拉伯书卷:章:节式（弗4:13） ────────────────────────────────
describe('冒号式引用（弗4:13~15）', () => {
  test('expandCnRefs 数据层', () => {
    assert.deepEqual(expandCnRefs('弗4:13~15', '', 0), ['弗4:13', '弗4:14', '弗4:15']);
    assert.deepEqual(expandCnRefs('约壹1:1', '', 0), ['约壹1:1']);
  });
  test('wrapRefs 行内', () => {
    expectRefs('在弗4:13我们看见', '弗4:13');
    expectRefs('约壹1:1 说到', '约壹1:1');
  });
  test('无书卷前缀不识别（严格模式）', () => {
    expectNoRef('在4:13我们看见');
  });
});

// ── 十八、纲目/段首编号不是经节 ─────────────────────────────────────────
describe('纲目/段首编号不误识别为经文', () => {
  test('标题起首阿拉伯编号：「2 教导门徒祷告」', () => {
    expectNoRef('2 教导门徒祷告', '太21');
    expectNoRef('3 在神里面有信心，毫不疑惑', '太21');
    expectNoRef('1 引言', '创1');
  });
  test('段首/句首编号（换行、句号之后）', () => {
    expectNoRef('着神要完成祂经纶的旨意\n2 教导门徒祷告', '太21');
    expectNoRef('。5 又说，人点灯', '太5');
  });
  test('括注枚举：「（2）」「见（2）」「（2，3）」', () => {
    expectNoRef('（2）教导门徒', '太21');
    expectNoRef('见（2）的说明', '太21');
    expectNoRef('（2，3）教导门徒', '太21');
  });
  test('编号后正文引用照旧', () => {
    const out = wrapRefs('2 教导门徒祷告\n根据这个背景（太二一21~22）。', '太21', {});
    assert.ok(!out.includes('data-refs="太21:2"'), '标题编号不应成引用：' + out);
    assert.ok(out.includes('data-refs="太21:21,太21:22"'), '正文引用应保留：' + out);
  });
  test('带「节」/顿号续接的编号仍是引用（正例回归）', () => {
    expectRefs('2节 教导门徒', '太21:2', '太21');
    expectRefs('2、3节 说到', '太21:2,太21:3', '太21');
    expectRefs('太五3，4 虚心的人', '太5:3,太5:4', '太5');
  });
  test('紧接节号的补充括注仍识别：「太五3（5）」', () => {
    const out = wrapRefs('太五3（5）又说', '太5', {});
    assert.ok(out.includes('data-refs="太5:3"'), '实际：' + out);
    assert.ok(out.includes('data-refs="太5:5"'), '实际：' + out);
  });
});

// ── 十九、上下文收缩（引经不串卷） ──────────────────────────────────────
describe('上下文收缩：篇默认与段落继承', () => {
  const infer = BKRef.inferChapterCtx;

  test('多卷读经行不再猜篇默认（2196 形态）', () => {
    const ch = {
      title: '神在祂与人联结中的历史',
      content: '读经：出三15，徒七2，创十二7，十七1，十八1。\n\n亚伯拉罕蒙召，进到迦南之后，“耶和华向亚伯兰显现。”（十二7）'
    };
    assert.equal(infer(ch, ch.title), '');
    expectNoRef('亚伯拉罕蒙召，进到迦南之后，“耶和华向亚伯兰显现。”（十二7）', '', '无默认时不识别裸引用');
  });

  test('篇默认带章号（弱默认）：只采信同章裸引用', () => {
    expectRefs('十四节：“后来耶稣在殿里遇见他。”', '约5:14', '约5');
    expectNoRef('亚伯拉罕在这地上筑了一座坛并向神献祭（十二7~8）。', '罗15');
    expectNoRef('十二7也说，“在那里，耶和华你们神的面前。”', '箴1');
    expectNoRef('亚伯拉罕（十二7~8），以撒（二六25）', '罗8');
  });

  test('书名即卷（强默认，无章号）：仍支持相对章引用', () => {
    expectRefs('“丰满”一辞见于一章二十三节', '弗1:23', '弗');
    expectRefs('在四5保罗说', '弗4:5', '弗');
  });

  test('段落显式锚点优先于弱默认', () => {
    expectRefs('创世记十五章以后……（十二7）', '创12:7', '罗15');
    expectRefs('罗马书十二章1节，2节', '罗12:2', '箴1');
  });

  test('括号内显式书卷锚点向外传递：2196 十二7 → 创12:7', () => {
    expectRefs('（创十三15~16）这是重复在十二7对亚伯拉罕的应许', '创12:7', '');
    expectRefs('（创十三15~16）这是重复在十二7对亚伯拉罕的应许', '创12:7', '出3');
  });

  test('并列括注共享首个显式书卷：2399 列祖献祭', () => {
    const t = '亚伯（创四4）、挪亚（八20~22）、亚伯拉罕（十二7~8，二二13）、以撒（二六25）、雅各（三五6~7）';
    const out = wrapRefs(t, '罗8', {});
    assert.ok(out.includes('data-refs="创8:20,创8:21,创8:22"'), '挪亚应继承创世记，实际：' + out);
    assert.ok(out.includes('data-refs="创12:7,创12:8,创22:13"'), '亚伯拉罕应继承创世记，实际：' + out);
    assert.ok(out.includes('data-refs="创26:25"'), '以撒应继承创世记，实际：' + out);
    assert.ok(!out.includes('罗12:7'), '不得串到罗马书：' + out);
  });

  test('紧接节号的补充括注（太五3（创一1））不外传括号内书卷', () => {
    const out = wrapRefs('太五3（创一1）又说4节', '太5', {});
    assert.ok(out.includes('data-refs="太5:3"'), '实际：' + out);
    assert.ok(out.includes('data-refs="太5:4"'), '后续「4节」应仍是马太福音，实际：' + out);
    assert.ok(out.includes('data-refs="创1:1"'), '括注内引用本身仍应识别：' + out);
    assert.ok(out.includes('data-refs="太5:4"'), '括号后的「4节」不应被创世记带偏：' + out);
  });

  test('对照引用「（参创一1）」不外传书卷', () => {
    const out = wrapRefs('太五3（参创一1）又说4节', '太5', {});
    assert.ok(out.includes('data-refs="太5:4"'), '实际：' + out);
  });

  test('可信书名提及切换书卷，兼作人名的简称不切换', () => {
    const out1 = wrapRefs('约翰说，在5节里我们看见。', '弗1', {});
    assert.ok(out1.includes('data-refs="弗1:5"'), '「约翰」不应把上下文切到约翰福音：' + out1);
    const out2 = wrapRefs('罗马书里（五12~八39）如此说', '', {});
    assert.ok(out2.includes('data-refs="罗5:12-8:39"'), '「罗马书」是可信书名提及：' + out2);
  });

  test('书名标题中的人名「雅各」不推断为雅各书', () => {
    const ch = { title: '亚伯拉罕以撒雅各的神', content: '创世记十五章以后，……（十二7）' };
    const ctx = infer(ch, '2062-亚伯拉罕以撒雅各的神');
    assert.notEqual(ctx, '雅', '书名中「雅各」是人名，不应推断为雅各书');
  });

  test('单字简称在「引自但」「所以传」中先被识别', () => {
    const out1 = wrapRefs('是引自但七25和十二7的话。', '启12', {});
    assert.ok(out1.includes('data-refs="但7:25"'), '实际：' + out1);
    assert.ok(out1.includes('data-refs="但12:7"'), '「十二7」应继承但以理书：' + out1);
    const out2 = wrapRefs('所以传十二7讲到人死了。', '约5', {});
    assert.ok(out2.includes('data-refs="传12:7"'), '实际：' + out2);
  });

  test('句首「一面」不再被当作第 1 章', () => {
    const out = wrapRefs('神是很会听话的神。一面主要我们敬畏祂，另一面祂也喜欢听我们说话。三节：“亚伯兰又说。”', '创15', {});
    assert.ok(out.includes('data-refs="创15:3"'), '「三节」应沿用创15，实际：' + out);
    assert.ok(!out.includes('创1:3'), '不得被「一面」污染成第 1 章：' + out);
  });

  test('lockBook 弹窗模式不受弱默认收缩影响', () => {
    const out = wrapRefs('二章15节', '弗1', { lockBook: true });
    assert.ok(out.includes('data-refs="弗2:15"'), '实际：' + out);
  });
});
