// ExcaliTeX Content Script — orchestrates LaTeX detection and rendering
(function () {
  "use strict";

  // Use a function to create fresh regex each time (avoids lastIndex state bugs)
  const mkPattern = () => /\$\$(.+?)\$\$/gs;
  let katexCSS = null;
  let requestId = 0;
  let rendering = false; // lock to prevent concurrent renders
  const pendingRequests = new Map();

  // ── Bridge Communication ──────────────────────────────────────────

  function injectBridge() {
    const s = document.createElement("script");
    s.src = chrome.runtime.getURL("src/excalidraw-bridge.js");
    s.onload = () => s.remove();
    (document.head || document.documentElement).appendChild(s);
  }

  function sendBridge(type, payload) {
    return new Promise((resolve) => {
      const id = ++requestId;
      pendingRequests.set(id, resolve);
      window.postMessage({ source: "excalitex", type, id, payload }, "*");
      setTimeout(() => {
        if (pendingRequests.has(id)) {
          pendingRequests.delete(id);
          resolve(null);
        }
      }, 5000);
    });
  }

  window.addEventListener("message", (event) => {
    if (event.data?.source !== "excalitex-bridge") return;
    const cb = pendingRequests.get(event.data.id);
    if (cb) {
      pendingRequests.delete(event.data.id);
      cb(event.data.result);
    }
  });

  // ── KaTeX Setup ───────────────────────────────────────────────────

  async function loadKaTeX() {
    const cssURL = chrome.runtime.getURL("vendor/katex/katex.min.css");
    let css = await (await fetch(cssURL)).text();
    const fontsBase = chrome.runtime.getURL("vendor/katex/fonts/");
    css = css.replace(/url\(fonts\//g, `url(${fontsBase}`);
    katexCSS = css;
    console.log("[ExcaliTeX] KaTeX loaded, CSS preprocessed");
  }

  // ── LaTeX Parsing ─────────────────────────────────────────────────

  function hasLatex(text) {
    return mkPattern().test(text);
  }

  function parseSegments(text) {
    const segments = [];
    let lastIndex = 0;
    const re = mkPattern();
    let match;
    while ((match = re.exec(text)) !== null) {
      if (match.index > lastIndex) {
        segments.push({ type: "text", content: text.slice(lastIndex, match.index) });
      }
      segments.push({ type: "latex", content: match[1].trim() });
      lastIndex = match.index + match[0].length;
    }
    if (lastIndex < text.length) {
      segments.push({ type: "text", content: text.slice(lastIndex) });
    }
    return segments;
  }

  // ── Rendering Pipeline ────────────────────────────────────────────

  function renderSegmentsToHTML(segments, textColor) {
    return segments
      .map((seg) => {
        if (seg.type === "latex") {
          return katex.renderToString(seg.content, {
            throwOnError: false,
            displayMode: segments.length === 1,
            output: "html",
          });
        }
        const escaped = seg.content
          .replace(/&/g, "&amp;")
          .replace(/</g, "&lt;")
          .replace(/>/g, "&gt;")
          .replace(/\n/g, "<br/>");
        return `<span style="font-family:Virgil,Segoe UI Emoji,system-ui,sans-serif;font-size:20px;">${escaped}</span>`;
      })
      .join("");
  }

  async function renderToPNG(segments, theme = "light") {
    const textColor = theme === "dark" ? "#e5e5e5" : "#1e1e1e";
    const html = renderSegmentsToHTML(segments, textColor);

    const measure = document.createElement("div");
    measure.style.cssText =
      "position:absolute;left:-9999px;top:-9999px;visibility:hidden;";
    measure.innerHTML = `<style>${katexCSS}</style>
      <div style="color:${textColor};font-size:20px;display:inline-block;max-width:800px;">${html}</div>`;
    document.body.appendChild(measure);
    const inner = measure.querySelector("div > div");
    const rect = inner ? inner.getBoundingClientRect() : { width: 200, height: 40 };
    const w = Math.ceil(rect.width) + 12;
    const h = Math.ceil(rect.height) + 12;
    document.body.removeChild(measure);

    const scale = 3;
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w * scale}" height="${h * scale}">
      <foreignObject width="100%" height="100%">
        <div xmlns="http://www.w3.org/1999/xhtml" style="transform:scale(${scale});transform-origin:top left;width:${w}px;height:${h}px;">
          <style>${katexCSS}</style>
          <div style="color:${textColor};font-size:20px;display:inline-block;padding:6px;max-width:800px;">${html}</div>
        </div>
      </foreignObject>
    </svg>`;

    const svgURL = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg);

    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => {
        const canvas = document.createElement("canvas");
        canvas.width = w * scale;
        canvas.height = h * scale;
        const ctx = canvas.getContext("2d");
        ctx.drawImage(img, 0, 0);
        resolve({ dataURL: canvas.toDataURL("image/png"), width: w, height: h });
      };
      img.onerror = (e) => reject(new Error("SVG render failed: " + e));
      img.src = svgURL;
    });
  }

  // ── Element Factory ───────────────────────────────────────────────

  function generateId() {
    return Array.from(crypto.getRandomValues(new Uint8Array(20)))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
  }

  function createImageElement(source, fileId, width, height, sourceText) {
    return {
      type: "image",
      id: generateId(),
      fileId, status: "saved",
      x: source.x, y: source.y, width, height,
      scale: [1, 1],
      angle: source.angle || 0,
      groupIds: source.groupIds || [],
      frameId: source.frameId || null,
      boundElements: null, isDeleted: false,
      fillStyle: "hachure", strokeWidth: 1, strokeStyle: "solid",
      roughness: 0, opacity: 100,
      strokeColor: "transparent", backgroundColor: "transparent",
      roundness: null,
      seed: Math.floor(Math.random() * 2147483647),
      version: 1, versionNonce: Math.floor(Math.random() * 2147483647),
      updated: Date.now(), locked: false, link: null,
      customData: { excalitex: true, sourceText },
    };
  }

  function createTextElement(sourceText, x, y) {
    // Use generous width so Excalidraw doesn't truncate display
    // Excalidraw will auto-resize on first interaction
    const lines = sourceText.split("\n");
    const maxLineLen = Math.max(...lines.map((l) => l.length));
    return {
      type: "text", id: generateId(),
      x, y, width: maxLineLen * 12 + 20, height: lines.length * 25 + 10,
      text: sourceText, originalText: sourceText,
      fontSize: 20, fontFamily: 1,
      textAlign: "left", verticalAlign: "top",
      containerId: null, lineHeight: 1.25, autoResize: true,
      angle: 0, groupIds: [], frameId: null,
      boundElements: null, isDeleted: false,
      fillStyle: "solid", strokeWidth: 2, strokeStyle: "solid",
      roughness: 1, opacity: 100,
      strokeColor: "#1e1e1e", backgroundColor: "transparent",
      roundness: null,
      seed: Math.floor(Math.random() * 2147483647),
      version: 1, versionNonce: Math.floor(Math.random() * 2147483647),
      updated: Date.now(), locked: false, link: null,
    };
  }

  // ── Restore: image → editable text ────────────────────────────────

  async function restoreSelected(elements, selectedIds) {
    const selected = elements.filter((e) => selectedIds.includes(e.id));
    const excalitexImages = selected.filter(
      (e) => e.type === "image" && e.customData?.excalitex
    );

    if (excalitexImages.length === 0) return false;

    const deleteIds = [];
    const newElements = [];

    for (const img of excalitexImages) {
      deleteIds.push(img.id);
      newElements.push(createTextElement(img.customData.sourceText, img.x, img.y));
    }

    await sendBridge("UPDATE_SCENE", { deleteIds, newElements, files: [] });
    showToast(`Restored ${excalitexImages.length} to editable text`);
    return true;
  }

  // ── Render: text → image ──────────────────────────────────────────

  async function renderTexts(elements, theme) {
    // Find text elements containing $$...$$
    // Use originalText (preserves full source) with text as fallback
    const getText = (e) => e.originalText || e.text || "";

    const candidates = elements.filter(
      (e) => e.type === "text" && !e.isDeleted && !e.containerId && hasLatex(getText(e))
    );

    if (candidates.length === 0) {
      showToast("No $$...$$ text found");
      return;
    }

    // Check which texts already have a corresponding ExcaliTeX image (avoid duplicates)
    const existingImages = elements.filter(
      (e) => e.type === "image" && e.customData?.excalitex
    );
    const renderedSources = new Set(existingImages.map((e) => e.customData.sourceText));

    const toRender = candidates.filter((el) => !renderedSources.has(getText(el)));

    if (toRender.length === 0) {
      showToast("All equations already rendered");
      return;
    }

    let rendered = 0;
    for (const el of toRender) {
      const src = getText(el);
      try {
        const segments = parseSegments(src);
        const { dataURL, width, height } = await renderToPNG(segments, theme);
        const fileId = generateId();
        const imgEl = createImageElement(el, fileId, width, height, src);

        const result = await sendBridge("UPDATE_SCENE", {
          deleteIds: [el.id],
          newElements: [imgEl],
          files: [{ id: fileId, dataURL, mimeType: "image/png" }],
        });

        if (result?.success) rendered++;
      } catch (err) {
        console.error("[ExcaliTeX] Render failed for:", src, err);
      }
    }

    if (rendered > 0)
      showToast(`Rendered ${rendered} equation${rendered > 1 ? "s" : ""}`);
  }

  // ── Main action (Ctrl+Shift+L / TeX button) ──────────────────────

  async function handleAction() {
    if (rendering) return;
    rendering = true;

    try {
      const data = await sendBridge("GET_ELEMENTS");
      if (!data || !data.elements) {
        showToast("Could not read Excalidraw scene");
        return;
      }

      const { elements, theme, selectedIds } = data;

      // If ExcaliTeX images are selected → restore to text
      if (selectedIds && selectedIds.length > 0) {
        const restored = await restoreSelected(elements, selectedIds);
        if (restored) return;
      }

      // Otherwise → render $$...$$ texts
      await renderTexts(elements, theme);
    } finally {
      rendering = false;
    }
  }

  // ── UI ────────────────────────────────────────────────────────────

  function createToolbarButton() {
    const btn = document.createElement("button");
    btn.className = "excalitex-btn";
    btn.title = "Render LaTeX / Restore selected (Ctrl+Shift+L)";
    btn.textContent = "TeX";
    btn.addEventListener("click", handleAction);
    document.body.appendChild(btn);
  }

  function showToast(message) {
    const toast = document.createElement("div");
    toast.className = "excalitex-toast";
    toast.textContent = message;
    document.body.appendChild(toast);
    requestAnimationFrame(() => toast.classList.add("show"));
    setTimeout(() => {
      toast.classList.remove("show");
      setTimeout(() => toast.remove(), 300);
    }, 2000);
  }

  function registerShortcut() {
    document.addEventListener("keydown", (e) => {
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key === "L") {
        e.preventDefault();
        handleAction();
      }
    });
  }

  // ── Init ──────────────────────────────────────────────────────────

  async function init() {
    await new Promise((resolve) => {
      const check = () =>
        document.querySelector(".excalidraw") ? resolve() : setTimeout(check, 500);
      check();
    });

    injectBridge();
    await new Promise((r) => setTimeout(r, 500));
    await loadKaTeX();
    createToolbarButton();
    registerShortcut();
    console.log(
      "[ExcaliTeX] Ready — type $$...$$ then press Ctrl+Shift+L to render. Select image + Ctrl+Shift+L to restore."
    );
  }

  init();
})();
