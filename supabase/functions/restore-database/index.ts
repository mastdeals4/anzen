import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2.57.4";
import JSZip from "npm:jszip@3.10.1";
import postgres from "npm:postgres@3";
import {
  ALLOWED_RESTORE_TABLES,
  IDENTIFIER_RE,
  MAX_UNCOMPRESSED_BYTES,
  MAX_ZIP_BYTES,
  RESTORE_ORDER,
  buildRestorePlan,
  parseCSV,
  validateBackupDataset,
  type BackupManifest,
  type ColumnSchemaInfo,
  type ForeignKeyInfo,
} from "./restoreValidator.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Client-Info, Apikey",
};

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

async function sha256Hex(data: string | Uint8Array): Promise<string> {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function buildParameterizedInsert(
  table: string,
  columns: string[],
  rows: Record<string, unknown>[]
): { text: string; values: unknown[] } {
  const colList = columns.map((c) => `"${c}"`).join(", ");
  const rowPlaceholders: string[] = [];
  const values: unknown[] = [];
  let idx = 1;

  for (const row of rows) {
    const ph = columns.map(() => `$${idx++}`).join(", ");
    rowPlaceholders.push(`(${ph})`);
    for (const col of columns) {
      const val = row[col];
      values.push(val === undefined ? null : val);
    }
  }

  return {
    text: `INSERT INTO "public"."${table}" (${colList}) VALUES ${rowPlaceholders.join(", ")}`,
    values,
  };
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 200, headers: corsHeaders });
  }
  if (req.method !== "POST") {
    return json({ success: false, error: "Method not allowed" }, 405);
  }

  const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
  const anonKey = Deno.env.get("SUPABASE_ANON_KEY") ?? "";
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
  const dbUrl = Deno.env.get("SUPABASE_DB_URL") ?? "";

  const supabaseAdmin = createClient(supabaseUrl, serviceKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  });

  let actorUserId: string | null = null;
  let backupIdentity = "unknown";
  let backupSha256 = "";

  try {
    const authHeader = req.headers.get("Authorization");
    if (!authHeader) {
      return json({ success: false, error: "Missing authorization header" }, 401);
    }

    const userClient = createClient(supabaseUrl, anonKey, {
      global: { headers: { Authorization: authHeader } },
    });

    const { data: { user }, error: authError } = await userClient.auth.getUser();
    if (authError || !user) {
      return json({ success: false, error: "Unauthorized" }, 401);
    }
    actorUserId = user.id;

    const { data: profile, error: profileError } = await supabaseAdmin
      .from("user_profiles")
      .select("role, is_active")
      .eq("id", user.id)
      .maybeSingle();

    if (profileError || !profile || profile.role !== "admin" || profile.is_active !== true) {
      return json({ success: false, error: "Active administrator access required" }, 403);
    }

    const contentType = (req.headers.get("content-type") || "").toLowerCase();
    let mode: "dry_run" | "execute" = "dry_run";
    let confirmToken = "";
    let format: "zip_csv" | "json_v1" = "zip_csv";
    const dataset: Record<string, Record<string, unknown>[]> = {};
    let manifest: BackupManifest | null = null;

    if (contentType.includes("application/json")) {
      const rawText = await req.text();
      if (rawText.length > MAX_UNCOMPRESSED_BYTES) {
        return json({ success: false, error: "Backup JSON exceeds maximum allowed size" }, 413);
      }
      backupSha256 = await sha256Hex(rawText);
      const body = JSON.parse(rawText);
      mode = body?.mode === "execute" ? "execute" : "dry_run";
      confirmToken = String(body?.confirmRestore || "");
      format = "json_v1";
      backupIdentity = `json_v1_${String(body?.exported_at || "unnamed")}`;
      manifest = { version: String(body?.version || "") };

      if (!body?.data || typeof body.data !== "object" || Array.isArray(body.data)) {
        return json({ success: false, error: 'Backup JSON must contain a "data" object' }, 400);
      }
      for (const [tbl, rows] of Object.entries(body.data as Record<string, unknown>)) {
        if (!Array.isArray(rows)) {
          return json({ success: false, error: `Table "${tbl}" must be an array` }, 400);
        }
        dataset[tbl] = rows as Record<string, unknown>[];
      }
    } else {
      const formData = await req.formData();
      const file = formData.get("backup") as File | null;
      mode = formData.get("mode") === "execute" ? "execute" : "dry_run";
      confirmToken = String(formData.get("confirmRestore") || "");

      if (!file) {
        return json({ success: false, error: "No backup file provided" }, 400);
      }
      if (file.size > MAX_ZIP_BYTES) {
        return json({ success: false, error: "Backup file exceeds 50 MB size limit" }, 413);
      }
      backupIdentity = `${file.name} (${file.size} bytes)`;

      const rawBytes = new Uint8Array(await file.arrayBuffer());
      backupSha256 = await sha256Hex(rawBytes);

      if (file.name.toLowerCase().endsWith(".json")) {
        format = "json_v1";
        const text = new TextDecoder().decode(rawBytes);
        const body = JSON.parse(text);
        manifest = { version: String(body?.version || "") };
        if (!body?.data || typeof body.data !== "object" || Array.isArray(body.data)) {
          return json({ success: false, error: 'Backup JSON must contain a "data" object' }, 400);
        }
        for (const [tbl, rows] of Object.entries(body.data as Record<string, unknown>)) {
          if (!Array.isArray(rows)) {
            return json({ success: false, error: `Table "${tbl}" must be an array` }, 400);
          }
          dataset[tbl] = rows as Record<string, unknown>[];
        }
      } else {
        format = "zip_csv";
        const zip = await JSZip.loadAsync(rawBytes);
        let totalUncompressed = 0;

        for (const [entryName, entryObj] of Object.entries(zip.files)) {
          if (entryObj.dir) continue;
          if (entryName.includes("..") || entryName.startsWith("/") || entryName.includes("\\")) {
            return json({ success: false, error: `Unsafe ZIP entry path rejected: ${entryName}` }, 400);
          }
        }

        const manifestFile = zip.file("backup_manifest.json");
        if (manifestFile) {
          const mText = await manifestFile.async("text");
          totalUncompressed += mText.length;
          manifest = JSON.parse(mText) as BackupManifest;
        }

        for (const [entryName, entryObj] of Object.entries(zip.files)) {
          if (entryObj.dir || !entryName.endsWith(".csv")) continue;
          const tblName = entryName.replace(/\.csv$/i, "");
          const csvContent = await entryObj.async("text");
          totalUncompressed += csvContent.length;
          if (totalUncompressed > MAX_UNCOMPRESSED_BYTES) {
            return json({ success: false, error: "Uncompressed backup exceeds 200 MB safety limit" }, 413);
          }

          if (manifest?.checksums && manifest.checksums[tblName]) {
            const actualHash = await sha256Hex(csvContent);
            if (actualHash !== manifest.checksums[tblName]) {
              return json({
                success: false,
                error: `Checksum mismatch for "${tblName}.csv"`,
              }, 400);
            }
          }

          dataset[tblName] = parseCSV(csvContent).rows;
        }
      }
    }

    if (!dbUrl) {
      return json({ success: false, error: "SUPABASE_DB_URL is not configured for atomic restore" }, 500);
    }

    const sql = postgres(dbUrl, { max: 1 });
    try {
      const tableList = Array.from(ALLOWED_RESTORE_TABLES);
      const colRows = await sql<Array<ColumnSchemaInfo & { table_name: string }>>`
        SELECT table_name, column_name, data_type, udt_name, is_nullable, column_default
        FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name = ANY(${tableList})
        ORDER BY table_name, ordinal_position
      `;

      const schemaByTable: Record<string, ColumnSchemaInfo[]> = {};
      for (const r of colRows) {
        if (!schemaByTable[r.table_name]) schemaByTable[r.table_name] = [];
        schemaByTable[r.table_name].push(r);
      }

      const fkRows = await sql<ForeignKeyInfo[]>`
        SELECT
          tc.table_name,
          kcu.column_name,
          ccu.table_name AS foreign_table_name,
          ccu.column_name AS foreign_column_name
        FROM information_schema.table_constraints tc
        JOIN information_schema.key_column_usage kcu
          ON tc.constraint_name = kcu.constraint_name AND tc.table_schema = kcu.table_schema
        JOIN information_schema.constraint_column_usage ccu
          ON ccu.constraint_name = tc.constraint_name AND ccu.table_schema = tc.table_schema
        WHERE tc.constraint_type = 'FOREIGN KEY'
          AND tc.table_schema = 'public'
          AND tc.table_name = ANY(${tableList})
      `;

      const validation = validateBackupDataset({
        dataset,
        schemaByTable,
        foreignKeys: fkRows,
        manifest,
        requireCompleteBackup: format === "zip_csv",
      });

      if (!validation.valid) {
        return json({
          success: false,
          mode,
          valid: false,
          issues: validation.issues,
          error: `Backup validation failed with ${validation.issues.length} issue(s)`,
        }, 400);
      }

      const targetTables = validation.tables.map((t) => t.table);
      const restorePlan = buildRestorePlan(targetTables, fkRows, schemaByTable);
      if (restorePlan.unresolvedNonNullableCycles.length > 0) {
        return json({
          success: false,
          error: "Unresolvable non-nullable FK cycle detected",
          cycles: restorePlan.unresolvedNonNullableCycles,
        }, 400);
      }

      // Check for external tables outside backup that reference tables we are restoring
      const externalFks = fkRows.filter(
        (fk) => !targetTables.includes(fk.table_name) && targetTables.includes(fk.foreign_table_name)
      );

      const expectedConfirmPhrase = `CONFIRM_RESTORE:${user.id}:${backupSha256}`;

      if (mode === "dry_run") {
        const preview = await Promise.all(
          restorePlan.insertOrder.map(async (tbl) => {
            const countRes = await sql.unsafe(`SELECT COUNT(*)::int AS cnt FROM "public"."${tbl}"`);
            const bCount = dataset[tbl]?.length ?? 0;
            const currentRows = Number(countRes[0]?.cnt || 0);
            return {
              table: tbl,
              current_rows: currentRows,
              backup_rows: bCount,
              delta: bCount - currentRows,
              will_empty: bCount === 0 && currentRows > 0,
            };
          })
        );
        return json({
          success: true,
          mode: "dry_run",
          valid: true,
          format,
          backup_identity: backupIdentity,
          backup_sha256: backupSha256,
          total_tables: preview.length,
          total_backup_rows: validation.totalRows,
          restore_order: restorePlan.insertOrder,
          delete_order: restorePlan.deleteOrder,
          external_referencing_tables: externalFks.map((e) => `${e.table_name}.${e.column_name} -> ${e.foreign_table_name}`),
          preview,
          confirmation_required: expectedConfirmPhrase,
        });
      }

      if (confirmToken !== expectedConfirmPhrase) {
        return json({
          success: false,
          error: "Explicit confirmation bound to initiating admin and backup SHA-256 is required",
          confirmation_required: expectedConfirmPhrase,
        }, 400);
      }

      // Create & verify a durable pre-restore backup in private storage bucket before modifying any row
      const preZip = new JSZip();
      const preCounts: Record<string, number> = {};
      for (const tbl of RESTORE_ORDER) {
        if (!schemaByTable[tbl]) continue;
        const existing = tbl === "gmail_connections"
          ? await sql.unsafe(`SELECT id, user_id, email_address, false AS is_connected, false AS sync_enabled, created_at, updated_at FROM "public"."gmail_connections"`)
          : await sql.unsafe(`SELECT * FROM "public"."${tbl}"`);
        preCounts[tbl] = existing.length;
        preZip.file(`${tbl}.json`, JSON.stringify(existing));
      }
      const preZipBytes = await preZip.generateAsync({ type: "uint8array" });
      const preZipHash = await sha256Hex(preZipBytes);
      const preBackupPath = `pre-restore/${new Date().toISOString().replace(/[:.]/g, "-")}_${user.id}.zip`;

      const { error: uploadErr } = await supabaseAdmin.storage
        .from("database-backups")
        .upload(preBackupPath, preZipBytes, { contentType: "application/zip", upsert: false });

      if (uploadErr) {
        return json({
          success: false,
          error: `Durable pre-restore backup upload failed: ${uploadErr.message}`,
        }, 500);
      }

      // Independently verify durable pre-restore backup by downloading and checking SHA-256
      const { data: downloadedPre, error: dlErr } = await supabaseAdmin.storage
        .from("database-backups")
        .download(preBackupPath);

      if (dlErr || !downloadedPre) {
        return json({
          success: false,
          error: "Durable pre-restore backup verification download failed",
        }, 500);
      }
      const verifiedHash = await sha256Hex(new Uint8Array(await downloadedPre.arrayBuffer()));
      if (verifiedHash !== preZipHash) {
        return json({
          success: false,
          error: "Durable pre-restore backup checksum verification failed",
        }, 500);
      }

      // Preserve historical database_restore_* audit logs
      const existingRestoreAudits = await sql.unsafe(
        `SELECT * FROM "public"."audit_logs" WHERE action LIKE 'database_restore%'`
      );

      // Atomic restore inside a single PostgreSQL transaction with advisory lock + table locks
      const txResult = await sql.begin(async (tx) => {
        const lockRes = await tx`SELECT pg_try_advisory_xact_lock(hashtext('sapj_database_restore')) AS locked`;
        if (!lockRes[0]?.locked) {
          throw new Error("CONCURRENT_RESTORE_IN_PROGRESS");
        }

        // Lock all target tables against concurrent writes during restore
        for (const tbl of restorePlan.insertOrder) {
          if (!ALLOWED_RESTORE_TABLES.has(tbl) || !IDENTIFIER_RE.test(tbl)) continue;
          await tx.unsafe(`LOCK TABLE "public"."${tbl}" IN SHARE ROW EXCLUSIVE MODE`);
        }

        // Null nullable cycle FKs prior to deletion
        for (const edge of restorePlan.nullableCycleEdges) {
          await tx.unsafe(`UPDATE "public"."${edge.table}" SET "${edge.column}" = NULL WHERE "${edge.column}" IS NOT NULL`);
        }

        // Delete in child-before-parent order (handles empty tables cleanly too)
        for (const tbl of restorePlan.deleteOrder) {
          await tx.unsafe(`DELETE FROM "public"."${tbl}"`);
        }

        // Insert in parent-before-child order, deferring nullable cycle FK values to a second pass
        const cycleEdgeByTable = new Map<string, string[]>();
        for (const edge of restorePlan.nullableCycleEdges) {
          if (!cycleEdgeByTable.has(edge.table)) cycleEdgeByTable.set(edge.table, []);
          cycleEdgeByTable.get(edge.table)!.push(edge.column);
        }

        const restoredCounts: Record<string, number> = {};
        for (const tbl of restorePlan.insertOrder) {
          const rows = dataset[tbl] || [];
          restoredCounts[tbl] = rows.length;
          if (rows.length === 0) continue;

          const deferCols = new Set(cycleEdgeByTable.get(tbl) || []);
          const sanitizedRows = rows.map((r) => {
            const copy = { ...r };
            if (tbl === "gmail_connections") {
              copy.access_token = null;
              copy.refresh_token = null;
              copy.is_connected = false;
              copy.sync_enabled = false;
            }
            for (const dc of deferCols) {
              if (dc in copy) copy[dc] = null;
            }
            return copy;
          });

          const cols = Object.keys(sanitizedRows[0]).filter((c) => IDENTIFIER_RE.test(c));
          const batchSize = 200;
          for (let i = 0; i < sanitizedRows.length; i += batchSize) {
            const batch = sanitizedRows.slice(i, i + batchSize);
            const q = buildParameterizedInsert(tbl, cols, batch);
            await tx.unsafe(q.text, q.values as never[]);
          }
        }

        // Restore deferred nullable cycle FK columns now that all rows exist
        for (const edge of restorePlan.nullableCycleEdges) {
          const rows = dataset[edge.table] || [];
          for (const r of rows) {
            const val = r[edge.column];
            if (val !== null && val !== undefined && r.id) {
              await tx.unsafe(
                `UPDATE "public"."${edge.table}" SET "${edge.column}" = $1 WHERE id = $2`,
                [val as never, r.id as never]
              );
            }
          }
        }

        // Re-preserve historical restore audit records if audit_logs was replaced
        if (restorePlan.insertOrder.includes("audit_logs") && existingRestoreAudits.length > 0) {
          for (const aud of existingRestoreAudits) {
            await tx`
              INSERT INTO public.audit_logs (id, user_id, action, table_name, record_id, details, created_at)
              VALUES (${aud.id}, ${aud.user_id}, ${aud.action}, ${aud.table_name}, ${aud.record_id}, ${aud.details}, ${aud.created_at})
              ON CONFLICT (id) DO NOTHING
            `;
          }
        }

        await tx`
          INSERT INTO public.audit_logs (user_id, action, table_name, record_id, details)
          VALUES (
            ${user.id},
            'database_restore_completed',
            'system',
            ${user.id},
            ${JSON.stringify({
              backup_identity: backupIdentity,
              backup_sha256: backupSha256,
              pre_restore_backup_path: preBackupPath,
              pre_restore_backup_sha256: preZipHash,
              format,
              tables_restored: restorePlan.insertOrder.length,
              restored_counts: restoredCounts,
            })}::jsonb
          )
        `;

        return {
          tables_restored: restorePlan.insertOrder.length,
          restored_counts: restoredCounts,
          pre_restore_backup_path: preBackupPath,
          pre_restore_backup_sha256: preZipHash,
        };
      });

      return json({
        success: true,
        mode: "execute",
        ...txResult,
        message: `Atomically restored ${txResult.tables_restored} tables`,
      });
    } finally {
      await sql.end();
    }
  } catch (error) {
    const msg = error instanceof Error ? error.message : "Unknown restore error";
    const status = msg === "CONCURRENT_RESTORE_IN_PROGRESS" ? 409 : 500;
    console.error("[restore-database] Failed (rolled back):", msg);

    if (actorUserId) {
      await supabaseAdmin.from("audit_logs").insert({
        user_id: actorUserId,
        action: "database_restore_failed",
        table_name: "system",
        record_id: actorUserId,
        details: { backup_identity: backupIdentity, backup_sha256: backupSha256, error: msg },
      }).catch(() => {});
    }

    return json({ success: false, error: msg, rolled_back: true }, status);
  }
});
