// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RollingNumber } from "../RollingNumber";

let host: HTMLDivElement;
let root: Root;

async function render(node: React.ReactNode) {
  await act(async () => {
    root.render(node);
  });
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

describe("RollingNumber", () => {
  it("preserves exact textContent for integers, currency, compact tokens, and non-numeric strings", async () => {
    for (const val of [42, "$1,245.50", "49.9K", "—"] as const) {
      await render(<RollingNumber value={val} />);
      expect(host.firstElementChild?.textContent).toBe(String(val));
    }
  });

  it("applies pw-digit-rise only to changed digits on upward change", async () => {
    await render(<RollingNumber value="$1,240.50" />);
    await render(<RollingNumber value="$1,248.50" />);

    const wrapper = host.firstElementChild!;
    expect(wrapper.textContent).toBe("$1,248.50");
    const spans = Array.from(wrapper.children);
    const rising = spans.filter((el) => el.classList.contains("pw-digit-rise"));
    const falling = spans.filter((el) => el.classList.contains("pw-digit-fall"));

    expect(rising.map((el) => el.textContent)).toEqual(["8"]);
    expect(falling).toHaveLength(0);
    // Non-digit characters and unchanged digits remain clean
    expect(spans[0]?.className).toBe("");
    expect(spans[1]?.className).toBe("");
  });

  it("applies pw-digit-fall only to changed digits on downward change", async () => {
    await render(<RollingNumber value="49.9K" />);
    await render(<RollingNumber value="48.9K" />);

    const wrapper = host.firstElementChild!;
    expect(wrapper.textContent).toBe("48.9K");
    const spans = Array.from(wrapper.children);
    const falling = spans.filter((el) => el.classList.contains("pw-digit-fall"));
    const rising = spans.filter((el) => el.classList.contains("pw-digit-rise"));

    expect(falling.map((el) => el.textContent)).toEqual(["8"]);
    expect(rising).toHaveLength(0);
  });
});
