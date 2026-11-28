#!/usr/bin/env bun

import { mkdir } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";
import { load, type CheerioAPI } from "cheerio";

const DEFAULT_ORIGIN = "https://univterbuka.kotobee.com";
const DOCUMENT_PATH_PATTERN = /\.(?:xhtml|html)$/i;
const SKIPPED_TAGS = new Set(["head", "script", "style", "noscript", "svg"]);
const BLOCK_TAGS = new Set([
  "article",
  "aside",
  "blockquote",
  "dd",
  "div",
  "dl",
  "dt",
  "figcaption",
  "figure",
  "footer",
  "form",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "header",
  "li",
  "main",
  "nav",
  "ol",
  "p",
  "pre",
  "section",
  "table",
  "tbody",
  "td",
  "th",
  "thead",
  "tr",
  "ul",
]);

type CliOptions = {
  input: string;
  outputPath?: string;
  concurrency: number;
  includeToc: boolean;
};

type CrawlTarget = {
  bookId: string;
  tocUrl: string;
  origin: string;
  crawlRootPath: string;
};

type CrawledPage = {
  url: string;
  title: string;
  text: string;
  isToc: boolean;
};

type PageFetchResult = {
  page?: CrawledPage;
  links: string[];
  error?: string;
};

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const target = resolveTarget(options.input);
  const outputPath = resolve(options.outputPath ?? `${target.bookId}.txt`);

  console.error(`[fetch] book: ${target.bookId}`);
  console.error(`[fetch] toc: ${target.tocUrl}`);

  const { pages, failures } = await crawlBook(target, options.concurrency);
  const output = buildOutput(target, pages, failures, options.includeToc);

  await mkdir(dirname(outputPath), { recursive: true });
  await Bun.write(outputPath, output);

  const writtenPages = pages.filter((page) => options.includeToc || !page.isToc).length;
  console.error(`[done] wrote ${writtenPages} page(s) to ${outputPath}`);

  if (failures.length > 0) {
    console.error(`[warn] ${failures.length} page(s) failed to fetch. See the footer in the output file.`);
    process.exitCode = 1;
  }
}

function parseArgs(argv: string[]): CliOptions {
  if (argv.length === 0 || argv.includes("-h") || argv.includes("--help")) {
    printUsage();
    process.exit(argv.length === 0 ? 1 : 0);
  }

  let input = "";
  let outputPath: string | undefined;
  let concurrency = 6;
  let includeToc = false;

  for (let index = 0; index < argv.length; index += 1) {
    const current = argv[index];

    if (!current) {
      continue;
    }

    if (current === "-o" || current === "--output") {
      const value = argv[index + 1];
      if (!value) {
        throw new Error("Missing value for --output");
      }

      outputPath = value;
      index += 1;
      continue;
    }

    if (current === "-c" || current === "--concurrency") {
      const value = argv[index + 1];
      if (!value) {
        throw new Error("Missing value for --concurrency");
      }

      concurrency = Number.parseInt(value, 10);
      if (!Number.isInteger(concurrency) || concurrency < 1) {
        throw new Error(`Invalid concurrency: ${value}`);
      }

      index += 1;
      continue;
    }

    if (current === "--include-toc") {
      includeToc = true;
      continue;
    }

    if (current.startsWith("-")) {
      throw new Error(`Unknown flag: ${current}`);
    }

    if (input) {
      throw new Error(`Unexpected extra argument: ${current}`);
    }

    input = current;
  }

  if (!input) {
    throw new Error("Missing book ID or reader URL");
  }

  return { input, outputPath, concurrency, includeToc };
}

function printUsage() {
  console.log(`
Usage:
  bun run index.ts <book-id-or-reader-url> [options]

Options:
  -o, --output <file>        Write output to a custom path
  -c, --concurrency <n>      Number of parallel fetches (default: 6)
  --include-toc              Include contents.xhtml in the final text file
  -h, --help                 Show this help

Examples:
  bun run index.ts f1e9d2911d
  bun run index.ts https://univterbuka.kotobee.com/books/f1e9d2911d/reader -o book.txt
`);
}

function resolveTarget(input: string): CrawlTarget {
  if (/^https?:\/\//i.test(input)) {
    const url = new URL(input);
    const segments = url.pathname.split("/").filter(Boolean);
    const booksIndex = segments.indexOf("books");
    const bookId = booksIndex >= 0 ? segments[booksIndex + 1] : undefined;

    if (!bookId) {
      throw new Error(`Could not extract book ID from URL: ${input}`);
    }

    const tocUrl = url.pathname.endsWith("/contents.xhtml")
      ? new URL(url.pathname, url.origin).toString()
      : buildTocUrl(bookId, url.origin);

    return {
      bookId,
      tocUrl,
      origin: url.origin,
      crawlRootPath: buildCrawlRootPath(bookId),
    };
  }

  const bookId = input.trim();
  if (!bookId) {
    throw new Error("Book ID cannot be empty");
  }

  return {
    bookId,
    tocUrl: buildTocUrl(bookId, DEFAULT_ORIGIN),
    origin: DEFAULT_ORIGIN,
    crawlRootPath: buildCrawlRootPath(bookId),
  };
}

function buildTocUrl(bookId: string, origin: string) {
  return `${origin}/books/${bookId}/EPUB/EPUB/xhtml/raw/contents.xhtml`;
}

function buildCrawlRootPath(bookId: string) {
  return `/books/${bookId}/EPUB/EPUB/xhtml/`;
}

async function crawlBook(target: CrawlTarget, concurrency: number) {
  const pages: CrawledPage[] = [];
  const failures: string[] = [];
  const seen = new Set<string>([target.tocUrl]);
  let frontier = [target.tocUrl];
  let batchNumber = 1;

  while (frontier.length > 0) {
    console.error(`[crawl] batch ${batchNumber}: ${frontier.length} page(s)`);

    const currentFrontier = frontier;
    let completed = 0;
    const batchResults = await mapLimit(currentFrontier, concurrency, async (url) => {
      const result = await fetchPage(url, target);
      completed += 1;
      if (completed === currentFrontier.length || completed % 10 === 0) {
        console.error(`[crawl] batch ${batchNumber}: ${completed}/${currentFrontier.length} fetched`);
      }
      return result;
    });

    frontier = [];

    for (const [index, result] of batchResults.entries()) {
      const currentUrl = currentFrontier[index];
      if (!currentUrl) {
        continue;
      }

      if (result.error) {
        const message = `${currentUrl} :: ${result.error}`;
        if (currentUrl === target.tocUrl) {
          throw new Error(`Failed to fetch TOC page: ${message}`);
        }

        failures.push(message);
        continue;
      }

      if (!result.page) {
        continue;
      }

      pages.push(result.page);

      for (const link of result.links) {
        if (seen.has(link)) {
          continue;
        }

        seen.add(link);
        frontier.push(link);
      }
    }

    batchNumber += 1;
  }

  return { pages, failures };
}

async function fetchPage(url: string, target: CrawlTarget): Promise<PageFetchResult> {
  try {
    const response = await fetch(url, {
      headers: {
        "user-agent": "kotobee-fetcher/1.0",
      },
      signal: AbortSignal.timeout(30_000),
    });

    if (!response.ok) {
      return {
        links: [],
        error: `HTTP ${response.status} ${response.statusText}`,
      };
    }

    const html = await response.text();
    const $ = load(html, { xmlMode: true });

    const page: CrawledPage = {
      url,
      title: extractTitle($, url),
      text: extractText($),
      isToc: url === target.tocUrl,
    };

    const links = extractDocumentLinks($, url, target.origin, target.crawlRootPath);
    return { page, links };
  } catch (error) {
    return {
      links: [],
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

function extractTitle($: CheerioAPI, url: string) {
  const candidates = [
    $("title").first().text(),
    $("body h1").first().text(),
    $("body h2").first().text(),
  ];

  for (const candidate of candidates) {
    const normalized = normalizeInlineWhitespace(candidate);
    if (normalized) {
      return normalized;
    }
  }

  return basename(new URL(url).pathname);
}

function extractText($: CheerioAPI) {
  const rootNode = $("body").get(0) ?? $.root().get(0);
  if (!rootNode) {
    return "";
  }

  const chunks: string[] = [];
  visitNode(rootNode as unknown as Record<string, unknown>, chunks);
  return normalizeExtractedText(chunks.join(""));
}

function visitNode(node: Record<string, unknown>, chunks: string[]) {
  const type = typeof node.type === "string" ? node.type : "";

  if (type === "text") {
    const value = typeof node.data === "string" ? normalizeInlineWhitespace(node.data) : "";
    if (value) {
      chunks.push(value);
    }
    return;
  }

  if (type !== "root" && type !== "tag") {
    return;
  }

  const name = typeof node.name === "string" ? node.name.toLowerCase() : "";
  if (SKIPPED_TAGS.has(name)) {
    return;
  }

  if (name === "br" || name === "hr") {
    chunks.push("\n");
    return;
  }

  const isBlock = BLOCK_TAGS.has(name);
  if (isBlock) {
    chunks.push("\n");
  }

  if (name === "li") {
    chunks.push("- ");
  }

  if (name === "img") {
    const attribs = node.attribs as Record<string, string> | undefined;
    const alt = normalizeInlineWhitespace(attribs?.alt ?? "");
    if (alt) {
      chunks.push(`[Image: ${alt}]`);
    }
  }

  const children = Array.isArray(node.children) ? (node.children as Record<string, unknown>[]) : [];
  for (const child of children) {
    visitNode(child, chunks);
  }

  if (name === "td" || name === "th") {
    chunks.push("\t");
  }

  if (isBlock) {
    chunks.push("\n");
  }
}

function normalizeInlineWhitespace(value: string) {
  return value.replace(/\s+/g, " ").trim();
}

function normalizeExtractedText(value: string) {
  return value
    .replace(/\u00a0/g, " ")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n[ \t]+/g, "\n")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function extractDocumentLinks(
  $: CheerioAPI,
  pageUrl: string,
  allowedOrigin: string,
  crawlRootPath: string,
) {
  const links: string[] = [];

  $("a[href]").each((_, element) => {
    const href = $(element).attr("href");
    const resolved = normalizeDocumentUrl(href, pageUrl, allowedOrigin, crawlRootPath);
    if (resolved) {
      links.push(resolved);
    }
  });

  return [...new Set(links)];
}

function normalizeDocumentUrl(
  href: string | undefined,
  pageUrl: string,
  allowedOrigin: string,
  crawlRootPath: string,
) {
  if (!href) {
    return null;
  }

  const trimmed = href.trim();
  if (
    !trimmed ||
    trimmed.startsWith("#") ||
    trimmed.startsWith("javascript:") ||
    trimmed.startsWith("mailto:")
  ) {
    return null;
  }

  const resolved = new URL(trimmed, pageUrl);
  resolved.hash = "";
  resolved.search = "";

  if (resolved.origin !== allowedOrigin) {
    return null;
  }

  if (!resolved.pathname.startsWith(crawlRootPath)) {
    return null;
  }

  if (!DOCUMENT_PATH_PATTERN.test(resolved.pathname)) {
    return null;
  }

  return resolved.toString();
}

async function mapLimit<T, R>(
  items: T[],
  limit: number,
  mapper: (item: T, index: number) => Promise<R>,
) {
  const results = new Array<R>(items.length);
  let nextIndex = 0;

  const worker = async () => {
    while (true) {
      const currentIndex = nextIndex;
      nextIndex += 1;

      if (currentIndex >= items.length) {
        return;
      }

      results[currentIndex] = await mapper(items[currentIndex] as T, currentIndex);
    }
  };

  const workerCount = Math.min(limit, items.length);
  await Promise.all(Array.from({ length: workerCount }, worker));
  return results;
}

function buildOutput(
  target: CrawlTarget,
  pages: CrawledPage[],
  failures: string[],
  includeToc: boolean,
) {
  const selectedPages = pages.filter((page) => includeToc || !page.isToc);
  const divider = "=".repeat(80);

  const sections = selectedPages.map((page, index) => {
    const body = page.text || "[No text extracted]";
    return [
      divider,
      `[${index + 1}] ${page.title}`,
      `Source: ${page.url}`,
      "",
      body,
      "",
    ].join("\n");
  });

  const footer =
    failures.length === 0
      ? []
      : [
          divider,
          "Failed URLs",
          "",
          ...failures,
          "",
        ];

  return [
    `Book ID: ${target.bookId}`,
    `TOC URL: ${target.tocUrl}`,
    `Generated: ${new Date().toISOString()}`,
    `Pages written: ${selectedPages.length}`,
    `Fetch failures: ${failures.length}`,
    "",
    ...sections,
    ...footer,
  ].join("\n");
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
