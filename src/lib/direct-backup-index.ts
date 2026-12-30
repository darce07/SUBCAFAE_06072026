import type { BackupFolderMode, DirectBackupIndexEntry } from "./direct-backup-paths";

export type TaskOutcome = "ok" | "skipped" | "failed" | "pending";

export interface OfflineIndexMeta {
  rootFolderName: string;
  folderModeLabel: string;
  folderMode: BackupFolderMode;
  generatedAtIso: string;
  generatedBy: string;
  scopeDescription: string;
  totalFilesPlanned: number;
  filesReady: number;
  filesFailed: number;
}

// Neutraliza celdas de texto que Excel podría interpretar como fórmulas (=, +, -, @, tab, CR).
const FORMULA_PREFIX = /^[\t\r ]*[=+\-@\t\r]/;

function csvEscape(value: unknown): string {
  if (value == null) return "";
  let text = String(value);
  if (typeof value === "string" && FORMULA_PREFIX.test(text)) {
    text = `'${text}`;
  }
  return /[",\r\n;]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

function describeEntryDownloadStatus(
  entry: DirectBackupIndexEntry,
  outcomeByTaskId: Map<string, TaskOutcome>,
): string {
  const taskIds = [
    ...(entry.principalTaskId ? [entry.principalTaskId] : []),
    ...entry.anexos.map((anexo) => anexo.taskId),
  ];
  if (taskIds.length === 0) return "Sin archivo digital";

  let okCount = 0;
  let failedCount = 0;
  for (const id of taskIds) {
    const status = outcomeByTaskId.get(id);
    if (status === "ok" || status === "skipped") okCount += 1;
    else if (status === "failed") failedCount += 1;
  }

  if (okCount === taskIds.length) return "Completo";
  if (failedCount > 0 && okCount > 0) return `Parcial (${okCount}/${taskIds.length})`;
  if (failedCount > 0) return "Con error";
  return `Pendiente (${okCount}/${taskIds.length})`;
}

// Genera CSV con BOM UTF-8 (Excel lo abre nativamente con tildes y eñes,
// evitando paquetes con vulnerabilidades como SheetJS).
export function buildCsvIndex(
  entries: DirectBackupIndexEntry[],
  outcomeByTaskId: Map<string, TaskOutcome>,
): string {
  const headers = [
    "Código",
    "Fecha",
    "Año",
    "Mes",
    "Categoría",
    "Tipo de gestión",
    "Archivador físico",
    "Entidad",
    "Doc. Entidad",
    "Movimiento",
    "Operación",
    "Monto (S/)",
    "Estado",
    "Título",
    "Descripción",
    "Cant. anexos",
    "Estado descarga",
    "Archivo principal (ruta)",
    "Anexos (rutas)",
  ];

  const rows = entries.map((entry) => [
    entry.codigoDocumento,
    entry.fechaDocumento,
    entry.anio,
    entry.mes,
    entry.categoria,
    entry.tipoGestion,
    entry.archivador,
    entry.entidad,
    entry.entidadDocumento,
    entry.movimiento,
    entry.operacion,
    entry.monto.toFixed(2),
    entry.estado,
    entry.titulo,
    entry.descripcion,
    entry.anexos.length,
    describeEntryDownloadStatus(entry, outcomeByTaskId),
    entry.principalPath ?? "",
    entry.anexos.map((item) => item.relativePath).join(" | "),
  ]);

  const lines = [headers, ...rows].map((row) => row.map(csvEscape).join(","));
  return `\uFEFF${lines.join("\r\n")}`;
}

function escapeJsonForHtmlScript(json: string): string {
  return json
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e")
    .replaceAll("&", "\\u0026")
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029");
}

function escapeHtmlText(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

// Buscador 100 % offline para la carpeta raíz (ej. SUBCAFAE/00_CONSULTAR_ARCHIVOS.html).
// Permite filtrar documentos y abrir los archivos directamente desde el disco duro sin internet ni SIGDAF.
export function buildOfflineHtmlSearcher(
  entries: DirectBackupIndexEntry[],
  outcomeByTaskId: Map<string, TaskOutcome>,
  meta: OfflineIndexMeta,
): string {
  const payload = {
    meta,
    rows: entries.map((entry) => ({
      c: entry.codigoDocumento,
      f: entry.fechaDocumento,
      a: entry.anio,
      m: entry.mes,
      cat: entry.categoria,
      arch: entry.archivador,
      ent: entry.entidad,
      edoc: entry.entidadDocumento,
      mov: entry.movimiento,
      op: entry.operacion,
      mon: entry.monto,
      est: entry.estado,
      tit: entry.titulo,
      des: entry.descripcion,
      dl: describeEntryDownloadStatus(entry, outcomeByTaskId),
      p: entry.principalPath,
      pok: entry.principalTaskId ? (outcomeByTaskId.get(entry.principalTaskId) === "ok" || outcomeByTaskId.get(entry.principalTaskId) === "skipped") : false,
      ax: entry.anexos.map((item) => ({
        t: item.titulo,
        tp: item.tipo,
        p: item.relativePath,
        ok: outcomeByTaskId.get(item.taskId) === "ok" || outcomeByTaskId.get(item.taskId) === "skipped",
      })),
    })),
  };

  const safeDataJson = escapeJsonForHtmlScript(JSON.stringify(payload));
  const safeTitle = escapeHtmlText(`${meta.rootFolderName} — Buscador de respaldo SIGDAF`);
  const safeRoot = escapeHtmlText(meta.rootFolderName);
  const safeScope = escapeHtmlText(meta.scopeDescription);
  const safeMode = escapeHtmlText(meta.folderModeLabel);
  const safeAuthor = escapeHtmlText(meta.generatedBy);
  const fechaFormateada = escapeHtmlText(
    new Date(meta.generatedAtIso).toLocaleString("es-PE", { dateStyle: "medium", timeStyle: "short" }),
  );

  return `<!DOCTYPE html>
<html lang="es">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${safeTitle}</title>
<style>
  :root { --brand: #0f766e; --brand-dark: #115e59; --bg: #f8fafc; --card: #ffffff; --border: #e2e8f0; --text: #0f172a; --muted: #64748b; }
  * { box-sizing: border-box; }
  body { margin: 0; font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif; background: var(--bg); color: var(--text); line-height: 1.45; }
  header { background: #0f172a; color: #f8fafc; padding: 20px 24px; border-bottom: 4px solid var(--brand); }
  header h1 { margin: 0; font-size: 22px; letter-spacing: .01em; }
  header p { margin: 6px 0 0; font-size: 13px; color: #cbd5e1; }
  main { max-width: 1360px; margin: 0 auto; padding: 20px 16px 40px; }
  .grid-kpi { display: grid; grid-template-columns: repeat(auto-fit, minmax(190px, 1fr)); gap: 12px; margin-bottom: 16px; }
  .kpi { background: var(--card); border: 1px solid var(--border); border-radius: 14px; padding: 14px 16px; }
  .kpi .val { font-size: 20px; font-weight: 800; }
  .kpi .lbl { font-size: 12px; color: var(--muted); margin-top: 2px; }
  .green { color: #059669; } .red { color: #e11d48; } .teal { color: var(--brand); }
  .panel { background: var(--card); border: 1px solid var(--border); border-radius: 14px; padding: 16px; margin-bottom: 16px; }
  .filters { display: grid; grid-template-columns: repeat(auto-fit, minmax(175px, 1fr)); gap: 10px; align-items: end; }
  .filters label { display: block; font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: .04em; color: var(--muted); margin-bottom: 4px; }
  input[type="search"], select { width: 100%; height: 38px; border: 1px solid var(--border); border-radius: 10px; padding: 0 10px; font-size: 13px; background: #fff; color: var(--text); }
  .check-row { display: flex; flex-wrap: wrap; gap: 14px; align-items: center; margin-top: 12px; font-size: 13px; }
  .btn { display: inline-flex; align-items: center; gap: 6px; border: 1px solid var(--border); background: #fff; color: var(--text); padding: 7px 12px; border-radius: 10px; font-size: 12px; font-weight: 600; cursor: pointer; text-decoration: none; }
  .btn:hover { background: #f1f5f9; }
  .btn-primary { background: var(--brand); border-color: var(--brand); color: #fff; }
  .btn-primary:hover { background: var(--brand-dark); }
  .btn:disabled { opacity: .45; cursor: not-allowed; }
  .table-wrap { overflow-x: auto; }
  table { width: 100%; border-collapse: collapse; font-size: 13px; }
  th { text-align: left; background: #f8fafc; color: var(--muted); font-size: 11px; text-transform: uppercase; letter-spacing: .05em; padding: 10px 12px; border-bottom: 1px solid var(--border); white-space: nowrap; }
  td { padding: 10px 12px; border-bottom: 1px solid #f1f5f9; vertical-align: top; }
  tr:hover td { background: #f8fafc; }
  .code { font-family: ui-monospace, Consolas, monospace; font-size: 12px; font-weight: 700; color: var(--brand); white-space: nowrap; }
  .title { font-weight: 600; color: var(--text); }
  .desc { font-size: 12px; color: var(--muted); margin-top: 2px; max-width: 360px; }
  .badge { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 11px; font-weight: 700; background: #f1f5f9; color: #334155; }
  .b-ok { background: #ecfdf5; color: #047857; } .b-warn { background: #fffbeb; color: #b45309; } .b-err { background: #fff1f2; color: #be123c; }
  .links { display: flex; flex-direction: column; gap: 5px; min-width: 170px; }
  .file-link { display: inline-block; font-size: 12px; font-weight: 600; color: var(--brand); text-decoration: none; }
  .file-link:hover { text-decoration: underline; }
  .anexo-link { font-size: 11px; color: #1d4ed8; text-decoration: none; display: block; }
  .anexo-link:hover { text-decoration: underline; }
  .pager { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 10px; padding-top: 12px; font-size: 13px; color: var(--muted); }
  .empty { text-align: center; padding: 36px 16px; color: var(--muted); }
  @media print { .filters, .check-row, .pager { display: none; } }
</style>
</head>
<body>
<header>
  <h1>Respaldo documental offline — ${safeRoot}</h1>
  <p>Generado desde SIGDAF el ${fechaFormateada} por ${safeAuthor} · Alcance: ${safeScope} · Organización: ${safeMode}</p>
</header>
<main>
  <div class="grid-kpi" id="kpis"></div>
  <section class="panel">
    <div class="filters">
      <div style="grid-column: span 2;">
        <label for="f-q">Buscar</label>
        <input id="f-q" type="search" placeholder="Código, título, descripción, entidad, archivador o anexo...">
      </div>
      <div><label for="f-anio">Año</label><select id="f-anio"><option value="">Todos</option></select></div>
      <div><label for="f-cat">Categoría</label><select id="f-cat"><option value="">Todas</option></select></div>
      <div><label for="f-arch">Archivador</label><select id="f-arch"><option value="">Todos</option></select></div>
      <div><label for="f-mov">Movimiento</label><select id="f-mov"><option value="">Todos</option></select></div>
      <div><label for="f-est">Estado</label><select id="f-est"><option value="">Todos</option></select></div>
    </div>
    <div class="check-row">
      <label style="display:inline-flex;align-items:center;gap:6px;cursor:pointer;"><input type="checkbox" id="f-anexos"> Solo documentos con anexos</label>
      <button type="button" class="btn" id="btn-reset">Limpiar filtros</button>
      <a class="btn" href="./00_INDICE_GENERAL.csv">Abrir índice CSV (Excel)</a>
      <span id="result-count" style="margin-left:auto;font-weight:600;color:#334155;"></span>
    </div>
  </section>
  <section class="panel" style="padding:0;">
    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th>Código / Fecha</th>
            <th>Documento</th>
            <th>Categoría / Archivador</th>
            <th>Entidad</th>
            <th style="text-align:right;">Monto</th>
            <th>Estado</th>
            <th>Archivos locales</th>
          </tr>
        </thead>
        <tbody id="tbody"></tbody>
      </table>
    </div>
    <div class="pager" style="padding:12px 16px;">
      <span id="page-info"></span>
      <div style="display:flex;gap:8px;">
        <button type="button" class="btn" id="prev">Anterior</button>
        <button type="button" class="btn" id="next">Siguiente</button>
      </div>
    </div>
  </section>
</main>
<script type="application/json" id="sigdaf-data">${safeDataJson}</script>
<script>
(function(){
  const raw = JSON.parse(document.getElementById("sigdaf-data").textContent || "{}");
  const rows = Array.isArray(raw.rows) ? raw.rows : [];
  const meta = raw.meta || {};
  const PAGE_SIZE = 50;
  let page = 1;

  const $ = (id) => document.getElementById(id);
  const money = (n) => "S/ " + Number(n || 0).toLocaleString("es-PE", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const toHref = (rel) => "./" + String(rel).split("/").map(encodeURIComponent).join("/");

  const fillSelect = (el, values) => {
    values.forEach((v) => { const o = document.createElement("option"); o.value = String(v); o.textContent = String(v); el.appendChild(o); });
  };
  const uniq = (arr, numericDesc) => {
    const s = Array.from(new Set(arr.filter((v) => v !== null && v !== undefined && v !== "")));
    return numericDesc ? s.sort((a, b) => Number(b) - Number(a)) : s.sort((a, b) => String(a).localeCompare(String(b), "es"));
  };

  fillSelect($("f-anio"), uniq(rows.map((r) => r.a), true));
  fillSelect($("f-cat"), uniq(rows.map((r) => r.cat), false));
  fillSelect($("f-arch"), uniq(rows.map((r) => r.arch), false));
  fillSelect($("f-mov"), uniq(rows.map((r) => r.mov), false));
  fillSelect($("f-est"), uniq(rows.map((r) => r.est), false));

  function getFiltered() {
    const q = $("f-q").value.trim().toLowerCase();
    const anio = $("f-anio").value;
    const cat = $("f-cat").value;
    const arch = $("f-arch").value;
    const mov = $("f-mov").value;
    const est = $("f-est").value;
    const onlyAx = $("f-anexos").checked;
    return rows.filter((r) => {
      if (anio && String(r.a) !== anio) return false;
      if (cat && r.cat !== cat) return false;
      if (arch && r.arch !== arch) return false;
      if (mov && r.mov !== mov) return false;
      if (est && r.est !== est) return false;
      if (onlyAx && (!r.ax || r.ax.length === 0)) return false;
      if (!q) return true;
      const hay = [r.c, r.f, r.tit, r.des, r.cat, r.arch, r.ent, r.edoc, r.op, ...(r.ax || []).map((x) => x.t + " " + x.tp)].join(" ").toLowerCase();
      return hay.includes(q);
    });
  }

  function renderKpis(list) {
    let ing = 0, egr = 0, axCount = 0;
    list.forEach((r) => {
      if (r.mov === "Ingreso") ing += Number(r.mon || 0);
      else if (r.mov === "Egreso") egr += Number(r.mon || 0);
      axCount += (r.ax || []).length;
    });
    const kpis = $("kpis");
    kpis.textContent = "";
    const cards = [
      { v: list.length.toLocaleString("es-PE"), l: "Documentos mostrados (" + axCount.toLocaleString("es-PE") + " anexos)", cls: "teal" },
      { v: money(ing), l: "Ingresos en vista", cls: "green" },
      { v: money(egr), l: "Egresos en vista", cls: "red" },
      { v: (meta.filesReady || 0).toLocaleString("es-PE") + " / " + (meta.totalFilesPlanned || 0).toLocaleString("es-PE"), l: "Archivos descargados en respaldo", cls: "" },
    ];
    cards.forEach((c) => {
      const d = document.createElement("div"); d.className = "kpi";
      const v = document.createElement("div"); v.className = "val " + c.cls; v.textContent = c.v;
      const l = document.createElement("div"); l.className = "lbl"; l.textContent = c.l;
      d.append(v, l); kpis.appendChild(d);
    });
  }

  function render() {
    const filtered = getFiltered();
    renderKpis(filtered);
    const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
    if (page > totalPages) page = totalPages;
    const slice = filtered.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);
    $("result-count").textContent = filtered.length.toLocaleString("es-PE") + " documentos encontrados";
    $("page-info").textContent = "Página " + page + " de " + totalPages;
    $("prev").disabled = page <= 1;
    $("next").disabled = page >= totalPages;

    const tbody = $("tbody");
    tbody.textContent = "";
    if (!slice.length) {
      const tr = document.createElement("tr");
      const td = document.createElement("td"); td.colSpan = 7; td.className = "empty";
      td.textContent = "No hay documentos que coincidan con los filtros seleccionados.";
      tr.appendChild(td); tbody.appendChild(tr);
      return;
    }

    slice.forEach((r) => {
      const tr = document.createElement("tr");

      const tdCode = document.createElement("td");
      const cDiv = document.createElement("div"); cDiv.className = "code"; cDiv.textContent = r.c;
      const fDiv = document.createElement("div"); fDiv.className = "desc"; fDiv.textContent = r.f;
      tdCode.append(cDiv, fDiv);

      const tdDoc = document.createElement("td");
      const tDiv = document.createElement("div"); tDiv.className = "title"; tDiv.textContent = r.tit;
      tdDoc.appendChild(tDiv);
      if (r.des) { const dDiv = document.createElement("div"); dDiv.className = "desc"; dDiv.textContent = r.des; tdDoc.appendChild(dDiv); }

      const tdCat = document.createElement("td");
      const catDiv = document.createElement("div"); catDiv.textContent = r.cat;
      const archDiv = document.createElement("div"); archDiv.className = "desc"; archDiv.textContent = r.arch;
      tdCat.append(catDiv, archDiv);

      const tdEnt = document.createElement("td");
      tdEnt.textContent = r.ent || "—";
      if (r.edoc) { const ed = document.createElement("div"); ed.className = "desc"; ed.textContent = r.edoc; tdEnt.appendChild(ed); }

      const tdMon = document.createElement("td"); tdMon.style.textAlign = "right"; tdMon.style.whiteSpace = "nowrap"; tdMon.style.fontWeight = "700";
      if (r.mov === "Ingreso") { tdMon.className = "green"; tdMon.textContent = "+ " + money(r.mon); }
      else if (r.mov === "Egreso") { tdMon.className = "red"; tdMon.textContent = "- " + money(r.mon); }
      else { tdMon.style.color = "#64748b"; tdMon.textContent = "Documentario"; }

      const tdEst = document.createElement("td");
      const b1 = document.createElement("span"); b1.className = "badge"; b1.textContent = r.est;
      tdEst.appendChild(b1);
      if (r.dl && r.dl !== "Completo") {
        const br = document.createElement("div"); br.style.marginTop = "4px";
        const b2 = document.createElement("span");
        b2.className = "badge " + (r.dl.startsWith("Con error") ? "b-err" : "b-warn");
        b2.textContent = r.dl;
        br.appendChild(b2); tdEst.appendChild(br);
      }

      const tdFiles = document.createElement("td");
      const links = document.createElement("div"); links.className = "links";
      if (r.p) {
        const a = document.createElement("a");
        a.className = "file-link";
        a.href = toHref(r.p);
        a.target = "_blank";
        a.rel = "noopener noreferrer";
        a.textContent = r.pok ? "Abrir documento principal" : "Principal (revisar descarga)";
        links.appendChild(a);
      } else {
        const span = document.createElement("span"); span.className = "desc"; span.textContent = "Sin archivo digital";
        links.appendChild(span);
      }
      if (r.ax && r.ax.length) {
        r.ax.forEach((ax, idx) => {
          const a = document.createElement("a");
          a.className = "anexo-link";
          a.href = toHref(ax.p);
          a.target = "_blank";
          a.rel = "noopener noreferrer";
          a.textContent = "Anexo " + (idx + 1) + " (" + ax.tp + "): " + ax.t;
          links.appendChild(a);
        });
      }
      tdFiles.appendChild(links);

      tr.append(tdCode, tdDoc, tdCat, tdEnt, tdMon, tdEst, tdFiles);
      tbody.appendChild(tr);
    });
  }

  ["f-q", "f-anio", "f-cat", "f-arch", "f-mov", "f-est", "f-anexos"].forEach((id) => {
    $(id).addEventListener(id === "f-q" ? "input" : "change", () => { page = 1; render(); });
  });
  $("btn-reset").addEventListener("click", () => {
    ["f-q", "f-anio", "f-cat", "f-arch", "f-mov", "f-est"].forEach((id) => { $(id).value = ""; });
    $("f-anexos").checked = false;
    page = 1;
    render();
  });
  $("prev").addEventListener("click", () => { if (page > 1) { page -= 1; render(); window.scrollTo(0, 0); } });
  $("next").addEventListener("click", () => { page += 1; render(); window.scrollTo(0, 0); });
  render();
})();
</script>
</body>
</html>`;
}
