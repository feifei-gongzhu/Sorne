/**
 * 资产身份规范化（v1.6）——写入侧的统一入口。
 *
 * 为什么放在域层：产品/版本的身份规则不能只活在角色工具里。任何写入路径
 * （Worker 工具、测试、导入、人工脚本）都必须得到同一个产品族身份，否则
 * 「通达OA」「通达OA V11.5」「通达OA（tongda2000 OA）」「Tongda2000 MYOA 2015」
 * 会各建一个节点。
 *
 * 规则边界（与规范 §7.1 一致）：
 *   - 只做已明确等价的表示统一（大小写/空白/版本后缀/括号别名）；
 *   - 不做模糊合并：别名归并（`merged_into`）仍需显式操作与依据；
 *   - 版本不升格为产品：产品键里的版本被拆成 product 下的 version 子节点。
 */
export const ASSET_IDENTITY_VERSION = "asset-identity-v1";

/** 产品族身份规范化：去掉版本号、年份系列与括号别名；通达 OA 统一写法。 */
export function normalizeProductKey(value) {
  let key = String(value ?? "").normalize("NFKC").trim().replace(/\s+/g, " ");
  key = key
    .replace(/[（(][^）)]*[）)]/g, " ")
    .replace(/\b(?:v)?\d+(?:\.\d+)*(?:\.x)?\b/gi, " ")
    .replace(/\b(?:19|20)\d{2}\s*[-–~至]\s*(?:(?:19|20)?\d{2})?\s*(?:系列|版本)?/g, " ")
    .replace(/版本(?:无法确认|待确认|不明|未知)/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  // 通达 OA 官方名族：中英文写法、品牌 Tongda2000 与产品目录名 MYOA（指纹横幅
  // 「Tongda2000 MYOA 2015」的常见形态）都指同一产品，统一到族键「通达OA」。
  if (/tongda\s*oa|通达\s*oa|tongda\s*2000|\bmyoa\b/i.test(key)) key = "通达OA";
  return key === "" ? String(value ?? "").trim() : key;
}

/**
 * 从产品登记文本里拆出版本候选：`通达OA V11.5` → 版本「V11.5」。
 * 独立年份/版本号才算版本；`Tongda2000` 这类连着字母的数字不是版本。
 */
export function splitProductVersion(rawKey) {
  const text = String(rawKey ?? "").normalize("NFKC").trim().replace(/\s+/g, " ");
  const match = /(?:^|[\s(（\[【])((?:v|ver(?:sion)?\.?\s*)?\d+(?:\.\d+)*(?:\.x)?(?:\s*[–~—-]\s*\d+(?:\.\d+)*)?|(?:19|20)\d{2}\s*(?:版|系列|代)?)/i.exec(text);
  if (!match) return { versionKey: null };
  const uncertain = /版本(?:无法确认|待确认|不明|未知)/.test(text);
  const versionKey = `${match[1].replace(/\s+/g, " ").trim()}${uncertain ? "（候选·版本无法确认）" : ""}`;
  return { versionKey };
}

/** 资产父节点允许类型；null 表示该类型可作为根节点。 */
const ASSET_PARENT_TYPES = Object.freeze({
  host: Object.freeze([null]),
  service: Object.freeze([null]),
  domain: Object.freeze([null, "host", "service"]),
  ip: Object.freeze([null, "host", "service"]),
  product: Object.freeze([null, "host", "service"]),
  version: Object.freeze(["product", "component", "technology"]),
  entry: Object.freeze(["host", "service", "product", "component", "technology"]),
  component: Object.freeze(["host", "service", "product", "component", "technology"]),
  technology: Object.freeze(["host", "service", "product", "component", "technology"]),
});

/** Return whether the proposed parent type is valid for this asset type. */
export function isValidAssetParentType(assetType, parentType) {
  if (!Object.hasOwn(ASSET_PARENT_TYPES, assetType)) return parentType === null;
  return ASSET_PARENT_TYPES[assetType].includes(parentType);
}

/** 通用键规范化：所有类型都收空白；产品走族级规则。 */
export function normalizeAssetKey(value, assetType) {
  if (assetType === "product") return normalizeProductKey(value);
  return String(value ?? "").normalize("NFKC").trim().replace(/\s+/g, " ");
}
