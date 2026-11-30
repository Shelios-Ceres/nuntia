// scripts/lib/install-common.mjs 的纯函数：JSON 格式推断、大整数检查、错误定位、规则块往返
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  MD_BEGIN,
  MD_END,
  detectJsonStyle,
  findUnsafeInteger,
  locateJsonError,
  stringifyJson,
  stripMarkdownBlock,
  upsertMarkdownBlock,
} from "../scripts/lib/install-common.mjs";

test("JSON 格式：2 空格 / 4 空格 / tab / CRLF / 无结尾换行 / 紧凑 都能原样输出", () => {
  const value = { a: 1, b: { c: [1, 2] } };
  const samples = [
    JSON.stringify(value, null, 2) + "\n",
    JSON.stringify(value, null, 4) + "\n",
    JSON.stringify(value, null, "\t") + "\n",
    (JSON.stringify(value, null, 2) + "\n").replace(/\n/g, "\r\n"),
    JSON.stringify(value, null, 2),
    JSON.stringify(value),
    JSON.stringify(value) + "\n",
    "﻿" + JSON.stringify(value, null, 2) + "\n",
  ];
  for (const raw of samples) {
    const style = detectJsonStyle(raw);
    assert.equal(stringifyJson(JSON.parse(raw.replace(/^﻿/, "")), style), raw);
  }
});

test("JSON 格式：空文件用默认的 2 空格、LF、结尾换行", () => {
  assert.equal(stringifyJson({ a: 1 }, detectJsonStyle("")), '{\n  "a": 1\n}\n');
});

test("大整数：只查数字字面量，字符串里的长数字不算", () => {
  assert.equal(findUnsafeInteger('{"s":"99999999999999999999","n":9007199254740991}'), null);
  assert.equal(findUnsafeInteger('{"a":"x\\"99999999999999999999","n":-1}'), null);
  assert.deepEqual(findUnsafeInteger('{\n"n":9007199254740993}'), { literal: "9007199254740993", line: 2 });
  assert.equal(findUnsafeInteger('[-9007199254740993]')?.literal, "-9007199254740993");
  assert.equal(findUnsafeInteger('{"f":1.5e300}'), null);
});

test("JSON 报错定位", () => {
  assert.equal(locateJsonError('{"a":1}'), 7);
  assert.equal(locateJsonError('{"a": [1,}'), 9);
  assert.equal(locateJsonError('{\n  "a": 1,\n'), 12); // 提前结束
  assert.equal(locateJsonError('{"a":1} x'), 8);
});

const BLOCK = `${MD_BEGIN}\nrules\n${MD_END}\n`;

test("规则块往返：安装再卸载，原文逐字节还原（LF / CRLF / 无结尾换行 / 多个结尾空行 / 空文件）", () => {
  const originals = [
    "# My rules\n\nbe nice\n",
    "# My rules\r\n\r\nbe nice\r\n",
    "# My rules\n\nbe nice",
    "# My rules\n\nbe nice\n\n\n",
    "# My rules\r\n\r\nbe nice\r\n\r\n\r\n",
    "  \n",
    "",
  ];
  for (const original of originals) {
    const up = upsertMarkdownBlock(original, BLOCK);
    assert.equal(up.appended, true);
    assert.ok(up.text.startsWith(original), "原文一个字节都不能动");
    if (original.includes("\r\n")) assert.ok(!/(?<!\r)\n/.test(up.text), "CRLF 文件里不能混进 LF");
    const down = stripMarkdownBlock(up.text, { prefix: up.prefix, suffix: up.suffix });
    assert.equal(down.changed, true);
    assert.equal(down.text, original, JSON.stringify(original));
  }
});

test("规则块：重装只原位替换 BEGIN..END，不动前后的空白", () => {
  const original = "head\n\n\n";
  const first = upsertMarkdownBlock(original, BLOCK);
  const again = upsertMarkdownBlock(first.text, `${MD_BEGIN}\nnew rules\n${MD_END}\n`);
  assert.equal(again.appended, false);
  assert.ok(again.text.includes("new rules"));
  assert.equal(again.text.replace(/<!-- NUNTIA:BEGIN -->[\s\S]*<!-- NUNTIA:END -->/, "X"), first.text.replace(/<!-- NUNTIA:BEGIN -->[\s\S]*<!-- NUNTIA:END -->/, "X"));
});

test("规则块：没有 manifest（旧版装的）时退回修剪逻辑，块在中间也能卸", () => {
  const text = `before\n\n${BLOCK}\nafter\n`;
  const down = stripMarkdownBlock(text, undefined);
  assert.equal(down.text, "before\n\nafter\n");
});
