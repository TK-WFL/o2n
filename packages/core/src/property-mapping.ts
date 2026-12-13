import type { FrontmatterMapping } from './types.js';

/**
 * 日付・日時の形の文字列。Obsidian 1.16 から、型を決めていないプロパティは日付と時刻の間が `T` でも
 * 半角スペースでも日時になる（`2026-08-20 21:41`、https://obsidian.md/changelog/2026-12-02-desktop-v1.16.0/）。
 * o2n もそれに合わせて date 列にする
 */
const DATE_VALUE_RE = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;
const DAYS_IN_MONTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

/** 日付・日時の形をしているか（列の型の推論用。実在する日付かは normalizeDateValue で値ごとに確かめる） */
export function looksLikeDate(value: string): boolean {
  return DATE_VALUE_RE.test(value);
}

/**
 * 日付・日時の文字列を Notion の date.start に渡せる形（日付と時刻の間は `T`）にして返す。
 * 形が違う・実在しない日付や時刻（`2026-02-31`、Obsidian 1.16 もテキスト扱い）なら undefined。
 * そうした値は Notion に送らず、その値だけ省いて本文冒頭の callout に残す
 */
export function normalizeDateValue(value: string): string | undefined {
  const m = DATE_VALUE_RE.exec(value);
  if (!m) return undefined;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (month < 1 || month > 12 || day < 1) return undefined;
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  if (day > (month === 2 && leap ? 29 : DAYS_IN_MONTH[month - 1]!)) return undefined;
  if (m[4] !== undefined && (Number(m[4]) > 23 || Number(m[5]) > 59 || (m[6] !== undefined && Number(m[6]) > 59))) return undefined;
  return m[4] === undefined ? value : value.replace(' ', 'T');
}

const URL_RE = /^https?:\/\//i;

/**
 * §7.2 型推論規則: YAML値 → Notionプロパティ型
 */
export function inferPropertyType(key: string, sampleValues: unknown[]): FrontmatterMapping['notionPropertyType'] {
  if (key === 'title') return 'title';
  if (key === 'tags') return 'multi_select';
  if (/^(created|updated)/i.test(key)) return 'date';

  const nonNull = sampleValues.filter((v) => v !== undefined && v !== null);
  if (nonNull.length === 0) return 'rich_text';

  // gray-matter@2.x(js-yaml 4)は無引用の YYYY-MM-DD 等をJSのDate型にパースしていた名残。
  // gray-matter@3.x(js-yaml 5)は文字列のまま返すため、実際は下の looksLikeDate で判定される
  const allDateInstance = nonNull.every((v) => v instanceof Date);
  if (allDateInstance) return 'date';

  const allBoolean = nonNull.every((v) => typeof v === 'boolean');
  if (allBoolean) return 'checkbox';

  const allNumber = nonNull.every((v) => typeof v === 'number');
  if (allNumber) return 'number';

  const allArrayOfString = nonNull.every((v) => Array.isArray(v) && v.every((x) => typeof x === 'string'));
  if (allArrayOfString) return 'multi_select';

  const allString = nonNull.every((v) => typeof v === 'string');
  if (allString) {
    // 1 件だけ実在しない日付（入力ミス）があっても列ごとテキストにはせず、その値だけ省く
    const allDate = nonNull.every((v) => looksLikeDate(v as string));
    if (allDate) return 'date';
    const allUrl = nonNull.every((v) => URL_RE.test(v as string));
    if (allUrl) return 'url';
    return 'rich_text';
  }

  // ネストしたobject等 → JSON文字列化してrich_text（+レポートは呼び出し側で記録）
  return 'rich_text';
}

export function buildFrontmatterMappingsForFolder(
  notesFrontmatter: Record<string, unknown>[],
): FrontmatterMapping[] {
  const keyValues = new Map<string, unknown[]>();
  for (const fm of notesFrontmatter) {
    for (const [k, v] of Object.entries(fm)) {
      const list = keyValues.get(k) ?? [];
      list.push(v);
      keyValues.set(k, list);
    }
  }
  return [...keyValues.entries()].map(([key, values]) => ({
    key,
    notionPropertyType: inferPropertyType(key, values),
  }));
}

/** rich_text値が2000文字を超える場合の切り詰め。全文は本文冒頭メタcalloutへ退避+レポート対象 */
export function truncateRichText(value: string, maxLen = 2000): { text: string; truncated: boolean } {
  if (value.length <= maxLen) return { text: value, truncated: false };
  return { text: value.slice(0, maxLen), truncated: true };
}

/** multi_selectの選択肢が100を超える場合、超過分をrich_textに退避 */
export function splitMultiSelectOverflow(values: string[], maxOptions = 100): { kept: string[]; overflow: string[] } {
  if (values.length <= maxOptions) return { kept: values, overflow: [] };
  return { kept: values.slice(0, maxOptions), overflow: values.slice(maxOptions) };
}
