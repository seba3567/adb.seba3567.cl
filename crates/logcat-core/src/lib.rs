//! logcat-core — motor de logs en Rust compilado a WebAssembly.
//!
//! Diseño liviano: `no_std` sin allocator. El estado vive en buffers
//! estáticos (`Engine` en BSS) y el parseo trabaja sobre bytes.
//!
//! ABI mínima sin wasm-bindgen:
//!   input_ptr(), input_cap()        buffer de entrada reutilizable
//!   push_chunk(len)                 ingest de bytes UTF-8
//!   set_filter(min, tagLen, queryLen) filtra desde el buffer de entrada
//!   clear()                         vacía buffer, pendientes y stats
//!   render_page(offset, limit)      JSON de una página arbitraria + stats
//!   render_page_bin(offset, limit)  página en formato binario LGCB
//!   render_window(visibleRows, followTail, scrollTopRow, overscan)
//!                                   calcula la ventana y renderiza en una pasada
//!   render_window_bin(visibleRows, followTail, scrollTopRow, overscan)
//!                                   igual, pero en formato binario LGCB
//!   last_len()                      bytes válidos en `out`
//!   entry_count()                   entradas en el ring buffer

#![cfg_attr(all(not(test), target_arch = "wasm32"), no_std)]

mod engine;
mod model;
mod parser;
mod writer;

use engine::Engine;

const INPUT_CAP: usize = 65_536;
static mut INPUT: [u8; INPUT_CAP] = [0; INPUT_CAP];
static mut OUT: [u8; engine::OUT_CAP] = [0; engine::OUT_CAP];
static mut OUT_LEN: usize = 0;
static mut ENGINE: Engine = Engine::new();

#[cfg(all(not(test), target_arch = "wasm32"))]
#[panic_handler]
fn panic(_info: &core::panic::PanicInfo) -> ! {
    core::arch::wasm32::unreachable()
}

#[allow(static_mut_refs)]
fn engine() -> &'static mut Engine {
    unsafe { &mut *core::ptr::addr_of_mut!(ENGINE) }
}

#[no_mangle]
pub extern "C" fn input_ptr() -> *mut u8 {
    core::ptr::addr_of_mut!(INPUT) as *mut u8
}

#[no_mangle]
pub extern "C" fn input_cap() -> u32 {
    INPUT_CAP as u32
}

#[no_mangle]
pub extern "C" fn push_chunk(len: u32) -> u32 {
    let len = (len as usize).min(INPUT_CAP);
    let input = unsafe { &*core::ptr::addr_of!(INPUT) };
    engine().push_bytes(&input[..len])
}

/// Filtros leídos del buffer de entrada (`input_ptr` / `input_cap`):
/// `tag` ocupa `tag_len` bytes y `query` los `query_len` siguientes.
/// No recibe punteros arbitrarios de JS: elimina la posibilidad de que
/// un llamador pase un offset/largo fuera del rango válido.
#[no_mangle]
pub extern "C" fn set_filter(min_level: u32, tag_len: u32, query_len: u32) -> u32 {
    let input = unsafe { &*core::ptr::addr_of!(INPUT) };
    let tag_len = (tag_len as usize).min(INPUT_CAP);
    let query_len = (query_len as usize).min(INPUT_CAP - tag_len);
    let tag = &input[..tag_len];
    let query = &input[tag_len..tag_len + query_len];
    engine().set_filter(min_level as u8, tag, query);
    0
}

#[no_mangle]
pub extern "C" fn clear() -> u32 {
    engine().clear();
    0
}

#[no_mangle]
pub extern "C" fn render_page(offset: u32, limit: u32) -> *const u8 {
    let state = engine();
    let out = unsafe { &mut *core::ptr::addr_of_mut!(OUT) };
    let len = state.render(offset, limit, out);
    unsafe {
        OUT_LEN = len;
    }
    out.as_ptr()
}

/// Calcula la ventana virtualizada en Rust y renderiza la página en una
/// sola llamada, evitando que TS haga la aritmética de paginado y que
/// se escanee el ring dos veces por frame.
#[no_mangle]
pub extern "C" fn render_window(
    visible_rows: u32,
    follow_tail: u32,
    scroll_top_row: u32,
    overscan: u32,
) -> *const u8 {
    let state = engine();
    let out = unsafe { &mut *core::ptr::addr_of_mut!(OUT) };
    let len = state.render_window(
        visible_rows,
        follow_tail != 0,
        scroll_top_row,
        overscan,
        out,
    );
    unsafe {
        OUT_LEN = len;
    }
    out.as_ptr()
}

/// Igual que `render_window`, pero escribe una página binaria `LGCB`
/// para que el cliente la lea con vistas tipadas sin `JSON.parse`.
#[no_mangle]
pub extern "C" fn render_window_bin(
    visible_rows: u32,
    follow_tail: u32,
    scroll_top_row: u32,
    overscan: u32,
) -> *const u8 {
    let state = engine();
    let out = unsafe { &mut *core::ptr::addr_of_mut!(OUT) };
    let len = state.render_window_bin(
        visible_rows,
        follow_tail != 0,
        scroll_top_row,
        overscan,
        out,
    );
    unsafe {
        OUT_LEN = len;
    }
    out.as_ptr()
}

/// Página binaria arbitraria `LGCB` (tests y acceso directo).
#[no_mangle]
pub extern "C" fn render_page_bin(offset: u32, limit: u32) -> *const u8 {
    let state = engine();
    let out = unsafe { &mut *core::ptr::addr_of_mut!(OUT) };
    let len = state.render_bin(offset, limit, out);
    unsafe {
        OUT_LEN = len;
    }
    out.as_ptr()
}

#[no_mangle]
pub extern "C" fn last_len() -> u32 {
    unsafe { OUT_LEN as u32 }
}

#[no_mangle]
pub extern "C" fn entry_count() -> u32 {
    engine().entries_len() as u32
}

#[cfg(test)]
mod tests {
    use super::engine::Engine;
    use super::*;
    use std::sync::{Mutex, MutexGuard};

    static LOCK: Mutex<()> = Mutex::new(());

    fn with_engine() -> (MutexGuard<'static, ()>, &'static mut Engine, Vec<u8>) {
        let guard = LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let e = engine();
        e.clear();
        e.set_filter(0, b"", b"");
        (guard, e, vec![0u8; engine::OUT_CAP])
    }

    fn render_json(engine: &mut Engine, out: &mut [u8], offset: u32, limit: u32) -> String {
        let len = engine.render(offset, limit, out);
        String::from_utf8(out[..len].to_vec()).expect("json utf8")
    }

    fn render_window_json(
        engine: &mut Engine,
        out: &mut [u8],
        visible_rows: u32,
        follow_tail: bool,
        scroll_top_row: u32,
        overscan: u32,
    ) -> String {
        let len = engine.render_window(visible_rows, follow_tail, scroll_top_row, overscan, out);
        String::from_utf8(out[..len].to_vec()).expect("json utf8")
    }

    #[test]
    fn parsea_threadtime() {
        let mut entry = model::Entry::EMPTY;
        assert!(parser::parse_threadtime(
            b"12-18 14:03:22.456  1234  5678 I ActivityManager: Start proc 9999:com.foo",
            &mut entry,
        ));
        assert_eq!(entry.ts(), b"12-18 14:03:22.456");
        assert_eq!(entry.pid, 1234);
        assert_eq!(entry.tid, 5678);
        assert_eq!(entry.level, 2);
        assert_eq!(entry.tag(), b"ActivityManager");
        assert_eq!(entry.msg(), b"Start proc 9999:com.foo");
    }

    #[test]
    fn continuacion_se_pega_a_la_entrada_anterior() {
        let (_guard, engine, mut out) = with_engine();
        engine.push_bytes(b"12-18 14:03:22.456  1  2 E AndroidRuntime: FATAL EXCEPTION: main\n");
        engine.push_bytes(b"\tat com.foo.Bar.baz(Bar.java:10)\n");
        let json = render_json(engine, &mut out, 0, 10);
        assert!(json.contains("FATAL EXCEPTION: main\\n\\tat com.foo.Bar.baz"));
        assert!(json.contains("\"total\":1"));
    }

    #[test]
    fn chunks_partidos_se_reensamblan() {
        let (_guard, engine, mut out) = with_engine();
        assert_eq!(engine.push_bytes(b"12-18 14:03:22.456  1  2 I Tag: ho"), 0);
        assert_eq!(engine.push_bytes(b"la\n"), 1);
        let json = render_json(engine, &mut out, 0, 10);
        assert!(json.contains("\"msg\":\"hola\""));
    }

    #[test]
    fn filtros_por_nivel_tag_y_query() {
        let (_guard, engine, mut out) = with_engine();
        engine.push_bytes(
            b"12-18 14:03:22.456  1  2 D Net: debug line\n\
              12-18 14:03:22.457  1  2 E Net: boom error\n\
              12-18 14:03:22.458  1  2 E UI: render fail\n",
        );
        engine.set_filter(4, b"net", b"");
        let json = render_json(engine, &mut out, 0, 10);
        assert!(json.contains("\"total\":1"));
        assert!(json.contains("boom error"));

        engine.set_filter(0, b"", b"FAIL");
        let json = render_json(engine, &mut out, 0, 10);
        assert!(json.contains("\"total\":1"));
        assert!(json.contains("render fail"));
    }

    #[test]
    fn ring_buffer_descarta_las_mas_viejas() {
        let (_guard, engine, mut out) = with_engine();
        for i in 0..(model::MAX_ENTRIES + 5) {
            let line = format!("12-18 14:03:22.456  1  2 I Tag: line {i}\n");
            engine.push_bytes(line.as_bytes());
        }
        assert_eq!(engine.entries_len(), model::MAX_ENTRIES);
        assert_eq!(engine.dropped_count(), 5);
        let json = render_json(engine, &mut out, 0, 1);
        assert!(json.contains("line 5"));
        assert!(json.contains("\"dropped\":5"));
    }

    #[test]
    fn pagina_y_estadisticas() {
        let (_guard, engine, mut out) = with_engine();
        engine.push_bytes(
            b"12-18 14:03:22.456  1  2 V Tag: v1\n\
              12-18 14:03:22.457  1  2 W Tag: w1\n\
              12-18 14:03:22.458  1  2 E Tag: e1\n",
        );
        let json = render_json(engine, &mut out, 1, 1);
        assert!(json.contains("\"levels\":[1,0,0,1,1,0]"));
        assert!(json.contains("\"i\":1"));
        assert!(json.contains("\"tag\":\"Tag\""));
        assert!(json.contains("w1"));
        assert!(!json.contains("v1"));
        assert!(!json.contains("e1"));
    }

    #[test]
    fn escapa_json() {
        let (_guard, engine, mut out) = with_engine();
        engine.push_bytes(b"12-18 14:03:22.456  1  2 I Tag: say \"hi\" \\ ok\n");
        let json = render_json(engine, &mut out, 0, 10);
        assert!(json.contains("say \\\"hi\\\" \\\\ ok"));
    }

    #[test]
    fn render_window_follow_tail_y_scroll() {
        let (_guard, engine, mut out) = with_engine();
        for i in 0..10 {
            let line = format!("12-18 14:03:22.456  1  2 I Tag: line {i}\n");
            engine.push_bytes(line.as_bytes());
        }

        let tail = render_window_json(engine, &mut out, 3, true, 0, 1);
        assert!(tail.contains("\"total\":10"));
        assert!(tail.contains("line 6"));
        assert!(tail.contains("line 9"));
        assert!(!tail.contains("line 5"));

        let scrolled = render_window_json(engine, &mut out, 3, false, 4, 0);
        assert!(scrolled.contains("line 4"));
        assert!(scrolled.contains("line 6"));
        assert!(!scrolled.contains("line 3"));
        assert!(!scrolled.contains("line 9"));
    }

    #[test]
    fn render_window_clampa_valores_extremos_sin_panic() {
        let (_guard, engine, mut out) = with_engine();
        engine.push_bytes(b"12-18 14:03:22.456  1  2 I Tag: hola\n");
        let json = render_window_json(engine, &mut out, u32::MAX, true, u32::MAX, u32::MAX);
        assert!(json.contains("\"total\":1"));
        assert!(json.contains("hola"));
        let huge = render_json(engine, &mut out, u32::MAX, u32::MAX);
        assert!(huge.contains("\"entries\":[]"));
    }

    #[test]
    fn tolera_basura_lineas_largas_y_control_chars() {
        let (_guard, engine, mut out) = with_engine();
        engine.push_bytes(b"\xff\xfe not a log line\n\n");
        engine.push_bytes(b"12-18 14:03:22.456  1  2 I Tag: ok\x01\x02\n");
        let long = vec![b'x'; model::MSG_CAP + 200];
        engine.push_bytes(&long);
        engine.push_bytes(b"\n");
        let json = render_json(engine, &mut out, 0, 10);
        assert!(json.contains("ok\\u0001\\u0002"));
        assert!(json.contains("\\ufffd\\ufffd not a log line"));
        assert!(json.contains("\"total\":"));
    }

    fn bin_page(engine: &mut Engine, out: &mut [u8], offset: u32, limit: u32) -> Vec<u8> {
        let len = engine.render_bin(offset, limit, out);
        out[..len].to_vec()
    }

    fn u16_at(data: &[u8], offset: usize) -> u16 {
        u16::from_le_bytes([data[offset], data[offset + 1]])
    }

    fn u32_at(data: &[u8], offset: usize) -> u32 {
        u32::from_le_bytes([
            data[offset],
            data[offset + 1],
            data[offset + 2],
            data[offset + 3],
        ])
    }

    /// Valida cabecera y filas binarias; devuelve (total, count, texts).
    fn parse_bin(data: &[u8]) -> (u32, u32, Vec<(String, String, String)>) {
        assert_eq!(&data[..4], b"LGCB");
        assert_eq!(u16_at(data, 4), 1);
        let total = u32_at(data, 8);
        let count = u32_at(data, 44);
        let mut pos = super::engine::BIN_HEADER_LEN;
        let mut rows = Vec::new();
        for _ in 0..count {
            let ts_len = u16_at(data, pos + 14) as usize;
            let tag_len = u16_at(data, pos + 16) as usize;
            let msg_len = u16_at(data, pos + 18) as usize;
            pos += super::engine::BIN_ROW_HEADER_LEN;
            let ts = std::str::from_utf8(&data[pos..pos + ts_len])
                .expect("ts utf8")
                .to_string();
            pos += ts_len;
            let tag = std::str::from_utf8(&data[pos..pos + tag_len])
                .expect("tag utf8")
                .to_string();
            pos += tag_len;
            let msg = std::str::from_utf8(&data[pos..pos + msg_len])
                .expect("msg utf8")
                .to_string();
            pos += msg_len;
            rows.push((ts, tag, msg));
        }
        assert_eq!(pos, data.len());
        (total, count, rows)
    }

    #[test]
    fn render_bin_expone_pagina_tipadas_y_sanea_utf8() {
        let (_guard, engine, mut out) = with_engine();
        engine.push_bytes(
            b"12-18 14:03:22.456  10  20 W Net: hola \xff mundo\n\
              12-18 14:03:22.457  11  21 E UI: boom\n",
        );
        engine.set_filter(3, b"", b"");

        let data = bin_page(engine, &mut out, 0, 10);
        let (total, count, rows) = parse_bin(&data);
        assert_eq!(total, 2);
        assert_eq!(count, 2);
        assert_eq!(rows[0].0, "12-18 14:03:22.456");
        assert_eq!(rows[0].1, "Net");
        assert!(rows[0].2.contains("hola \u{fffd} mundo"));
        assert_eq!(rows[1].2, "boom");
    }

    #[test]
    fn render_window_bin_respeta_filtros_y_ventana() {
        let (_guard, engine, mut out) = with_engine();
        for i in 0..10 {
            let line = format!("12-18 14:03:22.456  1  2 I Tag: line {i}\n");
            engine.push_bytes(line.as_bytes());
        }
        engine.set_filter(0, b"tag", b"line");
        let len = engine.render_window_bin(3, true, 0, 1, &mut out);
        let data = out[..len].to_vec();
        let (total, count, rows) = parse_bin(&data);
        assert_eq!(total, 10);
        assert_eq!(count, 4); // start=6, visibles 3 + 1 de overscan
        assert_eq!(rows[0].2, "line 6");
        assert_eq!(rows[3].2, "line 9");
    }

    #[test]
    fn cache_de_coincidencias_se_invalida_con_filtro_y_continuacion() {
        let (_guard, engine, mut out) = with_engine();
        engine.push_bytes(b"12-18 14:03:22.456  1  2 E AndroidRuntime: FATAL\n");
        engine.set_filter(0, b"", b"trace");
        let first = render_json(engine, &mut out, 0, 10);
        assert!(first.contains("\"total\":0"));

        engine.push_bytes(b"\tat com.foo.Bar.trace(Bar.java:1)\n");
        let second = render_json(engine, &mut out, 0, 10);
        assert!(second.contains("\"total\":1"));
        assert!(second.contains("com.foo.Bar.trace"));

        engine.set_filter(4, b"nomatch", b"");
        let third = render_json(engine, &mut out, 0, 10);
        assert!(third.contains("\"total\":0"));
    }

    #[test]
    fn propiedad_bytes_aleatorios_sin_panic_y_salida_utf8_valida() {
        let (_guard, engine, mut out) = with_engine();
        let mut state: u64 = 0x9e37_79b9_7f4a_7c15;
        let fragments: [&[u8]; 5] = [
            b"12-18 14:03:22.456  10  20 E Tag: valor ",
            b"\xff\xfe\x80",
            b" texto valido ",
            b"\n",
            b"\tat stack.Frame(F.java:1)\n",
        ];
        for step in 0..600usize {
            state = state
                .wrapping_mul(6364136223846793005)
                .wrapping_add(1442695040888963407);
            let idx = ((state >> 33) as usize) % fragments.len();
            let chunk = fragments[idx];
            if step % 7 == 0 {
                let min = ((state >> 40) % 7) as u8;
                engine.set_filter(min, b"", b"");
            }
            engine.push_bytes(chunk);

            let json_len = engine.render(0, 12, &mut out);
            let json = std::str::from_utf8(&out[..json_len]).expect("json utf8");
            let expected_total: u32 = json
                .strip_prefix("{\"total\":")
                .and_then(|rest| rest.split(',').next())
                .and_then(|digits| digits.parse().ok())
                .expect("total en json");
            let bin = bin_page(engine, &mut out, 0, 12);
            let (total, _count, rows) = parse_bin(&bin);
            assert_eq!(total, expected_total);
            for (_ts, tag, msg) in rows {
                assert!(tag.is_ascii() || !tag.is_empty());
                assert!(!msg.is_empty());
            }
        }
    }
}
