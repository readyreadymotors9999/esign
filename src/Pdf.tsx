import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { parsePageRange } from "../supabase/functions/_shared/page-range.ts";
import * as pdfjs from "pdfjs-dist/legacy/build/pdf.mjs";
import worker from "pdfjs-dist/legacy/build/pdf.worker.min.mjs?url";
import type { Field } from "./api";
import { signatureFieldKey } from "../supabase/functions/_shared/validation";
import { Loading } from "./Loading";
import {
  pdfMemoryGeneration,
  readPdfBytes,
  rememberPdfBytes,
  readPageBitmap,
  rememberPageBitmap,
} from "./pdfMemory";
pdfjs.GlobalWorkerOptions.workerSrc = worker;
let rendererWorker: pdfjs.PDFWorker | undefined;
function getRendererWorker() {
  if (!rendererWorker || rendererWorker.destroyed) {
    const created = new pdfjs.PDFWorker();
    rendererWorker = created;
    void created.promise.catch(() => {
      created.destroy();
      if (rendererWorker === created) rendererWorker = undefined;
    });
  }
  return rendererWorker;
}
export async function preparePdfRenderer() {
  await getRendererWorker().promise;
}

export function Pdf({
  url,
  cacheKey,
  fields,
  place,
  remove,
  onReady,
  onEdit,
  busy = false,
  toolsHost,
  externalTools = false,
  rangeEditing = false,
  onFieldActivate,
  updateField,
  duplicateField,
  signaturePreviews = {},
  datePreviews = {},
  signerNames = {},
  onChooseRecipient,
  onRemoveSigner,
  onRecipientHost,
  zoomHost,
  appliedSignatureFields,
  onChangeSignature,
  editableSigners = [],
}: {
  appliedSignatureFields?: Set<string>;
  onChangeSignature?: (index: number, field: Field) => void;
  editableSigners?: string[];
  onRecipientHost?: (host: HTMLDivElement | null) => void;
  zoomHost?: HTMLElement | null;
  onChooseRecipient?: (id?: string) => void;
  onRemoveSigner?: (id: string) => void;
  cacheKey?: string;
  url: string;
  fields: Field[];
  place?: (field: Field) => void;
  remove?: (index: number) => void;
  onReady?: (ready: boolean) => void;
  onEdit?: (
    operation: "delete" | "delete-range" | "blank" | "append" | "replace",
    page: number,
    file?: File,
    range?: string,
  ) => void;
  busy?: boolean;
  toolsHost?: HTMLElement | null;
  externalTools?: boolean;
  rangeEditing?: boolean;
  onFieldActivate?: (index: number, field: Field) => void;
  updateField?: (index: number, patch: Partial<Field>) => void;
  duplicateField?: (index: number) => void;
  signaturePreviews?: Partial<Record<string, string>>;
  datePreviews?: Partial<Record<string, string>>;
  signerNames?: Partial<Record<string, string>>;
}) {
  const viewer = useRef<HTMLDivElement>(null);
  const [zoom, setZoom] = useState(1);
  const zoomRef = useRef(1);
  const setPreviewZoom = useCallback(
    (requested: number, point?: { x: number; y: number }) => {
      const next = Math.max(0.5, Math.min(2, requested));
      const previous = zoomRef.current;
      if (next === previous) return;
      const scroll = viewer.current?.closest<HTMLElement>(".document-scroll");
      const rect = scroll?.getBoundingClientRect();
      const x =
        point && rect ? point.x - rect.left : (scroll?.clientWidth || 0) / 2;
      const y =
        point && rect ? point.y - rect.top : (scroll?.clientHeight || 0) / 2;
      const left = scroll?.scrollLeft || 0,
        top = scroll?.scrollTop || 0;
      zoomRef.current = next;
      setZoom(next);
      requestAnimationFrame(() => {
        if (scroll) {
          scroll.scrollLeft = ((left + x) * next) / previous - x;
          scroll.scrollTop = ((top + y) * next) / previous - y;
        }
      });
    },
    [],
  );
  useEffect(() => {
    const element = viewer.current;
    if (!element || !zoomHost) return;
    const wheel = (e: WheelEvent) => {
      if (!e.ctrlKey) return;
      e.preventDefault();
      setPreviewZoom(zoomRef.current * Math.exp(-e.deltaY * 0.01), {
        x: e.clientX,
        y: e.clientY,
      });
    };
    let start = 1;
    const gestureStart = (e: Event) => {
      e.preventDefault();
      start = zoomRef.current;
    };
    const gestureChange = (event: Event) => {
      event.preventDefault();
      const e = event as Event & {
        scale: number;
        clientX: number;
        clientY: number;
      };
      setPreviewZoom(start * e.scale, { x: e.clientX, y: e.clientY });
    };
    element.addEventListener("wheel", wheel, { passive: false });
    element.addEventListener("gesturestart", gestureStart, { passive: false });
    element.addEventListener("gesturechange", gestureChange, {
      passive: false,
    });
    return () => {
      element.removeEventListener("wheel", wheel);
      element.removeEventListener("gesturestart", gestureStart);
      element.removeEventListener("gesturechange", gestureChange);
    };
  }, [zoomHost, setPreviewZoom]);
  useEffect(() => {
    const dismiss = (event: PointerEvent) => {
      if (
        (event.target as Element | null)?.closest(".field, .signature-dialog")
      )
        return;
      setActiveField(undefined);
      setMenuField(undefined);
    };
    document.addEventListener("pointerdown", dismiss, true);
    return () => document.removeEventListener("pointerdown", dismiss, true);
  }, []);
  const [activeField, setActiveField] = useState<number>();
  const [menuField, setMenuField] = useState<number>();
  const [pdf, setPdf] = useState<pdfjs.PDFDocumentProxy>();
  const [allPagesReady, setAllPagesReady] = useState(false);
  const [error, setError] = useState("");
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [signer, setSigner] = useState<string>("company");
  useEffect(() => {
    if (signer !== "company" && !signerNames[signer]) setSigner("company");
  }, [signer, signerNames[signer]]);
  const [addingField, setAddingField] = useState(false);
  const placementArmed = useRef(false);
  function cancelPlacement() {
    placementArmed.current = false;
    setAddingField(false);
    setType(undefined);
  }
  useEffect(() => {
    const escape = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        placementArmed.current = false;
        setAddingField(false);
        setType(undefined);
      }
    };
    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  }, []);
  const [type, setType] = useState<"signature" | "date" | undefined>(undefined);
  const [customRange, setCustomRange] = useState("");
  const [rangeError, setRangeError] = useState("");
  const [editPage, setEditPage] = useState(1);
  useEffect(() => {
    if (pdf) setEditPage((p) => Math.min(p, pdf.numPages));
  }, [pdf]);
  const rendered = useRef(new Set<number>());
  useEffect(() => {
    placementArmed.current = false;
    setAddingField(false);
    setType(undefined);
    rendered.current.clear();
    setAllPagesReady(false);
    onReady?.(false);
    setPdf(undefined);
    setActiveField(undefined);
    setMenuField(undefined);
    setError("");
    let active = true;
    const generation = pdfMemoryGeneration();
    const cached = cacheKey ? readPdfBytes(cacheKey) : undefined;
    const task = pdfjs.getDocument({
      ...(cached ? { data: cached } : { url }),
      worker: getRendererWorker(),
      cMapUrl: `${import.meta.env.BASE_URL}pdfjs/${pdfjs.version}/cmaps/`,
      cMapPacked: true,
      standardFontDataUrl: `${import.meta.env.BASE_URL}pdfjs/${pdfjs.version}/standard_fonts/`,
      wasmUrl: `${import.meta.env.BASE_URL}pdfjs/${pdfjs.version}/wasm/`,
      // Native image decoders / OffscreenCanvas vary across iOS Safari versions.
      isImageDecoderSupported: false,
      isOffscreenCanvasSupported: false,
    });
    task.promise
      .then((document) => {
        if (!active) return;
        setPdf(document);
        if (cacheKey && !cached)
          void document
            .getData()
            .then((data) => {
              if (active) rememberPdfBytes(cacheKey, data, generation);
            })
            .catch(() => {});
      })
      .catch(() => {
        if (active)
          setError(
            "Unable to render PDF. Refresh to request a new document link.",
          );
      });
    return () => {
      active = false;
      void task.destroy();
    };
  }, [url, cacheKey, onReady, loadAttempt]);
  const pageReady = useCallback(
    (page: number) => {
      rendered.current.add(page);
      if (rendered.current.size === pdf?.numPages) {
        setAllPagesReady(true);
        onReady?.(true);
      }
    },
    [pdf, onReady],
  );
  const pageError = useCallback(() => {
    setError("Unable to render a PDF page. Refresh before signing.");
    onReady?.(false);
  }, [onReady]);
  const tools = place ? (
    <aside className="toolbar pdf-tools" aria-label="PDF editing tools">
      <label className="field-signer">
        Field signer
        <select
          aria-label="Field signer"
          value={signer}
          onChange={(e) => {
            cancelPlacement();
            if (e.target.value === "manage" || e.target.value === "new") {
              onChooseRecipient?.(e.target.value === "new" ? "__new" : "__saved");
              return;
            }
            setSigner(e.target.value);
          }}
        >
          <option value="company">Lichen Wang</option>
          {Object.entries(signerNames).filter(([id, name]) => id !== "company" && name).map(([id, name]) => (
            <option key={id} value={id}>{name}</option>
          ))}
          <option value="manage">Choose from recipients…</option>
          <option value="new">Add new signer…</option>
        </select>
      </label>
      {signer !== "company" && signerNames[signer] && (
        <div className="selected-signer-actions">
        <button
          type="button"
          className="secondary edit-selected-recipient"
          onClick={() => {
            cancelPlacement();
            onChooseRecipient?.(signer);
          }}
        >
          Edit signer
        </button>
        {onRemoveSigner && <button type="button" className="secondary remove-selected-signer" disabled={busy} onClick={() => { cancelPlacement(); onRemoveSigner(signer); }}>Remove signer</button>}
        </div>
      )}
      <div className="signer-recipient-editor" ref={onRecipientHost} />
      <span>Place field</span>
      {(["signature", "date"] as const).map((fieldType) => (
        <button
          key={fieldType}
          type="button"
          disabled={busy || !pdf || !allPagesReady}
          aria-pressed={addingField && type === fieldType}
          className={addingField && type === fieldType ? "active" : "secondary"}
          onClick={() => {
            if (addingField && type === fieldType) {
              cancelPlacement();
              return;
            }
            if (signer !== "company" && !signerNames[signer]) {
              cancelPlacement();
              onChooseRecipient?.();
              return;
            }
            placementArmed.current = true;
            setType(fieldType);
            setAddingField(true);
          }}
        >
          {fieldType === "signature" ? "Signature" : "Date"}
        </button>
      ))}
      {onEdit && pdf && (
        <div className="page-tools">
          <h3>Edit PDF</h3>
          <label>
            Selected page
            <select
              value={editPage}
              onChange={(e) => setEditPage(Number(e.target.value))}
            >
              {Array.from({ length: pdf.numPages }, (_, i) => (
                <option key={i} value={i + 1}>
                  Page {i + 1}
                </option>
              ))}
            </select>
          </label>
          <button
            type="button"
            disabled={busy || pdf.numPages >= 100}
            className="secondary"
            onClick={() => onEdit("blank", editPage)}
          >
            Add blank page after
          </button>
          <button
            type="button"
            disabled={busy || pdf.numPages <= 1}
            className="secondary"
            onClick={() => {
              if (
                confirm(
                  `Delete page ${editPage}? Fields on that page will also be removed.`,
                )
              )
                onEdit("delete", editPage);
            }}
          >
            Delete selected page
          </button>
          {rangeEditing && (
            <div className="range-delete">
              <label>
                Custom page range
                <input
                  value={customRange}
                  onChange={(e) => {
                    setCustomRange(e.target.value);
                    setRangeError("");
                  }}
                  placeholder="1-3, 4, 7"
                />
              </label>
              <button
                type="button"
                className="secondary"
                disabled={busy || !customRange.trim()}
                onClick={() => {
                  try {
                    const pages = parsePageRange(customRange, pdf.numPages);
                    if (pages.length >= pdf.numPages)
                      throw new Error(
                        "Keep at least one page in the document.",
                      );
                    if (
                      confirm(
                        `Delete pages ${pages.join(", ")}? Fields on those pages will also be removed.`,
                      )
                    ) {
                      onEdit("delete-range", editPage, undefined, customRange);
                      setCustomRange("");
                    }
                  } catch (e) {
                    setRangeError((e as Error).message);
                  }
                }}
              >
                Delete custom page range
              </button>
              {rangeError && (
                <small role="alert" className="range-error">
                  {rangeError}
                </small>
              )}
            </div>
          )}
          <label
            className={`button secondary file-tool ${busy ? "disabled" : ""}`}
          >
            Append PDF
            <input
              hidden
              disabled={busy}
              type="file"
              accept="application/pdf,.pdf"
              onChange={(e) => {
                const file = e.target.files?.[0];
                e.target.value = "";
                if (file) onEdit("append", editPage, file);
              }}
            />
          </label>
          <label
            className={`button secondary file-tool ${busy ? "disabled" : ""}`}
          >
            Replace entire PDF
            <input
              hidden
              disabled={busy}
              type="file"
              accept="application/pdf,.pdf"
              onChange={(e) => {
                const file = e.target.files?.[0];
                e.target.value = "";
                if (
                  file &&
                  confirm(
                    "Replace the draft PDF? All placed fields and the current signature will be cleared.",
                  )
                )
                  onEdit("replace", editPage, file);
              }}
            />
          </label>
          <small>
            Edits save immediately. Original revisions stay private. Only drafts
            can be edited.
          </small>
        </div>
      )}
    </aside>
  ) : null;
  return (
    <div
      ref={viewer}
      className={place && !externalTools ? "pdf-editor-layout" : "pdf-viewer"}
    >
      {externalTools
        ? toolsHost && tools
          ? createPortal(tools, toolsHost)
          : null
        : tools}
      {zoomHost &&
        createPortal(
          <div
            className="pdf-zoom-controls"
            role="group"
            aria-label="PDF zoom controls"
          >
            <button
              type="button"
              aria-label="Zoom out"
              disabled={zoom <= 0.5}
              onClick={() => setPreviewZoom(zoom - 0.1)}
            >
              −
            </button>
            <input
              aria-label="PDF zoom"
              type="range"
              min={50}
              max={200}
              step={1}
              value={Math.round(zoom * 100)}
              onChange={(e) => setPreviewZoom(Number(e.target.value) / 100)}
            />
            <button
              type="button"
              aria-label="Zoom in"
              disabled={zoom >= 2}
              onClick={() => setPreviewZoom(zoom + 0.1)}
            >
              +
            </button>
            <span className="zoom-value" aria-label="Current PDF zoom">
              {Math.round(zoom * 100)}%
            </span>
            <button
              type="button"
              className="zoom-reset"
              title="Reset to 100%"
              aria-label="Reset PDF zoom to 100%"
              onClick={() => setPreviewZoom(1)}
            >
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true">
                <rect x="3" y="3" width="18" height="18" rx="2" />
                <path d="M8 11V8h3m2 0h3v3m0 2v3h-3m-2 0H8v-3" strokeLinecap="round" />
              </svg>
            </button>
          </div>,
          zoomHost,
        )}
      <div className="pdf-pages">
        {error && <div>
          <p role="alert">{error}</p>
          <button type="button" className="secondary" onClick={() => setLoadAttempt(value => value + 1)}>Retry PDF</button>{" "}
          <a href={url} target="_blank" rel="noreferrer">Open PDF separately</a>
        </div>}
        {!allPagesReady && !error && <Loading>Loading PDF…</Loading>}
        {pdf &&
          Array.from({ length: pdf.numPages }, (_, i) => (
            <Page
              key={i}
              pdf={pdf}
              cacheKey={cacheKey}
              placementSigner={signer}
              zoom={zoom}
              page={i + 1}
              fields={fields}
              place={
                place && addingField && !busy
                  ? (f) => {
                      if (!placementArmed.current) return;
                      cancelPlacement();
                      if (signer !== "company" && !signerNames[signer]) {
                        onChooseRecipient?.();
                        return;
                      }
                      place({ ...f, signer });
                    }
                  : undefined
              }
              remove={remove}
              type={type || "signature"}
              onRendered={pageReady}
              onFailure={pageError}
              activeField={activeField}
              menuField={menuField}
              onMenu={(index) =>
                setMenuField(menuField === index ? undefined : index)
              }
              onActivate={(index, field) => {
                cancelPlacement();
                setActiveField(index);
                setMenuField(undefined);
                onFieldActivate?.(index, field);
              }}
              updateField={updateField}
              duplicateField={
                duplicateField
                  ? (index) => {
                      duplicateField(index);
                      setActiveField(fields.length);
                      setMenuField(undefined);
                    }
                  : undefined
              }
              onDelete={
                remove
                  ? (index) => {
                      remove(index);
                      setActiveField(undefined);
                      setMenuField(undefined);
                    }
                  : undefined
              }
              appliedSignatureFields={appliedSignatureFields}
              onChangeSignature={onChangeSignature}
              editableSigners={editableSigners}
              signaturePreviews={signaturePreviews}
              datePreviews={datePreviews}
              signerNames={signerNames}
            />
          ))}
      </div>
    </div>
  );
}
function Page({
  pdf,
  cacheKey,
  placementSigner,
  zoom,
  page,
  fields,
  place,
  remove,
  type,
  onRendered,
  onFailure,
  activeField,
  menuField,
  onMenu,
  onActivate,
  updateField,
  duplicateField,
  onDelete,
  appliedSignatureFields,
  onChangeSignature,
  editableSigners,
  signaturePreviews,
  datePreviews,
  signerNames,
}: {
  pdf: pdfjs.PDFDocumentProxy;
  cacheKey?: string;
  placementSigner: string;
  zoom: number;
  page: number;
  fields: Field[];
  place?: (f: Field) => void;
  remove?: (i: number) => void;
  type: Field["type"];
  onRendered: (page: number) => void;
  onFailure: () => void;
  activeField?: number;
  menuField?: number;
  onMenu: (index: number) => void;
  onActivate: (index: number, field: Field) => void;
  updateField?: (index: number, patch: Partial<Field>) => void;
  duplicateField?: (index: number) => void;
  onDelete?: (index: number) => void;
  appliedSignatureFields?: Set<string>;
  onChangeSignature?: (index: number, field: Field) => void;
  editableSigners: string[];
  signaturePreviews: Partial<Record<string, string>>;
  datePreviews: Partial<Record<string, string>>;
  signerNames: Partial<Record<string, string>>;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const container = useRef<HTMLDivElement>(null);
  const [painted, setPainted] = useState(false);
  const [renderFailed, setRenderFailed] = useState(false);
  const [pixelWidth, setPixelWidth] = useState(0);
  const [availableWidth, setAvailableWidth] = useState(0);
  useEffect(() => {
    const element = container.current;
    if (!element) return;
    const measure = () => {
      setAvailableWidth(element.parentElement!.clientWidth);
      setPixelWidth(
        Math.max(
          1,
          Math.ceil(
            element.getBoundingClientRect().width * window.devicePixelRatio,
          ),
        ),
      );
    };
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    observer.observe(element.parentElement!);
    window.addEventListener("resize", measure);
    measure();
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, []);
  const drag = useRef<
    | {
        index: number;
        startX: number;
        startY: number;
        x: number;
        y: number;
        moved: boolean;
      }
    | undefined
  >(undefined);
  const suppressClick = useRef(false);
  const [hover, setHover] = useState<Field>();
  const placementEnabled = !!place;
  useEffect(() => {
    setHover(undefined);
  }, [placementEnabled, type, zoom]);
  function placementAt(clientX: number, clientY: number): Field {
    const rect = container.current!.getBoundingClientRect();
    const width = type === "signature" ? 0.25 : 0.14;
    const height = type === "signature" ? 0.04 : 0.028;
    return {
      page,
      type,
      width,
      height,
      x: Math.max(0, Math.min(1 - width, (clientX - rect.left) / rect.width - width / 2)),
      y: Math.max(0, Math.min(1 - height, (clientY - rect.top) / rect.height - height / 2)),
    };
  }

  const alignmentGuides = { x: new Set<number>(), y: new Set<number>() };
  if (place && hover && container.current) {
    const rect = container.current.getBoundingClientRect();
    for (const field of fields.filter((field) => field.page === page)) {
      for (const axis of ["x", "y"] as const) {
        const size = axis === "x" ? "width" : "height";
        const pixels = axis === "x" ? rect.width : rect.height;
        for (const anchor of [0, 0.5, 1]) {
          const coordinate = field[axis] + field[size] * anchor;
          if ([0, 0.5, 1].some((edge) =>
            Math.abs(hover[axis] + hover[size] * edge - coordinate) * pixels <= 6,
          )) alignmentGuides[axis].add(coordinate);
        }
      }
    }
  }

  const [ratio, setRatio] = useState(1.294);
  const [pageWidth, setPageWidth] = useState(816);
  useEffect(() => {
    if (!pixelWidth) return;
    let cancelled = false;
    let render: pdfjs.RenderTask | undefined;
    const generation = pdfMemoryGeneration();
    const bitmapKey = cacheKey
      ? `${cacheKey}:page:${page}:pixels:${pixelWidth}`
      : undefined;
    const cached = bitmapKey ? readPageBitmap(bitmapKey) : undefined;
    if (cached && canvas.current) {
      setRatio(cached.ratio);
      setPageWidth(cached.pageWidth);
      canvas.current.width = cached.canvas.width;
      canvas.current.height = cached.canvas.height;
      canvas.current.getContext("2d")!.drawImage(cached.canvas, 0, 0);
      setPainted(true);
      onRendered(page);
      return;
    }

    pdf
      .getPage(page)
      .then(async (p) => {
        if (cancelled || !canvas.current) return;
        const base = p.getViewport({ scale: 1 });
        setPageWidth((base.width * 96) / 72);
        const mobile = navigator.maxTouchPoints > 0 || window.matchMedia("(pointer: coarse)").matches;
        // Bound total mobile canvas use, including PDFs with many pages and high-DPR screens.
        const budget = mobile ? Math.min(2_000_000, 12_000_000 / pdf.numPages) : 16_000_000;
        const scale = Math.min(
          pixelWidth / base.width,
          Math.sqrt(budget / (base.width * base.height)),
          4096 / base.width,
          4096 / base.height,
        );
        // Retry once at lower resolution if Safari rejects a canvas allocation/draw.
        for (let attempt = 0; attempt < 2; attempt++) {
          if (cancelled || !canvas.current) return;
          const viewport = p.getViewport({ scale: scale / (attempt + 1) });
          setRatio(viewport.height / viewport.width);
          const surface = document.createElement("canvas");
          try {
            surface.width = Math.ceil(viewport.width);
            surface.height = Math.ceil(viewport.height);
            render = p.render({ canvas: surface, viewport });
            await render.promise;
            if (cancelled || !canvas.current) return;
            canvas.current.width = surface.width;
            canvas.current.height = surface.height;
            const context = canvas.current.getContext("2d");
            if (!context) throw new Error("Canvas allocation unavailable");
            context.drawImage(surface, 0, 0);
            if (bitmapKey) {
              const copy = document.createElement("canvas");
              copy.width = surface.width;
              copy.height = surface.height;
              const copyContext = copy.getContext("2d");
              if (copyContext) {
                copyContext.drawImage(surface, 0, 0);
                rememberPageBitmap(bitmapKey, { canvas: copy, ratio: viewport.height / viewport.width, pageWidth: (base.width * 96) / 72 }, generation);
              } else { copy.width = copy.height = 0; }
            }
            setPainted(true);
            setRenderFailed(false);
            onRendered(page);
            return;
          } catch (error) {
            if (cancelled || (error as Error)?.name === "RenderingCancelledException") return;
            if (attempt === 1) throw error;
          } finally {
            surface.width = surface.height = 0;
          }
        }
      })
      .catch((e) => {
        if (!cancelled && e?.name !== "RenderingCancelledException") {
          setRenderFailed(true);
          onFailure();
        }
      });
    return () => {
      cancelled = true;
      render?.cancel();
      if (canvas.current) canvas.current.width = canvas.current.height = 0;
    };
  }, [pdf, page, pixelWidth, cacheKey, onRendered, onFailure]);
  function menuStyle(index: number) {
    const button = container.current?.querySelector<HTMLElement>(`[data-field-settings="${index}"]`);
    if (!button) return undefined;
    const controls = button.parentElement!.getBoundingClientRect();
    const rect = button.getBoundingClientRect();
    const width = Math.min(260, window.innerWidth - 32);
    const viewportLeft = Math.max(16, Math.min(rect.right - width, window.innerWidth - width - 16));
    return { width, left: viewportLeft - controls.left, right: "auto" };
  }
  return (
    <div
      ref={container}
      className={`pdf-page ${place ? "placing-field" : ""}`}
      style={{
        aspectRatio: `1 / ${ratio}`,
        width: Math.min(pageWidth, availableWidth || pageWidth) * zoom,
      }}
      onPointerMove={(event) => {
        if (
          !place ||
          event.pointerType === "touch" ||
          (event.target as Element).closest(".field")
        ) {
          setHover(undefined);
          return;
        }
        setHover(placementAt(event.clientX, event.clientY));
      }}
      onPointerLeave={() => setHover(undefined)}
      onClick={(event) => {
        if (!place) return;
        place(placementAt(event.clientX, event.clientY));
        setHover(undefined);
      }}
    >
      <canvas
        ref={canvas}
        style={{ visibility: painted ? "visible" : "hidden" }}
      />
      {!painted && !renderFailed && (
        <div className="pdf-page-loading" aria-hidden="true">
          <span className="loading-spinner" />
          Rendering page {page}…
        </div>
      )}
      {(["x", "y"] as const).flatMap((axis) =>
        [...alignmentGuides[axis]].map((coordinate) => (
          <div
            key={`${axis}-${coordinate}`}
            aria-hidden="true"
            data-testid={`alignment-guide-${axis}`}
            className={`field-alignment-guide ${axis}`}
            style={axis === "x" ? { left: `${coordinate * 100}%` } : { top: `${coordinate * 100}%` }}
          />
        )),
      )}
      {place && hover && hover.type === type && (
        <div
          aria-hidden="true"
          data-testid="field-placement-preview"
          className={`field-placement-preview ${type} ${placementSigner === "company" ? "company" : "recipient"}`}
          style={{
            left: `${hover.x * 100}%`,
            top: `${hover.y * 100}%`,
            width: `${hover.width * 100}%`,
            height: `${hover.height * 100}%`,
          }}
        >
          {type === "signature" ? "Signature" : "Date"}
        </div>
      )}
      {painted &&
        fields.map((f, i) => {
          if (f.page !== page) return null;
          const owner = f.signer || "recipient",
            preview =
              f.type === "signature"
                ? (!appliedSignatureFields || appliedSignatureFields.has(signatureFieldKey(f)) ? signaturePreviews[owner] : undefined)
                : datePreviews[owner];
          return (
            <div
              key={i}
              className={`field ${f.type} ${owner === "company" ? "company" : "recipient"} ${activeField === i ? "selected-field" : ""} ${preview ? "filled-field" : ""}`}
              style={{
                left: `${f.x * 100}%`,
                top: `${f.y * 100}%`,
                width: `${f.width * 100}%`,
                height: `${f.height * 100}%`,
              }}
              onClick={(e) => e.stopPropagation()}
              role="group"
              aria-label={`${f.type} field on page ${page}`}
            >
              <button
                type="button"
                className="field-content"
                aria-label={`Open ${owner === "company" || owner === "recipient" ? owner : signerNames[owner] || "signer"} ${f.type} field ${i + 1} on page ${page}`}
                onPointerDown={(e) => {
                  if (!updateField || e.button !== 0) return;
                  e.stopPropagation();
                  e.currentTarget.setPointerCapture(e.pointerId);
                  suppressClick.current = false;
                  drag.current = {
                    index: i,
                    startX: e.clientX,
                    startY: e.clientY,
                    x: f.x,
                    y: f.y,
                    moved: false,
                  };
                }}
                onPointerMove={(e) => {
                  const d = drag.current;
                  if (!d || d.index !== i) return;
                  const dx = e.clientX - d.startX,
                    dy = e.clientY - d.startY;
                  if (!d.moved && Math.hypot(dx, dy) < 5) return;
                  d.moved = true;
                  const rect = e.currentTarget
                    .closest(".pdf-page")!
                    .getBoundingClientRect();
                  updateField?.(i, {
                    x: Math.max(
                      0,
                      Math.min(1 - f.width, d.x + dx / rect.width),
                    ),
                    y: Math.max(
                      0,
                      Math.min(1 - f.height, d.y + dy / rect.height),
                    ),
                  });
                }}
                onPointerUp={() => {
                  suppressClick.current = !!drag.current?.moved;
                  drag.current = undefined;
                }}
                onPointerCancel={() => {
                  suppressClick.current = true;
                  drag.current = undefined;
                }}
                onClick={(e) => {
                  e.stopPropagation();
                  if (suppressClick.current) {
                    suppressClick.current = false;
                    return;
                  }
                  onActivate(i, f);
                }}
              >
                {preview ? (
                  f.type === "signature" ? (
                    <img
                      draggable={false}
                      src={preview}
                      alt={`${signerNames[owner] || owner} signature preview`}
                    />
                  ) : (
                    <span className="date-value">{preview}</span>
                  )
                ) : (
                  <span className="field-label">
                    {f.type === "signature" ? "Signature" : "Date"}
                  </span>
                )}
              </button>
              {(updateField || (onChangeSignature && editableSigners.includes(owner))) && activeField === i && (
                <div
                  className={`field-controls ${f.y < 0.1 ? "below" : ""} ${f.x > 0.3 ? "align-right" : ""}`}
                  onClick={(e) => e.stopPropagation()}
                >
                  {updateField && <select
                    aria-label={`Signer for field ${i + 1}`}
                    value={owner}
                    onChange={(e) =>
                      updateField(i, {
                        signer: e.target.value,
                      })
                    }
                  >
                    <option value="company">Lichen Wang</option>
                    {Object.entries(signerNames).filter(([id, name]) => id !== "company" && name).map(([id, name]) => (
                      <option key={id} value={id}>{name}</option>
                    ))}
                  </select>}
                  <button
                    type="button"
                    className="field-settings"
                    data-field-settings={i}
                    aria-label={`Field settings ${i + 1}`}
                    aria-expanded={menuField === i}
                    onClick={() => onMenu(i)}
                  >
                    ⚙
                  </button>
                  {menuField === i && (
                    <div className="field-menu" role="menu" style={menuStyle(i)}>
                      {f.type === "signature" && editableSigners.includes(owner) && onChangeSignature && (
                        <button type="button" role="menuitem" onClick={() => { onMenu(i); onChangeSignature(i, f); }}>Change signature style</button>
                      )}
                      {duplicateField && <button
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          duplicateField?.(i);
                          onMenu(i);
                        }}
                      >
                        Duplicate
                      </button>}
                      {onDelete && <button
                        type="button"
                        role="menuitem"
                        className="danger-link"
                        onClick={() => onDelete?.(i)}
                      >
                        Delete
                      </button>}
                    </div>
                  )}
                </div>
              )}
            </div>
          );
        })}
      <span className="page-number">Page {page}</span>
    </div>
  );
}
