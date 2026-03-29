// ExcaliTeX Bridge — runs in the page's main world to access Excalidraw internals
(function () {
  "use strict";

  let app = null;

  function findApp() {
    if (app) return app;
    const el = document.querySelector(".excalidraw");
    if (!el) return null;
    const fiberKey = Object.keys(el).find((k) =>
      k.startsWith("__reactFiber")
    );
    if (!fiberKey) return null;
    let fiber = el[fiberKey];
    for (let i = 0; i < 6 && fiber; i++) {
      if (fiber.stateNode && fiber.stateNode.updateScene) {
        app = fiber.stateNode;
        return app;
      }
      fiber = fiber.return;
    }
    return null;
  }

  function getElements() {
    const a = findApp();
    if (!a) return null;
    const elements = a.scene.getNonDeletedElements().map((e) => ({
      id: e.id,
      type: e.type,
      x: e.x,
      y: e.y,
      width: e.width,
      height: e.height,
      text: e.text,
      originalText: e.originalText,
      fontSize: e.fontSize,
      fontFamily: e.fontFamily,
      containerId: e.containerId,
      angle: e.angle,
      groupIds: e.groupIds,
      frameId: e.frameId,
      customData: e.customData,
      isDeleted: e.isDeleted,
    }));
    const theme = a.state?.theme || "light";
    const selectedIds = Object.keys(a.state?.selectedElementIds || {});
    return { elements, theme, selectedIds };
  }

  function updateScene(payload) {
    const a = findApp();
    if (!a) return { error: "App not found" };

    const existing = a.scene.getElementsIncludingDeleted();

    // Mark elements for deletion (must bump version or Excalidraw ignores it)
    const deleteSet = new Set(payload.deleteIds || []);
    const updated = existing.map((e) => {
      if (deleteSet.has(e.id)) {
        return {
          ...e,
          isDeleted: true,
          version: (e.version || 0) + 1,
          versionNonce: Math.floor(Math.random() * 2147483647),
          updated: Date.now(),
        };
      }
      return e;
    });

    // Register image files
    if (payload.files && payload.files.length > 0) {
      a.addFiles(
        payload.files.map((f) => ({
          id: f.id,
          dataURL: f.dataURL,
          mimeType: f.mimeType || "image/png",
          created: Date.now(),
        }))
      );
    }

    // Add new elements
    if (payload.newElements && payload.newElements.length > 0) {
      updated.push(...payload.newElements);
    }

    a.updateScene({ elements: updated });
    return { success: true };
  }

  window.addEventListener("message", (event) => {
    if (event.source !== window || event.data?.source !== "excalitex") return;

    const { type, id } = event.data;
    let result;

    if (type === "GET_ELEMENTS") {
      result = getElements();
    } else if (type === "UPDATE_SCENE") {
      result = updateScene(event.data.payload);
    } else {
      return;
    }

    window.postMessage(
      { source: "excalitex-bridge", id, type: type + "_RESPONSE", result },
      "*"
    );
  });

  console.log("[ExcaliTeX] Bridge loaded");
})();
