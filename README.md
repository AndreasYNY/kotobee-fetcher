# kotobee-fetcher

## This only works if you have access to the book and has opened it on kotobee

To install dependencies:

```bash
bun install
```

To fetch a book into a single text file:

```bash
bun run index.ts <book-id-or-reader-url>
```

Examples:

```bash
bun run index.ts d1e442934d
bun run index.ts https://univterbuka.kotobee.com/books/d1e442934d/reader -o output/book.txt
```

Useful flags:

```bash
bun run index.ts <book-id> --include-toc
bun run index.ts <book-id> --concurrency 4
```

### codex created this in 5 minutes
