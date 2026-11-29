/**
 * 资产身份规范化单测（v1.6）——产品族归一与版本拆分的纯函数行为。
 *
 * 端到端的落库/树形行为见 judgements.test.mjs 的 v1.6 资产树用例；
 * 这里只锁身份函数本身：任何写入路径都依赖它们给出同一族键。
 */
import test from "node:test";
import assert from "node:assert/strict";

import {
  ASSET_IDENTITY_VERSION,
  isValidAssetParentType,
  normalizeProductKey,
  normalizeAssetKey,
  splitProductVersion,
} from "../lib/store/asset-identity.mjs";

test("身份版本号稳定", () => {
  assert.equal(ASSET_IDENTITY_VERSION, "asset-identity-v1");
});

test("通达OA族：中英文/品牌/目录名写法统一到同一族键", () => {
  const spellings = [
    "通达OA",
    "通达 OA",
    "通达OA V11.5",
    "通达OA（tongda2000 OA）",
    "TongdaOA",
    "Tongda2000",
    "Tongda2000 MYOA",
    "Tongda2000 MYOA 2015",
    "MYOA",
  ];
  for (const spelling of spellings) {
    assert.equal(normalizeProductKey(spelling), "通达OA", `写法 ${spelling} 应统一为通达OA`);
  }
});

test("非通达产品不被误伤：同名前缀的其他产品保持原键", () => {
  assert.equal(normalizeProductKey("通达信"), "通达信");
  assert.equal(normalizeProductKey("Nginx"), "Nginx");
  assert.equal(normalizeProductKey("MyOcean平台"), "MyOcean平台");
});

test("产品键拆版本：版本后缀进 version 子节点，产品保持族身份", () => {
  assert.deepEqual(splitProductVersion("通达OA V11.5"), { versionKey: "V11.5" });
  assert.deepEqual(splitProductVersion("通达OA 2015版"), { versionKey: "2015" });
  assert.deepEqual(splitProductVersion("Tongda2000 MYOA 2015"), { versionKey: "2015" });
  assert.equal(splitProductVersion("通达OA").versionKey, null);
  // 连写数字不是版本：Tongda2000 的 2000 紧贴字母，不拆。
  assert.equal(splitProductVersion("Tongda2000").versionKey, null);
});

test("版本无法确认时在版本键上标注，不丢候选", () => {
  assert.deepEqual(splitProductVersion("通达OA V11.5版本无法确认"), { versionKey: "V11.5（候选·版本无法确认）" });
  // 没有版本候选时无从标注：返回 null，由调用方决定是否建「未知版本」节点。
  assert.deepEqual(splitProductVersion("通达OA 版本无法确认"), { versionKey: null });
});

test("资产父类型：主机为根，产品/版本/入口/组件按允许关系挂接", () => {
  assert.equal(isValidAssetParentType("host", null), true);
  assert.equal(isValidAssetParentType("product", "host"), true);
  assert.equal(isValidAssetParentType("product", "component"), false);
  assert.equal(isValidAssetParentType("version", "product"), true);
  assert.equal(isValidAssetParentType("entry", "product"), true);
  assert.equal(isValidAssetParentType("component", "host"), true);
  assert.equal(isValidAssetParentType("domain", null), true);
  assert.equal(isValidAssetParentType("unknown-type", "host"), false);
});

test("normalizeAssetKey：只有 product 走族规则，其他类型仅收空白", () => {
  assert.equal(normalizeAssetKey("Tongda2000 MYOA 2015", "product"), "通达OA");
  assert.equal(normalizeAssetKey("/login", "entry"), "/login");
  assert.equal(normalizeAssetKey("jQuery 3.x", "component"), "jQuery 3.x");
  assert.equal(normalizeAssetKey("http://oa.jou.edu.cn", "host"), "http://oa.jou.edu.cn");
});
