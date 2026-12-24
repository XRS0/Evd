import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Progress } from "../components/ui/progress";
import { formatBytes } from "./formatBytes";

test("formatBytes uses Russian units, decimal commas and nonbreaking spaces", () => {
  assert.equal(formatBytes(1023), (1023).toLocaleString("ru-RU") + "\u00a0Б");
  assert.equal(formatBytes(1024), "1\u00a0КБ");
  assert.equal(formatBytes(1.5 * 1024 ** 2), "1,5\u00a0МБ");
  assert.equal(formatBytes(10.7 * 1024 ** 3), "11\u00a0ГБ");
  assert.equal(formatBytes(1024 ** 4), "1\u00a0ТБ");
  assert.equal(formatBytes(1024 ** 5), "1\u00a0ПБ");
});

test("formatBytes treats missing, negative and non-finite sizes as zero", () => {
  for (const bytes of [undefined, 0, -1, NaN, Infinity, -Infinity]) {
    assert.equal(formatBytes(bytes), "0\u00a0Б");
  }
});

test("Progress clamps the visible width and accessible value to the same percentage", () => {
  for (const [value, expected] of [[-1, 0], [0, 0], [32.5, 32.5], [100, 100], [150, 100], [NaN, 0], [Infinity, 0], [-Infinity, 0]]) {
    const html = renderToStaticMarkup(createElement(Progress, { label: "Загрузка серии", value }));
    assert.match(html, /role="progressbar"/);
    assert.match(html, /aria-label="Загрузка серии"/);
    assert.match(html, /aria-valuemin="0"/);
    assert.match(html, /aria-valuemax="100"/);
    assert.equal(/aria-valuenow="([^"]+)"/.exec(html)?.[1], String(expected));
    assert.equal(/width:\s*([\d.]+)%/.exec(html)?.[1], String(expected));
  }
});

const css = readFileSync(new URL("../index.css", import.meta.url), "utf8");

function tokens(rule: RegExp) {
  const body = rule.exec(css)?.[1];
  assert.ok(body, "Missing CSS block " + rule);
  return Object.fromEntries([...body.matchAll(/--([\w-]+)\s*:\s*([^;}]+)/g)]
    .map(([, name, value]) => [name, value.trim()]));
}

function luminance(hex: string) {
  const [red, green, blue] = [1, 3, 5].map(offset => {
    const channel = parseInt(hex.slice(offset, offset + 2), 16) / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
}

for (const theme of ["light", "dark"]) {
  test(theme + " theme keeps sufficient contrast for text, controls and progress", () => {
    const palette = {
      ...tokens(/@theme\s*\{([^}]+)\}/),
      ...tokens(/:root\s*\{([^}]+)\}/),
      ...(theme === "dark" ? tokens(/\.dark\s*\{([^}]+)\}/) : {}),
    };
    function color(name: string): number {
      const value = palette[name];
      const alias = /^var\(--([\w-]+)\)$/.exec(value)?.[1];
      if (alias) return color(alias);
      const hex = value;
      assert.match(hex, /^#[\da-f]{6}$/i, "Missing or unsupported color --" + name);
      return luminance(hex);
    }
    function check(text: string, background: string, minimum = 4.5) {
      const a = color(text), b = color(background);
      const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
      assert.ok(ratio >= minimum, text + " on " + background + " has contrast " + ratio.toFixed(2) + ":1");
    }

    for (const background of ["color-layout", "color-panel", "color-panel-hover", "field-bg"]) {
      check("color-content", background);
      check("color-content-muted", background);
    }
    for (const text of ["color-brand", "color-success", "color-warning", "color-destructive"]) {
      check(text, "color-layout");
      check(text, "color-panel");
    }
    for (const background of ["color-layout", "color-panel", "field-bg"]) {
      check("color-input", background, 3);
      check("color-ring", background, 3);
    }
    check("color-progress", "color-divider", 3);
    check("color-nav-ink", "color-nav-active");
    for (const background of ["color-primary", "color-action-hover", "color-action-pressed"]) {
      check("color-primary-foreground", background);
    }
    check("color-destructive-foreground", "color-destructive-fill");
  });
}
