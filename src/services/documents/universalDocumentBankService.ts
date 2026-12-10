/**
 * universalDocumentBankService.ts
 *
 * Core service for the ANZEN Universal Document Bank.
 * Implements: ONE PHYSICAL FILE -> ONE CENTRAL DOCUMENT RECORD -> MULTIPLE AUTHORISED REFERENCES.
 *
 * Supports:
 * - 4-state document lifecycle (TEMP -> REVIEWED -> BANKED -> ARCHIVED)
 * - Multi-version management (revisions with history, non-destructive)
 * - SHA-256 duplicate detection & safe physical file reuse
 * - Product + Make (product_sources) + Specification (grade) + Batch linkages
 * - Cross-module search & auto-surfacing for CRM, Pricing, Products, Batches
 */

import { supabase } from '../../lib/supabase.ts';
import { uploadOptimizedFile } from '../storage/uploadOptimizationService.ts';
import { getSignedUrlCached, invalidateSignedUrl } from '../../utils/signedUrlCache.ts';

export type UniversalLifecycleStatus = 'TEMP' | 'REVIEWED' | 'BANKED' | 'ARCHIVED';

export type UniversalDocumentType =
  | 'COA'
  | 'MSDS'
  | 'GMP'
  | 'HALAL'
  | 'SPECIFICATION'
  | 'TDS'
  | 'DMF'
  | 'MANUFACTURING LICENCE'
  | 'PRODUCT CATALOGUE'
  | 'PURCHASE ORDER'
  | 'SALES INVOICE'
  | 'EXPENSE RECEIPT'
  | 'OTHER TECHNICAL'
  | 'OTHER';

export const ALL_DOCUMENT_TYPES: UniversalDocumentType[] = [
  'COA',
  'MSDS',
  'GMP',
  'HALAL',
  'SPECIFICATION',
  'TDS',
  'DMF',
  'MANUFACTURING LICENCE',
  'PRODUCT CATALOGUE',
  'PURCHASE ORDER',
  'SALES INVOICE',
  'EXPENSE RECEIPT',
  'OTHER TECHNICAL',
  'OTHER',
];

export type TechnicalBankSection =
  | 'PRODUCT_COAS'
  | 'MANUFACTURER_CERTS'
  | 'PRODUCT_TECH_DOCS'
  | 'BATCH_DOCS'
  | 'PENDING_REVIEW';

export const PRODUCT_COA_TYPES: UniversalDocumentType[] = ['COA'];
export const MANUFACTURER_CERT_TYPES: UniversalDocumentType[] = [
  'GMP',
  'HALAL',
  'DMF',
  'MANUFACTURING LICENCE',
];
export const PRODUCT_TECH_DOC_TYPES: UniversalDocumentType[] = [
  'MSDS',
  'SPECIFICATION',
  'TDS',
  'PRODUCT CATALOGUE',
  'OTHER TECHNICAL',
];
export const TECHNICAL_DOCUMENT_TYPES: UniversalDocumentType[] = [
  ...PRODUCT_COA_TYPES,
  ...MANUFACTURER_CERT_TYPES,
  ...PRODUCT_TECH_DOC_TYPES,
];
export const TRANSACTION_DOCUMENT_TYPES: UniversalDocumentType[] = [
  'PURCHASE ORDER',
  'SALES INVOICE',
  'EXPENSE RECEIPT',
];

export function isSupplierNotManufacturer(name?: string | null): boolean {
  const s = (name || '').trim();
  if (!s) return false;
  return /(shubham|sonal gangawane|aanvi|devansh|logistics|accounts|supplier|^")/i.test(s);
}

export function isTechnicalDocument(doc: Pick<
  UniversalDocumentRecord,
  'document_type' | 'title' | 'original_file_name' | 'mime_type' | 'file_size' | 'storage_path'
> & {
  lifecycle_status?: UniversalLifecycleStatus | string | null;
  is_inline?: boolean | null;
  content_disposition?: string | null;
}): boolean {
  const docType = String(doc.document_type || '').toUpperCase();
  if (TRANSACTION_DOCUMENT_TYPES.includes(docType as UniversalDocumentType)) {
    return false;
  }
  const fn = (doc.original_file_name || doc.title || '').toLowerCase();
  const mime = (doc.mime_type || '').toLowerCase();
  const size = Number(doc.file_size ?? 0);
  const isImage = mime.startsWith('image/') || /\.(png|jpe?g|gif|webp|bmp|tiff?)$/i.test(fn);

  // Exclude zero-byte test artifacts
  if (size === 0 && (/test[-_]?coa/i.test(fn) || /^test\//i.test(doc.storage_path || ''))) {
    return false;
  }

  // Exclude transaction/shipping/commercial paperwork even if tagged OTHER
  if (/^po[\s_-]|\bbl\b|coo draft|certificate of origin|swb instruction|annex of hc|buyer docs|quotation\.pdf|data perusahaan|packing list|bill of lading|invoice/i.test(fn)) {
    return false;
  }

  // Confirmed technical document types (COA, HALAL, GMP, MSDS, TDS, SPEC, etc.)
  // are always visible even when stored as small PNG/JPG images.
  if (TECHNICAL_DOCUMENT_TYPES.includes(docType as UniversalDocumentType)) {
    return true;
  }

  // Use Gmail provenance and inline-CID signatures to exclude genuine inline/signature/logo images,
  // never rejecting real attachments solely by extension, image.png/image003.jpg filename, or < 20 KB size.
  const hasExplicitInlineDisposition =
    doc.is_inline === true ||
    String(doc.content_disposition || '').trim().toLowerCase() === 'inline';
  const isGmailInlineCidName =
    /^inline-/i.test(fn) ||
    /^[0-9a-f]{8}\.(png|jpe?g|gif)$/i.test(fn) ||
    /\.png\.png$/i.test(fn) ||
    /\b(signature|logo|banner|spacer|email[-_]?icon)\b/i.test(fn);

  if (docType === 'OTHER') {
    if (hasExplicitInlineDisposition || isGmailInlineCidName) {
      return false;
    }
    if (/non[\s_-]?gmo/i.test(fn)) {
      return true;
    }
    // Keep genuine non-inline image attachments visible in Pending Review (TEMP) or when explicitly attached
    if (isImage && (doc.is_inline === false || String(doc.content_disposition || '').toLowerCase() === 'attachment' || String(doc.lifecycle_status || '').toUpperCase() === 'TEMP')) {
      return true;
    }
    return false;
  }

  return false;
}

export function deduplicateUniversalDocumentRows(rows: UniversalDocumentRecord[]): UniversalDocumentRecord[] {
  const byStorage = new Map<string, UniversalDocumentRecord>();
  const output: UniversalDocumentRecord[] = [];
  for (const row of rows) {
    const cleanProd =
      row.product_name && row.product_name !== 'Chemical Item' ? row.product_name : null;
    const cleanMfr =
      row.manufacturer_name && !isSupplierNotManufacturer(row.manufacturer_name)
        ? row.manufacturer_name
        : row.make_name && !isSupplierNotManufacturer(row.make_name)
          ? row.make_name
          : null;
    const normalized: UniversalDocumentRecord = {
      ...row,
      product_name: cleanProd,
      make_name: cleanMfr,
    };

    const path = (row.storage_path || '').trim();
    if (!path) {
      output.push(normalized);
      continue;
    }
    const key = `${row.storage_bucket || 'crm-documents'}::${path}`;
    const existing = byStorage.get(key);
    if (!existing) {
      byStorage.set(key, normalized);
      output.push(normalized);
    } else {
      // Merge product names & link counts if pre-migration duplicate masters exist in DB
      if (cleanProd && existing.product_name && !existing.product_name.includes(cleanProd)) {
        existing.product_name = `${existing.product_name}, ${cleanProd}`;
      } else if (cleanProd && !existing.product_name) {
        existing.product_name = cleanProd;
      }
      if (cleanMfr && !existing.make_name) {
        existing.make_name = cleanMfr;
      }
      existing.link_count = Math.max(existing.link_count || 0, 1) + Math.max(normalized.link_count || 0, 1);
      if (existing.lifecycle_status !== 'BANKED' && normalized.lifecycle_status === 'BANKED') {
        existing.lifecycle_status = 'BANKED';
      }
    }
  }
  return output;
}

export interface UniversalDocumentRecord {
  id: string;
  title: string;
  document_type: UniversalDocumentType;
  specification: string | null;
  document_date: string | null;
  valid_until: string | null;
  lifecycle_status: UniversalLifecycleStatus;
  source_module: string;
  notes: string | null;
  is_confidential: boolean;
  primary_product_id: string | null;
  primary_product_source_id: string | null;
  primary_batch_id: string | null;
  batch_number: string | null;
  current_version_id: string | null;
  legacy_source_table?: string | null;
  legacy_source_id?: string | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
  reviewed_by: string | null;
  reviewed_at: string | null;

  // Joined from view vw_universal_document_bank
  product_name: string | null;
  product_category: string | null;
  hsn_code: string | null;
  make_name: string | null;
  make_grade: string | null;
  make_country: string | null;
  linked_batch_number: string | null;
  version_number: number | null;
  storage_bucket: string | null;
  storage_path: string | null;
  file_url: string | null;
  original_file_name: string | null;
  file_size: number | null;
  mime_type: string | null;
  sha256: string | null;
  change_summary: string | null;
  version_count: number;
  link_count: number;
  is_expired: boolean;
  manufacturer_name?: string | null;
  supplier_name?: string | null;
  source_gmail_message_id?: string | null;
  source_email_subject?: string | null;
}

export interface UniversalDocumentVersion {
  id: string;
  document_id: string;
  version_number: number;
  storage_bucket: string;
  storage_path: string;
  file_url: string | null;
  original_file_name: string;
  file_size: number;
  mime_type: string | null;
  sha256: string | null;
  change_summary: string | null;
  is_current: boolean;
  uploaded_by: string | null;
  created_at: string;
}

export interface UniversalDocumentLink {
  id: string;
  document_id: string;
  document_version_id: string | null;
  entity_type: string;
  entity_id: string;
  product_id: string | null;
  product_source_id: string | null;
  batch_id: string | null;
  batch_number: string | null;
  notes: string | null;
  is_primary: boolean;
  created_by: string | null;
  created_at: string;

  // Joined details
  products?: { id: string; product_name: string } | null;
  product_sources?: { id: string; supplier_name: string; grade?: string } | null;
  batches?: { id: string; batch_number: string } | null;
}

export interface UniversalDocumentFilters {
  searchQuery?: string;
  section?: TechnicalBankSection;
  technicalOnly?: boolean;
  lifecycleStatus?: UniversalLifecycleStatus | 'ALL';
  documentType?: UniversalDocumentType | 'ALL';
  productId?: string | null;
  productSourceId?: string | null;
  batchNumber?: string | null;
  sourceModule?: string | 'ALL';
  isExpired?: boolean | null;
  fromDate?: string | null;
  toDate?: string | null;
}

export interface UniversalDocumentStats {
  total: number;
  banked: number;
  reviewed: number;
  temp: number;
  archived: number;
  expired: number;
}

/**
 * Compute SHA-256 checksum of a File or Blob in the browser
 */
export async function computeFileSha256(file: File | Blob): Promise<string> {
  const buffer = await file.arrayBuffer();
  const hashBuffer = await crypto.subtle.digest('SHA-256', buffer);
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  return hashArray.map((b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Fetch list of documents from vw_universal_document_bank with comprehensive filtering
 */
export async function getUniversalDocuments(
  filters: UniversalDocumentFilters = {}
): Promise<UniversalDocumentRecord[]> {
  let query = supabase
    .from('vw_universal_document_bank')
    .select('*')
    .order('created_at', { ascending: false });

  if (filters.lifecycleStatus && filters.lifecycleStatus !== 'ALL') {
    query = query.eq('lifecycle_status', filters.lifecycleStatus);
  }

  if (filters.documentType && filters.documentType !== 'ALL') {
    query = query.eq('document_type', filters.documentType);
  }

  if (filters.productId) {
    query = query.eq('primary_product_id', filters.productId);
  }

  if (filters.productSourceId) {
    query = query.eq('primary_product_source_id', filters.productSourceId);
  }

  if (filters.batchNumber) {
    query = query.ilike('batch_number', `%${filters.batchNumber}%`);
  }

  if (filters.sourceModule && filters.sourceModule !== 'ALL') {
    query = query.eq('source_module', filters.sourceModule);
  }

  if (filters.isExpired === true) {
    query = query.eq('is_expired', true);
  } else if (filters.isExpired === false) {
    query = query.eq('is_expired', false);
  }

  if (filters.fromDate) {
    query = query.gte('document_date', filters.fromDate);
  }

  if (filters.toDate) {
    query = query.lte('document_date', filters.toDate);
  }

  const { data, error } = await query;
  if (error) {
    console.error('[UniversalDocumentBank] Error fetching documents:', error);
    throw error;
  }

  let results = deduplicateUniversalDocumentRows((data || []) as UniversalDocumentRecord[]);

  if (filters.technicalOnly !== false) {
    results = results.filter((doc) => isTechnicalDocument(doc));
  }

  if (filters.section === 'PRODUCT_COAS') {
    results = results.filter(
      (d) => d.lifecycle_status === 'BANKED' && PRODUCT_COA_TYPES.includes(d.document_type)
    );
  } else if (filters.section === 'MANUFACTURER_CERTS') {
    results = results.filter(
      (d) => d.lifecycle_status === 'BANKED' && MANUFACTURER_CERT_TYPES.includes(d.document_type)
    );
  } else if (filters.section === 'PRODUCT_TECH_DOCS') {
    results = results.filter(
      (d) => d.lifecycle_status === 'BANKED' && PRODUCT_TECH_DOC_TYPES.includes(d.document_type)
    );
  } else if (filters.section === 'BATCH_DOCS') {
    results = results.filter(
      (d) =>
        d.lifecycle_status === 'BANKED' &&
        (Boolean(d.primary_batch_id) ||
          Boolean(d.batch_number?.trim()) ||
          Boolean(d.linked_batch_number?.trim()))
    );
  } else if (filters.section === 'PENDING_REVIEW') {
    results = results.filter(
      (d) => d.lifecycle_status === 'TEMP' || d.lifecycle_status === 'REVIEWED'
    );
  }

  // Client-side text search across multiple joined text fields
  if (filters.searchQuery && filters.searchQuery.trim()) {
    const q = filters.searchQuery.trim().toLowerCase();
    results = results.filter((doc) => {
      const titleMatch = doc.title?.toLowerCase().includes(q);
      const fileMatch = doc.original_file_name?.toLowerCase().includes(q);
      const prodMatch = doc.product_name?.toLowerCase().includes(q);
      const makeMatch =
        doc.make_name?.toLowerCase().includes(q) ||
        doc.manufacturer_name?.toLowerCase().includes(q);
      const batchMatch =
        doc.batch_number?.toLowerCase().includes(q) ||
        doc.linked_batch_number?.toLowerCase().includes(q);
      const specMatch =
        doc.specification?.toLowerCase().includes(q) || doc.make_grade?.toLowerCase().includes(q);
      const docTypeMatch = doc.document_type?.toLowerCase().includes(q);
      return (
        titleMatch || fileMatch || prodMatch || makeMatch || batchMatch || specMatch || docTypeMatch
      );
    });
  }

  return results;
}

/**
 * Fetch summary statistics for tabs and KPI counters
 */
export async function getUniversalDocumentStats(): Promise<UniversalDocumentStats> {
  const { data, error } = await supabase
    .from('vw_universal_document_bank')
    .select('id, title, original_file_name, mime_type, file_size, document_type, lifecycle_status, is_expired, storage_bucket, storage_path');

  if (error) {
    console.error('[UniversalDocumentBank] Error fetching stats:', error);
    return { total: 0, banked: 0, reviewed: 0, temp: 0, archived: 0, expired: 0 };
  }

  const techRows = deduplicateUniversalDocumentRows((data || []) as UniversalDocumentRecord[]).filter((d) =>
    isTechnicalDocument(d)
  );

  const stats: UniversalDocumentStats = {
    total: techRows.length,
    banked: 0,
    reviewed: 0,
    temp: 0,
    archived: 0,
    expired: 0,
  };

  for (const row of techRows) {
    if (row.lifecycle_status === 'BANKED') stats.banked++;
    else if (row.lifecycle_status === 'REVIEWED') stats.reviewed++;
    else if (row.lifecycle_status === 'TEMP') stats.temp++;
    else if (row.lifecycle_status === 'ARCHIVED') stats.archived++;

    if (row.is_expired) stats.expired++;
  }

  return stats;
}

/**
 * Fetch all versions of a document
 */
export async function getDocumentVersions(documentId: string): Promise<UniversalDocumentVersion[]> {
  const { data, error } = await supabase
    .from('universal_document_versions')
    .select('*')
    .eq('document_id', documentId)
    .order('version_number', { ascending: false });

  if (error) {
    console.error('[UniversalDocumentBank] Error fetching versions:', error);
    throw error;
  }

  return (data || []) as UniversalDocumentVersion[];
}

/**
 * Fetch all business entity links of a document
 */
export async function getDocumentLinks(documentId: string): Promise<UniversalDocumentLink[]> {
  const { data, error } = await supabase
    .from('universal_document_links')
    .select(
      `
      *,
      products (id, product_name),
      product_sources (id, supplier_name, grade),
      batches (id, batch_number)
    `
    )
    .eq('document_id', documentId)
    .order('created_at', { ascending: false });

  if (error) {
    console.error('[UniversalDocumentBank] Error fetching links:', error);
    throw error;
  }

  return (data || []) as UniversalDocumentLink[];
}

/**
 * Find existing identical file by SHA-256 for physical storage deduplication
 */
export async function findExistingFileBySha256(
  sha256: string
): Promise<UniversalDocumentVersion | null> {
  if (!sha256) return null;

  const { data, error } = await supabase
    .from('universal_document_versions')
    .select('*')
    .eq('sha256', sha256)
    .limit(1)
    .maybeSingle();

  if (error || !data) return null;
  return data as UniversalDocumentVersion;
}

/**
 * Upload a new logical document into the Universal Document Bank
 * Checks for SHA-256 deduplication to reuse physical storage objects safely.
 */
export async function uploadUniversalDocument(params: {
  file: File;
  title?: string;
  documentType: UniversalDocumentType;
  specification?: string | null;
  documentDate?: string | null;
  validUntil?: string | null;
  lifecycleStatus?: UniversalLifecycleStatus; // Default 'TEMP'
  sourceModule?: string;
  productId?: string | null;
  productSourceId?: string | null;
  manufacturerName?: string | null;
  supplierName?: string | null;
  batchId?: string | null;
  batchNumber?: string | null;
  notes?: string | null;
  isConfidential?: boolean;
  linkTo?: {
    entityType: string;
    entityId: string;
  };
}): Promise<{ documentId: string; versionId: string; reusedStorage: boolean }> {
  const { data: authData } = await supabase.auth.getUser();
  const userId = authData?.user?.id ?? null;

  // 1. Compute SHA-256 hash for deduplication
  const sha256 = await computeFileSha256(params.file);

  // 2. Check if identical content exists in universal_document_versions
  const existingFile = await findExistingFileBySha256(sha256);

  const storageBucket = 'documents';
  let storagePath = '';
  let fileUrl: string | null = null;
  let fileSize = params.file.size;
  let mimeType = params.file.type || 'application/octet-stream';
  const reusedStorage = false;

  if (existingFile) {
    // ONE PHYSICAL FILE -> ONE MASTER DOCUMENT -> MULTIPLE AUTHORISED LINKS
    // Reuse existing master document & version and add the new link if not already present.
    const documentId = existingFile.document_id;
    const versionId = existingFile.id;
    if (params.linkTo) {
      const { data: existingLink } = await supabase
        .from('universal_document_links')
        .select('id')
        .eq('document_id', documentId)
        .eq('entity_type', params.linkTo.entityType)
        .eq('entity_id', params.linkTo.entityId)
        .maybeSingle();
      if (!existingLink) {
        await supabase.from('universal_document_links').insert({
          document_id: documentId,
          document_version_id: versionId,
          entity_type: params.linkTo.entityType,
          entity_id: params.linkTo.entityId,
          product_id: params.productId || null,
          product_source_id: params.productSourceId || null,
          batch_id: params.batchId || null,
          batch_number: params.batchNumber || null,
          is_primary: false,
          created_by: userId,
        });
      }
    } else if (params.productId) {
      const { data: existingLink } = await supabase
        .from('universal_document_links')
        .select('id')
        .eq('document_id', documentId)
        .eq('entity_type', 'product')
        .eq('entity_id', params.productId)
        .maybeSingle();
      if (!existingLink) {
        await supabase.from('universal_document_links').insert({
          document_id: documentId,
          document_version_id: versionId,
          entity_type: 'product',
          entity_id: params.productId,
          product_id: params.productId,
          product_source_id: params.productSourceId || null,
          is_primary: false,
          created_by: userId,
        });
      }
    }
    return { documentId, versionId, reusedStorage: true };
  }
  // Brand new content: optimize and upload
  const cleanFileName = params.file.name.replace(/[^a-zA-Z0-9._-]/g, '_');
  storagePath = `${params.sourceModule || 'general'}/${Date.now()}_${cleanFileName}`;

  const { error: uploadError, optimization } = await uploadOptimizedFile(
    supabase,
    storageBucket,
    storagePath,
    params.file
  );

  if (uploadError) {
    console.error('[UniversalDocumentBank] Upload error:', uploadError);
    throw uploadError;
  }

  fileSize = optimization?.optimizedSize ?? params.file.size;
  mimeType = optimization?.mimeType ?? mimeType;

  const { data: pubData } = supabase.storage.from(storageBucket).getPublicUrl(storagePath);
  fileUrl = pubData?.publicUrl || null;

  // 3. Insert Logical Document Record
  const docTitle = params.title?.trim() || params.file.name;
  const status: UniversalLifecycleStatus = params.lifecycleStatus || 'TEMP';

  const { data: docData, error: docError } = await supabase
    .from('universal_documents')
    .insert({
      title: docTitle,
      document_type: params.documentType,
      specification: params.specification || null,
      document_date: params.documentDate || null,
      valid_until: params.validUntil || null,
      lifecycle_status: status,
      source_module: params.sourceModule || 'system',
      notes: params.notes || null,
      is_confidential: Boolean(params.isConfidential),
      primary_product_id: params.productId || null,
      primary_product_source_id: params.productSourceId || null,
      manufacturer_name: params.manufacturerName?.trim() || null,
      supplier_name: params.supplierName?.trim() || null,
      primary_batch_id: params.batchId || null,
      batch_number: params.batchNumber || null,
      created_by: userId,
      reviewed_by: status === 'BANKED' ? userId : null,
      reviewed_at: status === 'BANKED' ? new Date().toISOString() : null,
    })
    .select('id')
    .single();

  if (docError || !docData) {
    throw docError || new Error('Failed to create universal document record');
  }

  const documentId = docData.id;

  // 4. Insert Physical Version Record (v1)
  const { data: verData, error: verError } = await supabase
    .from('universal_document_versions')
    .insert({
      document_id: documentId,
      version_number: 1,
      storage_bucket: storageBucket,
      storage_path: storagePath,
      file_url: fileUrl,
      original_file_name: params.file.name,
      file_size: fileSize,
      mime_type: mimeType,
      sha256: sha256,
      change_summary: reusedStorage ? 'Reused existing verified content' : 'Initial upload',
      is_current: true,
      uploaded_by: userId,
    })
    .select('id')
    .single();

  if (verError || !verData) {
    throw verError || new Error('Failed to create universal document version record');
  }

  const versionId = verData.id;

  // 5. Point current_version_id
  await supabase
    .from('universal_documents')
    .update({ current_version_id: versionId })
    .eq('id', documentId);

  // 6. Create Entity Linkages
  if (params.linkTo) {
    await supabase.from('universal_document_links').insert({
      document_id: documentId,
      document_version_id: versionId,
      entity_type: params.linkTo.entityType,
      entity_id: params.linkTo.entityId,
      product_id: params.productId || null,
      product_source_id: params.productSourceId || null,
      batch_id: params.batchId || null,
      batch_number: params.batchNumber || null,
      is_primary: true,
      created_by: userId,
    });
  } else if (params.productId) {
    await supabase.from('universal_document_links').insert({
      document_id: documentId,
      document_version_id: versionId,
      entity_type: 'product',
      entity_id: params.productId,
      product_id: params.productId,
      product_source_id: params.productSourceId || null,
      is_primary: true,
      created_by: userId,
    });
  }

  return { documentId, versionId, reusedStorage };
}

/**
 * Upload a revised version of an existing document without overwriting previous versions
 */
export async function uploadRevisedDocumentVersion(params: {
  documentId: string;
  file: File;
  changeSummary: string;
}): Promise<{ versionId: string; versionNumber: number; reusedStorage: boolean }> {
  const { data: authData } = await supabase.auth.getUser();
  const userId = authData?.user?.id ?? null;

  // Get current max version number
  const { data: currentVersions, error: fetchErr } = await supabase
    .from('universal_document_versions')
    .select('version_number')
    .eq('document_id', params.documentId)
    .order('version_number', { ascending: false })
    .limit(1);

  if (fetchErr) throw fetchErr;

  const nextVersionNumber = (currentVersions?.[0]?.version_number || 0) + 1;

  // Compute SHA-256 hash
  const sha256 = await computeFileSha256(params.file);
  const existingFile = await findExistingFileBySha256(sha256);

  let storageBucket = 'documents';
  let storagePath = '';
  let fileUrl: string | null = null;
  let fileSize = params.file.size;
  let mimeType = params.file.type || 'application/octet-stream';
  let reusedStorage = false;

  if (existingFile) {
    storageBucket = existingFile.storage_bucket;
    storagePath = existingFile.storage_path;
    fileUrl = existingFile.file_url;
    fileSize = existingFile.file_size;
    mimeType = existingFile.mime_type || mimeType;
    reusedStorage = true;
  } else {
    const cleanFileName = params.file.name.replace(/[^a-zA-Z0-9._-]/g, '_');
    storagePath = `revisions/${Date.now()}_v${nextVersionNumber}_${cleanFileName}`;

    const { error: uploadError, optimization } = await uploadOptimizedFile(
      supabase,
      storageBucket,
      storagePath,
      params.file
    );

    if (uploadError) throw uploadError;

    fileSize = optimization?.optimizedSize ?? params.file.size;
    mimeType = optimization?.mimeType ?? mimeType;

    const { data: pubData } = supabase.storage.from(storageBucket).getPublicUrl(storagePath);
    fileUrl = pubData?.publicUrl || null;
  }

  // 1. Mark previous versions as not current
  await supabase
    .from('universal_document_versions')
    .update({ is_current: false })
    .eq('document_id', params.documentId);

  // 2. Insert new version
  const { data: verData, error: verError } = await supabase
    .from('universal_document_versions')
    .insert({
      document_id: params.documentId,
      version_number: nextVersionNumber,
      storage_bucket: storageBucket,
      storage_path: storagePath,
      file_url: fileUrl,
      original_file_name: params.file.name,
      file_size: fileSize,
      mime_type: mimeType,
      sha256: sha256,
      change_summary: params.changeSummary || `Version ${nextVersionNumber}`,
      is_current: true,
      uploaded_by: userId,
    })
    .select('id')
    .single();

  if (verError || !verData) throw verError || new Error('Failed to insert revision');

  // 3. Point document current_version_id to this new version
  await supabase
    .from('universal_documents')
    .update({
      current_version_id: verData.id,
      updated_at: new Date().toISOString(),
    })
    .eq('id', params.documentId);

  return {
    versionId: verData.id,
    versionNumber: nextVersionNumber,
    reusedStorage,
  };
}

/**
 * Update document metadata (Product, Make, Specification, Dates, Notes)
 */
export async function updateUniversalDocumentMetadata(
  documentId: string,
  updates: {
    title?: string;
    documentType?: UniversalDocumentType;
    specification?: string | null;
    documentDate?: string | null;
    validUntil?: string | null;
    primaryProductId?: string | null;
    primaryProductSourceId?: string | null;
    manufacturerName?: string | null;
    supplierName?: string | null;
    primaryBatchId?: string | null;
    batchNumber?: string | null;
    notes?: string | null;
  }
): Promise<void> {
  const updatePayload: Record<string, any> = {
    updated_at: new Date().toISOString(),
  };

  if (updates.title !== undefined) updatePayload.title = updates.title;
  if (updates.documentType !== undefined) updatePayload.document_type = updates.documentType;
  if (updates.specification !== undefined) updatePayload.specification = updates.specification;
  if (updates.documentDate !== undefined) updatePayload.document_date = updates.documentDate;
  if (updates.validUntil !== undefined) updatePayload.valid_until = updates.validUntil;
  if (updates.primaryProductId !== undefined)
    updatePayload.primary_product_id = updates.primaryProductId;
  if (updates.primaryProductSourceId !== undefined)
    updatePayload.primary_product_source_id = updates.primaryProductSourceId;
  if (updates.manufacturerName !== undefined)
    updatePayload.manufacturer_name = updates.manufacturerName ? updates.manufacturerName.trim() : null;
  if (updates.supplierName !== undefined)
    updatePayload.supplier_name = updates.supplierName ? updates.supplierName.trim() : null;
  if (updates.primaryBatchId !== undefined) updatePayload.primary_batch_id = updates.primaryBatchId;
  if (updates.batchNumber !== undefined) updatePayload.batch_number = updates.batchNumber;
  if (updates.notes !== undefined) updatePayload.notes = updates.notes;

  const { error } = await supabase
    .from('universal_documents')
    .update(updatePayload)
    .eq('id', documentId);

  if (error) throw error;
}

/**
 * Update document lifecycle (TEMP -> REVIEWED -> BANKED -> ARCHIVED)
 */
export async function updateUniversalDocumentLifecycle(
  documentId: string,
  newStatus: UniversalLifecycleStatus,
  reviewNotes?: string
): Promise<void> {
  const { data: authData } = await supabase.auth.getUser();
  const userId = authData?.user?.id ?? null;

  const payload: Record<string, any> = {
    lifecycle_status: newStatus,
    updated_at: new Date().toISOString(),
    reviewed_by: userId,
    reviewed_at: new Date().toISOString(),
  };

  if (reviewNotes) {
    payload.notes = reviewNotes;
  }

  const { error } = await supabase.from('universal_documents').update(payload).eq('id', documentId);

  if (error) throw error;
}

/**
 * Link an existing universal document to an entity (Product, Make, Batch, Inquiry, Quote, Order)
 * without creating any duplicate file!
 */
export async function linkUniversalDocument(params: {
  documentId: string;
  documentVersionId?: string | null;
  entityType: string;
  entityId: string;
  productId?: string | null;
  productSourceId?: string | null;
  manufacturerName?: string | null;
  supplierName?: string | null;
  batchId?: string | null;
  batchNumber?: string | null;
  notes?: string | null;
  isPrimary?: boolean;
}): Promise<string> {
  const { data: authData } = await supabase.auth.getUser();
  const userId = authData?.user?.id ?? null;

  const { data, error } = await supabase
    .from('universal_document_links')
    .insert({
      document_id: params.documentId,
      document_version_id: params.documentVersionId || null,
      entity_type: params.entityType,
      entity_id: params.entityId,
      product_id: params.productId || null,
      product_source_id: params.productSourceId || null,
      batch_id: params.batchId || null,
      batch_number: params.batchNumber || null,
      notes: params.notes || null,
      is_primary: Boolean(params.isPrimary),
      created_by: userId,
    })
    .select('id')
    .single();

  if (error || !data) throw error || new Error('Failed to link document');
  return data.id;
}

/**
 * Remove an entity link
 */
export async function unlinkUniversalDocument(linkId: string): Promise<void> {
  const { error } = await supabase.from('universal_document_links').delete().eq('id', linkId);

  if (error) throw error;
}

/**
 * Auto-surface approved BANKED documents matching Product, Make, and/or Batch
 * Used in CRM Inquiries, Customer Quotation Drawer, Pricing Desk, and Batches.
 */
export async function findBankedDocumentsForProductMakeBatch(params: {
  productId?: string | null;
  productSourceId?: string | null;
  batchNumber?: string | null;
  documentTypes?: UniversalDocumentType[];
}): Promise<UniversalDocumentRecord[]> {
  if (!params.productId && !params.productSourceId && !params.batchNumber) {
    return [];
  }

  let query = supabase
    .from('vw_universal_document_bank')
    .select('*')
    .eq('lifecycle_status', 'BANKED');

  if (params.productId) {
    query = query.eq('primary_product_id', params.productId);
  }

  if (params.productSourceId) {
    query = query.eq('primary_product_source_id', params.productSourceId);
  }

  if (params.batchNumber) {
    query = query.ilike('batch_number', `%${params.batchNumber}%`);
  }

  if (params.documentTypes && params.documentTypes.length > 0) {
    query = query.in('document_type', params.documentTypes);
  }

  const { data, error } = await query.order('created_at', { ascending: false });
  if (error) {
    console.error('[UniversalDocumentBank] Error auto-surfacing documents:', error);
    return [];
  }

  return (data || []) as UniversalDocumentRecord[];
}

/**
 * Safe document URL resolver: resolves private Supabase storage path into signed URL with caching
 */
export async function resolveDocumentViewUrl(
  bucket: string,
  path: string,
  fileUrl?: string | null
): Promise<string> {
  if (!bucket || !path) {
    return fileUrl || '';
  }

  try {
    const signed = await getSignedUrlCached(bucket, path, 3600);
    if (signed) return signed;
  } catch (err) {
    console.warn('[UniversalDocumentBank] Error generating signed URL:', err);
  }

  return fileUrl || '';
}

/**
 * Safe deletion / archive:
 * If document is BANKED, archivation is enforced instead of hard deletion to protect history.
 */
export async function safeArchiveOrDeleteDocument(
  documentId: string,
  forceDelete = false
): Promise<{ success: boolean; action: 'DELETED' | 'ARCHIVED' }> {
  // Check lifecycle status
  const { data: doc, error: fetchErr } = await supabase
    .from('universal_documents')
    .select('lifecycle_status, current_version_id')
    .eq('id', documentId)
    .single();

  if (fetchErr || !doc) throw fetchErr || new Error('Document not found');

  if (doc.lifecycle_status === 'BANKED' && !forceDelete) {
    // BANKED documents must be archived to protect historical references
    await updateUniversalDocumentLifecycle(documentId, 'ARCHIVED', 'Archived by user');
    return { success: true, action: 'ARCHIVED' };
  }

  // Hard delete permitted for TEMP / ARCHIVED
  const { error: delError } = await supabase
    .from('universal_documents')
    .delete()
    .eq('id', documentId);

  if (delError) throw delError;

  return { success: true, action: 'DELETED' };
}

export interface SafeDeleteDocRefOptions {
  legacyDocId?: string;
  documentId?: string;
  storageBucket?: string;
  storagePath?: string;
  entityType?: string;
  entityId?: string;
}

export interface SafeDeleteDocRefResult {
  action: 'HARD_DELETED' | 'UNLINKED_ONLY' | 'PRESERVED_BANKED' | 'PRESERVED_ARCHIVED' | 'NOOP';
  physicalFileDeleted: boolean;
  documentId?: string;
  reason: string;
}

/**
 * Enforces the exact lifecycle deletion contract:
 * - TEMP with no remaining references: delete the Bank record and physical file.
 * - TEMP with other references: remove only the current reference.
 * - BANKED: preserve the permanent Bank record and physical file.
 * - ARCHIVED: preserve history.
 */
export async function safeDeleteDocumentReference(
  opts: SafeDeleteDocRefOptions
): Promise<SafeDeleteDocRefResult> {
  let uDoc: { id: string; lifecycle_status: UniversalLifecycleStatus } | null = null;
  let legacyDoc: {
    id: string;
    storage_bucket: string | null;
    storage_path: string | null;
    is_permanent: boolean | null;
    lifecycle_status: string | null;
  } | null = null;

  // 1. Resolve records
  if (opts.documentId) {
    const { data } = await supabase
      .from('universal_documents')
      .select('id, lifecycle_status')
      .eq('id', opts.documentId)
      .maybeSingle();
    if (data) uDoc = data as any;
  }

  if (opts.legacyDocId) {
    const { data } = await supabase
      .from('crm_product_documents')
      .select('id, storage_bucket, storage_path, is_permanent, lifecycle_status')
      .eq('id', opts.legacyDocId)
      .maybeSingle();
    if (data) legacyDoc = data;

    if (!uDoc) {
      const { data: mapData } = await supabase
        .from('universal_document_source_map')
        .select('document_id')
        .eq('source_table', 'crm_product_documents')
        .eq('source_id', opts.legacyDocId)
        .maybeSingle();
      if (mapData?.document_id) {
        const { data: mappedDoc } = await supabase
          .from('universal_documents')
          .select('id, lifecycle_status')
          .eq('id', mapData.document_id)
          .maybeSingle();
        if (mappedDoc) uDoc = mappedDoc as any;
      }
    }

    if (!uDoc) {
      const { data: uData } = await supabase
        .from('universal_documents')
        .select('id, lifecycle_status')
        .eq('legacy_source_table', 'crm_product_documents')
        .eq('legacy_source_id', opts.legacyDocId)
        .maybeSingle();
      if (uData) uDoc = uData as any;
    }
  }

  const effectiveStatus: UniversalLifecycleStatus =
    uDoc?.lifecycle_status ||
    (legacyDoc?.lifecycle_status as UniversalLifecycleStatus) ||
    (legacyDoc?.is_permanent ? 'BANKED' : 'TEMP');

  const storageBucket = opts.storageBucket || legacyDoc?.storage_bucket || 'crm-documents';
  const storagePath = opts.storagePath || legacyDoc?.storage_path || null;

  // 2. BANKED CONTRACT: Preserve permanent Bank record and physical file
  if (effectiveStatus === 'BANKED') {
    if (opts.legacyDocId) {
      await supabase.from('crm_product_documents').delete().eq('id', opts.legacyDocId);
    }
    if (opts.entityType && opts.entityId && uDoc?.id) {
      await supabase
        .from('universal_document_links')
        .delete()
        .eq('document_id', uDoc.id)
        .eq('entity_type', opts.entityType)
        .eq('entity_id', opts.entityId);
    }
    return {
      action: 'PRESERVED_BANKED',
      physicalFileDeleted: false,
      documentId: uDoc?.id,
      reason: 'BANKED document: permanent Bank record and physical file strictly preserved.',
    };
  }

  // 3. ARCHIVED CONTRACT: Preserve history
  if (effectiveStatus === 'ARCHIVED') {
    if (opts.legacyDocId) {
      await supabase.from('crm_product_documents').delete().eq('id', opts.legacyDocId);
    }
    if (opts.entityType && opts.entityId && uDoc?.id) {
      await supabase
        .from('universal_document_links')
        .delete()
        .eq('document_id', uDoc.id)
        .eq('entity_type', opts.entityType)
        .eq('entity_id', opts.entityId);
    }
    return {
      action: 'PRESERVED_ARCHIVED',
      physicalFileDeleted: false,
      documentId: uDoc?.id,
      reason: 'ARCHIVED document: historical record and physical file strictly preserved.',
    };
  }

  // 4. TEMP CONTRACT: Count remaining references across links, crm, and versions
  let otherLinksCount = 0;
  if (uDoc?.id) {
    let linkQuery = supabase
      .from('universal_document_links')
      .select('id', { count: 'exact', head: true })
      .eq('document_id', uDoc.id);

    if (opts.entityId) {
      linkQuery = linkQuery.neq('entity_id', opts.entityId);
    }
    const { count } = await linkQuery;
    otherLinksCount = count || 0;
  }

  let otherCrmCount = 0;
  if (storagePath) {
    let crmQuery = supabase
      .from('crm_product_documents')
      .select('id', { count: 'exact', head: true })
      .eq('storage_path', storagePath);

    if (opts.legacyDocId) {
      crmQuery = crmQuery.neq('id', opts.legacyDocId);
    }
    const { count } = await crmQuery;
    otherCrmCount = count || 0;
  }

  let otherVersionCount = 0;
  if (storagePath && uDoc?.id) {
    const { count } = await supabase
      .from('universal_document_versions')
      .select('id', { count: 'exact', head: true })
      .eq('storage_path', storagePath)
      .neq('document_id', uDoc.id);
    otherVersionCount = count || 0;
  }

  let otherSourceMapCount = 0;
  if (uDoc?.id) {
    let mapQuery = supabase
      .from('universal_document_source_map')
      .select('id', { count: 'exact', head: true })
      .eq('document_id', uDoc.id);
    if (opts.legacyDocId) {
      mapQuery = mapQuery.neq('source_id', opts.legacyDocId);
    }
    const { count } = await mapQuery;
    otherSourceMapCount = count || 0;
  }

  const totalOtherReferences = otherLinksCount + otherCrmCount + otherVersionCount + otherSourceMapCount;

  // Case 4A: TEMP with other references -> remove only current reference
  if (totalOtherReferences > 0) {
    if (opts.legacyDocId) {
      await supabase.from('crm_product_documents').delete().eq('id', opts.legacyDocId);
    }
    if (opts.entityType && opts.entityId && uDoc?.id) {
      await supabase
        .from('universal_document_links')
        .delete()
        .eq('document_id', uDoc.id)
        .eq('entity_type', opts.entityType)
        .eq('entity_id', opts.entityId);
    }
    return {
      action: 'UNLINKED_ONLY',
      physicalFileDeleted: false,
      documentId: uDoc?.id,
      reason: `TEMP document has ${totalOtherReferences} other reference(s): current reference unlinked, physical file preserved.`,
    };
  }

  // Case 4B: TEMP with no remaining references -> delete Bank record and physical file
  if (opts.legacyDocId) {
    await supabase.from('crm_product_documents').delete().eq('id', opts.legacyDocId);
  }
  if (uDoc?.id) {
    await supabase.from('universal_document_versions').delete().eq('document_id', uDoc.id);
    await supabase.from('universal_documents').delete().eq('id', uDoc.id);
  }

  let fileRemoved = false;
  if (storagePath) {
    invalidateSignedUrl(storageBucket, storagePath);
    const { error: remErr } = await supabase.storage
      .from(storageBucket)
      .remove([storagePath]);
    if (!remErr) fileRemoved = true;
  }

  return {
    action: 'HARD_DELETED',
    physicalFileDeleted: fileRemoved,
    documentId: uDoc?.id,
    reason: 'TEMP document with no remaining references: Bank record and physical file deleted.',
  };
}
