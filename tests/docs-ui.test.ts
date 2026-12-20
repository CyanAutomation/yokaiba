import assert from "node:assert/strict";
import test from "node:test";
import { docsThemeTokens, renderDataTable, renderDocsDocument, renderLink, renderNavigation } from "../worker/docs-ui.ts";

function relativeLuminance(hex: string): number {
  const channels = hex.slice(1).match(/.{2}/g)!.map(channel => Number.parseInt(channel, 16) / 255);
  const linear = channels.map(channel => channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4);
  return 0.2126 * linear[0]! + 0.7152 * linear[1]! + 0.0722 * linear[2]!;
}

function contrastRatio(first: string, second: string): number {
  const values = [relativeLuminance(first), relativeLuminance(second)].sort((a, b) => b - a);
  return (values[0]! + 0.05) / (values[1]! + 0.05);
}

test("documentation link tokens meet WCAG AA contrast in both themes", () => {
  for (const theme of Object.values(docsThemeTokens)) {
    assert.ok(
      contrastRatio(theme.link, theme.surface) >= 4.5,
      `link ${theme.link} on ${theme.surface} must reach 4.5:1`,
    );
  }
});

test("link and navigation components escape text while keeping native links", () => {
  assert.equal(renderLink({ href: "/docs?mode=one&view=two", label: "Docs <API>" }),
    '<a href="/docs?mode=one&amp;view=two">Docs &lt;API&gt;</a>');

  const navigation = renderNavigation({
    label: "Specs & guides",
    links: [{ href: "/openapi/v1.yaml", label: "REST spec" }],
  });
  assert.match(navigation, /<nav aria-label="Specs &amp; guides">/);
  assert.match(navigation, /<a href="\/openapi\/v1\.yaml">REST spec<\/a>/);
});

test("data table component keeps native semantics without adding an unnecessary scroll region", () => {
  const table = renderDataTable({
    caption: { id: "rest-endpoints", text: "REST endpoints" },
    headers: ["Method", "Endpoint"],
    rows: [[{ kind: "method", text: "GET" }, { kind: "link", href: "/healthz", text: "/healthz", code: true }]],
  });

  assert.match(table, /<caption id="rest-endpoints" class="visually-hidden">REST endpoints<\/caption>/);
  assert.match(table, /<th scope="col">Method<\/th><th scope="col">Endpoint<\/th>/);
  assert.match(table, /<span class="method">GET<\/span>/);
  assert.match(table, /<a href="\/healthz"><code>\/healthz<\/code><\/a>/);
  assert.doesNotMatch(table, /role="region"|table-scroll-region/);
});

test("data table component names and focuses a scroll region when overflow is known", () => {
  const table = renderDataTable({
    caption: { id: "wide-endpoints", text: "Wide endpoints" },
    headers: ["Endpoint"],
    rows: [["A long value"]],
    scrollRegion: true,
  });

  assert.match(table, /^<div class="table-scroll-region" role="region" aria-labelledby="wide-endpoints" tabindex="0">/);
  assert.match(table, /<table class="data-table">/);
  assert.match(table, /<\/table><\/div>$/);
});

test("documentation table wraps at narrow widths without adding a scroll region", () => {
  const page = renderDocsDocument();
  const narrowRules = page.match(/@media \(max-width: 600px\) \{([\s\S]*?)\n    \}/)?.[1] ?? "";

  assert.match(narrowRules, /\.data-table\s*\{[^}]*table-layout:\s*fixed/);
  assert.match(narrowRules, /\.data-table th,\s*\.data-table td\s*\{[^}]*overflow-wrap:\s*anywhere/);
  assert.doesNotMatch(page, /<div class="table-scroll-region"/);
});
