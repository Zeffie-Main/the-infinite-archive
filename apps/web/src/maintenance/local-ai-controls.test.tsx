// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { LocalAiControls } from "./local-ai-controls.js";
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const status = (overrides: Record<string, unknown> = {}) => ({
  enabled: true,
  folder: "C:\\ai",
  model: null,
  models: [],
  problem: null,
  state: "stopped",
  ...overrides,
});

const flush = (ms = 10) => act(async () => new Promise<void>((resolve) => setTimeout(resolve, ms)));

async function mount(fetchMock: typeof fetch, writeToken = "authored-token") {
  vi.stubGlobal("fetch", fetchMock);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => root.render(<LocalAiControls active writeToken={writeToken} />));
  await flush();
  return {
    container,
    unmount: async () => {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

const switchInput = (container: HTMLElement) => container.querySelector<HTMLInputElement>('input[role="switch"]')!;
const folderInput = (container: HTMLElement) =>
  container.querySelector<HTMLInputElement>('input[aria-label="Local AI folder"]')!;
const saveButton = (container: HTMLElement) =>
  [...container.querySelectorAll<HTMLButtonElement>("button")].find((item) => item.textContent === "Save folder")!;
const modelSelect = (container: HTMLElement) =>
  container.querySelector<HTMLSelectElement>('select[aria-label="Local AI model"]');

const changeInput = (target: HTMLInputElement, value: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(target, value);
    target.dispatchEvent(new Event("input", { bubbles: true }));
  });

it("shows an off setting with its folder and hides the model row when there are no models", async () => {
  const fetchMock = vi.fn(async () => Response.json(status({ enabled: false })));
  const { container, unmount } = await mount(fetchMock as unknown as typeof fetch);
  try {
    expect(container.textContent).toContain("Use the local AI");
    expect(container.textContent).toContain(
      "Starts when the chat can't read a sentence and closes after 5 minutes without use. It takes a lot of memory while it runs.",
    );
    expect(switchInput(container).checked).toBe(false);
    expect(switchInput(container).disabled).toBe(false);
    expect(folderInput(container).value).toBe("C:\\ai");
    expect(saveButton(container).disabled).toBe(true);
    expect(modelSelect(container)).toBeNull();
  } finally {
    await unmount();
    vi.unstubAllGlobals();
  }
});

it("disables the switch until a folder is saved", async () => {
  const fetchMock = vi.fn(async () => Response.json(status({ enabled: false, folder: "" })));
  const { container, unmount } = await mount(fetchMock as unknown as typeof fetch);
  try {
    expect(switchInput(container).disabled).toBe(true);
  } finally {
    await unmount();
    vi.unstubAllGlobals();
  }
});

it("shows an on setting with its model and turns it off with the full settings object", async () => {
  let current = status({ enabled: true, model: null, models: ["small.gguf", "big.gguf"] });
  const bodies: unknown[] = [];
  const fetchMock = vi.fn(async (_path: string, options?: RequestInit) => {
    if (options?.method === "POST") {
      const body = JSON.parse(String(options.body)) as { enabled: boolean };
      bodies.push(body);
      current = { ...current, enabled: body.enabled };
    }
    return Response.json(current);
  });
  const { container, unmount } = await mount(fetchMock as unknown as typeof fetch);
  try {
    expect(switchInput(container).checked).toBe(true);
    const select = modelSelect(container)!;
    expect(select).toBeTruthy();
    expect(select.value).toBe("small.gguf");
    expect(container.textContent).toContain(
      "A small model is enough for most sentences. Bigger models start slower and can fill this PC's memory.",
    );
    await act(async () => switchInput(container).click());
    expect(bodies).toEqual([{ enabled: false, folder: "C:\\ai", model: null }]);
    expect(switchInput(container).checked).toBe(false);
  } finally {
    await unmount();
    vi.unstubAllGlobals();
  }
});

it("saves a new folder with the full settings object and updates the saved value", async () => {
  let current = status({ model: "small.gguf", models: ["small.gguf"] });
  const bodies: unknown[] = [];
  const fetchMock = vi.fn(async (_path: string, options?: RequestInit) => {
    if (options?.method === "POST") {
      const body = JSON.parse(String(options.body)) as { folder: string };
      bodies.push(body);
      current = { ...current, folder: body.folder };
    }
    return Response.json(current);
  });
  const { container, unmount } = await mount(fetchMock as unknown as typeof fetch);
  try {
    const input = folderInput(container);
    expect(saveButton(container).disabled).toBe(true);
    await changeInput(input, "D:\\local-models");
    expect(saveButton(container).disabled).toBe(false);
    await act(async () => saveButton(container).click());
    await flush();
    expect(bodies).toEqual([{ enabled: true, folder: "D:\\local-models", model: "small.gguf" }]);
    expect(input.value).toBe("D:\\local-models");
    expect(saveButton(container).disabled).toBe(true);
  } finally {
    await unmount();
    vi.unstubAllGlobals();
  }
});

it.each([
  ["no-folder", "Enter the folder that holds the local AI."],
  ["no-engine", "No engine found. The folder needs a folder named engine with llama-server in it."],
  ["no-model", "No model found. Put a .gguf file in the folder named models."],
] as const)("shows the %s problem line", async (problem, line) => {
  const fetchMock = vi.fn(async () => Response.json(status({ problem })));
  const { container, unmount } = await mount(fetchMock as unknown as typeof fetch);
  try {
    expect(container.textContent).toContain(line);
  } finally {
    await unmount();
    vi.unstubAllGlobals();
  }
});

it("keeps the saved setting and shows the reason when saving fails", async () => {
  const current = status();
  const fetchMock = vi.fn(async (_path: string, options?: RequestInit) =>
    options?.method === "POST"
      ? Response.json({ error: "Local AI settings could not be saved" }, { status: 409 })
      : Response.json(current),
  );
  const { container, unmount } = await mount(fetchMock as unknown as typeof fetch);
  try {
    await act(async () => switchInput(container).click());
    await flush();
    expect(switchInput(container).checked).toBe(true);
    expect(container.textContent).toContain("Local AI settings could not be saved");
  } finally {
    await unmount();
    vi.unstubAllGlobals();
  }
});
