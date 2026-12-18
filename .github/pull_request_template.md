## Summary

What changed and why.

## Checklist

- [ ] `bun run check`, `bun test`, `bun run lint` pass
- [ ] Rust changes: `bun run wasm:test`, `bun run wasm:fmt`, `bun run wasm:clippy` pass
- [ ] API changes are reflected in `api.schema.json` and `src/types.ts`
- [ ] Security defaults are preserved (no open control, limits, validation, no shell injection)
- [ ] Tests added/updated; no real device required
- [ ] No tokens, serials or private logs included (redact sample outputs)
