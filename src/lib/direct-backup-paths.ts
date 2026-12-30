export type BackupFolderMode =
  | "anio_categoria"
  | "anio_archivador"
  | "archivador_anio"
  | "anio_mes_categoria";

export interface BackupFolderModeOption {
  id: BackupFolderMode;
  label: string;
  tag?: string;
  description: string;
  pattern: string;
}

export const BACKUP_FOLDER_MODES: BackupFolderModeOption[] = [
  {
    id: "anio_categoria",
    label: "Año / Categoría",
    tag: "Recomendado",
    description: "Agrupa por ejercicio fiscal y tipo de documento. Todos los documentos tienen ambos datos, ideal para sustentaciones.",
    pattern: "2025 / Comprobantes de Pago / ...",
  },
  {
    id: "anio_archivador",
    label: "Año / Archivador",
    tag: "Espejo físico",
    description: "Replica los archivadores físicos por año. Los que no tienen archivador van a 'Sin archivador' ordenados por categoría.",
    pattern: "2025 / Archivador 01 / ...",
  },
  {
    id: "archivador_anio",
    label: "Archivador / Año",
    description: "Ordena primero por el rótulo del archivador físico y dentro separa por año.",
    pattern: "Archivador 01 / 2025 / ...",
  },
  {
    id: "anio_mes_categoria",
    label: "Año / Mes / Categoría",
    description: "Separa cronológicamente cada mes dentro del año para volúmenes muy grandes de archivos.",
    pattern: "2025 / 03 - Marzo / Comprobantes / ...",
  },
];

const MESES_CARPETA = [
  "01 - Enero",
  "02 - Febrero",
  "03 - Marzo",
  "04 - Abril",
  "05 - Mayo",
  "06 - Junio",
  "07 - Julio",
  "08 - Agosto",
  "09 - Septiembre",
  "10 - Octubre",
  "11 - Noviembre",
  "12 - Diciembre",
];

// Nombres reservados del sistema de archivos de Windows (NTFS/exFAT/FAT32).
const WINDOWS_RESERVED_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

// Caracteres prohibidos en nombres de archivo/carpeta en Windows + caracteres de control.
const INVALID_WINDOWS_CHARS = /[<>:"/\\|?*\p{Cc}]/gu;
// Regex sin bandera global para `.test()`, evitando estado persistente en `lastIndex`.
const HAS_INVALID_WINDOWS_CHARS = /[<>:"/\\|?*\p{Cc}]/u;

export function sanitizeWindowsSegment(value: string, maxLength = 60, fallback = "sin_nombre"): string {
  let clean = value
    .replace(INVALID_WINDOWS_CHARS, " ")
    .replace(/\s+/g, " ")
    .trim();

  // Windows no permite puntos ni espacios al final de carpetas o archivos.
  clean = clean.replace(/[. ]+$/g, "").replace(/^[. ]+/g, "");

  if (clean.length > maxLength) {
    clean = clean.slice(0, maxLength).replace(/[. -]+$/g, "").trim();
  }

  if (!clean || clean === "." || clean === "..") {
    clean = fallback;
  }

  if (WINDOWS_RESERVED_NAMES.test(clean)) {
    clean = `_${clean}`;
  }

  return clean;
}

export function validateRootFolderName(rawName: string): { valid: boolean; cleaned: string; error?: string } {
  const trimmed = rawName.trim();
  if (!trimmed) {
    return { valid: false, cleaned: "", error: "Debes indicar el nombre de la carpeta raíz (por ejemplo, SUBCAFAE)." };
  }
  if (trimmed === "." || trimmed === "..") {
    return { valid: false, cleaned: "", error: "El nombre de la carpeta no puede ser '.' ni '..'." };
  }
  if (HAS_INVALID_WINDOWS_CHARS.test(trimmed)) {
    return { valid: false, cleaned: "", error: 'El nombre contiene caracteres no permitidos en Windows (< > : " / \\ | ? *).' };
  }
  if (trimmed.endsWith(".")) {
    return { valid: false, cleaned: "", error: "En Windows una carpeta no puede terminar con un punto." };
  }
  if (WINDOWS_RESERVED_NAMES.test(trimmed)) {
    return { valid: false, cleaned: "", error: `"${trimmed}" es un nombre reservado por Windows. Elige otro nombre.` };
  }
  if (trimmed.length > 80) {
    return { valid: false, cleaned: "", error: "Usa un nombre de máximo 80 caracteres para evitar rutas demasiado largas." };
  }
  return { valid: true, cleaned: trimmed };
}

function extractExtension(extension: string | null | undefined, archivoPath: string | null | undefined, nombreArchivo?: string | null): string {
  const raw = (extension ?? "").replace(/^\./, "").trim().toLowerCase();
  if (raw && /^[a-z0-9]{1,10}$/.test(raw)) return raw;

  const candidate = nombreArchivo || archivoPath || "";
  const match = candidate.match(/\.([a-zA-Z0-9]{1,10})$/);
  return match ? match[1].toLowerCase() : "bin";
}

function stripKnownExtension(title: string, ext: string): string {
  const suffix = `.${ext}`;
  if (title.toLowerCase().endsWith(suffix)) {
    return title.slice(0, -suffix.length);
  }
  return title;
}

export interface DirectBackupDocumentoSource {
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
  categoria_nombre: string;
  archivador_nombre: string | null;
  entidad_nombre: string | null;
  entidad_documento: string | null;
  estado_nombre: string;
  tipo_movimiento_nombre: string | null;
  tipo_operacion_nombre: string | null;
  tipo_categoria_nombre: string | null;
}

export interface DirectBackupAnexoSource {
  id: string;
  documento_id: string;
  titulo: string;
  nombre_archivo: string;
  descripcion: string | null;
  archivo_path: string;
  extension: string | null;
  size_bytes: number;
  tipo_anexo_nombre: string;
  created_at: string;
}

export interface DirectBackupFileTask {
  id: string;
  kind: "principal" | "anexo";
  documentoId: string;
  codigoDocumento: string;
  displayLabel: string;
  storagePath: string;
  folderSegments: string[];
  fileName: string;
  relativePath: string;
  expectedSize: number | null;
}

export interface DirectBackupIndexAnexo {
  titulo: string;
  tipo: string;
  relativePath: string;
  taskId: string;
}

export interface DirectBackupIndexEntry {
  documentoId: string;
  codigoDocumento: string;
  fechaDocumento: string;
  anio: number;
  mes: number;
  categoria: string;
  tipoGestion: string;
  archivador: string;
  entidad: string;
  entidadDocumento: string;
  movimiento: string;
  operacion: string;
  monto: number;
  estado: string;
  titulo: string;
  descripcion: string;
  principalPath: string | null;
  principalTaskId: string | null;
  anexos: DirectBackupIndexAnexo[];
}

export interface DirectBackupPlan {
  tasks: DirectBackupFileTask[];
  entries: DirectBackupIndexEntry[];
  documentCount: number;
  documentsWithFiles: number;
  documentsWithAnexos: number;
  anexoFileCount: number;
}

function getBaseFolderSegments(doc: DirectBackupDocumentoSource, mode: BackupFolderMode): string[] {
  const yearSeg = String(doc.anio || "Sin_Anio");
  const catSeg = sanitizeWindowsSegment(doc.categoria_nombre || "Sin categoría", 45, "Sin_categoria");
  const archSeg = doc.archivador_nombre
    ? sanitizeWindowsSegment(doc.archivador_nombre, 45, "Sin_archivador")
    : null;
  const monthIndex = Math.min(Math.max(Number(doc.mes || 1), 1), 12) - 1;
  const monthSeg = MESES_CARPETA[monthIndex] ?? "01 - Enero";

  switch (mode) {
    case "anio_categoria":
      return [yearSeg, catSeg];
    case "anio_archivador":
      return archSeg ? [yearSeg, archSeg] : [yearSeg, "Sin archivador", catSeg];
    case "archivador_anio":
      return archSeg ? [archSeg, yearSeg] : ["Sin archivador", yearSeg, catSeg];
    case "anio_mes_categoria":
      return [yearSeg, monthSeg, catSeg];
  }
}

function makeUniquePath(
  folderSegments: string[],
  baseName: string,
  ext: string,
  usedPaths: Set<string>,
): { fileName: string; relativePath: string } {
  let attempt = 1;
  while (true) {
    const suffix = attempt === 1 ? "" : ` (${attempt})`;
    const fileName = `${baseName}${suffix}.${ext}`;
    const relativePath = [...folderSegments, fileName].join("/");
    const key = relativePath.toLowerCase();
    if (!usedPaths.has(key)) {
      usedPaths.add(key);
      return { fileName, relativePath };
    }
    attempt += 1;
  }
}

export function buildDirectBackupPlan(
  documents: DirectBackupDocumentoSource[],
  anexosByDocId: Map<string, DirectBackupAnexoSource[]>,
  options: { mode: BackupFolderMode; includeAnexos: boolean },
): DirectBackupPlan {
  const tasks: DirectBackupFileTask[] = [];
  const entries: DirectBackupIndexEntry[] = [];
  const usedPaths = new Set<string>();
  const usedSubfolders = new Set<string>();

  let documentsWithFiles = 0;
  let documentsWithAnexos = 0;
  let anexoFileCount = 0;

  for (const doc of documents) {
    const baseSegments = getBaseFolderSegments(doc, options.mode);
    const docAnexos = options.includeAnexos
      ? (anexosByDocId.get(doc.id) ?? []).filter((item) => Boolean(item.archivo_path))
      : [];

    const hasAnexos = docAnexos.length > 0;
    const datePrefix = /^\d{4}-\d{2}-\d{2}$/.test(doc.fecha_documento) ? doc.fecha_documento : `${doc.anio || "0000"}-00-00`;
    const codeSeg = sanitizeWindowsSegment(doc.codigo_documento || doc.id.slice(0, 8), 24, "DOC");
    const shortTitle = sanitizeWindowsSegment(doc.titulo || "Documento", 38, "Documento");

    // Si el documento tiene anexos, creamos una subcarpeta propia que reúne el
    // archivo principal y todos sus anexos para mantener el sustento unido.
    let targetSegments = baseSegments;
    if (hasAnexos) {
      let folderName = sanitizeWindowsSegment(`${datePrefix}_${codeSeg}_${shortTitle}`, 60, `${datePrefix}_${codeSeg}`);
      let folderKey = [...baseSegments, folderName].join("/").toLowerCase();
      let dup = 2;
      while (usedSubfolders.has(folderKey)) {
        folderName = sanitizeWindowsSegment(`${datePrefix}_${codeSeg}_${shortTitle}_${dup}`, 60, `${datePrefix}_${codeSeg}_${dup}`);
        folderKey = [...baseSegments, folderName].join("/").toLowerCase();
        dup += 1;
      }
      usedSubfolders.add(folderKey);
      targetSegments = [...baseSegments, folderName];
      documentsWithAnexos += 1;
    }

    let principalPath: string | null = null;
    let principalTaskId: string | null = null;

    if (doc.archivo_path) {
      documentsWithFiles += 1;
      const ext = extractExtension(doc.extension, doc.archivo_path);
      const cleanTitleNoExt = sanitizeWindowsSegment(stripKnownExtension(doc.titulo || "Documento", ext), hasAnexos ? 28 : 48, "Documento");
      const rawBase = hasAnexos
        ? `00_PRINCIPAL_${codeSeg}_${cleanTitleNoExt}`
        : `${datePrefix}_${codeSeg}_${cleanTitleNoExt}`;
      const { fileName, relativePath } = makeUniquePath(targetSegments, rawBase, ext, usedPaths);
      const taskId = `doc:${doc.id}`;
      principalPath = relativePath;
      principalTaskId = taskId;

      tasks.push({
        id: taskId,
        kind: "principal",
        documentoId: doc.id,
        codigoDocumento: doc.codigo_documento,
        displayLabel: `${doc.codigo_documento} · ${doc.titulo}`,
        storagePath: doc.archivo_path,
        folderSegments: targetSegments,
        fileName,
        relativePath,
        expectedSize: null,
      });
    }

    const indexAnexos: DirectBackupIndexAnexo[] = [];
    docAnexos.forEach((anexo, index) => {
      const ext = extractExtension(anexo.extension, anexo.archivo_path, anexo.nombre_archivo);
      const num = String(index + 1).padStart(2, "0");
      const tipoSeg = sanitizeWindowsSegment(anexo.tipo_anexo_nombre || "Anexo", 18, "Anexo");
      const titleSource = anexo.titulo?.trim() || anexo.nombre_archivo || `Anexo ${num}`;
      const titleSeg = sanitizeWindowsSegment(stripKnownExtension(titleSource, ext), 34, `Anexo_${num}`);
      const rawBase = `ANEXO-${num}_${tipoSeg}_${titleSeg}`;
      const { fileName, relativePath } = makeUniquePath(targetSegments, rawBase, ext, usedPaths);
      const taskId = `anexo:${anexo.id}`;

      tasks.push({
        id: taskId,
        kind: "anexo",
        documentoId: doc.id,
        codigoDocumento: doc.codigo_documento,
        displayLabel: `${doc.codigo_documento} · Anexo ${num}: ${titleSource}`,
        storagePath: anexo.archivo_path,
        folderSegments: targetSegments,
        fileName,
        relativePath,
        expectedSize: anexo.size_bytes > 0 ? anexo.size_bytes : null,
      });

      indexAnexos.push({
        titulo: titleSource,
        tipo: anexo.tipo_anexo_nombre || "Anexo",
        relativePath,
        taskId,
      });
      anexoFileCount += 1;
    });

    entries.push({
      documentoId: doc.id,
      codigoDocumento: doc.codigo_documento,
      fechaDocumento: doc.fecha_documento,
      anio: doc.anio,
      mes: doc.mes,
      categoria: doc.categoria_nombre || "Sin categoría",
      tipoGestion: doc.tipo_categoria_nombre ?? "",
      archivador: doc.archivador_nombre ?? "Sin archivador",
      entidad: doc.entidad_nombre ?? "",
      entidadDocumento: doc.entidad_documento ?? "",
      movimiento: doc.tipo_movimiento_nombre ?? "Documentario",
      operacion: doc.tipo_operacion_nombre ?? "",
      monto: Number(doc.monto || 0),
      estado: doc.estado_nombre || "Sin estado",
      titulo: doc.titulo,
      descripcion: doc.descripcion ?? "",
      principalPath,
      principalTaskId,
      anexos: indexAnexos,
    });
  }

  return {
    tasks,
    entries,
    documentCount: documents.length,
    documentsWithFiles,
    documentsWithAnexos,
    anexoFileCount,
  };
}

export function buildPreviewTree(
  rootFolderName: string,
  mode: BackupFolderMode,
  includeAnexos: boolean,
  includeIndices: boolean,
): string[] {
  const root = rootFolderName.trim() || "SUBCAFAE";
  const lines: string[] = [`${root}/`];

  if (includeIndices) {
    lines.push("├── 00_CONSULTAR_ARCHIVOS.html   (buscador offline sin internet)");
    lines.push("├── 00_INDICE_GENERAL.csv        (índice completo para Excel)");
  }

  let level1 = "2025/";
  let level2 = "Comprobantes de Pago/";
  let level3: string | null = null;

  if (mode === "anio_archivador") {
    level1 = "2025/";
    level2 = "Archivador 01/";
  } else if (mode === "archivador_anio") {
    level1 = "Archivador 01/";
    level2 = "2025/";
  } else if (mode === "anio_mes_categoria") {
    level1 = "2025/";
    level2 = "03 - Marzo/";
    level3 = "Comprobantes de Pago/";
  }

  lines.push(`└── ${level1}`);
  lines.push(`    └── ${level2}`);

  const indent = level3 ? "            " : "        ";
  if (level3) {
    lines.push(`        └── ${level3}`);
  }

  if (includeAnexos) {
    lines.push(`${indent}├── 2025-03-10_DOC-2025-0012_Oficio-simple.pdf`);
    lines.push(`${indent}└── 2025-03-14_DOC-2025-0015_Rendicion-gastos/   (con anexos)`);
    lines.push(`${indent}    ├── 00_PRINCIPAL_DOC-2025-0015_Rendicion-gastos.pdf`);
    lines.push(`${indent}    ├── ANEXO-01_Voucher_Deposito-banco.pdf`);
    lines.push(`${indent}    └── ANEXO-02_Boleta_Sustento-compra.jpg`);
  } else {
    lines.push(`${indent}├── 2025-03-10_DOC-2025-0012_Oficio-simple.pdf`);
    lines.push(`${indent}└── 2025-03-14_DOC-2025-0015_Rendicion-gastos.pdf`);
  }

  return lines;
}
