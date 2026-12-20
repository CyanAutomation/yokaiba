export const docsThemeTokens = {
  light: { surface: "#ffffff", text: "#202124", link: "#0756a8" },
  dark: { surface: "#121212", text: "#eeeeee", link: "#8ab4f8" },
} as const;

type LinkProps = { href: string; label: string; code?: boolean };

type TableCell = string
  | { kind: "code"; text: string }
  | { kind: "link"; href: string; text: string; code?: boolean }
  | { kind: "method"; text: string };

type DataTableProps = {
  caption: { id: string; text: string };
  headers: string[];
  rows: TableCell[][];
  scrollRegion?: boolean;
};

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, character => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  })[character]!);
}

export function renderLink({ href, label, code = false }: LinkProps): string {
  const content = code ? `<code>${escapeHtml(label)}</code>` : escapeHtml(label);
  return `<a href="${escapeHtml(href)}">${content}</a>`;
}

export function renderNavigation({ label, links }: { label: string; links: LinkProps[] }): string {
  return `<nav aria-label="${escapeHtml(label)}">${links.map(link => renderLink(link)).join("\n      ")}</nav>`;
}

function renderCell(cell: TableCell): string {
  if (typeof cell === "string") return escapeHtml(cell);
  if (cell.kind === "method") return `<span class="method">${escapeHtml(cell.text)}</span>`;
  if (cell.kind === "code") return `<code>${escapeHtml(cell.text)}</code>`;
  return renderLink({ href: cell.href, label: cell.text, code: cell.code });
}

export function renderDataTable({ caption, headers, rows, scrollRegion = false }: DataTableProps): string {
  if (rows.some(row => row.length !== headers.length)) {
    throw new RangeError("Every data table row must match the number of headers");
  }

  const headerMarkup = headers.map(header => `<th scope="col">${escapeHtml(header)}</th>`).join("");
  const rowMarkup = rows.map(row => `<tr>${row.map(cell => `<td>${renderCell(cell)}</td>`).join("")}</tr>`).join("\n          ");
  const table = `<table class="data-table">
        <caption id="${escapeHtml(caption.id)}" class="visually-hidden">${escapeHtml(caption.text)}</caption>
        <thead><tr>${headerMarkup}</tr></thead>
        <tbody>
          ${rowMarkup}
        </tbody>
      </table>`;

  return scrollRegion
    ? `<div class="table-scroll-region" role="region" aria-labelledby="${escapeHtml(caption.id)}" tabindex="0">${table}</div>`
    : table;
}

function renderStyles(): string {
  const { light, dark } = docsThemeTokens;
  return `
    :root {
      color-scheme: light dark;
      font: 16px/1.6 system-ui, sans-serif;
      --docs-surface: light-dark(${light.surface}, ${dark.surface});
      --docs-text: light-dark(${light.text}, ${dark.text});
      --docs-link: light-dark(${light.link}, ${dark.link});
    }
    body { max-width: 960px; margin: 0 auto; padding: 2rem 1.25rem 4rem; color: var(--docs-text); background: var(--docs-surface); }
    header { margin-bottom: 2.5rem; }
    h1, h2 { line-height: 1.2; }
    h1 { margin-bottom: .35rem; }
    p { max-width: 72ch; }
    a { color: var(--docs-link); }
    nav, .links { display: flex; flex-wrap: wrap; gap: .6rem 1.25rem; }
    .links { margin: 1.25rem 0 2rem; }
    .data-table { width: 100%; border-collapse: collapse; margin: 1rem 0 2rem; }
    .data-table th, .data-table td { text-align: left; vertical-align: top; padding: .7rem; border-bottom: 1px solid #8886; }
    .data-table th { font-size: .9rem; }
    .data-table code, code { font: .92em ui-monospace, monospace; overflow-wrap: anywhere; }
    .method { display: inline-block; min-width: 3.3em; font-weight: 700; }
    .note { padding: .8rem 1rem; border-left: 3px solid var(--docs-link); background: #8881; }
    .visually-hidden { position: absolute; inline-size: 1px; block-size: 1px; margin: -1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
    .table-scroll-region { max-inline-size: 100%; overflow-x: auto; }
    .table-scroll-region:focus-visible { outline: 3px solid currentColor; outline-offset: 3px; }
    @media (max-width: 600px) {
      body { padding: 1.25rem .8rem 3rem; }
      .data-table { table-layout: fixed; }
      .data-table th, .data-table td { padding: .55rem .35rem; overflow-wrap: anywhere; }
    }
  `;
}

export function renderDocsDocument(): string {
  const navigation = renderNavigation({
    label: "API specifications and guides",
    links: [
      { href: "/openapi/v1.yaml", label: "REST OpenAPI specification" },
      { href: "/openapi/chatgpt-actions-v1.yaml", label: "ChatGPT Actions specification" },
      { href: "https://github.com/CyanAutomation/yokaiba/blob/main/docs/api-usage.md", label: "REST usage guide" },
      { href: "/utcp", label: "UTCP manual" },
      { href: "https://github.com/CyanAutomation/yokaiba/blob/main/docs/operations-and-deployment.md#utcp-tool-discovery", label: "UTCP setup" },
    ],
  });

  const endpointTable = renderDataTable({
    caption: { id: "rest-endpoints-caption", text: "REST API endpoints" },
    headers: ["Method", "Endpoint", "Description"],
    rows: [
      [{ kind: "method", text: "GET" }, { kind: "link", href: "/healthz", text: "/healthz", code: true }, "Check that the service is responding."],
      [{ kind: "method", text: "GET" }, { kind: "link", href: "/readyz", text: "/readyz", code: true }, "Check service readiness and configured providers."],
      [{ kind: "method", text: "GET" }, { kind: "link", href: "/v1/scenarios", text: "/v1/scenarios", code: true }, "List available puzzle scenarios and board categories."],
      [{ kind: "method", text: "GET" }, { kind: "link", href: "/v1/capabilities", text: "/v1/capabilities", code: true }, "Discover supported features and difficulty ranges."],
      [{ kind: "method", text: "GET" }, { kind: "link", href: "/v1/version", text: "/v1/version", code: true }, "Get service, generator, and solver versions."],
      [{ kind: "method", text: "GET · POST" }, { kind: "code", text: "/v1/puzzles/generate" }, "Generate a puzzle. GET supports deterministic, cacheable requests; POST supports JSON bodies."],
      [{ kind: "method", text: "POST" }, { kind: "code", text: "/v1/puzzles/verify" }, "Verify submitted answers using a puzzle token."],
      [{ kind: "method", text: "POST" }, { kind: "code", text: "/v1/puzzles/hint" }, "Request a bounded hint using a puzzle token."],
      [{ kind: "method", text: "POST" }, { kind: "code", text: "/v1/events" }, "Record an anonymous puzzle outcome for calibration."],
      [{ kind: "method", text: "POST" }, { kind: "code", text: "/v1/feedback" }, "Store anonymous difficulty feedback for a signed generated puzzle."],
    ],
  });

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="description" content="REST API and UTCP documentation for Yokaiba." />
  <title>Yokaiba API documentation</title>
  <style>${renderStyles()}</style>
</head>
<body>
  <header>
    <h1>Yokaiba API</h1>
    <p>Build judo logic-grid puzzle experiences with the REST API, or connect a UTCP client to discover and call Yokaiba tools directly.</p>
    ${navigation}
  </header>

  <main>
    <section aria-labelledby="rest-title">
      <h2 id="rest-title">REST API</h2>
      <p>REST endpoints return JSON. Puzzle generation and public catalogue endpoints are available without authentication. Answer verification and hints require a configured <code>PUZZLE_TOKEN_SECRET</code> and the token returned with a generated puzzle.</p>
      ${endpointTable}
      <h3>Generate a puzzle</h3>
      <p>Use a template ID from <code>/v1/scenarios</code> and a seed to make a reproducible request:</p>
      <pre><code>curl 'https://yokaiba.scheimann.workers.dev/v1/puzzles/generate?templateId=tournament-order-v2&amp;seed=first-puzzle'</code></pre>
      <p class="note">The generated response contains the puzzle and a token for later verification or hints. It does not include the hidden solution.</p>
    </section>

    <section aria-labelledby="utcp-title">
      <h2 id="utcp-title">UTCP</h2>
      <p>Fetch the ${renderLink({ href: "/utcp", label: "UTCP manual" })} to discover tool schemas and direct HTTP call templates. UTCP clients call the REST endpoints themselves; puzzle actions require a token returned during generation.</p>
    </section>
  </main>
</body>
</html>`;
}
