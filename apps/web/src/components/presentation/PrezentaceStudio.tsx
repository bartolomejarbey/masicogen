"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal, flushSync } from "react-dom";
import {
  MANUAL_PRESENTATION_MAX_SLIDES,
  buildManualPresentationRenderModel,
  createManualPresentationItem,
  createManualPresentationManifest,
  createManualPresentationSlideItems,
  getManualPresentationLayout,
  isBlankManualItem,
  manualPresentationDocumentSchema,
  manualPresentationLayouts,
  manualSlideGroupItems,
  padManualSlideItems,
  slideShowsPhotos,
  type ManualPresentationDocument,
  type ManualPresentationItem,
  type ManualPresentationLayoutId,
  type ManualPresentationSlide,
  type SectionKey
} from "@masico/shared";
import { TvComposition } from "@masico/render";
import {
  Archive,
  ArrowDown,
  ArrowUp,
  Copy,
  Download,
  Eye,
  FilePlus2,
  LayoutTemplate,
  Loader2,
  Move,
  Pencil,
  Plus,
  Save,
  Trash2,
  X
} from "lucide-react";
import type {
  PresentationCanteen,
  PresentationLocation,
  SavedManualPresentation
} from "@/lib/manual-presentations";
import { ContentInspector } from "./ContentInspector";
import { LayoutInspector } from "./LayoutInspector";
import { LayerEditorOverlay } from "./LayerEditorOverlay";
import { ManualPhotoPicker } from "../ManualPhotoPicker";
import { ScaledTvFrame } from "../ScaledTvFrame";

type GeneratedSlideSection = {
  sectionKey: SectionKey;
  items: Array<{
    name: string;
    description: string;
    priceCzk: number | null;
    allergens: ManualPresentationItem["allergens"];
  }>;
};

type StudioMessage = { tone: "ok" | "error" | "info"; text: string } | null;
type EditorMode = "content" | "layout";

const LOOP_LENGTH_PRESETS = [
  { seconds: 15, label: "15 s" },
  { seconds: 30, label: "30 s" },
  { seconds: 60, label: "1 min" },
  { seconds: 300, label: "5 min" },
  { seconds: 600, label: "10 min" },
  { seconds: 900, label: "15 min" },
  { seconds: 1800, label: "30 min" }
] as const;

function formatLoopLabel(seconds: number): string {
  return seconds < 60 ? `${seconds}s` : `${Math.round(seconds / 60)}min`;
}

export function PrezentaceStudio({
  initialDocument,
  initialPresentations,
  locations,
  canteens,
  canPersist,
  persistHint
}: {
  initialDocument: ManualPresentationDocument;
  initialPresentations: SavedManualPresentation[];
  locations: PresentationLocation[];
  canteens: PresentationCanteen[];
  canPersist: boolean;
  persistHint?: string;
}) {
  const [document, setDocument] = useState(initialDocument);
  const [presentations, setPresentations] = useState(initialPresentations);
  const [activeSaved, setActiveSaved] = useState<SavedManualPresentation | null>(null);
  const [activeSlideId, setActiveSlideId] = useState(initialDocument.slides[0]!.id);
  const [mode, setMode] = useState<EditorMode>("content");
  const [selectedLayerId, setSelectedLayerId] = useState<string | null>(null);
  const [assetUrls, setAssetUrls] = useState<Record<string, string>>({});
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [exportSnapshot, setExportSnapshot] = useState<ReturnType<typeof buildManualPresentationRenderModel> | null>(null);
  const exportInProgress = useRef(false);
  const [message, setMessage] = useState<StudioMessage>(null);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [previewSlideId, setPreviewSlideId] = useState(activeSlideId);
  const [slidePickerOpen, setSlidePickerOpen] = useState(false);
  const [photoTargetItemId, setPhotoTargetItemId] = useState<string | null>(null);
  const [generatingSlide, setGeneratingSlide] = useState(false);
  const [generatingPhotoId, setGeneratingPhotoId] = useState<string | null>(null);
  const [improvingFieldId, setImprovingFieldId] = useState<string | null>(null);
  const [loopSeconds, setLoopSeconds] = useState(300);
  const [mp4Busy, setMp4Busy] = useState(false);
  const [finishedMp4, setFinishedMp4] = useState<{
    url: string; name: string; source: ManualPresentationDocument; seconds: number;
  } | null>(null);
  useEffect(() => {
    if (finishedMp4) return () => URL.revokeObjectURL(finishedMp4.url);
  }, [finishedMp4]);
  const [mp4Progress, setMp4Progress] = useState<string | null>(null);
  const attemptedAssetIds = useRef(new Set<string>());

  const activeSlide =
    document.slides.find((slide) => slide.id === activeSlideId) ?? document.slides[0]!;
  const activeSlideIndex = document.slides.findIndex((slide) => slide.id === activeSlide.id);
  const previewDocument = useMemo(() => makePreviewSafe(document), [document]);
  const renderModel = useMemo(
    () => buildManualPresentationRenderModel(previewDocument, { assetUrls }),
    [assetUrls, previewDocument]
  );

  const exportModel = exportSnapshot ?? renderModel;

  // V režimu rozvržení kreslíme přesně editovaný manifest (bez no-photo
  // transformace), aby drag overlay seděl 1:1 na náhled.
  const stageDeck = useMemo(() => {
    if (mode !== "layout") return renderModel.deck;
    return {
      ...renderModel.deck,
      templateManifests: {
        ...renderModel.deck.templateManifests,
        [activeSlide.manifest.id]: activeSlide.manifest
      }
    };
  }, [mode, renderModel.deck, activeSlide.manifest]);

  // Počet vyplněných kolonek podle skupin — overlay schová stejné sloty jako TV.
  const sectionCounts = useMemo(() => {
    const layout = getManualPresentationLayout(activeSlide.baseTemplateId);
    const groups = manualSlideGroupItems(activeSlide.items, layout);
    const counts: Partial<Record<SectionKey, number>> = {};
    for (const group of layout.slotGroups) {
      counts[group.sectionKey] = (groups.get(group.sectionKey) ?? []).filter(
        (item) => !isBlankManualItem(item)
      ).length;
    }
    return counts;
  }, [activeSlide]);

  const photoTarget = activeSlide.items.find((item) => item.id === photoTargetItemId) ?? null;
  const contextLocked = Boolean(activeSaved);
  const availableCanteens = canteens.filter(
    (canteen) => canteen.locationId === document.locationId
  );

  useEffect(() => {
    const missing = collectAssetIds(document).filter(
      (assetId) => !assetUrls[assetId] && !attemptedAssetIds.current.has(assetId)
    );
    if (missing.length === 0) return;
    missing.forEach((assetId) => attemptedAssetIds.current.add(assetId));
    let cancelled = false;

    void Promise.all(
      missing.map(async (assetId) => {
        try {
          return [assetId, await loadPhotoUrl(assetId)] as const;
        } catch {
          attemptedAssetIds.current.delete(assetId);
          return [assetId, null] as const;
        }
      })
    ).then((entries) => {
      if (cancelled) return;
      const resolved = entries.filter(
        (entry): entry is readonly [string, string] => Boolean(entry[1])
      );
      if (resolved.length === 0) return;
      setAssetUrls((current) => ({ ...current, ...Object.fromEntries(resolved) }));
    });

    return () => {
      cancelled = true;
    };
  }, [assetUrls, document]);

  function commit(next: ManualPresentationDocument) {
    setDocument(next);
    setDirty(true);
    setMessage(null);
  }

  function updateActiveSlide(nextSlide: ManualPresentationSlide) {
    commit({
      ...document,
      slides: document.slides.map((slide) => (slide.id === activeSlide.id ? nextSlide : slide))
    });
  }

  // Přepnutí slidu i režimu vždy zruší rozpracovaný výběr vrstvy — jinak by
  // zůstal viset na neexistujícím/jiném prvku.
  function selectSlide(id: string) {
    setActiveSlideId(id);
    setSelectedLayerId(null);
  }

  function changeMode(next: EditorMode) {
    setMode(next);
    setSelectedLayerId(null);
  }

  function startNew() {
    if (dirty && !window.confirm("Rozpracované změny nejsou uložené. Opravdu začít novou prezentaci?")) {
      return;
    }
    const next = createNewDocument(initialDocument, document.locationId, document.canteenId);
    setDocument(next);
    setActiveSaved(null);
    selectSlide(next.slides[0]!.id);
    setMode("content");
    setDirty(false);
    setMessage({ tone: "info", text: "Nová jednorázová prezentace je připravená." });
  }

  function openSaved(presentation: SavedManualPresentation) {
    if (dirty && !window.confirm("Rozpracované změny nejsou uložené. Opravdu otevřít jinou prezentaci?")) {
      return;
    }
    const source = structuredClone(presentation.document);
    const next: ManualPresentationDocument = {
      ...source,
      slides: source.slides.map((slide) => ({
        ...slide,
        items: padManualSlideItems(slide.items, slide.baseTemplateId)
      }))
    };
    setDocument(next);
    setActiveSaved(presentation);
    selectSlide(next.slides[0]!.id);
    setMode("content");
    setDirty(false);
    setMessage({ tone: "info", text: `Otevřena uložená prezentace „${presentation.name}“.` });
  }

  function addSlide(baseTemplateId: ManualPresentationLayoutId) {
    setSlidePickerOpen(false);
    if (document.slides.length >= MANUAL_PRESENTATION_MAX_SLIDES) return;
    const nextSlide = createClientSlide(baseTemplateId);
    const insertAt = Math.min(activeSlideIndex + 1, document.slides.length);
    const slides = [...document.slides];
    slides.splice(insertAt, 0, nextSlide);
    commit({ ...document, slides });
    selectSlide(nextSlide.id);
  }

  function duplicateSlide() {
    const nextId = crypto.randomUUID();
    const next: ManualPresentationSlide = {
      ...structuredClone(activeSlide),
      id: nextId,
      title: `${activeSlide.title} — kopie`,
      manifest: {
        ...structuredClone(activeSlide.manifest),
        id: `manual-${nextId}`,
        name: `${activeSlide.manifest.name} — kopie`
      },
      items: activeSlide.items.map((item) => ({ ...structuredClone(item), id: crypto.randomUUID() }))
    };
    const slides = [...document.slides];
    slides.splice(activeSlideIndex + 1, 0, next);
    commit({ ...document, slides });
    selectSlide(next.id);
  }

  function deleteSlide() {
    if (document.slides.length === 1) return;
    const slides = document.slides.filter((slide) => slide.id !== activeSlide.id);
    commit({ ...document, slides });
    selectSlide(slides[Math.max(0, activeSlideIndex - 1)]!.id);
  }

  function moveSlide(direction: -1 | 1) {
    const nextIndex = activeSlideIndex + direction;
    if (nextIndex < 0 || nextIndex >= document.slides.length) return;
    const slides = [...document.slides];
    const [moved] = slides.splice(activeSlideIndex, 1);
    slides.splice(nextIndex, 0, moved!);
    commit({ ...document, slides });
  }

  function changeSlideLayout(layoutId: ManualPresentationLayoutId) {
    if (layoutId === activeSlide.baseTemplateId) return;
    const filled = activeSlide.items.filter((item) => !isBlankManualItem(item));
    const slots = createManualPresentationSlideItems(layoutId);
    const baseline = createManualPresentationManifest(activeSlide.baseTemplateId, activeSlide.id);
    const customized = JSON.stringify(activeSlide.manifest) !== JSON.stringify(baseline);
    const dropped = Math.max(0, filled.length - slots.length);

    if (
      (customized || dropped > 0) &&
      !window.confirm(
        dropped > 0
          ? `Nový typ slidu má méně kolonek — ${dropped} jídel se nevejde a smaže se. Pokračovat?`
          : "Změna typu slidu vrátí prvky na výchozí pozice. Pokračovat?"
      )
    ) {
      return;
    }

    filled.slice(0, slots.length).forEach((item, index) => {
      slots[index] = { ...item, sectionKey: slots[index]!.sectionKey };
    });

    updateActiveSlide({
      ...activeSlide,
      baseTemplateId: layoutId,
      manifest: createManualPresentationManifest(layoutId, activeSlide.id),
      items: slots
    });
  }

  function updateActiveManifest(manifest: ManualPresentationSlide["manifest"]) {
    updateActiveSlide({ ...activeSlide, manifest });
  }

  function resetActiveLayout() {
    updateActiveSlide({
      ...activeSlide,
      manifest: createManualPresentationManifest(activeSlide.baseTemplateId, activeSlide.id)
    });
    setSelectedLayerId(null);
    setMessage({ tone: "info", text: "Rozvržení slidu je zpět na výchozí šabloně." });
  }

  async function saveLongTerm() {
    if (!canPersist) {
      setMessage({
        tone: "error",
        text: "Dlouhodobé ukládání vyžaduje přihlášenou roli vlastník, admin nebo editor."
      });
      return;
    }
    const parsed = manualPresentationDocumentSchema.safeParse(document);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      setMessage({
        tone: "error",
        text: issue ? `${issue.path.join(".")}: ${issue.message}` : "Prezentace není platná."
      });
      return;
    }

    setSaving(true);
    setMessage(null);
    try {
      const response = await fetch(
        activeSaved ? `/api/presentations/${activeSaved.deckId}` : "/api/presentations",
        {
          method: activeSaved ? "PUT" : "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(
            activeSaved
              ? { expectedDeckVersionId: activeSaved.deckVersionId, document: parsed.data }
              : parsed.data
          )
        }
      );
      const body = (await response.json().catch(() => null)) as
        | { presentation?: SavedManualPresentation; error?: string }
        | null;
      if (response.status === 409) {
        await recoverFromConflict();
        return;
      }
      if (!response.ok || !body?.presentation) {
        throw new Error(body?.error ?? `Uložení selhalo (${response.status}).`);
      }

      const saved = body.presentation;
      setPresentations((current) => [
        saved,
        ...current.filter((presentation) => presentation.deckId !== saved.deckId)
      ]);
      setActiveSaved(saved);
      setDirty(false);
      setMessage({
        tone: "ok",
        text: "Dlouhodobě uloženo jako nová neměnná verze. Předchozí verze zůstala v historii."
      });
    } catch (error) {
      setMessage({
        tone: "error",
        text: error instanceof Error ? error.message : "Uložení selhalo."
      });
    } finally {
      setSaving(false);
    }
  }

  async function fetchPresentationList(): Promise<SavedManualPresentation[] | null> {
    try {
      const response = await fetch("/api/presentations");
      const body = (await response.json().catch(() => null)) as
        | { presentations?: SavedManualPresentation[] }
        | null;
      return response.ok && body?.presentations ? body.presentations : null;
    } catch {
      return null;
    }
  }

  async function recoverFromConflict() {
    const refreshed = await fetchPresentationList();
    if (refreshed) {
      setPresentations(refreshed);
      const fresh = activeSaved
        ? refreshed.find((candidate) => candidate.deckId === activeSaved.deckId) ?? null
        : null;
      if (fresh) {
        setActiveSaved(fresh);
      }
    }
    setMessage({
      tone: "error",
      text: "Prezentaci mezitím uložil někdo jiný. Vaše úpravy zůstaly v editoru — dalším uložením vzniknou jako nejnovější verze, nebo prezentaci znovu otevřete ze seznamu."
    });
  }

  async function archiveSaved() {
    if (!activeSaved || !canPersist) return;
    if (!window.confirm(`Archivovat prezentaci „${activeSaved.name}“? Historie verzí zůstane zachovaná.`)) {
      return;
    }
    setSaving(true);
    try {
      const response = await fetch(`/api/presentations/${activeSaved.deckId}`, {
        method: "DELETE",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedDeckVersionId: activeSaved.deckVersionId })
      });
      const body = (await response.json().catch(() => null)) as { error?: string } | null;
      if (response.status === 409) {
        await recoverFromConflict();
        return;
      }
      if (!response.ok) throw new Error(body?.error ?? "Archivace selhala.");
      setPresentations((current) =>
        current.filter((presentation) => presentation.deckId !== activeSaved.deckId)
      );
      const next = createNewDocument(initialDocument, document.locationId, document.canteenId);
      setDocument(next);
      setActiveSaved(null);
      selectSlide(next.slides[0]!.id);
      setDirty(false);
      setMessage({ tone: "ok", text: "Prezentace je archivovaná, historie zůstala zachovaná." });
    } catch (error) {
      setMessage({ tone: "error", text: error instanceof Error ? error.message : "Archivace selhala." });
    } finally {
      setSaving(false);
    }
  }

  async function prepareExportSlides() {
    const visibleSlides = previewDocument.slides.filter(slideShowsPhotos);
    const photoIds = collectAssetIds({
      ...previewDocument,
      slides: visibleSlides.map((slide) => ({
        ...slide,
        items: slide.items.filter((item) => !isBlankManualItem(item))
      }))
    });
    const assetEntries = await Promise.all(photoIds.map(async (assetId) => {
      const url = await loadPhotoUrl(assetId).catch(() => null);
      if (!url) throw new Error("Některou fotku se nepodařilo načíst. Zkuste export znovu.");
      return [assetId, url] as const;
    }));
    const snapshot = buildManualPresentationRenderModel(previewDocument, {
      assetUrls: Object.fromEntries(assetEntries)
    });
    flushSync(() => setExportSnapshot(snapshot));

    const nodes = Array.from(
      globalThis.document.querySelectorAll<HTMLElement>("[data-manual-export-slide]")
    );
    if (nodes.length !== snapshot.deck.slides.length || nodes.length === 0) {
      throw new Error("Náhled slidů není připravený. Zkuste to prosím znovu.");
    }
    await Promise.all([
      documentFontsReady(),
      ...nodes.flatMap((node) =>
        Array.from(node.querySelectorAll("img"), (image) => image.decode().catch(() => {
          throw new Error("Některou fotku se nepodařilo načíst. Zkuste export znovu.");
        }))
      )
    ]);
    return { nodes, deck: snapshot.deck };
  }

  async function exportPdf() {
    if (exportInProgress.current) return;
    exportInProgress.current = true;
    setExporting(true);
    setMessage(null);
    try {
      const { nodes } = await prepareExportSlides();
      const [{ toPng }, { jsPDF }] = await Promise.all([import("html-to-image"), import("jspdf")]);
      const pdf = new jsPDF({
        orientation: "landscape",
        unit: "px",
        format: [1920, 1080],
        compress: true,
        hotfixes: ["px_scaling"]
      });

      for (let index = 0; index < nodes.length; index += 1) {
        const image = await toPng(nodes[index]!, {
          // Signed photo URLs must reach storage with their original query string.
          cacheBust: false,
          // A cached preview image can lack the CORS headers required by fetch.
          fetchRequestInit: { cache: "no-store" },
          pixelRatio: 1,
          width: 1920,
          height: 1080
        });
        if (index > 0) pdf.addPage([1920, 1080], "landscape");
        pdf.addImage(image, "PNG", 0, 0, 1920, 1080, undefined, "FAST");
      }

      pdf.save(`${safeFileName(document.name)}.pdf`);
      setMessage({
        tone: "ok",
        text: "Jednorázové PDF je hotové. Databáze ani uložené prezentace se nezměnily."
      });
    } catch (error) {
      setMessage({
        tone: "error",
        text: error instanceof Error ? error.message : "PDF export selhal."
      });
    } finally {
      setExportSnapshot(null);
      exportInProgress.current = false;
      setExporting(false);
    }
  }

  /**
   * Vygeneruje MP4 smyčku PŘÍMO V PROHLÍŽEČI (WebCodecs) a stáhne ji do PC —
   * žádný server ani TV hardware. Obsluha soubor nahraje do TV.
   */
  async function generateAndDownloadMp4() {
    if (exportInProgress.current) return;
    exportInProgress.current = true;
    setMp4Busy(true);
    setMessage(null);
    setMp4Progress("Načítám fotky…");
    try {
      const [{ generateDeckMp4, webCodecsMp4Supported }] = await Promise.all([
        import("@/lib/client-mp4")
      ]);
      if (!webCodecsMp4Supported()) {
        throw new Error(
          "Tento prohlížeč neumí generovat MP4 (WebCodecs). Zkuste Chrome nebo novější Safari."
        );
      }
      const { nodes, deck } = await prepareExportSlides();
      const fps = deck.fps || 30;
      const slides = deck.slides.map((slide, index) => ({
        node: nodes[index]!,
        durationSeconds: Math.max(1, Math.round(slide.durationFrames / fps))
      }));
      const blob = await generateDeckMp4({
        slides,
        totalSeconds: loopSeconds,
        frameRate: 5,
        onProgress: (progress) => {
          const pct = progress.total ? Math.round((progress.done / progress.total) * 100) : 0;
          const label =
            progress.phase === "capture"
              ? `Fotím slidy… ${progress.done}/${progress.total}`
              : progress.phase === "encode"
                ? `Generuji video… ${pct} %`
                : "Dokončuji soubor…";
          setMp4Progress(label);
        }
      });
      const url = URL.createObjectURL(blob);
      const anchor = globalThis.document.createElement("a");
      anchor.href = url;
      anchor.download = `${safeFileName(document.name)}-${formatLoopLabel(loopSeconds)}.mp4`;
      setFinishedMp4({ url, name: anchor.download, source: document, seconds: loopSeconds });
      globalThis.document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      setMessage({
        tone: "ok",
        text: "MP4 je připravené. Pokud se stahování nespustilo, klikněte na Stáhnout hotové MP4."
      });
    } catch (error) {
      setMessage({
        tone: "error",
        text: error instanceof Error ? error.message : "Generování MP4 selhalo."
      });
    } finally {
      setExportSnapshot(null);
      exportInProgress.current = false;
      setMp4Busy(false);
      setMp4Progress(null);
    }
  }

  async function generateActiveSlide() {
    if (generatingSlide) return;
    setGeneratingSlide(true);
    setMessage(null);
    try {
      const avoidNames = document.slides
        .filter((slide) => slide.id !== activeSlide.id)
        .flatMap((slide) => slide.items)
        .filter((item) => !isBlankManualItem(item))
        .map((item) => item.name);
      const hint =
        document.name.trim() && document.name.trim() !== "Nová prezentace"
          ? document.name.trim()
          : undefined;
      const response = await fetch("/api/presentations/generate-slide", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ layoutId: activeSlide.baseTemplateId, hint, avoidNames })
      });
      const body = (await response.json().catch(() => null)) as
        | { sections?: GeneratedSlideSection[]; error?: string }
        | null;
      if (!response.ok || !body?.sections) {
        throw new Error(body?.error ?? `Generování slidu selhalo (${response.status}).`);
      }
      updateActiveSlide({
        ...activeSlide,
        items: applyGeneratedToSlide(activeSlide, body.sections)
      });
      setMessage({
        tone: "ok",
        text: "Slide navržený AI — projděte a upravte texty, ceny i alergeny. Fotky doplníte tlačítkem u položky."
      });
    } catch (error) {
      setMessage({
        tone: "error",
        text: error instanceof Error ? error.message : "Generování slidu selhalo."
      });
    } finally {
      setGeneratingSlide(false);
    }
  }

  async function generatePhotoForItem(itemId: string) {
    const item = activeSlide.items.find((candidate) => candidate.id === itemId);
    if (!item || isBlankManualItem(item)) {
      setMessage({ tone: "info", text: "Nejdřív vyplňte název jídla, pak vygenerujte fotku." });
      return;
    }
    if (generatingPhotoId) return;
    setGeneratingPhotoId(itemId);
    setMessage(null);
    try {
      const response = await fetch("/api/dish-photos/generate", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          dishName: item.name,
          description: item.description || undefined,
          canteenId: document.canteenId
        })
      });
      const body = (await response.json().catch(() => null)) as
        | { assetId?: string; signedUrl?: string | null; error?: string }
        | null;
      if (!response.ok || !body?.assetId) {
        throw new Error(body?.error ?? `Generování fotky selhalo (${response.status}).`);
      }
      const assetId = body.assetId;
      if (body.signedUrl) {
        setAssetUrls((current) => ({ ...current, [assetId]: body.signedUrl! }));
      }
      updateActiveSlide({
        ...activeSlide,
        items: activeSlide.items.map((candidate) =>
          candidate.id === itemId
            ? {
                ...candidate,
                photoAssetId: assetId,
                photoSource: "ai",
                photoFocalPoint: { x: 0.5, y: 0.5 }
              }
            : candidate
        )
      });
    } catch (error) {
      setMessage({
        tone: "error",
        text: error instanceof Error ? error.message : "Generování fotky selhalo."
      });
    } finally {
      setGeneratingPhotoId(null);
    }
  }

  async function improveField(itemId: string, field: "name" | "description") {
    const item = activeSlide.items.find((candidate) => candidate.id === itemId);
    if (!item) return;
    const value = (field === "name" ? item.name : item.description) ?? "";
    if (!value.trim() || improvingFieldId) return;
    const fieldId = `${itemId}:${field}`;
    setImprovingFieldId(fieldId);
    setMessage(null);
    try {
      const layout = getManualPresentationLayout(activeSlide.baseTemplateId);
      const context =
        field === "description" ? `${item.name} (${layout.label})` : layout.label;
      const response = await fetch("/api/ai/improve-field", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ field, value, context })
      });
      const body = (await response.json().catch(() => null)) as
        | { text?: string; error?: string }
        | null;
      if (!response.ok || !body?.text) {
        throw new Error(body?.error ?? `Vylepšení selhalo (${response.status}).`);
      }
      const improved = body.text;
      updateActiveSlide({
        ...activeSlide,
        items: activeSlide.items.map((candidate) =>
          candidate.id === itemId ? { ...candidate, [field]: improved } : candidate
        )
      });
      setMessage({ tone: "ok", text: "Kolonku vylepšila AI — text můžete dál ručně upravit." });
    } catch (error) {
      setMessage({
        tone: "error",
        text: error instanceof Error ? error.message : "Vylepšení kolonky selhalo."
      });
    } finally {
      setImprovingFieldId(null);
    }
  }

  function openPreview() {
    setPreviewSlideId(activeSlide.id);
    setPreviewOpen(true);
  }

  const saveDisabled = saving || !canPersist || (!dirty && Boolean(activeSaved));

  return (
    <div className="manual-presentation-studio">
      <header className="manual-presentation-head">
        <div>
          <p className="eyebrow">Prezentace pro TV</p>
          <h1 className="page-title">Postavte si slidy denní smyčky</h1>
          <p className="page-copy">
            Každý slide má vlastní kolonky (s fotkami i bez — layout se přizpůsobí). Vyplňte
            obsah, u kolonky můžete kliknout na <strong>AI</strong>, nastavte délku slidů i
            videa a dejte <strong>Stáhnout MP4</strong>. Soubor si stáhnete do PC a nahrajete
            do TV — nic se nikam neposílá.
          </p>
        </div>
        <div className="manual-head-actions">
          <a className="button" href="https://www.masi-co-food.cz/generatormenu" target="_blank" rel="noopener noreferrer">
            Generátor denního menu ↗
          </a>
          <button className="button" onClick={startNew} type="button">
            <FilePlus2 aria-hidden="true" size={19} />
            Nová
          </button>
          <button className="button" onClick={openPreview} type="button">
            <Eye aria-hidden="true" size={19} />
            Celý náhled
          </button>
          <button className="button" disabled={exporting || mp4Busy} onClick={() => void exportPdf()} type="button">
            {exporting ? (
              <Loader2 aria-hidden="true" className="spin" size={19} />
            ) : (
              <Download aria-hidden="true" size={19} />
            )}
            PDF
          </button>
          <label className="manual-loop-length" title="Jak dlouhá bude výsledná MP4 smyčka">
            <span>Délka videa</span>
            <select
              disabled={mp4Busy}
              onChange={(event) => setLoopSeconds(Number(event.target.value))}
              value={loopSeconds}
            >
              {LOOP_LENGTH_PRESETS.map((preset) => (
                <option key={preset.seconds} value={preset.seconds}>
                  {preset.label}
                </option>
              ))}
            </select>
          </label>
          {finishedMp4 && finishedMp4.source === document && finishedMp4.seconds === loopSeconds ? (
            <a className="button primary" href={finishedMp4.url} download={finishedMp4.name}>
              <Download aria-hidden="true" size={19} /> Stáhnout hotové MP4
            </a>
          ) : (
          <button
            className="button primary"
            disabled={mp4Busy || exporting}
            onClick={() => void generateAndDownloadMp4()}
            title="Vygeneruje MP4 smyčku v prohlížeči a stáhne ji do PC. Nahrajete ji do TV."
            type="button"
          >
            {mp4Busy ? (
              <Loader2 aria-hidden="true" className="spin" size={19} />
            ) : (
              <Download aria-hidden="true" size={19} />
            )}
            {mp4Busy ? mp4Progress ?? "Generuji…" : "Stáhnout MP4"}
          </button>
          )}
          <button className="button" disabled={saveDisabled} onClick={() => void saveLongTerm()} type="button">
            {saving ? (
              <Loader2 aria-hidden="true" className="spin" size={19} />
            ) : (
              <Save aria-hidden="true" size={19} />
            )}
            Uložit
          </button>
        </div>
      </header>

      {!canPersist ? (
        <div className="production-banner" role="status">
          <LayoutTemplate aria-hidden="true" size={20} />
          <strong>Jednorázový editor a PDF fungují.</strong>
          <span>
            {persistHint ?? "Dlouhodobé verze může ukládat přihlášený vlastník, admin nebo editor."}
          </span>
        </div>
      ) : null}

      {message ? (
        <div className={`manual-message ${message.tone}`} role={message.tone === "error" ? "alert" : "status"}>
          {message.text}
        </div>
      ) : null}

      {mp4Busy ? (
        <div className="manual-render-bar" role="status">
          <Loader2 aria-hidden="true" className="spin" size={18} />
          <span>{mp4Progress ?? "Generuji MP4…"} — nechte prosím okno otevřené.</span>
        </div>
      ) : null}

      <section className="manual-context-bar card" aria-label="Nastavení prezentace">
        <label>
          Název prezentace
          <input
            maxLength={140}
            onChange={(event) => commit({ ...document, name: event.target.value })}
            value={document.name}
          />
        </label>
        <label>
          Datum na slidech
          <input
            onChange={(event) => commit({ ...document, presentationDate: event.target.value })}
            type="date"
            value={document.presentationDate}
          />
        </label>
        <label>
          Provozovna
          <select
            disabled={contextLocked}
            onChange={(event) => {
              const locationId = event.target.value;
              const canteenId = canteens.find((canteen) => canteen.locationId === locationId)?.id;
              if (!canteenId) return;
              commit({ ...document, locationId, canteenId });
            }}
            title={contextLocked ? "U uložené prezentace zůstává provozovna stejná." : undefined}
            value={document.locationId}
          >
            {locations.map((location) => (
              <option key={location.id} value={location.id}>
                {location.name}
              </option>
            ))}
          </select>
        </label>
        <label>
          Jídelna
          <select
            disabled={contextLocked}
            onChange={(event) => commit({ ...document, canteenId: event.target.value })}
            value={document.canteenId}
          >
            {availableCanteens.map((canteen) => (
              <option key={canteen.id} value={canteen.id}>
                {canteen.name}
              </option>
            ))}
          </select>
        </label>
        <label className="manual-saved-select">
          Uložené prezentace ({presentations.length})
          <select
            onChange={(event) => {
              const presentation = presentations.find(
                (candidate) => candidate.deckId === event.target.value
              );
              if (presentation) openSaved(presentation);
            }}
            value={activeSaved?.deckId ?? ""}
          >
            <option value="">Otevřít uloženou…</option>
            {presentations.map((presentation) => (
              <option key={presentation.deckId} value={presentation.deckId}>
                {presentation.name} · {formatSavedDate(presentation.updatedAt)}
              </option>
            ))}
          </select>
        </label>
        {activeSaved ? (
          <button className="button compact" disabled={saving} onClick={() => void archiveSaved()} type="button">
            <Archive aria-hidden="true" size={17} />
            Archivovat
          </button>
        ) : null}
      </section>

      <div className="manual-studio-grid">
        <aside className="manual-slide-rail card" aria-label="Slidy prezentace">
          <div className="manual-slide-rail-head">
            <strong>Slidy</strong>
            <div className="manual-add-slide">
              <button
                aria-expanded={slidePickerOpen}
                aria-label="Přidat slide"
                className="icon-button"
                disabled={document.slides.length >= MANUAL_PRESENTATION_MAX_SLIDES}
                onClick={() => setSlidePickerOpen((open) => !open)}
                type="button"
              >
                <Plus aria-hidden="true" size={19} />
              </button>
              {slidePickerOpen
                ? createPortal(
                    <div className="manual-picker-layer" role="presentation">
                      <div
                        aria-hidden="true"
                        className="manual-picker-backdrop"
                        onClick={() => setSlidePickerOpen(false)}
                      />
                      <div className="manual-slide-picker card" role="menu">
                        <p className="eyebrow">Jaký slide přidat?</p>
                        {manualPresentationLayouts.map((layout) => (
                          <button
                            key={layout.id}
                            onClick={() => addSlide(layout.id)}
                            role="menuitem"
                            type="button"
                          >
                            <strong>{layout.label}</strong>
                            <span>{layout.description}</span>
                          </button>
                        ))}
                      </div>
                    </div>,
                    globalThis.document.body
                  )
                : null}
            </div>
          </div>
          <div className="manual-slide-list">
            {document.slides.map((slide, index) => (
              <button
                className={`manual-slide-thumb ${slide.id === activeSlide.id ? "active" : ""}`}
                key={slide.id}
                onClick={() => selectSlide(slide.id)}
                type="button"
              >
                <span>{index + 1}</span>
                <div className="manual-thumb-viewport">
                  <div className="manual-thumb-native">
                    <TvComposition
                      activeSlideId={slide.id}
                      deck={renderModel.deck}
                      menu={renderModel.menu}
                    />
                  </div>
                </div>
                <strong>{slide.title || `Slide ${index + 1}`}</strong>
                <small>{getManualPresentationLayout(slide.baseTemplateId).label}</small>
              </button>
            ))}
          </div>
          <div className="manual-slide-actions">
            <button className="icon-button" disabled={activeSlideIndex === 0} onClick={() => moveSlide(-1)} type="button">
              <ArrowUp aria-hidden="true" size={17} />
              <span className="sr-only">Posunout nahoru</span>
            </button>
            <button
              className="icon-button"
              disabled={activeSlideIndex === document.slides.length - 1}
              onClick={() => moveSlide(1)}
              type="button"
            >
              <ArrowDown aria-hidden="true" size={17} />
              <span className="sr-only">Posunout dolů</span>
            </button>
            <button className="icon-button" onClick={duplicateSlide} type="button">
              <Copy aria-hidden="true" size={17} />
              <span className="sr-only">Duplikovat slide</span>
            </button>
            <button
              className="icon-button danger"
              disabled={document.slides.length === 1}
              onClick={deleteSlide}
              type="button"
            >
              <Trash2 aria-hidden="true" size={17} />
              <span className="sr-only">Smazat slide</span>
            </button>
          </div>
        </aside>

        <main className="manual-stage-column">
          <div className="manual-stage-head">
            <div className="prez-mode-switch" role="tablist" aria-label="Režim úprav">
              <button
                aria-selected={mode === "content"}
                className={`prez-mode-option ${mode === "content" ? "active" : ""}`}
                onClick={() => changeMode("content")}
                role="tab"
                type="button"
              >
                <Pencil aria-hidden="true" size={16} /> Obsah
              </button>
              <button
                aria-selected={mode === "layout"}
                className={`prez-mode-option ${mode === "layout" ? "active" : ""}`}
                onClick={() => changeMode("layout")}
                role="tab"
                type="button"
              >
                <Move aria-hidden="true" size={16} /> Rozvržení
              </button>
            </div>
            <span className="manual-stage-hint">
              {mode === "layout"
                ? "Chytněte prvek a přetáhněte ho. Alt = volný pohyb."
                : "Náhled je přesně to, co poběží na TV."}
            </span>
          </div>
          <div className="manual-stage card">
            <ScaledTvFrame
              overlay={
                mode === "layout" ? (
                  <LayerEditorOverlay
                    manifest={activeSlide.manifest}
                    onManifestChange={updateActiveManifest}
                    onSelectLayer={setSelectedLayerId}
                    sectionCounts={sectionCounts}
                    selectedLayerId={selectedLayerId}
                  />
                ) : undefined
              }
            >
              <TvComposition
                activeSlideId={activeSlide.id}
                deck={stageDeck}
                menu={renderModel.menu}
                showSafeArea={mode === "layout"}
              />
            </ScaledTvFrame>
          </div>
        </main>

        {mode === "content" ? (
          <ContentInspector
            assetUrls={assetUrls}
            generatingPhotoId={generatingPhotoId}
            generatingSlide={generatingSlide}
            onChangeLayout={changeSlideLayout}
            improvingFieldId={improvingFieldId}
            onGeneratePhoto={(itemId) => void generatePhotoForItem(itemId)}
            onGenerateSlide={() => void generateActiveSlide()}
            onImproveField={(itemId, field) => void improveField(itemId, field)}
            onRequestPhoto={setPhotoTargetItemId}
            onSlideChange={updateActiveSlide}
            slide={activeSlide}
          />
        ) : (
          <LayoutInspector
            manifest={activeSlide.manifest}
            onManifestChange={updateActiveManifest}
            onResetLayout={resetActiveLayout}
            onSelectLayer={setSelectedLayerId}
            selectedLayerId={selectedLayerId}
          />
        )}
      </div>

      <div aria-hidden="true" className="manual-export-root">
        {exportModel.deck.slides.map((slide) => (
          <div data-manual-export-slide key={slide.id}>
            <TvComposition activeSlideId={slide.id} deck={exportModel.deck} menu={exportModel.menu} />
          </div>
        ))}
      </div>

      {previewOpen ? (
        <div className="manual-modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="manual-preview-title">
          <div className="manual-preview-modal">
            <header>
              <div>
                <p className="eyebrow">Náhled před exportem</p>
                <h2 id="manual-preview-title">{document.name || "Prezentace"}</h2>
              </div>
              <button className="icon-button" onClick={() => setPreviewOpen(false)} type="button">
                <X aria-hidden="true" size={21} />
                <span className="sr-only">Zavřít náhled</span>
              </button>
            </header>
            <ScaledTvFrame>
              <TvComposition activeSlideId={previewSlideId} deck={renderModel.deck} menu={renderModel.menu} />
            </ScaledTvFrame>
            <div className="manual-preview-controls">
              {renderModel.deck.slides.map((slide, index) => (
                <button
                  className={previewSlideId === slide.id ? "active" : ""}
                  key={slide.id}
                  onClick={() => setPreviewSlideId(slide.id)}
                  type="button"
                >
                  {index + 1}
                </button>
              ))}
            </div>
          </div>
        </div>
      ) : null}

      {photoTarget ? (
        <ManualPhotoPicker
          canteenId={document.canteenId}
          dishName={photoTarget.name}
          onClose={() => setPhotoTargetItemId(null)}
          onPick={(choice) => {
            if (choice.url) {
              setAssetUrls((current) => ({ ...current, [choice.assetId]: choice.url! }));
            }
            updateActiveSlide({
              ...activeSlide,
              items: activeSlide.items.map((item) =>
                item.id === photoTarget.id
                  ? {
                      ...item,
                      photoAssetId: choice.assetId,
                      photoFocalPoint: choice.focalPoint,
                      photoSource: choice.source
                    }
                  : item
              )
            });
            setPhotoTargetItemId(null);
          }}
        />
      ) : null}
    </div>
  );
}

/**
 * AI návrh (sekce → položky) namapuje na pevné sloty slidu: zachová id kolonek,
 * přepíše obsah, přebytek přes kapacitu zahodí a nevyplněné sloty vyčistí.
 */
function applyGeneratedToSlide(
  slide: ManualPresentationSlide,
  sections: GeneratedSlideSection[]
): ManualPresentationItem[] {
  const layout = getManualPresentationLayout(slide.baseTemplateId);
  const generatedBySection = new Map(sections.map((section) => [section.sectionKey, section.items]));
  const existingBySection = manualSlideGroupItems(slide.items, layout);

  return layout.slotGroups.flatMap((group) => {
    const generated = generatedBySection.get(group.sectionKey) ?? [];
    const slots = existingBySection.get(group.sectionKey) ?? [];
    return Array.from({ length: group.capacity }, (_, index) => {
      const base = slots[index] ?? createManualPresentationItem(group.sectionKey);
      const proposal = generated[index];
      const cleared: ManualPresentationItem = {
        ...base,
        sectionKey: group.sectionKey,
        photoAssetId: null,
        photoSource: null,
        photoFocalPoint: { x: 0.5, y: 0.5 }
      };
      if (!proposal) {
        return { ...cleared, name: "", description: "", priceCzk: null, allergens: [] };
      }
      return {
        ...cleared,
        name: proposal.name,
        description: group.description ? proposal.description : "",
        priceCzk: proposal.priceCzk,
        allergens: proposal.allergens
      };
    });
  });
}

function createClientSlide(baseTemplateId: ManualPresentationLayoutId): ManualPresentationSlide {
  const id = crypto.randomUUID();
  const layout = getManualPresentationLayout(baseTemplateId);
  return {
    id,
    title: layout.label,
    baseTemplateId,
    durationSeconds: 10,
    manifest: createManualPresentationManifest(baseTemplateId, id),
    items: createManualPresentationSlideItems(baseTemplateId)
  };
}

function createNewDocument(
  template: ManualPresentationDocument,
  locationId: string,
  canteenId: string
): ManualPresentationDocument {
  const slide = createClientSlide("masico-intro");
  return {
    ...structuredClone(template),
    id: crypto.randomUUID(),
    name: "Nová prezentace",
    locationId,
    canteenId,
    slides: [slide]
  };
}

/**
 * Náhled nesmí nikdy spadnout na validaci: dosadí náhradní název/datum,
 * srovná ceny do povoleného rozsahu a slidu bez jediného vyplněného jídla
 * dá do první kolonky výzvu, ať má TvComposition co vykreslit.
 */
function makePreviewSafe(document: ManualPresentationDocument): ManualPresentationDocument {
  return {
    ...document,
    name: document.name.trim() || "Prezentace bez názvu",
    presentationDate: /^\d{4}-\d{2}-\d{2}$/.test(document.presentationDate)
      ? document.presentationDate
      : new Date().toISOString().slice(0, 10),
    slides: document.slides.map((slide, slideIndex) => {
      const items = slide.items.map((item) => ({
        ...item,
        priceCzk:
          item.priceCzk === null || !Number.isFinite(item.priceCzk)
            ? null
            : Math.min(1_000_000, Math.max(0, Math.round(item.priceCzk)))
      }));
      if (items.length > 0 && items.every(isBlankManualItem)) {
        items[0] = { ...items[0]!, name: "Doplňte jídlo…" };
      }
      return {
        ...slide,
        title: slide.title.trim() || `Slide ${slideIndex + 1}`,
        items
      };
    })
  };
}

function collectAssetIds(document: ManualPresentationDocument) {
  return [
    ...new Set(
      document.slides.flatMap((slide) =>
        slide.items.flatMap((item) => (item.photoAssetId ? [item.photoAssetId] : []))
      )
    )
  ];
}

async function loadPhotoUrl(assetId: string): Promise<string | null> {
  const response = await fetch(`/api/dish-photos?assetId=${encodeURIComponent(assetId)}`, {
    cache: "no-store",
    signal: AbortSignal.timeout(20_000)
  });
  if (!response.ok) return null;
  const body = await response.json() as { photos?: Array<{ signedUrl?: string | null }> };
  return body?.photos?.[0]?.signedUrl ?? null;
}

async function documentFontsReady() {
  if ("fonts" in globalThis.document) {
    await globalThis.document.fonts.ready;
  }
}

function safeFileName(value: string) {
  return (
    value
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 70) || "prezentace"
  );
}

function formatSavedDate(value: string) {
  return new Intl.DateTimeFormat("cs-CZ", {
    dateStyle: "short",
    timeStyle: "short"
  }).format(new Date(value));
}
