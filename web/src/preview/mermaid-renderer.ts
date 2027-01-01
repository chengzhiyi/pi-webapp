import mermaid from "mermaid";

interface RenderRequest {
  type: "pi-mermaid:render";
  id: string;
  code: string;
  dark: boolean;
}

function isRenderRequest(data: unknown): data is RenderRequest {
  if (!data || typeof data !== "object") return false;
  const record = data as Record<string, unknown>;
  return record.type === "pi-mermaid:render"
    && typeof record.id === "string"
    && typeof record.code === "string"
    && typeof record.dark === "boolean";
}

const stage = document.getElementById("stage") ?? document.body;
let activeTheme: "dark" | "default" | null = null;
let sequence = 0;
let queue: Promise<void> = Promise.resolve();

async function renderDiagram(request: RenderRequest): Promise<void> {
  const theme = request.dark ? "dark" : "default";
  if (activeTheme !== theme) {
    mermaid.initialize({
      startOnLoad: false,
      securityLevel: "strict",
      htmlLabels: false,
      suppressErrorRendering: true,
      theme,
      flowchart: { htmlLabels: false },
      sequence: { useMaxWidth: true },
      fontFamily: 'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
    });
    activeTheme = theme;
  }
  const renderId = `pi-mermaid-svg-${++sequence}`;
  try {
    stage.textContent = "";
    const result = await mermaid.render(renderId, request.code, stage);
    stage.textContent = "";
    window.parent.postMessage({ type: "pi-mermaid:result", id: request.id, svg: result.svg }, "*");
  } catch (error) {
    stage.textContent = "";
    const message = error instanceof Error ? error.message : String(error);
    window.parent.postMessage({ type: "pi-mermaid:error", id: request.id, message }, "*");
  }
}

window.addEventListener("message", (event) => {
  if (event.source !== window.parent) return;
  if (!isRenderRequest(event.data)) return;
  const request = event.data;
  queue = queue.then(() => renderDiagram(request));
});

window.parent.postMessage({ type: "pi-mermaid:ready" }, "*");
