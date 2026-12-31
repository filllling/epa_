#!/usr/bin/env node
/**
 * 将 Supabase 云端共享照片一键同步拉取到本地项目 photos/cloud/ 目录
 * 用法：node scripts/sync_cloud_photos.mjs
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SUPABASE_URL = 'https://cwqqeivdratgbhkuawmn.supabase.co';
const SUPABASE_PUBLISHABLE_KEY = 'sb_publishable_hL1Zysi4wGXbqnX-4ThsxQ_uPpuPHtx';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const CLOUD_DIR = path.join(ROOT_DIR, 'photos', 'cloud');
const MANIFEST_PATH = path.join(CLOUD_DIR, 'manifest.json');

async function main() {
  const res = await fetch(
    `${SUPABASE_URL}/rest/v1/photos?source=eq.cloud&select=id,storage_path,public_url,meta,story,folder_id,width,height,created_at&order=created_at.asc`,
    { headers: { apikey: SUPABASE_PUBLISHABLE_KEY } }
  );
  if (!res.ok) {
    throw new Error(`拉取云端清单失败: HTTP ${res.status} ${await res.text()}`);
  }
  const rows = await res.json();
  await fs.mkdir(CLOUD_DIR, { recursive: true });

  const manifest = [];
  let downloaded = 0;
  let skipped = 0;

  for (const row of rows) {
    const ext = path.extname(row.storage_path || '').toLowerCase() || '.jpg';
    const fileName = `${row.id}${ext}`;
    const localAbs = path.join(CLOUD_DIR, fileName);
    const localRel = `photos/cloud/${fileName}`;

    let exists = false;
    try {
      await fs.access(localAbs);
      exists = true;
    } catch {}

    if (!exists) {
      const imgRes = await fetch(row.public_url);
      if (!imgRes.ok) {
        console.warn(`跳过下载失败的照片 ${row.id}: HTTP ${imgRes.status}`);
        continue;
      }
      const buf = Buffer.from(await imgRes.arrayBuffer());
      await fs.writeFile(localAbs, buf);
      downloaded++;
      console.log(`已下载: ${localRel} (${row.meta})`);
    } else {
      skipped++;
    }

    manifest.push({
      id: row.id,
      localPath: localRel,
      public_url: row.public_url,
      meta: row.meta,
      story: row.story,
      folder_id: row.folder_id || null,
      width: row.width || null,
      height: row.height || null,
      created_at: row.created_at
    });
  }

  await fs.writeFile(MANIFEST_PATH, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  console.log(`\n同步完成：云端共 ${rows.length} 张（新下载 ${downloaded} 张，已存在 ${skipped} 张）。`);
  console.log(`清单已写入: ${path.relative(ROOT_DIR, MANIFEST_PATH)}`);
}

main().catch((err) => {
  console.error(err.message || err);
  process.exit(1);
});
