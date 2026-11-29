/**
 * 0017 —— 项目主群投影（设计报告 §8.1 / §8.4 / §8.5；T20）。
 *
 * 四张表：
 *   - feed_entries：主群卡片（channel 内 feed_seq 单调；来源唯一键含命名空间+来源 ID+
 *     卡片类型+修订号，重复投递不重复成卡，§8.4）；
 *   - feed_entry_links：卡片到业务记录的引用（引用必须属于当前项目，§8.1）；
 *   - feed_projection_cursors：每来源分区独立游标（投影、调度、上下文投递、用户已读
 *     四种进度分开，§9.4）；
 *   - feed_read_positions：用户阅读位置（与投影进度独立，§8.1）。
 *
 * 投影是重建派生物：entries 可由 outbox 重放重建（§8.4「重建产生与原来源一致的
 * 逻辑卡片集合」），因此本表不承载业务真值。
 */
export const version = 17;
export const description = "项目主群投影：feed_entries/links/投影游标/阅读位置";

export function up(db) {
  db.exec(`
    CREATE TABLE feed_entries (
      id TEXT PRIMARY KEY,
      channel_id TEXT NOT NULL REFERENCES project_channels(id),
      project_id TEXT NOT NULL REFERENCES projects(id),
      feed_seq INTEGER NOT NULL,
      kind TEXT NOT NULL,
      author_role TEXT,
      author_actor_id TEXT,
      source_namespace TEXT NOT NULL,
      source_id TEXT NOT NULL,
      source_revision INTEGER NOT NULL DEFAULT 1,
      occurred_at TEXT NOT NULL,
      recorded_at TEXT NOT NULL,
      payload TEXT NOT NULL DEFAULT '{}',
      replaces_id TEXT REFERENCES feed_entries(id),
      UNIQUE (channel_id, feed_seq),
      UNIQUE (channel_id, source_namespace, source_id, kind, source_revision)
    );

    CREATE INDEX idx_feed_entries_page ON feed_entries (channel_id, feed_seq);
    CREATE INDEX idx_feed_entries_kind ON feed_entries (channel_id, kind, feed_seq);

    CREATE TABLE feed_entry_links (
      entry_id TEXT NOT NULL REFERENCES feed_entries(id),
      project_id TEXT NOT NULL REFERENCES projects(id),
      ref_kind TEXT NOT NULL,
      ref_id TEXT NOT NULL,
      PRIMARY KEY (entry_id, ref_kind, ref_id)
    );

    CREATE TABLE feed_projection_cursors (
      consumer_id TEXT NOT NULL,
      source_namespace TEXT NOT NULL,
      partition TEXT NOT NULL,
      cursor INTEGER NOT NULL DEFAULT 0,
      version INTEGER NOT NULL DEFAULT 1,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (consumer_id, source_namespace, partition)
    );

    CREATE TABLE feed_read_positions (
      user_id TEXT NOT NULL,
      channel_id TEXT NOT NULL REFERENCES project_channels(id),
      last_read_seq INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (user_id, channel_id)
    );
  `);
}
