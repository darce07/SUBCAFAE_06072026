import { supabase } from "../lib/supabase";
import { getSupabaseErrorMessage } from "../lib/supabase-error";
import { mockDocumentos } from "../mocks/supabase-data";
import {
  BACKUP_FOLDER_MODES,
  buildDirectBackupPlan,
  type BackupFolderMode,
  type DirectBackupAnexoSource,
  type DirectBackupDocumentoSource,
  type DirectBackupFileTask,
  type DirectBackupPlan,
} from "../lib/direct-backup-paths";
import {
  buildCsvIndex,
  buildOfflineHtmlSearcher,
  type TaskOutcome,
} from "../lib/direct-backup-index";

const DOCUMENTOS_BUCKET = "documentos";
const MANIFEST_FILENAME = "_sigdaf_manifiesto.json";
const CSV_INDEX_FILENAME = "00_INDICE_GENERAL.csv";
const HTML_SEARCHER_FILENAME = "00_CONSULTAR_ARCHIVOS.html";

const DB_CHUNK_SIZE = 1000;
const ANEXO_IN_BATCH_SIZE = 150;
const SIGN_BATCH_SIZE = 40;
const DOWNLOAD_CONCURRENCY = 3;
const MAX_ATTEMPTS = 4;
const FILE_FETCH_TIMEOUT_MS = 90_000;
const MANIFEST_FLUSH_EVERY = 15;

export type WritableDirectoryHandle = FileSystemDirectoryHandle & {
  queryPermission?: (descriptor?: { mode?: "read" | "readwrite" }) => Promise<PermissionState>;
  requestPermission?: (descriptor?: { mode?: "read" | "readwrite" }) => Promise<PermissionState>;
};

export interface DirectBackupScope {
  anio?: number | null;
  categoriaId?: string | null;
  archivadorId?: string | null;
  includeAnexos: boolean;
  includeIndices: boolean;
  mode: BackupFolderMode;
}

export interface DirectBackupFailedItem {
  task: DirectBackupFileTask;
  error: string;
  attempts: number;
  permanent: boolean;
}

export type DirectBackupPhase =
  | "idle"
  | "cataloging"
  | "downloading"
  | "paused"
  | "writing_index"
  | "completed"
  | "cancelled"
  | "error";

export interface DirectBackupProgress {
  phase: DirectBackupPhase;
  message: string;
  documentCount: number;
  documentsWithAnexos: number;
  totalFiles: number;
  completedFiles: number;
  skippedFiles: number;
  failedFiles: number;
  retryingCount: number;
  bytesDownloaded: number;
  startedAtMs: number;
  updatedAtMs: number;
  sessionProcessed: number;
  activeFiles: string[];
  failedItems: DirectBackupFailedItem[];
}

export interface DirectBackupController {
  pause: () => void;
  resume: () => void;
  cancel: () => void;
  isPaused: () => boolean;
  isCancelled: () => boolean;
  waitIfPaused: () => Promise<void>;
  getAbortSignal: () => AbortSignal;
}

export function createDirectBackupController(): DirectBackupController {
  let paused = false;
  let cancelled = false;
  const abortController = new AbortController();
  let resumeResolvers: Array<() => void> = [];

  const wakeAll = () => {
    const callbacks = resumeResolvers;
    resumeResolvers = [];
    callbacks.forEach((resolve) => resolve());
  };

  return {
    pause: () => {
      if (!cancelled) paused = true;
    },
    resume: () => {
      paused = false;
      wakeAll();
    },
    cancel: () => {
      cancelled = true;
      paused = false;
      abortController.abort();
      wakeAll();
    },
    isPaused: () => paused,
    isCancelled: () => cancelled,
    waitIfPaused: () => {
      if (!paused || cancelled) return Promise.resolve();
      return new Promise<void>((resolve) => {
        resumeResolvers.push(resolve);
      });
    },
    getAbortSignal: () => abortController.signal,
  };
}

export function isDirectBackupSupported(): boolean {
  return typeof window !== "undefined" && typeof window.showDirectoryPicker === "function";
}

export async function pickDestinationDirectory(): Promise<WritableDirectoryHandle | null> {
  if (!isDirectBackupSupported() || !window.showDirectoryPicker) {
    throw new Error("Tu navegador no permite guardar carpetas directamente. Abre SIGDAF en Google Chrome o Microsoft Edge.");
  }
  try {
    return await window.showDirectoryPicker({
      id: "sigdaf-respaldo-disco",
      mode: "readwrite",
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") {
      return null;
    }
    if (error instanceof DOMException && error.name === "SecurityError") {
      throw new Error(
        "El navegador bloqueó el acceso a esa ubicación protegida del sistema. Elige un disco externo o una carpeta como Documentos o Escritorio.",
        { cause: error },
      );
    }
    throw new Error(
      error instanceof Error ? error.message : "No se pudo seleccionar la carpeta de destino.",
      { cause: error },
    );
  }
}

export async function ensureReadWritePermission(handle: WritableDirectoryHandle): Promise<void> {
  if (typeof handle.queryPermission === "function") {
    const current = await handle.queryPermission({ mode: "readwrite" });
    if (current === "granted") return;
  }
  if (typeof handle.requestPermission === "function") {
    const requested = await handle.requestPermission({ mode: "readwrite" });
    if (requested === "granted") return;
    throw new Error("Se necesita permiso de escritura en la carpeta elegida para guardar el respaldo.");
  }
}

interface RawDocumentoRow {
  id: string;
  codigo_documento: string;
  fecha_documento: string;
  anio: number;
  mes: number;
  titulo: string;
  descripcion: string | null;
  archivo_path: string | null;
  extension: string | null;
  monto: number;
  categoria?: { nombre?: string | null } | null;
  archivador?: { nombre?: string | null } | null;
  entidad?: { nombre?: string | null; tipo_documento?: string | null; numero_documento?: string | null } | null;
  estado?: { nombre?: string | null } | null;
  tipo_movimiento?: { nombre?: string | null } | null;
  tipo_operacion?: { nombre?: string | null } | null;
  tipo_categoria?: { nombre?: string | null } | null;
}

interface RawAnexoRow {
  id: string;
  documento_id: string;
  titulo: string;
  nombre_archivo: string;
  descripcion: string | null;
  archivo_path: string;
  extension: string | null;
  size_bytes: number;
  created_at: string;
  tipo_anexo?: { nombre?: string | null } | null;
}

function formatEntidadDocumento(entidad?: RawDocumentoRow["entidad"]): string | null {
  if (!entidad?.numero_documento) return null;
  return entidad.tipo_documento ? `${entidad.tipo_documento} ${entidad.numero_documento}` : entidad.numero_documento;
}

export async function fetchDirectBackupPlan(
  scope: DirectBackupScope,
  onStatus?: (message: string) => void,
  signal?: AbortSignal,
): Promise<DirectBackupPlan> {
  if (!supabase) {
    onStatus?.("Cargando documentos de demostración...");
    const filtered = mockDocumentos.filter((doc) =>
      doc.activo !== false
      && (!scope.anio || doc.anio === scope.anio)
      && (!scope.categoriaId || doc.categoria_id === scope.categoriaId)
      && (!scope.archivadorId || doc.archivador_id === scope.archivadorId),
    );
    const docs: DirectBackupDocumentoSource[] = filtered.map((doc) => ({
      id: doc.id,
      codigo_documento: doc.codigo_documento,
      fecha_documento: doc.fecha_documento,
      anio: doc.anio,
      mes: doc.mes,
      titulo: doc.titulo,
      descripcion: doc.descripcion ?? null,
      archivo_path: doc.archivo_path ?? null,
      extension: doc.extension ?? null,
      monto: Number(doc.monto || 0),
      categoria_nombre: doc.categoria?.nombre ?? "Sin categoría",
      archivador_nombre: doc.archivador?.nombre ?? null,
      entidad_nombre: doc.entidad?.nombre ?? null,
      entidad_documento: doc.entidad?.numero_documento ?? null,
      estado_nombre: doc.estado?.nombre ?? "Sin estado",
      tipo_movimiento_nombre: doc.tipo_movimiento?.nombre ?? null,
      tipo_operacion_nombre: doc.tipo_operacion?.nombre ?? null,
      tipo_categoria_nombre: doc.tipo_categoria?.nombre ?? null,
    }));
    return buildDirectBackupPlan(docs, new Map(), { mode: scope.mode, includeAnexos: scope.includeAnexos });
  }

  const selectDocs = `
    id, codigo_documento, fecha_documento, anio, mes, titulo, descripcion,
    archivo_path, extension, monto,
    categoria:catalogo_categorias(nombre),
    archivador:catalogo_archivadores(nombre),
    entidad:entidades(nombre, tipo_documento, numero_documento),
    estado:catalogo_estado_documento(nombre),
    tipo_movimiento:catalogo_tipo_movimiento(nombre),
    tipo_operacion:catalogo_tipo_operacion(nombre),
    tipo_categoria:catalogo_tipo_categoria(nombre)
  `;

  const documents: DirectBackupDocumentoSource[] = [];
  let from = 0;

  while (true) {
    if (signal?.aborted) throw new DOMException("Operación cancelada.", "AbortError");
    onStatus?.(`Consultando documentos en SIGDAF (${documents.length.toLocaleString("es-PE")} leídos)...`);

    let query = supabase
      .from("documentos")
      .select(selectDocs)
      .eq("activo", true)
      .order("fecha_documento", { ascending: true })
      .order("id", { ascending: true })
      .range(from, from + DB_CHUNK_SIZE - 1);

    if (scope.anio) query = query.eq("anio", scope.anio);
    if (scope.categoriaId) query = query.eq("categoria_id", scope.categoriaId);
    if (scope.archivadorId) query = query.eq("archivador_id", scope.archivadorId);

    const { data, error } = await query;
    if (error) throw new Error(getSupabaseErrorMessage(error, "No se pudieron consultar los documentos para el respaldo."));

    const rows = (data ?? []) as unknown as RawDocumentoRow[];
    for (const row of rows) {
      documents.push({
        id: row.id,
        codigo_documento: row.codigo_documento,
        fecha_documento: row.fecha_documento,
        anio: row.anio,
        mes: row.mes,
        titulo: row.titulo,
        descripcion: row.descripcion ?? null,
        archivo_path: row.archivo_path ?? null,
        extension: row.extension ?? null,
        monto: Number(row.monto || 0),
        categoria_nombre: row.categoria?.nombre ?? "Sin categoría",
        archivador_nombre: row.archivador?.nombre ?? null,
        entidad_nombre: row.entidad?.nombre ?? null,
        entidad_documento: formatEntidadDocumento(row.entidad),
        estado_nombre: row.estado?.nombre ?? "Sin estado",
        tipo_movimiento_nombre: row.tipo_movimiento?.nombre ?? null,
        tipo_operacion_nombre: row.tipo_operacion?.nombre ?? null,
        tipo_categoria_nombre: row.tipo_categoria?.nombre ?? null,
      });
    }

    if (rows.length < DB_CHUNK_SIZE) break;
    from += DB_CHUNK_SIZE;
  }

  const anexosByDocId = new Map<string, DirectBackupAnexoSource[]>();

  if (scope.includeAnexos && documents.length > 0) {
    const docIdSet = new Set(documents.map((doc) => doc.id));
    const selectAnexos = `
      id, documento_id, titulo, nombre_archivo, descripcion,
      archivo_path, extension, size_bytes, created_at,
      tipo_anexo:catalogo_tipo_anexo(nombre)
    `;

    const hasFilters = Boolean(scope.anio || scope.categoriaId || scope.archivadorId);
    const pushAnexo = (row: RawAnexoRow) => {
      if (!docIdSet.has(row.documento_id)) return;
      const list = anexosByDocId.get(row.documento_id) ?? [];
      list.push({
        id: row.id,
        documento_id: row.documento_id,
        titulo: row.titulo,
        nombre_archivo: row.nombre_archivo,
        descripcion: row.descripcion ?? null,
        archivo_path: row.archivo_path,
        extension: row.extension ?? null,
        size_bytes: Number(row.size_bytes || 0),
        tipo_anexo_nombre: row.tipo_anexo?.nombre ?? "Anexo",
        created_at: row.created_at,
      });
      anexosByDocId.set(row.documento_id, list);
    };

    if (hasFilters && documents.length <= 2000) {
      const ids = documents.map((doc) => doc.id);
      for (let start = 0; start < ids.length; start += ANEXO_IN_BATCH_SIZE) {
        if (signal?.aborted) throw new DOMException("Operación cancelada.", "AbortError");
        onStatus?.(`Consultando anexos (${Math.min(start + ANEXO_IN_BATCH_SIZE, ids.length)}/${ids.length} documentos)...`);
        const batchIds = ids.slice(start, start + ANEXO_IN_BATCH_SIZE);
        const { data, error } = await supabase
          .from("documento_anexos")
          .select(selectAnexos)
          .eq("activo", true)
          .in("documento_id", batchIds)
          .order("created_at", { ascending: true })
          .order("id", { ascending: true });
        if (error) throw new Error(getSupabaseErrorMessage(error, "No se pudieron consultar los anexos."));
        ((data ?? []) as unknown as RawAnexoRow[]).forEach(pushAnexo);
      }
    } else {
      let anexoFrom = 0;
      let totalLeidos = 0;
      while (true) {
        if (signal?.aborted) throw new DOMException("Operación cancelada.", "AbortError");
        onStatus?.(`Consultando anexos en SIGDAF (${totalLeidos.toLocaleString("es-PE")} leídos)...`);
        const { data, error } = await supabase
          .from("documento_anexos")
          .select(selectAnexos)
          .eq("activo", true)
          .order("created_at", { ascending: true })
          .order("id", { ascending: true })
          .range(anexoFrom, anexoFrom + DB_CHUNK_SIZE - 1);
        if (error) throw new Error(getSupabaseErrorMessage(error, "No se pudieron consultar los anexos."));
        const rows = (data ?? []) as unknown as RawAnexoRow[];
        rows.forEach(pushAnexo);
        totalLeidos += rows.length;
        if (rows.length < DB_CHUNK_SIZE) break;
        anexoFrom += DB_CHUNK_SIZE;
      }
    }
  }

  onStatus?.("Armando estructura de carpetas y plan de descarga...");
  return buildDirectBackupPlan(documents, anexosByDocId, {
    mode: scope.mode,
    includeAnexos: scope.includeAnexos,
  });
}

// --- Escritura y manifiesto en disco ----------------------------------------

interface BackupManifest {
  version: 1;
  rootFolderName: string;
  folderMode: BackupFolderMode;
  updatedAt: string;
  completed: Record<string, { storagePath: string; size: number }>;
}

async function readManifest(rootHandle: FileSystemDirectoryHandle): Promise<BackupManifest | null> {
  try {
    const fileHandle = await rootHandle.getFileHandle(MANIFEST_FILENAME);
    const file = await fileHandle.getFile();
    const parsed = JSON.parse(await file.text()) as BackupManifest;
    if (parsed && parsed.version === 1 && parsed.completed && typeof parsed.completed === "object") {
      return parsed;
    }
  } catch {
    // Primer respaldo en esta carpeta o manifiesto no existente.
  }
  return null;
}

async function writeTextFile(dirHandle: FileSystemDirectoryHandle, fileName: string, content: string): Promise<void> {
  const fileHandle = await dirHandle.getFileHandle(fileName, { create: true });
  const writable = await fileHandle.createWritable();
  try {
    await writable.write(content);
    await writable.close();
  } catch (error) {
    try { await writable.abort(); } catch { /* ignore */ }
    throw error;
  }
}

class DirectoryHandleCache {
  private readonly cache = new Map<string, Promise<FileSystemDirectoryHandle>>();
  private readonly root: FileSystemDirectoryHandle;

  constructor(root: FileSystemDirectoryHandle) {
    this.root = root;
  }

  getDirectory(segments: string[]): Promise<FileSystemDirectoryHandle> {
    if (segments.length === 0) return Promise.resolve(this.root);
    const key = segments.join("/");
    const existing = this.cache.get(key);
    if (existing) return existing;

    const promise = (async () => {
      const parent = await this.getDirectory(segments.slice(0, -1));
      const leaf = segments[segments.length - 1];
      return parent.getDirectoryHandle(leaf, { create: true });
    })();
    this.cache.set(key, promise);
    promise.catch(() => this.cache.delete(key));
    return promise;
  }

  async findExistingDirectory(segments: string[]): Promise<FileSystemDirectoryHandle | null> {
    let current = this.root;
    for (const seg of segments) {
      try {
        current = await current.getDirectoryHandle(seg);
      } catch {
        return null;
      }
    }
    return current;
  }
}

async function isFileAlreadyDownloaded(
  dirCache: DirectoryHandleCache,
  task: DirectBackupFileTask,
  manifest: BackupManifest,
): Promise<{ exists: boolean; size: number }> {
  try {
    const dir = await dirCache.findExistingDirectory(task.folderSegments);
    if (!dir) return { exists: false, size: 0 };
    const fileHandle = await dir.getFileHandle(task.fileName);
    const file = await fileHandle.getFile();
    if (file.size <= 0) return { exists: false, size: 0 };

    const record = manifest.completed[task.relativePath];
    if (record) {
      // Si el archivo cambió en SIGDAF (otra ruta en Storage), se vuelve a bajar.
      if (record.storagePath !== task.storagePath) return { exists: false, size: 0 };
      if (record.size > 0 && record.size !== file.size) return { exists: false, size: 0 };
      return { exists: true, size: file.size };
    }

    // Si no estaba en el manifiesto (por ejemplo, corte de luz justo antes de
    // volcar el manifiesto), `createWritable` garantiza escritura atómica al
    // cerrar: si el tamaño coincide (o es > 0 en documento principal), lo damos
    // por descargado y lo registramos en el manifiesto.
    if (task.expectedSize && file.size !== task.expectedSize) {
      return { exists: false, size: 0 };
    }
    manifest.completed[task.relativePath] = { storagePath: task.storagePath, size: file.size };
    return { exists: true, size: file.size };
  } catch {
    return { exists: false, size: 0 };
  }
}

function isNotFoundError(status: number | null, message: string): boolean {
  if (status === 404) return true;
  const lower = message.toLowerCase();
  return lower.includes("not found") || lower.includes("object not found") || lower.includes("no such");
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException("Operación cancelada.", "AbortError"));
      return;
    }
    const timer = window.setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      window.clearTimeout(timer);
      reject(new DOMException("Operación cancelada.", "AbortError"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function fetchAndWriteOneFile(
  url: string,
  dirCache: DirectoryHandleCache,
  task: DirectBackupFileTask,
  parentSignal: AbortSignal,
  onBytes: (delta: number) => void,
): Promise<number> {
  const timeoutController = new AbortController();
  const onParentAbort = () => timeoutController.abort();
  parentSignal.addEventListener("abort", onParentAbort, { once: true });
  const timeoutId = window.setTimeout(() => timeoutController.abort(), FILE_FETCH_TIMEOUT_MS);

  try {
    const response = await fetch(url, {
      cache: "no-store",
      signal: timeoutController.signal,
    });
    if (!response.ok) {
      const err = new Error(`HTTP ${response.status} al descargar el archivo.`);
      (err as Error & { httpStatus?: number }).httpStatus = response.status;
      throw err;
    }

    const dirHandle = await dirCache.getDirectory(task.folderSegments);
    const fileHandle = await dirHandle.getFileHandle(task.fileName, { create: true });
    const writable = await fileHandle.createWritable();

    let totalBytes = 0;
    try {
      if (response.body) {
        const reader = response.body.getReader();
        while (true) {
          if (parentSignal.aborted) {
            await reader.cancel();
            throw new DOMException("Operación cancelada.", "AbortError");
          }
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.byteLength > 0) {
            await writable.write(value);
            totalBytes += value.byteLength;
            onBytes(value.byteLength);
          }
        }
      } else {
        const blob = await response.blob();
        await writable.write(blob);
        totalBytes = blob.size;
        onBytes(blob.size);
      }
      await writable.close();
      return totalBytes;
    } catch (writeError) {
      try { await writable.abort(); } catch { /* ignore */ }
      throw writeError;
    }
  } finally {
    window.clearTimeout(timeoutId);
    parentSignal.removeEventListener("abort", onParentAbort);
  }
}

async function writeDemoPlaceholderFile(
  dirCache: DirectoryHandleCache,
  task: DirectBackupFileTask,
): Promise<number> {
  const dirHandle = await dirCache.getDirectory(task.folderSegments);
  const content = `Archivo de demostración SIGDAF\nCódigo: ${task.codigoDocumento}\nRuta original: ${task.storagePath}\n`;
  await writeTextFile(dirHandle, task.fileName, content);
  return new TextEncoder().encode(content).byteLength;
}

async function signStoragePaths(paths: string[]): Promise<Map<string, { url: string | null; error: string | null }>> {
  const result = new Map<string, { url: string | null; error: string | null }>();
  if (!supabase || paths.length === 0) return result;

  const { data, error } = await supabase.storage.from(DOCUMENTOS_BUCKET).createSignedUrls(paths, 900);
  if (error) {
    // Fallback a firma individual dentro de cada reintento.
    for (const path of paths) result.set(path, { url: null, error: error.message });
    return result;
  }

  for (const item of data ?? []) {
    if (item.path) {
      result.set(item.path, {
        url: item.signedUrl || null,
        error: item.error || null,
      });
    }
  }
  return result;
}

async function signSingleStoragePath(storagePath: string): Promise<string> {
  if (!supabase) return "";
  const { data, error } = await supabase.storage.from(DOCUMENTOS_BUCKET).createSignedUrl(storagePath, 300);
  if (error || !data?.signedUrl) {
    throw new Error(error ? getSupabaseErrorMessage(error, "No se pudo firmar la descarga.") : "No se obtuvo enlace de descarga.");
  }
  return data.signedUrl;
}

export interface RunDirectBackupParams {
  destinationHandle: WritableDirectoryHandle;
  rootFolderName: string;
  plan: DirectBackupPlan;
  tasksToRun: DirectBackupFileTask[];
  previousOutcomes?: Map<string, TaskOutcome>;
  previousSkipped?: number;
  previousCompleted?: number;
  scope: DirectBackupScope;
  scopeDescription: string;
  generatedBy: string;
  controller: DirectBackupController;
  onProgress: (progress: DirectBackupProgress) => void;
}

export interface RunDirectBackupResult {
  progress: DirectBackupProgress;
  outcomes: Map<string, TaskOutcome>;
}

interface WakeLockSentinelLike {
  release: () => Promise<void>;
}

export async function runDirectBackupDownload(params: RunDirectBackupParams): Promise<RunDirectBackupResult> {
  const {
    destinationHandle,
    rootFolderName,
    plan,
    tasksToRun,
    scope,
    scopeDescription,
    generatedBy,
    controller,
    onProgress,
  } = params;

  await ensureReadWritePermission(destinationHandle);

  const rootHandle = await destinationHandle.getDirectoryHandle(rootFolderName, { create: true });
  const dirCache = new DirectoryHandleCache(rootHandle);

  const existingManifest = await readManifest(rootHandle);
  const manifest: BackupManifest = existingManifest ?? {
    version: 1,
    rootFolderName,
    folderMode: scope.mode,
    updatedAt: new Date().toISOString(),
    completed: {},
  };

  const outcomes = new Map<string, TaskOutcome>(params.previousOutcomes ?? []);
  for (const task of tasksToRun) {
    if (!outcomes.has(task.id)) outcomes.set(task.id, "pending");
  }

  let completedFiles = params.previousCompleted ?? 0;
  let skippedFiles = params.previousSkipped ?? 0;
  let sessionProcessed = 0;
  let retryingCount = 0;
  let bytesDownloaded = 0;
  let writesSinceFlush = 0;
  const startedAtMs = Date.now();
  const activeSet = new Set<string>();
  const failedItems: DirectBackupFailedItem[] = [];

  let manifestWriteChain = Promise.resolve();
  const flushManifest = () => {
    manifest.updatedAt = new Date().toISOString();
    const snapshot = JSON.stringify(manifest, null, 2);
    manifestWriteChain = manifestWriteChain
      .then(() => writeTextFile(rootHandle, MANIFEST_FILENAME, snapshot))
      .catch(() => { /* no bloquear la descarga si falla el manifiesto */ });
    return manifestWriteChain;
  };

  const emitProgress = (phase: DirectBackupPhase, message: string) => {
    onProgress({
      phase,
      message,
      documentCount: plan.documentCount,
      documentsWithAnexos: plan.documentsWithAnexos,
      totalFiles: plan.tasks.length,
      completedFiles,
      skippedFiles,
      failedFiles: failedItems.length,
      retryingCount,
      bytesDownloaded,
      startedAtMs,
      updatedAtMs: Date.now(),
      sessionProcessed,
      activeFiles: Array.from(activeSet),
      failedItems: [...failedItems],
    });
  };

  // Mantener pantalla/equipo despierto si el navegador soporta Wake Lock.
  let wakeLock: WakeLockSentinelLike | null = null;
  try {
    const navWithWakeLock = navigator as Navigator & {
      wakeLock?: { request: (type: "screen") => Promise<WakeLockSentinelLike> };
    };
    if (navWithWakeLock.wakeLock) {
      wakeLock = await navWithWakeLock.wakeLock.request("screen");
    }
  } catch {
    // Algunos equipos o políticas no otorgan Wake Lock; se continúa normal.
  }

  const abortSignal = controller.getAbortSignal();

  try {
    emitProgress("downloading", "Preparando verificación de archivos existentes...");

    for (let batchStart = 0; batchStart < tasksToRun.length; batchStart += SIGN_BATCH_SIZE) {
      if (controller.isCancelled()) break;
      if (controller.isPaused()) {
        await flushManifest();
        emitProgress("paused", "Descarga en pausa. Puedes reanudar en cualquier momento.");
        await controller.waitIfPaused();
        if (controller.isCancelled()) break;
        emitProgress("downloading", "Reanudando descarga...");
      }

      const batch = tasksToRun.slice(batchStart, batchStart + SIGN_BATCH_SIZE);
      const pendingInBatch: DirectBackupFileTask[] = [];

      // 1) Revisar qué archivos del lote ya están íntegros en el disco (reanudación).
      for (const task of batch) {
        if (controller.isCancelled()) break;
        const check = await isFileAlreadyDownloaded(dirCache, task, manifest);
        if (check.exists) {
          outcomes.set(task.id, "skipped");
          skippedFiles += 1;
        } else {
          pendingInBatch.push(task);
        }
      }

      if (controller.isCancelled()) break;
      if (pendingInBatch.length === 0) {
        emitProgress("downloading", "Saltando archivos ya descargados en la carpeta destino...");
        continue;
      }

      // 2) Firmar enlaces del lote en una sola petición (si hay Supabase).
      const uniquePaths = Array.from(new Set(pendingInBatch.map((t) => t.storagePath)));
      const signedMap = supabase
        ? await signStoragePaths(uniquePaths)
        : new Map<string, { url: string | null; error: string | null }>();

      // 3) Procesar lote con concurrencia controlada y reintentos automáticos.
      const queue = [...pendingInBatch];
      const runWorker = async () => {
        while (queue.length > 0) {
          if (controller.isCancelled()) return;
          if (controller.isPaused()) {
            await flushManifest();
            emitProgress("paused", "Descarga en pausa. Puedes reanudar en cualquier momento.");
            await controller.waitIfPaused();
            if (controller.isCancelled()) return;
            emitProgress("downloading", "Reanudando descarga...");
          }

          const task = queue.shift();
          if (!task) return;

          activeSet.add(task.fileName);
          emitProgress("downloading", `Descargando ${task.codigoDocumento}...`);

          let success = false;
          let lastError = "Error desconocido al descargar.";
          let permanent = false;
          let attempts = 0;

          for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
            if (controller.isCancelled()) break;
            attempts = attempt;
            try {
              let writtenBytes = 0;
              if (!supabase) {
                writtenBytes = await writeDemoPlaceholderFile(dirCache, task);
                bytesDownloaded += writtenBytes;
              } else {
                let url: string | null = null;
                if (attempt === 1) {
                  const batchSigned = signedMap.get(task.storagePath);
                  if (batchSigned?.url) {
                    url = batchSigned.url;
                  } else if (batchSigned?.error && isNotFoundError(null, batchSigned.error)) {
                    permanent = true;
                    throw new Error("El archivo no existe en el almacenamiento de Supabase.");
                  }
                }
                if (!url) {
                  url = await signSingleStoragePath(task.storagePath);
                }

                writtenBytes = await fetchAndWriteOneFile(url, dirCache, task, abortSignal, (delta) => {
                  bytesDownloaded += delta;
                });
              }

              manifest.completed[task.relativePath] = {
                storagePath: task.storagePath,
                size: writtenBytes,
              };
              outcomes.set(task.id, "ok");
              completedFiles += 1;
              sessionProcessed += 1;
              writesSinceFlush += 1;
              success = true;
              break;
            } catch (error) {
              if (controller.isCancelled() || (error instanceof DOMException && error.name === "AbortError" && abortSignal.aborted)) {
                break;
              }
              const httpStatus = (error as { httpStatus?: number } | null)?.httpStatus ?? null;
              lastError = error instanceof Error ? error.message : "No se pudo descargar el archivo.";
              if (isNotFoundError(httpStatus, lastError)) {
                permanent = true;
                lastError = "El archivo no fue encontrado en el almacenamiento.";
                break;
              }
              if (attempt < MAX_ATTEMPTS) {
                retryingCount += 1;
                emitProgress(
                  "downloading",
                  `Reintentando ${task.fileName} (intento ${attempt + 1}/${MAX_ATTEMPTS})...`,
                );
                const backoffMs = Math.min(8000, 1200 * Math.pow(2, attempt - 1));
                try {
                  await sleep(backoffMs, abortSignal);
                } catch {
                  break;
                }
              }
            }
          }

          activeSet.delete(task.fileName);

          if (!success && !controller.isCancelled()) {
            outcomes.set(task.id, "failed");
            sessionProcessed += 1;
            failedItems.push({ task, error: lastError, attempts, permanent });
          }

          if (writesSinceFlush >= MANIFEST_FLUSH_EVERY) {
            writesSinceFlush = 0;
            void flushManifest();
          }

          emitProgress(
            controller.isPaused() ? "paused" : "downloading",
            `Procesados ${(completedFiles + skippedFiles + failedItems.length).toLocaleString("es-PE")} de ${plan.tasks.length.toLocaleString("es-PE")} archivos...`,
          );
        }
      };

      const workerCount = Math.min(DOWNLOAD_CONCURRENCY, pendingInBatch.length);
      await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
    }

    await flushManifest();

    // Generar índice CSV + buscador offline HTML incluso si se canceló o hubo
    // fallidos parciales, reflejando exactamente qué quedó listo en el disco.
    if (scope.includeIndices && plan.entries.length > 0) {
      emitProgress("writing_index", "Generando índice Excel (.csv) y buscador offline (.html)...");
      const modeLabel = BACKUP_FOLDER_MODES.find((item) => item.id === scope.mode)?.label ?? scope.mode;
      const filesReady = Array.from(outcomes.values()).filter((v) => v === "ok" || v === "skipped").length;
      const filesFailedCount = Array.from(outcomes.values()).filter((v) => v === "failed").length;

      const csvContent = buildCsvIndex(plan.entries, outcomes);
      const htmlContent = buildOfflineHtmlSearcher(plan.entries, outcomes, {
        rootFolderName,
        folderModeLabel: modeLabel,
        folderMode: scope.mode,
        generatedAtIso: new Date().toISOString(),
        generatedBy,
        scopeDescription,
        totalFilesPlanned: plan.tasks.length,
        filesReady,
        filesFailed: filesFailedCount,
      });

      await writeTextFile(rootHandle, CSV_INDEX_FILENAME, csvContent);
      await writeTextFile(rootHandle, HTML_SEARCHER_FILENAME, htmlContent);
    }

    const finalPhase: DirectBackupPhase = controller.isCancelled() ? "cancelled" : "completed";
    const finalMessage = controller.isCancelled()
      ? "Descarga detenida. Lo ya guardado permanece en el disco y podrás reanudar después."
      : failedItems.length === 0
        ? `Respaldo completo guardado dentro de "${rootFolderName}".`
        : `Descarga finalizada con ${failedItems.length} archivo(s) con error. Puedes reintentar solo los fallidos.`;

    const finalProgress: DirectBackupProgress = {
      phase: finalPhase,
      message: finalMessage,
      documentCount: plan.documentCount,
      documentsWithAnexos: plan.documentsWithAnexos,
      totalFiles: plan.tasks.length,
      completedFiles,
      skippedFiles,
      failedFiles: failedItems.length,
      retryingCount,
      bytesDownloaded,
      startedAtMs,
      updatedAtMs: Date.now(),
      sessionProcessed,
      activeFiles: [],
      failedItems: [...failedItems],
    };
    onProgress(finalProgress);
    return { progress: finalProgress, outcomes };
  } finally {
    if (wakeLock) {
      try { await wakeLock.release(); } catch { /* ignore */ }
    }
  }
}
