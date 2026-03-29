// ExcaliTeX Content Script — orchestrates LaTeX detection and rendering
(function () {
  "use strict";

  const KATEX_PATTERN = /\$\$(.+?)\$\$/gs;
  let katexCSS = null; // preprocessed CSS with inlined fonts
  let requestId = 0;
  const pendingRequests = new Map();
  const renderMap = new Map(); // textId -> { imageId, fileId, latexHash }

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
    // Inject KaTeX script into page
    const s = document.createElement("script");
    s.src = chrome.runtime.getURL("vendor/katex/katex.min.js");
    document.head.appendChild(s);
    await new Promise((r) => (s.onload = r));

    // Preprocess CSS with inlined fonts
    const cssURL = chrome.runtime.getURL("vendor/katex/katex.min.css");
    let css = await (await fetch(cssURL)).text();

    // Replace font URLs with absolute chrome-extension URLs
    const fontsBase = chrome.runtime.getURL("vendor/katex/fonts/");
    css = css.replace(/url\(fonts\//g, `url(${fontsBase}`);

    katexCSS = css;
    console.log("[ExcaliTeX] KaTeX loaded, CSS preprocessed");
  }

  // ── LaTeX Rendering Pipeline ──────────────────────────────────────

  function extractLatex(text) {
    const blocks = [];
    let match;
    KATEX_PATTERN.lastIndex = 0;
    while ((match = KATEX_PATTERN.exec(text)) !== null) {
      blocks.push(match[1].trim());
    }
    return blocks;
  }

  function hashString(str) {
    let h = 0;
    for (let i = 0; i < str.length; i++) {
      h = ((h << 5) - h + str.charCodeAt(i)) | 0;
    }
    return h.toString(36);
  }

  async function renderLatexToPNG(latex, theme = "light") {
    const textColor = theme === "dark" ? "#e5e5e5" : "#1e1e1e";

    // Render KaTeX HTML via page context
    const html = window.katex.renderToString(latex, {
      throwOnError: false,
      displayMode: true,
      output: "html",
    });

    // Measure dimensions using a hidden container
    const measure = document.createElement("div");
    measure.style.cssText =
      "position:absolute;left:-9999px;top:-9999px;visibility:hidden;";
    measure.innerHTML = `<style>${katexCSS}</style><div style="color:${textColor};font-size:20px;display:inline-block;">${html}</div>`;
    document.body.appendChild(measure);
    const inner = measure.querySelector("div > div") || measure.querySelector(".katex");
    const rect = inner
      ? inner.getBoundingClientRect()
      : { width: 200, height: 40 };
    const w = Math.ceil(rect.width) + 8;
    const h = Math.ceil(rect.height) + 8;
    document.body.removeChild(measure);

    const scale = 3;

    // Build self-contained SVG
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w * scale}" height="${h * scale}">
      <foreignObject width="100%" height="100%">
        <div xmlns="http://www.w3.org/1999/xhtml" style="transform:scale(${scale});transform-origin:top left;width:${w}px;height:${h}px;">
          <style>${katexCSS}</style>
          <div style="color:${textColor};font-size:20px;display:inline-block;padding:4px;">${html}</div>
        </div>
      </foreignObject>
    </svg>`;

    const svgURL =
      "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg);

    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => {
        const canvas = document.createElement("canvas");
        canvas.width = w * scale;
        canvas.height = h * scale;
        const ctx = canvas.getContext("2d");
        ctx.drawImage(img, 0, 0);
        resolve({
          dataURL: canvas.toDataURL("image/png"),
          width: w,
          height: h,
        });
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

  function createImageElement(source, fileId, width, height, latex) {
    return {
      type: "image",
      id: generateId(),
      fileId: fileId,
      status: "saved",
      x: source.x,
      y: source.y,
      width: width,
      height: height,
      scale: [1, 1],
      angle: source.angle || 0,
      groupIds: source.groupIds || [],
      frameId: source.frameId || null,
      boundElements: null,
      isDeleted: false,
      fillStyle: "hachure",
      strokeWidth: 1,
      strokeStyle: "solid",
      roughness: 0,
      opacity: 100,
      strokeColor: "transparent",
      backgroundColor: "transparent",
      roundness: null,
      seed: Math.floor(Math.random() * 2147483647),
      version: 1,
      versionNonce: Math.floor(Math.random() * 2147483647),
      updated: Date.now(),
      locked: false,
      link: null,
      customData: {
        excalitex: true,
        sourceTextId: source.id,
        latex: "$$" + latex + "$$",
      },
    };
  }

  // ── Main Pipeline ─────────────────────────────────────────────────

  async function scanAndRender() {
    const data = await sendBridge("GET_ELEMENTS");
    if (!data || !data.elements) {
      console.log("[ExcaliTeX] No elements found");
      return;
    }

    const { elements, theme } = data;
    const textElements = elements.filter(
      (e) => e.type === "text" && !e.isDeleted && !e.containerId
    );

    let rendered = 0;

    for (const el of textElements) {
      const blocks = extractLatex(el.text || "");
      if (blocks.length === 0) continue;

      const hash = hashString(blocks.join("|"));
      const existing = renderMap.get(el.id);
      if (existing && existing.latexHash === hash) continue;

      // If re-rendering, delete the old image
      const deleteIds = [];
      if (existing) deleteIds.push(existing.imageId);

      try {
        // Render first block (support single equation per element for now)
        const latex = blocks.join("\\\\[0.5em]"); // stack multiple blocks
        const { dataURL, width, height } = await renderLatexToPNG(
          latex,
          theme
        );

        const fileId = generateId();
        const imgEl = createImageElement(el, fileId, width, height, latex);

        deleteIds.push(el.id);

        const result = await sendBridge("UPDATE_SCENE", {
          deleteIds,
          newElements: [imgEl],
          files: [{ id: fileId, dataURL, mimeType: "image/png" }],
        });

        if (result?.success) {
          renderMap.set(el.id, {
            imageId: imgEl.id,
            fileId,
            latexHash: hash,
          });
          rendered++;
        }
      } catch (err) {
        console.error("[ExcaliTeX] Render failed for:", blocks, err);
      }
    }

    if (rendered > 0) showToast(`Rendered ${rendered} equation${rendered > 1 ? "s" : ""}`);
  }

  // ── Text Edit Detection ───────────────────────────────────────────

  function watchTextEdits() {
    let editing = false;
    const observer = new MutationObserver((mutations) => {
      for (const m of mutations) {
        // Detect Excalidraw's WYSIWYG textarea appearing
        for (const node of m.addedNodes) {
          if (
            node.nodeName === "TEXTAREA" &&
            node.closest &&
            node.closest(".excalidraw")
          ) {
            editing = true;
          }
        }
        // Detect textarea removal = text committed
        for (const node of m.removedNodes) {
          if (node.nodeName === "TEXTAREA" && editing) {
            editing = false;
            setTimeout(scanAndRender, 200);
          }
        }
      }
    });
    observer.observe(document.body, { childList: true, subtree: true });
  }

  // ── UI ────────────────────────────────────────────────────────────

  function createToolbarButton() {
    const btn = document.createElement("button");
    btn.className = "excalitex-btn";
    btn.title = "Render LaTeX (Ctrl+Shift+L)";
    btn.textContent = "TeX";
    btn.addEventListener("click", scanAndRender);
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
        scanAndRender();
      }
    });
  }

  // ── Init ──────────────────────────────────────────────────────────

  async function init() {
    // Wait for Excalidraw to load
    await new Promise((resolve) => {
      const check = () =>
        document.querySelector(".excalidraw") ? resolve() : setTimeout(check, 500);
      check();
    });

    injectBridge();
    await new Promise((r) => setTimeout(r, 500)); // let bridge initialize
    await loadKaTeX();
    watchTextEdits();
    createToolbarButton();
    registerShortcut();
    console.log("[ExcaliTeX] Ready — type $$...$$ in any text element");
  }

  init();
})();
