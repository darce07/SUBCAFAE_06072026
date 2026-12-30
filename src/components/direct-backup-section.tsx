import { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  FolderCheck,
  FolderOpen,
  FolderTree,
  HardDriveDownload,
  LoaderCircle,
  Pause,
  Play,
  RefreshCw,
  Square,
} from "lucide-react";
import { toast } from "sonner";
import { Alert, Badge, Button, Card, Input, Select } from "./ui";
import { useAuth } from "../features/auth/auth-context";
import { usePermissions } from "../hooks/use-permissions";
import { acquireIdleLogoutLock } from "../hooks/use-idle-logout";
import {
  BACKUP_FOLDER_MODES,
  buildPreviewTree,
  validateRootFolderName,
  type BackupFolderMode,
  type DirectBackupPlan,
} from "../lib/direct-backup-paths";
import type { TaskOutcome } from "../lib/direct-backup-index";
import {
  createDirectBackupController,
  fetchDirectBackupPlan,
  isDirectBackupSupported,
  pickDestinationDirectory,
  runDirectBackupDownload,
  type DirectBackupController,
  type DirectBackupProgress,
  type DirectBackupScope,
  type WritableDirectoryHandle,
} from "../services/direct-backup.service";
import type { CatalogItem } from "../types";

interface DirectBackupSectionProps {
  years: number[];
  categorias: CatalogItem[];
  archivadores: CatalogItem[];
}

function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  let value = bytes;
  let index = 0;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index += 1;
  }
  return `${value.toFixed(index === 0 ? 0 : 1)} ${units[index]}`;
}

function formatDuration(ms: number): string {
  const totalSec = Math.max(0, Math.round(ms / 1000));
  if (totalSec < 60) return `${totalSec} s`;
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  if (min < 60) return sec > 0 ? `${min} min ${sec} s` : `${min} min`;
  const hrs = Math.floor(min / 60);
  const remMin = min % 60;
  return remMin > 0 ? `${hrs} h ${remMin} min` : `${hrs} h`;
}

export function DirectBackupSection({ years, categorias, archivadores }: DirectBackupSectionProps) {
  const { userContext } = useAuth();
  const { can } = usePermissions();
  const supported = isDirectBackupSupported();
  const canReadDocumentsAndFiles = can("documentos", "ver") && can("storage", "ver");

  // Paso 1: destino y carpeta raíz obligatoria.
  const [destinationHandle, setDestinationHandle] = useState<WritableDirectoryHandle | null>(null);
  const [rootFolderName, setRootFolderName] = useState("SUBCAFAE");

  // Paso 2: alcance y estructura de subcarpetas.
  const [anio, setAnio] = useState<string>("");
  const [categoriaId, setCategoriaId] = useState("");
  const [archivadorId, setArchivadorId] = useState("");
  const [mode, setMode] = useState<BackupFolderMode>("anio_categoria");
  const [includeAnexos, setIncludeAnexos] = useState(true);
  const [includeIndices, setIncludeIndices] = useState(true);

  // Estado de ejecución y reintentos.
  const [progress, setProgress] = useState<DirectBackupProgress | null>(null);
  const [showFailedDetails, setShowFailedDetails] = useState(true);
  const controllerRef = useRef<DirectBackupController | null>(null);
  const lastPlanRef = useRef<{
    plan: DirectBackupPlan;
    scope: DirectBackupScope;
    scopeDescription: string;
    rootName: string;
    outcomes: Map<string, TaskOutcome>;
  } | null>(null);

  const rootValidation = useMemo(() => validateRootFolderName(rootFolderName), [rootFolderName]);
  const previewLines = useMemo(
    () => buildPreviewTree(rootValidation.cleaned || "SUBCAFAE", mode, includeAnexos, includeIndices),
    [includeAnexos, includeIndices, mode, rootValidation.cleaned],
  );

  const isBusy = progress !== null && (
    progress.phase === "cataloging"
    || progress.phase === "downloading"
    || progress.phase === "paused"
    || progress.phase === "writing_index"
  );

  // Evita que SIGDAF cierre la sesión tras 30 min sin tocar teclado/mouse
  // mientras corre una copia larga al disco duro, y avisa si intentan cerrar la pestaña.
  useEffect(() => {
    if (!isBusy) return;
    const releaseIdleLock = acquireIdleLogoutLock();
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => {
      releaseIdleLock();
      window.removeEventListener("beforeunload", onBeforeUnload);
    };
  }, [isBusy]);

  // Cancela de forma ordenada si el usuario sale de la pantalla mientras descarga.
  useEffect(() => {
    return () => {
      controllerRef.current?.cancel();
    };
  }, []);

  const buildScopeDescription = () => {
    const parts: string[] = [];
    parts.push(anio ? `Año ${anio}` : "Todos los años");
    if (categoriaId) {
      const name = categorias.find((c) => c.id === categoriaId)?.nombre;
      if (name) parts.push(`Categoría: ${name}`);
    }
    if (archivadorId) {
      const name = archivadores.find((a) => a.id === archivadorId)?.nombre;
      if (name) parts.push(`Archivador: ${name}`);
    }
    if (includeAnexos) parts.push("con anexos");
    return parts.join(" · ");
  };

  const onPickDestination = async () => {
    try {
      const handle = await pickDestinationDirectory();
      if (handle) {
        setDestinationHandle(handle);
        toast.success(`Destino seleccionado: "${handle.name}".`);
      }
    } catch (pickError) {
      toast.error(pickError instanceof Error ? pickError.message : "No se pudo seleccionar la carpeta de destino.");
    }
  };

  const onStartDownload = async () => {
    if (!supported) {
      toast.error("Usa Google Chrome o Microsoft Edge en PC para descargar directo a tu disco duro.");
      return;
    }
    if (!destinationHandle) {
      toast.error("Primero elige el disco o carpeta donde se creará el respaldo.");
      return;
    }
    if (!rootValidation.valid) {
      toast.error(rootValidation.error ?? "Indica un nombre válido para la carpeta raíz.");
      return;
    }

    const controller = createDirectBackupController();
    controllerRef.current = controller;

    const scope: DirectBackupScope = {
      anio: anio ? Number(anio) : null,
      categoriaId: categoriaId || null,
      archivadorId: archivadorId || null,
      includeAnexos,
      includeIndices,
      mode,
    };
    const scopeDescription = buildScopeDescription();
    const generatedBy = userContext?.nombreCompleto || userContext?.email || "Usuario SIGDAF";
    const startedAtMs = Date.now();

    setProgress({
      phase: "cataloging",
      message: "Consultando documentos y anexos en SIGDAF...",
      documentCount: 0,
      documentsWithAnexos: 0,
      totalFiles: 0,
      completedFiles: 0,
      skippedFiles: 0,
      failedFiles: 0,
      retryingCount: 0,
      bytesDownloaded: 0,
      startedAtMs,
      updatedAtMs: startedAtMs,
      sessionProcessed: 0,
      activeFiles: [],
      failedItems: [],
    });

    try {
      const plan = await fetchDirectBackupPlan(
        scope,
        (message) => {
          setProgress((current) => (current ? { ...current, phase: "cataloging", message } : current));
        },
        controller.getAbortSignal(),
      );

      if (controller.isCancelled()) {
        setProgress((current) => (current ? { ...current, phase: "cancelled", message: "Operación cancelada." } : current));
        return;
      }

      if (plan.documentCount === 0) {
        setProgress(null);
        toast.info("No se encontraron documentos activos para los filtros seleccionados.");
        return;
      }

      const result = await runDirectBackupDownload({
        destinationHandle,
        rootFolderName: rootValidation.cleaned,
        plan,
        tasksToRun: plan.tasks,
        scope,
        scopeDescription,
        generatedBy,
        controller,
        onProgress: (next) => setProgress(next),
      });

      lastPlanRef.current = {
        plan,
        scope,
        scopeDescription,
        rootName: rootValidation.cleaned,
        outcomes: result.outcomes,
      };

      if (result.progress.phase === "completed" && result.progress.failedFiles === 0) {
        toast.success(`Respaldo completado en "${destinationHandle.name}/${rootValidation.cleaned}".`);
      } else if (result.progress.phase === "completed" && result.progress.failedFiles > 0) {
        toast.warning(`Respaldo terminado con ${result.progress.failedFiles} archivo(s) con error. Puedes reintentarlos.`);
      }
    } catch (runError) {
      if (controller.isCancelled() || (runError instanceof DOMException && runError.name === "AbortError")) {
        setProgress((current) => (current ? { ...current, phase: "cancelled", message: "Descarga detenida por el usuario." } : current));
        return;
      }
      const message = runError instanceof Error ? runError.message : "Ocurrió un error inesperado al descargar el respaldo.";
      setProgress((current) => (current ? { ...current, phase: "error", message } : null));
      toast.error(message);
    } finally {
      if (controllerRef.current === controller) {
        controllerRef.current = null;
      }
    }
  };

  const onRetryFailed = async () => {
    const saved = lastPlanRef.current;
    if (!destinationHandle || !saved || !progress || progress.failedItems.length === 0) return;

    const controller = createDirectBackupController();
    controllerRef.current = controller;
    const generatedBy = userContext?.nombreCompleto || userContext?.email || "Usuario SIGDAF";
    const retryTasks = progress.failedItems.map((item) => item.task);

    // Marcamos los fallidos como pendientes antes de reintentar.
    const nextOutcomes = new Map(saved.outcomes);
    retryTasks.forEach((task) => nextOutcomes.set(task.id, "pending"));

    try {
      const result = await runDirectBackupDownload({
        destinationHandle,
        rootFolderName: saved.rootName,
        plan: saved.plan,
        tasksToRun: retryTasks,
        previousOutcomes: nextOutcomes,
        previousCompleted: progress.completedFiles,
        previousSkipped: progress.skippedFiles,
        scope: saved.scope,
        scopeDescription: saved.scopeDescription,
        generatedBy,
        controller,
        onProgress: (next) => setProgress(next),
      });

      lastPlanRef.current = { ...saved, outcomes: result.outcomes };
      if (result.progress.failedFiles === 0) {
        toast.success("Todos los archivos pendientes se descargaron correctamente.");
      } else {
        toast.warning(`Quedaron ${result.progress.failedFiles} archivo(s) con error.`);
      }
    } catch (retryError) {
      const message = retryError instanceof Error ? retryError.message : "No se pudieron reintentar los archivos fallidos.";
      toast.error(message);
    } finally {
      if (controllerRef.current === controller) {
        controllerRef.current = null;
      }
    }
  };

  const onTogglePause = () => {
    const controller = controllerRef.current;
    if (!controller) return;
    if (controller.isPaused()) {
      controller.resume();
    } else {
      controller.pause();
      setProgress((current) => (current ? { ...current, phase: "paused", message: "Pausando tras terminar los archivos en curso..." } : current));
    }
  };

  const onCancel = () => {
    controllerRef.current?.cancel();
  };

  const processedCount = progress ? progress.completedFiles + progress.skippedFiles + progress.failedFiles : 0;
  const percent = progress && progress.totalFiles > 0
    ? Math.min(100, Math.round((processedCount / progress.totalFiles) * 100))
    : progress?.phase === "completed" ? 100 : 0;

  const etaLabel = useMemo(() => {
    if (!progress || progress.phase !== "downloading" || progress.sessionProcessed < 3) return null;
    const elapsedMs = Math.max(0, progress.updatedAtMs - progress.startedAtMs);
    const remaining = Math.max(0, progress.totalFiles - processedCount);
    if (remaining === 0) return "Finalizando...";
    const msPerFile = elapsedMs / progress.sessionProcessed;
    return `Aprox. ${formatDuration(msPerFile * remaining)} restantes`;
  }, [processedCount, progress]);

  const canStart = supported && canReadDocumentsAndFiles && Boolean(destinationHandle) && rootValidation.valid && !isBusy;

  return (
    <div className="space-y-6">
      {!supported && (
        <Alert variant="warning">
          <strong>Navegador no compatible para copia directa a carpetas.</strong> Para escribir archivos directamente en tu disco duro o USB sin generar un `.zip`, abre SIGDAF en <strong>Google Chrome</strong> o <strong>Microsoft Edge</strong> en PC.
        </Alert>
      )}

      {!canReadDocumentsAndFiles && (
        <Alert variant="warning">
          Tu rol tiene permiso de respaldo, pero también necesita permisos de lectura de documentos (`documentos:ver`) y archivos (`storage:ver`) para descargar el repositorio completo.
        </Alert>
      )}

      <div className="grid gap-6 xl:grid-cols-[minmax(0,1.25fr)_minmax(0,0.85fr)]">
        {/* Configuración paso a paso */}
        <div className="space-y-6">
          <Card className="p-4 sm:p-6">
            <div className="flex items-center gap-2">
              <span className="grid size-6 shrink-0 place-items-center rounded-full bg-teal-600 text-xs font-bold text-white">1</span>
              <h2 className="text-sm font-black uppercase tracking-wide text-slate-700 dark:text-slate-200">
                Disco o carpeta de destino y carpeta raíz
              </h2>
            </div>
            <p className="mt-1.5 text-sm text-slate-500">
              Elige tu disco duro externo o carpeta local. Todo el respaldo se guardará dentro de la carpeta raíz obligatoria que indiques.
            </p>

            <div className="mt-4 grid gap-4 sm:grid-cols-2">
              <div className="space-y-2">
                <span className="block text-xs font-semibold text-slate-600 dark:text-slate-300">
                  Almacenamiento de destino *
                </span>
                <Button
                  type="button"
                  variant={destinationHandle ? "secondary" : "primary"}
                  className="w-full justify-start"
                  disabled={!supported || isBusy}
                  onClick={() => void onPickDestination()}
                >
                  {destinationHandle ? <FolderCheck className="size-4 text-emerald-600" /> : <FolderOpen className="size-4" />}
                  <span className="truncate">
                    {destinationHandle ? `Destino: ${destinationHandle.name}` : "Elegir disco o carpeta..."}
                  </span>
                </Button>
                <p className="text-xs text-slate-500">
                  {destinationHandle
                    ? "Si repites el respaldo en el mismo destino, se saltarán los archivos ya descargados."
                    : "Se abrirá el explorador de Windows para escoger tu disco duro o carpeta."}
                </p>
              </div>

              <label className="space-y-2">
                <span className="block text-xs font-semibold text-slate-600 dark:text-slate-300">
                  Nombre de la carpeta raíz (obligatorio) *
                </span>
                <Input
                  value={rootFolderName}
                  onChange={(event) => setRootFolderName(event.target.value)}
                  disabled={isBusy}
                  placeholder="Ej. SUBCAFAE"
                  aria-invalid={!rootValidation.valid}
                />
                {!rootValidation.valid ? (
                  <p className="text-xs font-medium text-rose-600">{rootValidation.error}</p>
                ) : (
                  <p className="text-xs text-slate-500">
                    Ruta final: <code className="rounded bg-slate-100 px-1.5 py-0.5 font-mono dark:bg-slate-800">{destinationHandle ? `${destinationHandle.name}/${rootValidation.cleaned}/` : `<destino>/${rootValidation.cleaned}/`}</code>
                  </p>
                )}
              </label>
            </div>
          </Card>

          <Card className="p-4 sm:p-6">
            <div className="flex items-center gap-2">
              <span className="grid size-6 shrink-0 place-items-center rounded-full bg-teal-600 text-xs font-bold text-white">2</span>
              <h2 className="text-sm font-black uppercase tracking-wide text-slate-700 dark:text-slate-200">
                Qué descargar y cómo ordenar las subcarpetas
              </h2>
            </div>

            <div className="mt-4 grid gap-3 sm:grid-cols-3">
              <label>
                <span className="mb-1 block text-xs font-semibold text-slate-500">Año</span>
                <Select className="w-full" value={anio} disabled={isBusy} onChange={(event) => setAnio(event.target.value)}>
                  <option value="">Todos los años (completo)</option>
                  {years.map((year) => <option key={year} value={year}>{year}</option>)}
                </Select>
              </label>
              <label>
                <span className="mb-1 block text-xs font-semibold text-slate-500">Categoría</span>
                <Select className="w-full" value={categoriaId} disabled={isBusy} onChange={(event) => setCategoriaId(event.target.value)}>
                  <option value="">Todas las categorías</option>
                  {categorias.map((item) => <option key={item.id} value={item.id}>{item.nombre}</option>)}
                </Select>
              </label>
              <label>
                <span className="mb-1 block text-xs font-semibold text-slate-500">Archivador</span>
                <Select className="w-full" value={archivadorId} disabled={isBusy} onChange={(event) => setArchivadorId(event.target.value)}>
                  <option value="">Todos los archivadores</option>
                  {archivadores.map((item) => <option key={item.id} value={item.id}>{item.nombre}</option>)}
                </Select>
              </label>
            </div>

            <div className="mt-5">
              <span className="mb-2 block text-xs font-semibold uppercase tracking-wide text-slate-500">
                Organización de carpetas dentro de {rootValidation.cleaned || "SUBCAFAE"}
              </span>
              <div className="grid gap-2.5 sm:grid-cols-2">
                {BACKUP_FOLDER_MODES.map((option) => {
                  const selected = mode === option.id;
                  return (
                    <button
                      key={option.id}
                      type="button"
                      disabled={isBusy}
                      onClick={() => setMode(option.id)}
                      className={`rounded-xl border p-3 text-left transition disabled:cursor-not-allowed disabled:opacity-60 ${
                        selected
                          ? "border-teal-600 bg-teal-50/70 ring-2 ring-teal-500/20 dark:border-teal-500 dark:bg-teal-950/40"
                          : "border-slate-200 hover:border-slate-300 hover:bg-slate-50 dark:border-slate-800 dark:hover:bg-slate-800/60"
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-sm font-bold text-slate-900 dark:text-white">{option.label}</span>
                        {option.tag && <Badge tone={option.id === "anio_categoria" ? "green" : "blue"}>{option.tag}</Badge>}
                      </div>
                      <p className="mt-1 font-mono text-[11px] text-teal-700 dark:text-teal-400">{option.pattern}</p>
                      <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">{option.description}</p>
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="mt-4 space-y-2.5 border-t border-slate-100 pt-4 dark:border-slate-800">
              <label className="flex cursor-pointer items-start gap-2.5 text-sm">
                <input
                  type="checkbox"
                  checked={includeAnexos}
                  disabled={isBusy}
                  onChange={(event) => setIncludeAnexos(event.target.checked)}
                  className="mt-0.5 size-4 rounded border-slate-300 accent-teal-600"
                />
                <span>
                  <strong className="font-semibold text-slate-800 dark:text-slate-200">Incluir anexos en subcarpeta propia</strong>
                  <span className="block text-xs text-slate-500">
                    Si un documento tiene anexos, se crea una subcarpeta con el archivo principal y todos sus anexos juntos. Los archivos se guardan originales, sin marca de agua.
                  </span>
                </span>
              </label>

              <label className="flex cursor-pointer items-start gap-2.5 text-sm">
                <input
                  type="checkbox"
                  checked={includeIndices}
                  disabled={isBusy}
                  onChange={(event) => setIncludeIndices(event.target.checked)}
                  className="mt-0.5 size-4 rounded border-slate-300 accent-teal-600"
                />
                <span>
                  <strong className="font-semibold text-slate-800 dark:text-slate-200">Generar índice Excel (.csv) y buscador offline (.html)</strong>
                  <span className="block text-xs text-slate-500">
                    Permite buscar documentos por año, archivador, categoría, entidad o monto directamente desde el disco duro sin internet ni SIGDAF.
                  </span>
                </span>
              </label>
            </div>
          </Card>
        </div>

        {/* Vista previa + botón de inicio */}
        <div className="space-y-6">
          <Card className="p-4 sm:p-6">
            <div className="flex items-center gap-2">
              <FolderTree className="size-4 text-teal-600" />
              <h2 className="text-sm font-black uppercase tracking-wide text-slate-700 dark:text-slate-200">
                Vista previa en el disco duro
              </h2>
            </div>
            <pre className="mt-3 overflow-x-auto rounded-xl bg-slate-950 p-4 font-mono text-xs leading-relaxed text-slate-200">
              {previewLines.join("\n")}
            </pre>
            <p className="mt-3 text-xs text-slate-500">
              Los archivos se bajan uno por uno directamente al disco. Si alguno falla por conexión, se reintenta automáticamente hasta 4 veces sin perder el resto; si la descarga se interrumpe, puedes volver a ejecutarla en la misma carpeta para continuar donde quedó.
            </p>

            <div className="mt-5 flex flex-col gap-2">
              <Button
                type="button"
                className="w-full"
                disabled={!canStart}
                loading={progress?.phase === "cataloging"}
                onClick={() => void onStartDownload()}
              >
                <HardDriveDownload className="size-4" />
                {progress?.phase === "completed" || progress?.phase === "cancelled"
                  ? "Volver a verificar / continuar descarga"
                  : "Iniciar descarga directa en disco"}
              </Button>
              {!destinationHandle && supported && (
                <p className="text-center text-xs text-slate-500">
                  Paso pendiente: elige primero el disco o carpeta de destino.
                </p>
              )}
            </div>
          </Card>
        </div>
      </div>

      {/* Panel de progreso en vivo y reintento de fallidos */}
      {progress && (
        <Card className="p-4 sm:p-6">
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-base font-bold text-slate-900 dark:text-white">Progreso de la descarga</h2>
                {progress.phase === "completed" && progress.failedFiles === 0 && (
                  <Badge tone="green"><CheckCircle2 className="mr-1 size-3.5" />Completo</Badge>
                )}
                {progress.phase === "completed" && progress.failedFiles > 0 && (
                  <Badge tone="amber"><AlertTriangle className="mr-1 size-3.5" />Con {progress.failedFiles} error(es)</Badge>
                )}
                {(progress.phase === "downloading" || progress.phase === "cataloging" || progress.phase === "writing_index") && (
                  <Badge tone="blue"><LoaderCircle className="mr-1 size-3.5 animate-spin" />En curso</Badge>
                )}
                {progress.phase === "paused" && <Badge tone="amber">En pausa</Badge>}
                {progress.phase === "cancelled" && <Badge tone="slate">Detenido</Badge>}
                {progress.phase === "error" && <Badge tone="red">Error</Badge>}
              </div>
              <p className="mt-1 text-sm text-slate-500">{progress.message}</p>
            </div>

            <div className="flex flex-wrap gap-2">
              {(progress.phase === "downloading" || progress.phase === "paused") && (
                <>
                  <Button type="button" size="sm" variant="secondary" onClick={onTogglePause}>
                    {progress.phase === "paused" ? <><Play className="size-4" />Reanudar</> : <><Pause className="size-4" />Pausar</>}
                  </Button>
                  <Button type="button" size="sm" variant="danger" onClick={onCancel}>
                    <Square className="size-3.5" />Detener
                  </Button>
                </>
              )}
              {progress.phase === "cataloging" && (
                <Button type="button" size="sm" variant="danger" onClick={onCancel}>
                  <Square className="size-3.5" />Cancelar
                </Button>
              )}
              {!isBusy && progress.failedItems.length > 0 && (
                <Button type="button" size="sm" onClick={() => void onRetryFailed()}>
                  <RefreshCw className="size-4" />Reintentar fallidos ({progress.failedItems.length})
                </Button>
              )}
            </div>
          </div>

          <div className="mt-4">
            <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2 text-xs font-semibold text-slate-600 dark:text-slate-300">
              <span>
                {processedCount.toLocaleString("es-PE")} de {progress.totalFiles.toLocaleString("es-PE")} archivos ({percent}%)
              </span>
              <span className="text-slate-500">
                {formatBytes(progress.bytesDownloaded)} transferidos{etaLabel ? ` · ${etaLabel}` : ""}
              </span>
            </div>
            <div className="h-3 w-full overflow-hidden rounded-full bg-slate-100 dark:bg-slate-800">
              <div
                className={`h-full rounded-full transition-all duration-300 ${
                  progress.phase === "error"
                    ? "bg-rose-500"
                    : progress.phase === "completed" && progress.failedFiles === 0
                      ? "bg-emerald-500"
                      : progress.phase === "paused"
                        ? "bg-amber-400"
                        : "bg-teal-600"
                }`}
                style={{ width: `${progress.phase === "cataloging" ? 10 : percent}%` }}
              />
            </div>
          </div>

          <div className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
            <div className="rounded-xl border border-slate-100 bg-slate-50/70 p-3 dark:border-slate-800 dark:bg-slate-950/60">
              <p className="text-lg font-black text-slate-900 dark:text-white">{progress.documentCount.toLocaleString("es-PE")}</p>
              <p className="text-xs text-slate-500">Documentos ({progress.documentsWithAnexos} con anexos)</p>
            </div>
            <div className="rounded-xl border border-slate-100 bg-emerald-50/60 p-3 dark:border-slate-800 dark:bg-emerald-950/30">
              <p className="text-lg font-black text-emerald-700 dark:text-emerald-400">{progress.completedFiles.toLocaleString("es-PE")}</p>
              <p className="text-xs text-slate-500">Descargados</p>
            </div>
            <div className="rounded-xl border border-slate-100 bg-blue-50/60 p-3 dark:border-slate-800 dark:bg-blue-950/30">
              <p className="text-lg font-black text-blue-700 dark:text-blue-400">{progress.skippedFiles.toLocaleString("es-PE")}</p>
              <p className="text-xs text-slate-500">Ya existían (omitidos)</p>
            </div>
            <div className="rounded-xl border border-slate-100 bg-amber-50/60 p-3 dark:border-slate-800 dark:bg-amber-950/30">
              <p className="text-lg font-black text-amber-700 dark:text-amber-400">{progress.retryingCount.toLocaleString("es-PE")}</p>
              <p className="text-xs text-slate-500">Reintentos automáticos</p>
            </div>
            <div className="rounded-xl border border-slate-100 bg-rose-50/60 p-3 dark:border-slate-800 dark:bg-rose-950/30">
              <p className="text-lg font-black text-rose-700 dark:text-rose-400">{progress.failedFiles.toLocaleString("es-PE")}</p>
              <p className="text-xs text-slate-500">Con error</p>
            </div>
          </div>

          {progress.activeFiles.length > 0 && (
            <div className="mt-3 rounded-xl border border-slate-200/70 bg-slate-50 px-3 py-2 text-xs text-slate-600 dark:border-slate-800 dark:bg-slate-950 dark:text-slate-300">
              <span className="font-semibold">Descargando ahora: </span>
              <span className="font-mono">{progress.activeFiles.join(" · ")}</span>
            </div>
          )}

          {progress.phase === "completed" && progress.failedFiles === 0 && (
            <Alert variant="info" className="mt-4">
              Todo listo en <strong>{destinationHandle?.name}/{rootValidation.cleaned}</strong>.
              {includeIndices && " Abre 00_CONSULTAR_ARCHIVOS.html desde el disco duro para buscar y abrir cualquier documento o anexo sin internet, o 00_INDICE_GENERAL.csv en Excel."}
            </Alert>
          )}

          {progress.failedItems.length > 0 && (
            <div className="mt-4 rounded-xl border border-rose-200 bg-rose-50/50 dark:border-rose-900/60 dark:bg-rose-950/20">
              <div className="flex items-center justify-between gap-2 px-4 py-3">
                <span className="text-sm font-bold text-rose-800 dark:text-rose-300">
                  Archivos con error ({progress.failedItems.length})
                </span>
                <button
                  type="button"
                  onClick={() => setShowFailedDetails((value) => !value)}
                  className="text-xs font-semibold text-rose-700 hover:underline dark:text-rose-300"
                >
                  {showFailedDetails ? "Ocultar detalle" : "Ver detalle"}
                </button>
              </div>
              {showFailedDetails && (
                <div className="max-h-64 overflow-y-auto border-t border-rose-200/70 dark:border-rose-900/50">
                  <table className="w-full text-left text-xs">
                    <thead className="bg-rose-100/60 text-rose-800 dark:bg-rose-950/60 dark:text-rose-200">
                      <tr>
                        <th className="px-3 py-2">Documento</th>
                        <th className="px-3 py-2">Archivo</th>
                        <th className="px-3 py-2">Tipo</th>
                        <th className="px-3 py-2">Motivo</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-rose-100 dark:divide-rose-900/40">
                      {progress.failedItems.map((item) => (
                        <tr key={item.task.id}>
                          <td className="whitespace-nowrap px-3 py-2 font-mono font-semibold">{item.task.codigoDocumento}</td>
                          <td className="max-w-64 truncate px-3 py-2" title={item.task.relativePath}>{item.task.fileName}</td>
                          <td className="whitespace-nowrap px-3 py-2">{item.task.kind === "principal" ? "Principal" : "Anexo"}</td>
                          <td className="px-3 py-2 text-rose-700 dark:text-rose-300">{item.error}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}
        </Card>
      )}
    </div>
  );
}
