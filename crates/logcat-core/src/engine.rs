//! Ring buffer, filtros, ventana virtualizada y render paginado, sin heap.
//!
//! Todo el estado vive en arrays de tamaño fijo (`Engine` estático). No
//! hay `Vec`, `String`, `format!` ni `dlmalloc`: eso reduce el WASM de
//! ~40 KB a la mitad y elimina allocaciones en el hot path del stream.
//! La decisión de qué página se renderiza (follow-tail, scroll, overscan
//! y límites) también es Rust; TS solo provee el tamaño visible.

use crate::model::{
    level_byte, Entry, MAX_ENTRIES, MSG_CAP, TAG_CAP, TS_CAP,
};
use crate::parser::parse_threadtime;
use crate::writer::Writer;

const PENDING_CAP: usize = 32_768;
const QUERY_CAP: usize = 64;
pub(crate) const OUT_CAP: usize = 262_144;

pub(crate) struct Filter {
    min_level: u8,
    tag: [u8; TAG_CAP],
    tag_len: u8,
    query: [u8; QUERY_CAP],
    query_len: u8,
}

impl Filter {
    const fn new() -> Self {
        Self {
            min_level: 0,
            tag: [0; TAG_CAP],
            tag_len: 0,
            query: [0; QUERY_CAP],
            query_len: 0,
        }
    }
}

pub(crate) struct Engine {
    entries: [Entry; MAX_ENTRIES],
    start: usize,
    len: usize,
    dropped: u32,
    pending: [u8; PENDING_CAP],
    pending_len: usize,
    filter: Filter,
}

impl Engine {
    pub(crate) const fn new() -> Self {
        Self {
            entries: [Entry::EMPTY; MAX_ENTRIES],
            start: 0,
            len: 0,
            dropped: 0,
            pending: [0; PENDING_CAP],
            pending_len: 0,
            filter: Filter::new(),
        }
    }

    pub(crate) fn clear(&mut self) {
        self.start = 0;
        self.len = 0;
        self.dropped = 0;
        self.pending_len = 0;
    }

    pub(crate) fn entries_len(&self) -> usize {
        self.len
    }

    #[cfg_attr(not(test), allow(dead_code))]
    pub(crate) fn dropped_count(&self) -> u32 {
        self.dropped
    }

    pub(crate) fn set_filter(&mut self, min_level: u8, tag: &[u8], query: &[u8]) {
        self.filter.min_level = min_level.min(6);
        let tag_len = tag.len().min(TAG_CAP);
        for (dst, &src) in self.filter.tag[..tag_len]
            .iter_mut()
            .zip(&tag[..tag_len])
        {
            *dst = src.to_ascii_lowercase();
        }
        self.filter.tag_len = tag_len as u8;

        let query_len = query.len().min(QUERY_CAP);
        for (dst, &src) in self.filter.query[..query_len]
            .iter_mut()
            .zip(&query[..query_len])
        {
            *dst = src.to_ascii_lowercase();
        }
        self.filter.query_len = query_len as u8;
    }

    fn push_entry(&mut self, entry: Entry) {
        if self.len < MAX_ENTRIES {
            let idx = (self.start + self.len) % MAX_ENTRIES;
            self.entries[idx] = entry;
            self.len += 1;
        } else {
            self.entries[self.start] = entry;
            self.start = (self.start + 1) % MAX_ENTRIES;
            self.dropped = self.dropped.saturating_add(1);
        }
    }

    fn entry(&self, index: usize) -> &Entry {
        &self.entries[(self.start + index) % MAX_ENTRIES]
    }

    fn finish_line(&mut self) {
        let line_len = self.pending_len;
        self.pending_len = 0;
        if line_len == 0 {
            return;
        }

        let mut entry = Entry::EMPTY;
        let parsed = {
            let line = &self.pending[..line_len];
            parse_threadtime(line, &mut entry)
        };

        if parsed {
            self.push_entry(entry);
            return;
        }

        // Línea de continuación (stack trace): se pega a la última entrada.
        let line = &self.pending[..line_len];
        let trimmed = trim_end_ascii(line);
        if trimmed.is_empty() {
            return;
        }
        if self.len == 0 {
            let mut cont = Entry::EMPTY;
            cont.level = 2;
            let tag = b"logcat";
            cont.tag[..tag.len()].copy_from_slice(tag);
            cont.tag_len = tag.len() as u8;
            let copy = trimmed.len().min(MSG_CAP);
            cont.msg[..copy].copy_from_slice(&trimmed[..copy]);
            cont.msg_len = copy as u16;
            self.push_entry(cont);
            return;
        }

        let last_idx = (self.start + self.len - 1) % MAX_ENTRIES;
        let last = &mut self.entries[last_idx];
        let used = last.msg_len as usize;
        if used + 1 < MSG_CAP {
            last.msg[used] = b'\n';
            let space = MSG_CAP - used - 1;
            let copy = trimmed.len().min(space);
            last.msg[used + 1..used + 1 + copy].copy_from_slice(&trimmed[..copy]);
            last.msg_len = (used + 1 + copy) as u16;
        }
    }

    pub(crate) fn push_bytes(&mut self, bytes: &[u8]) -> u32 {
        let mut lines = 0u32;
        for &b in bytes {
            if b == b'\n' {
                let trimmed_len = {
                    let slice = &self.pending[..self.pending_len];
                    let mut end = slice.len();
                    while end > 0 && slice[end - 1] == b'\r' {
                        end -= 1;
                    }
                    self.pending_len = end;
                    end
                };
                let _ = trimmed_len;
                self.finish_line();
                lines += 1;
            } else if self.pending_len < PENDING_CAP {
                self.pending[self.pending_len] = b;
                self.pending_len += 1;
            }
            // Si una línea supera PENDING_CAP sin '\n', se ignora el resto
            // hasta el próximo salto para no desbordar el buffer fijo.
        }
        lines
    }

    fn matches(&self, entry: &Entry) -> bool {
        if entry.level < self.filter.min_level {
            return false;
        }
        let tag_filter = &self.filter.tag[..self.filter.tag_len as usize];
        if !tag_filter.is_empty() && !contains_ci(entry.tag(), tag_filter) {
            return false;
        }
        let query = &self.filter.query[..self.filter.query_len as usize];
        if !query.is_empty()
            && !contains_ci(entry.msg(), query)
            && !contains_ci(entry.tag(), query)
        {
            return false;
        }
        true
    }

    fn count_matches(&self) -> (usize, [u32; 6]) {
        let mut levels = [0u32; 6];
        let mut total = 0usize;
        for i in 0..self.len {
            let entry = self.entry(i);
            if self.matches(entry) {
                total += 1;
                let level = (entry.level as usize).min(5);
                levels[level] += 1;
            }
        }
        (total, levels)
    }

    fn write_page(
        &self,
        total: usize,
        levels: &[u32; 6],
        start: usize,
        limit: usize,
        out: &mut [u8],
    ) -> usize {
        let mut header = Writer::new(out);
        write_header(&mut header, total, self.len, self.dropped, levels);

        let mut written = 0usize;
        let end = start.saturating_add(limit).min(total);

        if start < end {
            let mut matched_index = 0usize;
            for i in 0..self.len {
                let entry = self.entry(i);
                if !self.matches(entry) {
                    continue;
                }
                if matched_index < start {
                    matched_index += 1;
                    continue;
                }
                if matched_index >= end {
                    break;
                }
                let worst_case = entry.msg().len() * 6
                    + entry.tag().len() * 6
                    + entry.ts().len()
                    + 96;
                if header.remaining() < worst_case + 8 {
                    break;
                }
                if written > 0 {
                    header.push(b',');
                }
                write_entry(&mut header, matched_index, entry);
                written += 1;
                matched_index += 1;
            }
        }

        header.bytes(b"]}");
        header.len
    }

    /// Página arbitraria: la usa el ABI `render_page` y los tests.
    pub(crate) fn render(&self, offset: u32, limit: u32, out: &mut [u8]) -> usize {
        let (total, levels) = self.count_matches();
        let start = (offset as usize).min(total);
        let limit = (limit as usize).min(self.len.max(1));
        self.write_page(total, &levels, start, limit, out)
    }

    /// Ventana virtualizada: decide follow-tail / scroll y renderiza en
    /// una sola pasada de conteo + una de salida. Toda la aritmética de
    /// paginado vive en Rust; TS solo aporta tamaño visible, scroll y
    /// overscan.
    pub(crate) fn render_window(
        &self,
        visible_rows: u32,
        follow_tail: bool,
        scroll_top_row: u32,
        overscan: u32,
        out: &mut [u8],
    ) -> usize {
        let (total, levels) = self.count_matches();
        let visible = (visible_rows as usize).clamp(1, 512);
        let over = (overscan as usize).min(64);
        let start = if follow_tail {
            total.saturating_sub(visible.saturating_add(over))
        } else {
            (scroll_top_row as usize)
                .saturating_sub(over)
                .min(total)
        };
        let limit = visible.saturating_add(over.saturating_mul(2)).saturating_add(2);
        self.write_page(total, &levels, start, limit, out)
    }
}

fn write_header(
    writer: &mut Writer<'_>,
    total: usize,
    buffer: usize,
    dropped: u32,
    levels: &[u32; 6],
) {
    writer.bytes(b"{\"total\":");
    writer.u64(total as u64);
    writer.bytes(b",\"buffer\":");
    writer.u64(buffer as u64);
    writer.bytes(b",\"dropped\":");
    writer.u64(u64::from(dropped));
    writer.bytes(b",\"levels\":[");
    for (i, count) in levels.iter().enumerate() {
        if i > 0 {
            writer.push(b',');
        }
        writer.u64(u64::from(*count));
    }
    writer.bytes(b"],\"entries\":[");
}

fn write_entry(writer: &mut Writer<'_>, index: usize, entry: &Entry) {
    writer.bytes(b"{\"i\":");
    writer.u64(index as u64);
    writer.bytes(b",\"ts\":");
    writer.json_string(entry.ts());
    writer.bytes(b",\"pid\":");
    writer.u64(u64::from(entry.pid));
    writer.bytes(b",\"tid\":");
    writer.u64(u64::from(entry.tid));
    writer.bytes(b",\"level\":\"");
    writer.push(level_byte(entry.level));
    writer.bytes(b"\",\"tag\":");
    writer.json_string(entry.tag());
    writer.bytes(b",\"msg\":");
    writer.json_string(entry.msg());
    writer.push(b'}');
}

fn trim_end_ascii(mut value: &[u8]) -> &[u8] {
    while let Some((last, rest)) = value.split_last() {
        if last.is_ascii_whitespace() {
            value = rest;
        } else {
            break;
        }
    }
    value
}

fn contains_ci(haystack: &[u8], needle_lower: &[u8]) -> bool {
    if needle_lower.is_empty() {
        return true;
    }
    if needle_lower.len() > haystack.len() {
        return false;
    }
    let last = haystack.len() - needle_lower.len();
    for i in 0..=last {
        if haystack[i..i + needle_lower.len()]
            .iter()
            .zip(needle_lower)
            .all(|(a, b)| a.to_ascii_lowercase() == *b)
        {
            return true;
        }
    }
    false
}

// Silencia el warning si se compila sin tests: `TS_CAP` se usa en model.
const _: usize = TS_CAP;
