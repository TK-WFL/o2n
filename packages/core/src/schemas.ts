import { z } from 'zod';
import type { MigrationPlan, StateFile } from './types.js';

const folderPlanSchema = z.object({
  folderPath: z.string(),
  mode: z.enum(['page_tree', 'database']),
  suggestionReason: z.string().optional(),
});

const frontmatterMappingSchema = z.object({
  key: z.string(),
  notionPropertyType: z.enum(['title', 'rich_text', 'number', 'checkbox', 'date', 'multi_select', 'url']),
});

const PROTO_KEY = '__proto__';
/** 読み込みの間だけ `__proto__` の代わりに使うキー（パスには現れない NUL 文字で始める） */
const PROTO_STAND_IN = '\u0000__proto__';

/**
 * vault 由来の名前（フォルダのパス、ノートのパス）をキーにするレコード。
 * z.record は `__proto__` というキーを読み飛ばし、結果も通常のオブジェクトなので、`__proto__` という
 * フォルダの記録が読み込みのたびに消え、`constructor` 等のキーを引くと Object.prototype の値が返る。
 * ここでは `__proto__` を別名にして z.record に通してから元に戻し、プロトタイプの無いオブジェクトとして返す
 */
function vaultRecord<V extends z.ZodType>(value: V) {
  return z
    .preprocess((raw) => {
      if (raw === null || typeof raw !== 'object' || Array.isArray(raw) || !Object.hasOwn(raw, PROTO_KEY)) return raw;
      const renamed: Record<string, unknown> = {};
      for (const [key, v] of Object.entries(raw)) renamed[key === PROTO_KEY ? PROTO_STAND_IN : key] = v;
      return renamed;
    }, z.record(z.string(), value))
    .transform((record) => {
      const out = Object.create(null) as Record<string, z.output<V>>;
      for (const [key, v] of Object.entries(record)) out[key === PROTO_STAND_IN ? PROTO_KEY : key] = v as z.output<V>;
      return out;
    });
}

export const migrationPlanSchema = z.object({
  version: z.literal(1),
  vaultPath: z.string(),
  parentPageId: z.string(),
  folders: z.array(folderPlanSchema),
  frontmatterMappings: vaultRecord(z.array(frontmatterMappingSchema)),
  skipList: z.array(z.string()),
  embedMode: z.enum(['link', 'inline']).optional(),
  linkStyle: z.enum(['mention', 'link']).optional(),
  inlineFields: z.boolean().optional(),
}) satisfies z.ZodType<MigrationPlan>;

const noteStateSchema = z.object({
  status: z.enum(['pending', 'created', 'linked', 'attached', 'done', 'failed', 'skipped']),
  pageId: z.string().optional(),
  pageUrl: z.string().optional(),
  contentHash: z.string().optional(),
  error: z.string().optional(),
  attachedPlaceholders: z.array(z.string()).optional(),
  deferredLinks: z.array(z.object({ targetPath: z.string(), text: z.string(), displayText: z.string() })).optional(),
  headings: z.number().int().nonnegative().optional(),
});

const fileStateSchema = z.object({
  status: z.enum(['pending', 'uploaded', 'attached', 'failed', 'skipped']),
  fileUploadId: z.string().optional(),
  error: z.string().optional(),
});

const folderStateSchema = z.object({
  status: z.enum(['pending', 'created', 'failed']),
  kind: z.enum(['page', 'database']),
  notionId: z.string(),
  dataSourceId: z.string().optional(),
  error: z.string().optional(),
});

export const stateFileSchema = z.object({
  version: z.union([z.literal(1), z.literal(2)]),
  parentPageId: z.string(),
  canonicalVaultPath: z.string().optional(),
  planHash: z.string().optional(),
  notionWorkspaceId: z.string().optional(),
  notionBotId: z.string().optional(),
  signature: z.string().optional(),
  notes: vaultRecord(noteStateSchema),
  files: vaultRecord(fileStateSchema),
  folders: vaultRecord(folderStateSchema).default(() => Object.create(null) as Record<string, z.output<typeof folderStateSchema>>),
}) satisfies z.ZodType<StateFile>;

export function parseMigrationPlan(raw: unknown): MigrationPlan {
  return migrationPlanSchema.parse(raw);
}

export function parseStateFile(raw: unknown): StateFile {
  return stateFileSchema.parse(raw);
}
